/**
 * 知识层 B1 端到端：真跑 ab 子进程（隔离 AB_HOME / HOME，模型和 embedding 是本机假服务），
 * 走 ab relate --backfill → ab themes --backfill → ab get 主题 / 条目 → ab revert 一整条链。运行：node --test src/themes-cli.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store } from "./store.ts";
import type { RememberBody } from "./l2.ts";
import { ENV, FIX, MAIL, matterVector, modelReply } from "./theme-fixtures.ts";
import { themeTodo } from "./themes.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "ab-themes-e2e-")));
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

let themeCalls = 0;
const server = createServer(async (req: IncomingMessage, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  res.setHeader("content-type", "application/json");
  if (req.url === "/v1/embeddings") res.end(JSON.stringify({ data: body.input.map((t: string, index: number) => ({ index, embedding: matterVector(t) })) }));
  else if (req.url === "/v1/chat/completions") {
    const { isTheme, results } = modelReply(body.messages);
    if (isTheme) themeCalls++;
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
const memberEvents = () => peek((s) => Number((s.workDb.prepare("SELECT COUNT(*) AS n FROM events WHERE kind='member'").get() as { n: number }).n));

test("端到端：邮箱 5 条 ab relate --backfill → ab themes --backfill → ab get 主题与条目 → ab revert", async () => {
  const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "B1 端到端" };
  const ids = new Map<string, string>();
  const seed = new Store(join(abHome, "store.db"), join(abHome, "index.db"));
  const pid = seed.ensureProject("alpha");
  for (const tag of ["e6", "0e", "8c", "27", "12"]) {
    const f = FIX[tag];
    ids.set(tag, seed.remember(pid, null, false, { kind: f.kind, text: f.text, trigger: f.trigger, body: f.body, confirmed: false, origin: "extract", basis: "agent_inference", evidence: [], source }));
  }
  seed.close();

  const rel = await ab(["relate", "--backfill"]);
  assert.equal(rel.code, 0, rel.err);

  const dry = await ab(["themes", "--backfill", "--dry-run", "--json"]);
  assert.equal(dry.code, 0, dry.err);
  assert.deepEqual([JSON.parse(dry.out).pending, JSON.parse(dry.out).calls], [5, 2], "判过关系的 4 条一批，最早那条（被后来者判过、自己不当关系主语）单独一批");
  assert.equal(themeCalls, 0, "dry-run 没调模型");
  assert.equal(memberEvents(), 0, "dry-run 没写库");

  const run = await ab(["themes", "--backfill", "--json"]);
  assert.equal(run.code, 0, run.err);
  const report = JSON.parse(run.out);
  assert.match(report.run, /^themes-\d{14}-[0-9a-f]{4}$/);
  assert.deepEqual([report.themesCreated, report.singleMemberThemes, report.multiThemeEntries, report.avgMembers, report.errors], [2, 0, 1, 3, 0]);
  assert.ok(existsSync(join(abHome, "runs", `${report.run}.json`)));
  assert.equal(JSON.parse(readFileSync(join(abHome, "runs", `${report.run}.json`), "utf8")).verdicts.length, report.judged);

  const themes = peek((s) => [...s.project().themes.values()]);
  const mail = themes.find((t) => t.title === MAIL)!;
  const env = themes.find((t) => t.title === ENV)!;
  const getMail = await ab(["get", mail.id, "--expand"]);
  assert.equal(getMail.code, 0, getMail.err);
  assert.match(getMail.out, new RegExp(`\\[${mail.id}\\] 主题（alpha）: ${MAIL}`));
  assert.match(getMail.out, /成员原句（3 条）:/);
  for (const tag of ["e6", "0e", "8c"]) assert.match(getMail.out, new RegExp(`\\[${ids.get(tag)!.slice(0, 8)}\\] 事实: `));
  assert.doesNotMatch(getMail.out, new RegExp(ids.get("27")!.slice(0, 8)));

  const get8c = await ab(["get", ids.get("8c")!.slice(0, 8), "--expand"]);
  assert.match(get8c.out, new RegExp(`所属主题: \\[${[mail.id, env.id].sort().join("\\] .+；\\[")}\\]`));
  const get27 = await ab(["get", ids.get("27")!.slice(0, 8), "--expand"]);
  assert.match(get27.out, new RegExp(`所属主题: \\[${env.id}\\] ${ENV}`));

  const again = await ab(["themes", "--backfill"]);
  assert.match(again.out, /没有待判/, "再跑没有待判");

  const rev = await ab(["revert", report.run]);
  assert.equal(rev.code, 0, rev.err);
  const gone = await ab(["get", mail.id]);
  assert.notEqual(gone.code, 0);
  assert.match(gone.out, /找不到主题/);
  assert.doesNotMatch((await ab(["get", ids.get("8c")!.slice(0, 8), "--expand"])).out, /所属主题/, "撤销后条目不再有所属主题");
  assert.equal(peek((s) => s.project().themes.size), 0, "成员集合恢复为空");
});

test("端到端：ab themes 的参数校验", async () => {
  const bare = await ab(["themes"]);
  assert.notEqual(bare.code, 0);
  assert.match(bare.err, /ab themes --backfill/);
  const bad = await ab(["themes", "--backfill", "--limit", "0"]);
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /--limit/);
  const noProject = await ab(["themes", "--backfill", "--project", "nope", "--dry-run"]);
  assert.notEqual(noProject.code, 0);
  assert.match(noProject.err, /库里没有项目 nope/);
});

test("端到端：空目录 ab themes --backfill --dry-run 不建任何文件", async () => {
  const empty = join(dir, "empty-store");
  mkdirSync(empty);
  const r = await ab(["themes", "--backfill", "--dry-run", "--json"], { ...ENVIRON, AB_HOME: empty });
  assert.equal(r.code, 0, r.err);
  assert.deepEqual([JSON.parse(r.out).pending, JSON.parse(r.out).calls], [0, 0]);
  assert.deepEqual(readdirSync(empty), [], "预演没有创建库文件");
});

test("端到端：用户 ab relate 改判后，两端回到主题待判，并走已有唤醒入口记下请求", async () => {
  const run = await ab(["themes", "--backfill", "--json"]); // 上一条已撤销，存量重新判
  assert.equal(run.code, 0, run.err);
  assert.equal(peek((s) => themeTodo(s.project()).length), 0);
  const [a, b] = peek((s) => [...s.project().props.values()].filter((p) => p.text.includes("biz_mail")).slice(0, 2).map((p) => p.id.slice(0, 8)));
  const before = peek((s) => Number(s.workDb.prepare("SELECT COALESCE(MAX(seq),0) AS n FROM events").get()!.n));
  const rel = await ab(["relate", a, b, "--coexist"]);
  assert.equal(rel.code, 0, rel.err);
  const requested = peek((s) => Number(s.workDb.prepare("SELECT value FROM work_meta WHERE key='work_requested_seq'").get()?.value ?? 0));
  assert.ok(requested > before, "ab relate 记了后台请求标记");
});
