/**
 * 修 A3/修复 17 审查重要 1–3 与次要 2（任务卡 20）。运行：node --test src/fix-a3-review.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store, type Embedder } from "./store.ts";
import type { Chat, ChatMessage } from "./llm.ts";
import type { RememberBody } from "./l2.ts";
import { listRuns, revertRun } from "./runs.ts";
import { runSceneBackfill } from "./scene-backfill.ts";
import type { WorkDeps } from "./work.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-fixa3-")));
process.env.HOME = base;
process.env.AB_REGISTRY = join(base, "repos");
mkdirSync(process.env.AB_REGISTRY);
let n = 0;
const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "修 A3" };
const CURATE_RUN = "curate-2026-12-02T01-02-03-123Z-4242";
const TOPIC_RUN = "topic-2026-12-02T01-02-03-123Z-a1b2c3";

function env() {
  const dir = join(base, `e${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  const put = (label: string, o: { confirmed?: boolean; kind?: "rule" | "note" } = {}): string =>
    store.remember(pid, null, false, o.confirmed
      ? { kind: o.kind ?? "rule", text: `条目 [${label}] 写绝对路径`, confirmed: true, source }
      : { kind: o.kind ?? "rule", text: `条目 [${label}] 写绝对路径`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
  const relate = (from: string, to: string, outcome: string) =>
    store.commit([{ kind: "relate", project_id: pid, session_id: null, target_id: from, body: { outcome, target: to, reason: "假模型", model: "fixture", input: "i" } }], () => {});
  const rawRevert = (run: string) => store.commit([{ kind: "revert", project_id: null, session_id: null, target_id: null, body: { run, reason: "测试" } }], () => {});
  const reverts = () => Number((store.workDb.prepare("SELECT COUNT(*) AS n FROM events WHERE kind='revert'").get() as { n: number }).n);
  return { store, pid, dir, put, relate, rawRevert, reverts };
}

test("重要 1：curate / 话题撤销用的顶层 run 不是批量运行：revert 报错不写事件，--list 不列，fold 不跳过", () => {
  const e = env();
  const old = e.put("旧");
  const topic = e.put("话题");
  e.store.lifecycle("archive", old, null, { reason: "curate", run: CURATE_RUN, into: "x", note: "改写" });
  e.store.lifecycle("archive", topic, null, { reason: "topic_undo", run: TOPIC_RUN, note: "undo" });
  assert.deepEqual(listRuns(e.store), [], "旧格式 run 不在列表里");
  for (const run of [CURATE_RUN, TOPIC_RUN]) {
    assert.throws(() => revertRun(e.store, run, "测试"), /不是批量运行/);
  }
  assert.throws(() => revertRun(e.store, CURATE_RUN, "测试"), /ab curate --undo/);
  assert.throws(() => revertRun(e.store, TOPIC_RUN, "测试"), /ab work --undo/);
  assert.equal(e.reverts(), 0);
  // 就算有人绕过命令直接写了 revert 事件，fold 也不认这种 id
  e.rawRevert(CURATE_RUN);
  e.rawRevert(TOPIC_RUN);
  const P = e.store.project();
  assert.deepEqual([P.props.get(old)!.state, P.props.get(topic)!.state], ["archived", "archived"]);
  assert.equal(P.reverted, 0);
  e.store.close();
});

test("重要 1：新格式运行（relate、scenes）照常列出、可撤销、fold 跳过", async () => {
  const e = env();
  const a = e.put("甲");
  const b = e.put("乙");
  e.relate(a, b, "conflicts"); // 无 run，不受影响
  e.store.commit([{ kind: "relate", project_id: e.pid, session_id: null, target_id: b, body: { outcome: "conflicts", target: a, reason: "x", model: "fixture", input: "i", run: "relate-20261202120000-ab12" } }], () => {});
  const chat = (async (msgs: ChatMessage[]) => {
    const qs = msgs[1].content!.split("## ").slice(1);
    return { message: { role: "assistant", content: JSON.stringify({ results: qs.map((_, i) => ({ id: `q${i + 1}`, scenes: ["code"] })) }) } as ChatMessage, tokens: 1 };
  }) as Chat;
  const deps: WorkDeps = { store: e.store, now: () => new Date(), chat: { chat, model: "fake" }, embedder: null as unknown as Embedder, registry: [], registryDir: e.dir, resolveProject: () => null, projectId: (name) => e.store.ensureProject(name) };
  const r = await runSceneBackfill(deps, { dryRun: false, home: e.dir });
  assert.equal(r.tagged, 2);
  assert.deepEqual(listRuns(e.store).map((x) => x.run).sort(), [r.run, "relate-20261202120000-ab12"].sort());
  revertRun(e.store, r.run!, "测试");
  assert.deepEqual([...e.store.project().props.values()].map((p) => p.scenes), [[], []]);
  e.store.close();
});

test("重要 2：先代码核验转正、后被判替代未确认旧草稿且与已确认条目重复：撤回转正后旧草稿仍标 superseded_draft", () => {
  const e = env();
  const draft = e.put("旧草稿", { kind: "note" });
  const confirmed = e.put("已确认", { confirmed: true, kind: "note" });
  const s = e.put("新条", { kind: "note" });
  e.store.commit([{ kind: "verify", project_id: e.pid, session_id: null, target_id: s, body: { outcome: "verified", head: "h", refs: [], model: "fixture" } }], () => {});
  assert.equal(e.store.project().props.get(s)!.confirmed_by, "code");
  e.relate(s, draft, "supersedes");
  e.relate(s, confirmed, "duplicate");
  const P = e.store.project();
  assert.deepEqual([P.props.get(s)!.confirmed, P.props.get(s)!.disputed_by_duplicate], [false, true], "有争议的代码确认被撤回");
  assert.equal(P.props.get(s)!.code_evidence !== null, true, "核验事实仍在");
  assert.equal(P.props.get(draft)!.superseded_draft, s, "旧草稿被新条退场");
  assert.deepEqual(e.store.project().props.get(draft)!.superseded_draft, P.props.get(draft)!.superseded_draft, "投影确定");
  e.store.close();
});

/** 假 security + 本地服务：chat 回 500，embeddings 回固定向量；真实 CLI 跑回填，看退出码。 */
async function cliWithBrokenModel(args: string[]): Promise<{ status: number | null; stdout: string; stderr: string }> {
  const e = env();
  e.put("甲");
  e.put("乙");
  e.store.close();
  const abHome = e.dir;
  const bin = join(e.dir, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "security"), "#!/bin/sh\nprintf fixture-key\n");
  chmodSync(join(bin, "security"), 0o755);
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url!.endsWith("/embeddings")) {
        const input = JSON.parse(body).input as string[];
        res.end(JSON.stringify({ data: input.map((_, i) => ({ index: i, embedding: [1, 0.5, i + 1] })) }));
      } else {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: { message: "坏了" } }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  writeFileSync(join(abHome, "extract.json"), JSON.stringify({ baseUrl: `http://127.0.0.1:${port}/v1`, model: "fixture" }));
  writeFileSync(join(abHome, "embedding.json"), JSON.stringify({ baseUrl: `http://127.0.0.1:${port}/v1`, model: "fixture-embed" }));
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], {
        cwd: abHome,
        env: { ...process.env, HOME: base, AB_HOME: abHome, AGENTBRAIN_HOME: abHome, AB_REGISTRY: process.env.AB_REGISTRY, PATH: `${bin}:${process.env.PATH}`, NODE_OPTIONS: "" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "", stderr = "";
      child.stdout.on("data", (b) => (stdout += b));
      child.stderr.on("data", (b) => (stderr += b));
      child.on("error", reject);
      child.on("close", (status) => resolve({ status, stdout, stderr }));
    });
  } finally {
    server.close();
  }
}

test("次要 2：场景回填有模型失败时退出码为 1，并打印问题", async () => {
  const r = await cliWithBrokenModel(["scenes", "--backfill"]);
  assert.match(r.stdout, /出错 1/, r.stdout + r.stderr);
  assert.equal(r.status, 1);
});

test("次要 2：关系回填有模型失败时退出码为 1，并打印问题", async () => {
  const r = await cliWithBrokenModel(["relate", "--backfill"]);
  assert.match(r.stdout, /出错 1/, r.stdout + r.stderr);
  assert.equal(r.status, 1);
});
