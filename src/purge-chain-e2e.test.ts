/**
 * 单 49 端到端：真跑 ab 子进程（隔离 AB_HOME / HOME，模型和 embedding 是本机假服务）：
 * ab relate --backfill（假模型的理由复述展示的候选）→ ab themes --backfill → ab knowledge --build →
 * 伪终端里连续 ab purge 两个会话 → ab get / search / 事件表 / 运行报告都查不到两个会话的原句 →
 * 恢复清除前的备份、重放清除后再查一次。运行：node --test src/purge-chain-e2e.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store } from "./store.ts";
import { backup, restore } from "./admin.ts";
import type { RememberBody } from "./l2.ts";
import { FIX, matterVector, modelReply, parseBlock } from "./theme-fixtures.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "ab-purge-chain-")));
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

const server = createServer(async (req: IncomingMessage, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  res.setHeader("content-type", "application/json");
  if (req.url === "/v1/embeddings") res.end(JSON.stringify({ data: body.input.map((t: string, index: number) => ({ index, embedding: matterVector(t) })) }));
  else if (req.url === "/v1/chat/completions") {
    const { isTheme, results } = modelReply(body.messages);
    // 真实模型的理由会复述展示给它的候选：假模型也这样写，清除才有东西可查
    const qs = (body.messages[1].content as string).split("## ").slice(1);
    const echoed = (results as { reason?: string; relations?: { reason: string }[] }[]).map((r, i) => {
      const seen = parseBlock(qs[i]).neighbors.map((n) => n.line).join(" / ");
      if (isTheme) return { ...r, reason: `${r.reason}：${seen}` };
      return { ...r, relations: r.relations!.map((x) => ({ ...x, reason: `${x.reason}：${seen}` })) };
    });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify({ results: echoed }) } }], usage: { total_tokens: 7 } }));
  } else res.writeHead(404).end("{}");
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const port = (server.address() as AddressInfo).port;
writeFileSync(join(abHome, "embedding.json"), JSON.stringify({ baseUrl: `http://127.0.0.1:${port}/v1`, model: "fake-embed" }));
writeFileSync(join(abHome, "extract.json"), JSON.stringify({ model: "fake-llm" }));
after(() => server.close());

const CLI = join(import.meta.dirname, "cli.ts");
const ENVIRON = { ...process.env, AB_HOME: abHome, AB_REGISTRY: repos, HOME: fakeHome, PATH: `${bin}:${process.env.PATH}` };
function ab(args: string[]): Promise<{ out: string; err: string; code: number }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: repo, env: ENVIRON });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ out, err, code: code ?? -1 }));
    child.stdin.end("");
  });
}

/** 伪终端里跑 ab purge：看到确认提示再写入会话 id（stdin 必须是终端，purge 才肯执行）。 */
function purgeInTty(session: string): string {
  const driver = [
    "import os, pty, select, sys",
    "pid, fd = pty.fork()",
    "if pid == 0: os.execvp(sys.argv[1], sys.argv[1:])",
    "out, sent = b'', False",
    "while True:",
    "    r, _, _ = select.select([fd], [], [], 30)",
    "    if not r: break",
    "    try: d = os.read(fd, 4096)",
    "    except OSError: break",
    "    if not d: break",
    "    out += d",
    `    if not sent and '取消：'.encode() in out: os.write(fd, b'${session}\\n'); sent = True`,
    "os.waitpid(pid, 0)",
    "sys.stdout.write(out.decode('utf8', 'replace'))",
  ].join("\n");
  return spawnSync("python3", ["-c", driver, process.execPath, CLI, "purge", "--session", `claude:${session}`], { env: ENVIRON, encoding: "utf8" }).stdout;
}

const peek = <T>(f: (s: Store) => T): T => {
  const s = new Store(join(abHome, "store.db"), join(abHome, "index.db"));
  try { return f(s); } finally { s.close(); }
};
/** 事件表（含各种事件的正文）里这个字节串出现在几条事件里。 */
const eventHits = (needle: string): number => peek((s) => Number((s.workDb.prepare("SELECT count(*) AS n FROM events WHERE body LIKE ?").get(`%${needle}%`) as { n: number }).n));
const runHits = (needle: string): number => readdirSync(join(abHome, "runs")).filter((f) => readFileSync(join(abHome, "runs", f), "utf8").includes(needle)).length;

// 两个被清会话的条目里各自独有的一句，和它们出现在别的条目理由里的样子
const NEEDLES = ["企微联系人表", "crm_user_account_relation"];

test("端到端：回填带复述候选的理由，知识构建后连续清除两个会话，ab get / search / 事件 / 报告都没有残留；恢复备份后重放仍然干净", async () => {
  const seed = new Store(join(abHome, "store.db"), join(abHome, "index.db"));
  const pid = seed.ensureProject("alpha");
  const ids = new Map<string, string>();
  for (const tag of ["e6", "0e", "8c", "27", "12"]) {
    const f = FIX[tag];
    const source: RememberBody["source"] = { host: "claude", session_id: `s-${tag}`, transcript: null, anchor: null, summary: "清除连锁" };
    ids.set(tag, seed.remember(pid, `s-${tag}`, false, { kind: f.kind, text: f.text, trigger: f.trigger, body: f.body, confirmed: false, origin: "extract", basis: "agent_inference", evidence: [], source }));
  }
  seed.close();

  assert.equal((await ab(["relate", "--backfill"])).code, 0);
  assert.equal((await ab(["themes", "--backfill"])).code, 0);
  assert.equal((await ab(["knowledge", "--build"])).code, 0);
  const shown = peek((s) => (s.workDb.prepare("SELECT body FROM events WHERE kind='relate'").all() as { body: string }[]).filter((r) => (JSON.parse(r.body).shown ?? []).length > 0).length);
  assert.ok(shown > 0, "真实 CLI 回填写下的 relate 事件带展示候选");
  for (const needle of NEEDLES) assert.ok(eventHits(needle) + runHits(needle) > 0, `清除前 ${needle} 在库里`);
  const themeIds = peek((s) => [...s.project().themes.keys()]);
  assert.ok(themeIds.length > 0);

  const before = peek((s) => backup(s, abHome, new Date("2026-12-03T01:00:00Z")).path);

  const first = purgeInTty("s-e6");
  assert.match(first, /L1 正文: 成功/, first);
  const second = purgeInTty("s-0e");
  assert.match(second, /L1 正文: 成功/, second);
  const residue = async (label: string) => {
    for (const needle of NEEDLES) {
      assert.equal(eventHits(needle), 0, `${label}：事件表里没有 ${needle}`);
      assert.equal(runHits(needle), 0, `${label}：运行报告里没有 ${needle}`);
      for (const t of themeIds) {
        const got = await ab(["get", t]);
        assert.ok(!got.out.includes(needle) && !got.err.includes(needle), `${label}：ab get ${t} 里没有 ${needle}\n${got.out}`);
      }
      const found = await ab(["search", needle]);
      assert.ok(!found.out.includes(needle), `${label}：ab search 里没有 ${needle}\n${found.out}`);
    }
  };
  await residue("连续清除两个会话后");

  peek((s) => {
    restore(s, abHome, before, new Date("2026-12-03T02:00:00Z"));
    return 0;
  });
  await residue("恢复清除前的备份、重放清除声明后");
  assert.ok(ids.size === 5);
});
