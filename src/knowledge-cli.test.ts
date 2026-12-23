/**
 * 知识层 B2 端到端：真跑 ab 子进程（隔离 AB_HOME / HOME，模型和 embedding 是本机假服务），
 * 走 ab relate --backfill → ab themes --backfill → ab knowledge --build → ab get 主题 → ab work --drain → ab revert。
 * 运行：node --test src/knowledge-cli.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store } from "./store.ts";
import type { DeriveBody, RememberBody } from "./l2.ts";
import { ENV, FIX, MAIL, matterVector, modelReply } from "./theme-fixtures.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "ab-knowledge-e2e-")));
const abHome = join(dir, "store");
const fakeHome = join(dir, "home");
const repos = join(dir, "pm/repos");
const bin = join(dir, "bin");
for (const d of [abHome, repos, bin, fakeHome]) mkdirSync(d, { recursive: true });
writeFileSync(join(bin, "security"), "#!/bin/sh\necho fixture-key\n");
chmodSync(join(bin, "security"), 0o755);
const repo = join(dir, "alpha");
mkdirSync(repo);
writeFileSync(join(repos, "alpha.md"), `- 路径：\`${repo}\`\n`);

let modelCalls = 0;
const server = createServer(async (req: IncomingMessage, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  res.setHeader("content-type", "application/json");
  if (req.url === "/v1/embeddings") res.end(JSON.stringify({ data: body.input.map((t: string, index: number) => ({ index, embedding: matterVector(t) })) }));
  else if (req.url === "/v1/chat/completions") {
    modelCalls++;
    const { results } = modelReply(body.messages);
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify({ results }) } }], usage: { total_tokens: 7 } }));
  } else res.writeHead(404).end("{}");
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const port = (server.address() as AddressInfo).port;
writeFileSync(join(abHome, "embedding.json"), JSON.stringify({ baseUrl: `http://127.0.0.1:${port}/v1`, model: "fake-embed" }));
writeFileSync(join(abHome, "extract.json"), JSON.stringify({ model: "fake-llm" }));
after(() => server.close());

const CLI = join(import.meta.dirname, "cli.ts");
const ENVIRON = { ...process.env, AB_HOME: abHome, AB_REGISTRY: repos, HOME: fakeHome, PATH: `${bin}:${process.env.PATH}` };
function ab(args: string[], env: NodeJS.ProcessEnv = ENVIRON): Promise<{ out: string; err: string; code: number }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: repo, env });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ out, err, code: code ?? -1 }));
    child.stdin.end("");
  });
}
const peek = <T>(f: (s: Store) => T): T => {
  const s = new Store(join(abHome, "store.db"), join(abHome, "index.db"));
  try { return f(s); } finally { s.close(); }
};
const deriveBodies = (): DeriveBody[] => peek((s) => (s.workDb.prepare("SELECT body FROM events WHERE kind='derive' ORDER BY seq").all() as { body: string }[]).map((r) => JSON.parse(r.body)));

test("端到端：邮箱 5 条 relate → themes → knowledge --build → ab get 主题 → 改标签 ab work --drain 只写核对 → ab revert", async () => {
  const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "B2 端到端" };
  const ids = new Map<string, string>();
  const seed = new Store(join(abHome, "store.db"), join(abHome, "index.db"));
  const pid = seed.ensureProject("alpha");
  for (const tag of ["e6", "0e", "8c", "27", "12"]) {
    const f = FIX[tag];
    ids.set(tag, seed.remember(pid, null, false, { kind: f.kind, text: f.text, trigger: f.trigger, body: f.body, confirmed: false, origin: "extract", basis: "agent_inference", evidence: [], source }));
  }
  seed.close();
  assert.equal((await ab(["relate", "--backfill"])).code, 0);
  assert.equal((await ab(["themes", "--backfill"])).code, 0);
  const themes = peek((s) => [...s.project().themes.values()]);
  const mail = themes.find((t) => t.title === MAIL)!;
  const env = themes.find((t) => t.title === ENV)!;

  const before = await ab(["get", mail.id]);
  assert.match(before.out, new RegExp(`\\[${mail.id}\\] 主题（alpha）: ${MAIL}`));
  assert.doesNotMatch(before.out, /总结是模型写的/, "没有总结时列成员原句");
  assert.deepEqual(deriveBodies(), []);

  const dry = await ab(["knowledge", "--build", "--dry-run", "--json"]);
  assert.equal(dry.code, 0, dry.err);
  assert.deepEqual([JSON.parse(dry.out).pending, JSON.parse(dry.out).selected], [2, 2]);
  assert.deepEqual(deriveBodies(), [], "dry-run 没写库");

  const calls = modelCalls;
  const run = await ab(["knowledge", "--build", "--json"]);
  assert.equal(run.code, 0, run.err);
  const report = JSON.parse(run.out);
  assert.match(report.run, /^knowledge-\d{14}-[0-9a-f]{4}$/);
  assert.deepEqual([report.versions, report.checks, report.rejected, report.errors, report.points, report.avgPoints], [2, 0, 0, 0, 6, 3]);
  assert.equal(modelCalls, calls, "knowledge --build 不调模型");
  assert.ok(existsSync(join(abHome, "runs", `${report.run}.json`)));
  assert.equal(JSON.parse(readFileSync(join(abHome, "runs", `${report.run}.json`), "utf8")).themes.length, 2);

  const getMail = await ab(["get", mail.id]);
  assert.equal(getMail.code, 0, getMail.err);
  assert.match(getMail.out, new RegExp(`\\[${mail.id}\\] 主题（alpha）: ${MAIL}`));
  for (const tag of ["e6", "0e", "8c"]) {
    assert.match(getMail.out, new RegExp(`\\[${ids.get(tag)!.slice(0, 8)}\\]（原句）`));
  }
  const getMailExp = await ab(["get", mail.id, "--expand"]);
  assert.match(getMailExp.out, /成员原句（3 条）:/);
  for (const tag of ["e6", "0e", "8c"]) assert.ok(getMailExp.out.includes(FIX[tag].text), `--expand 列成员原句 ${tag}`);
  assert.match((await ab(["get", env.id])).out, new RegExp(`\\[${env.id}\\] 主题（alpha）: ${ENV}`));
  assert.match((await ab(["knowledge", "--build"])).out, /没有待生成/);

  // 改一个成员的按需标签：fp 变了，后台排空只写核对事件（该主题已有知识，不再是"从没有过知识"的存量）
  assert.equal((await ab(["tag", ids.get("0e")!.slice(0, 8), "--on-demand"])).code, 0);
  // ab tag 自己会拉起分离的 ab work --drain，核对事件可能是它写的：等它写完，再手动排空一次（租约被占时是 busy，也无妨），不依赖谁写
  for (let i = 0; i < 100 && deriveBodies().length < 3; i++) await new Promise((r) => setTimeout(r, 100));
  const drain = await ab(["work", "--drain"]);
  assert.equal(drain.code, 0, drain.err);
  const bodies = deriveBodies();
  assert.equal(bodies.length, 3);
  assert.deepEqual([bodies[2].points, bodies[2].theme], [null, mail.id]);
  assert.equal(modelCalls, calls, "改标签后的排空不调模型");

  // 撤销整次建库：知识清空，回到"尚未生成"
  assert.equal((await ab(["revert", report.run])).code, 0);
  assert.equal(peek((s) => [...s.project().themes.values()].filter((t) => t.knowledge).length), 0);
  assert.match((await ab(["get", mail.id])).out, new RegExp(`\\[${mail.id}\\] 主题（alpha）: ${MAIL}`));
});

test("端到端：ab knowledge 的参数校验", async () => {
  const bare = await ab(["knowledge"]);
  assert.notEqual(bare.code, 0);
  assert.match(bare.err, /ab knowledge --build/);
  assert.match((await ab(["knowledge", "--build", "--limit", "0"])).err, /--limit/);
  assert.match((await ab(["knowledge", "--build", "--project", "nope", "--dry-run"])).err, /库里没有项目 nope/);
});

test("端到端：空目录 ab knowledge --build --dry-run 不建任何文件", async () => {
  const empty = join(dir, "empty-store");
  mkdirSync(empty);
  const r = await ab(["knowledge", "--build", "--dry-run", "--json"], { ...ENVIRON, AB_HOME: empty });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([JSON.parse(r.out).pending, existsSync(join(empty, "store.db"))], [0, false]);
});
