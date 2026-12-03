/**
 * 单 44 复审采纳（B3 同一提交）：回填复核遇整体故障停发并保留待判、反向裁决解开两端未判定、
 * 413 只让当前批失败、批数不出负数、无待判也记耗时。假模型与可控时钟，不调真实模型。运行：node --test src/fix-review44b.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store, type Embedder } from "./store.ts";
import { WorkFailure, type Chat, type ChatMessage } from "./llm.ts";
import type { RememberBody } from "./l2.ts";
import { runRelateBackfill } from "./relate-backfill.ts";
import { runSceneBackfill, SCENE_BATCH } from "./scene-backfill.ts";
import { runThemeBackfill } from "./theme-backfill.ts";
import { ensureRelateWatermark, RELATE_BATCH, type WorkDeps } from "./work.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-fix44b-")));
process.env.HOME = base;
process.env.AB_REGISTRY = join(base, "repos");
mkdirSync(process.env.AB_REGISTRY);
let n = 0;
const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "单 44 复审" };
const embed: Embedder = Object.assign(async (texts: string[]) => texts.map((t) => {
  const v = new Float32Array(97);
  for (const ch of t) v[ch.codePointAt(0)! % 97] += 1;
  return v;
}), { model: "fake-embed" });

function http(status: number): WorkFailure {
  const e = new WorkFailure("http_error", `模型接口 HTTP ${status}`);
  e.status = status;
  return e;
}

function env(kind: "rule" | "note" = "rule") {
  const dir = join(base, `e${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  ensureRelateWatermark(store);
  const clock = { t: Date.parse("2026-12-03T00:00:00Z"), step: 0 };
  const put = (label: string): string =>
    store.remember(pid, null, false, { kind, text: `hook 命令写 node 绝对路径，路径要写全 [${label}]`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
  const deps = (chat: Chat): WorkDeps => ({
    store, now: () => new Date((clock.t += clock.step)), chat: { chat, model: "fake-llm" }, embedder: embed,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name),
  });
  const count = (kind: string): number => Number((store.workDb.prepare("SELECT count(*) AS n FROM events WHERE kind=?").get(kind) as { n: number }).n);
  return { store, dir, pid, clock, put, deps, count };
}

test("A：回填复核遇到 403 这类整体故障停发，不写 unsure 和 judged，主语仍待判，报告 errors>0", async () => {
  const e = env();
  for (let i = 0; i < RELATE_BATCH; i++) e.put(`A${i}`);
  let rechecks = 0;
  const chat = (async (msgs: ChatMessage[]) => {
    if (msgs[0].content!.includes("复核")) {
      rechecks++;
      throw http(403);
    }
    const count = msgs[1].content!.split("## ").length - 1;
    const results = Array.from({ length: count }, (_, i) => ({ id: `q${i + 1}`, relations: [{ relation: "duplicate", target: "m1", reason: "假理由" }] }));
    return { message: { role: "assistant", content: JSON.stringify({ results }) } as ChatMessage, tokens: 11 };
  }) as Chat;

  const r = await runRelateBackfill(e.deps(chat), { dryRun: false, home: e.dir, concurrency: 1 });

  assert.equal(rechecks, 1, "第一次复核就 403：不再发后面的复核");
  assert.equal(e.count("relate"), 0, "没有写任何 relate（尤其不是 unsure）");
  assert.ok(r.errors > 0, r.problems.join("|"));
  assert.equal(r.judged, 0);
  const again = await runRelateBackfill(e.deps(chat), { dryRun: true, home: e.dir });
  assert.ok(r.pending > 0 && again.pending === r.pending, `主语仍然待判：运行前 ${r.pending}，运行后 ${again.pending}`);
  e.store.close();
});

test("A：后台普通单对复核 503 仍降 unsure（不传停发对象的语义保留）", async () => {
  const { recheckCostly, emptyRecheckStats } = await import("./work.ts");
  const e = env();
  const a = e.put("后台甲");
  const b = e.put("后台乙");
  const props = e.store.project().props;
  const chat = { model: "fake", chat: (async () => { throw http(503); }) as Chat };
  const stats = emptyRecheckStats();
  const holder = (await import("./intake.ts")).acquireLease(e.store.workDb, new Date(e.clock.t))!;
  const settled = await recheckCostly(e.deps(chat.chat), chat, holder, [{ prop: props.get(a)!, neighbors: [props.get(b)!] }], [[{ outcome: "duplicate", target: props.get(b)!, reason: "x" }]], stats, () => {});
  assert.equal(settled[0]![0].outcome, "unsure");
  assert.equal(stats.failed, 1);
  e.store.close();
});

test("B：从另一端裁决后，条目不再显示关系未判定", () => {
  const e = env();
  const mk = (label: string, unreconciled: boolean): string =>
    e.store.remember(e.pid, null, false, { kind: "note", text: `条目 ${label}`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source, ...(unreconciled ? { unreconciled: true } : {}) });
  const a = mk("A", true);
  const bb = mk("B", true);
  const c = mk("C", false);
  const rel = (from: string, to: string, outcome: string, model: string) =>
    e.store.commit([{ kind: "relate", project_id: e.pid, session_id: null, target_id: from, body: { outcome: outcome as "unsure", target: to, reason: "r", model } }], () => {});
  rel(a, bb, "unsure", "m");
  rel(a, c, "refines", "m");
  assert.equal(e.store.project().props.get(a)!.unreconciled, true, "A 对 B 还没定下来");
  rel(bb, a, "unrelated", "user"); // ab relate B A --coexist
  rel(a, c, "refines", "user"); // ab relate A C --refines
  assert.equal(e.store.project().props.get(a)!.unreconciled, false, "A 对 B 已被用户从另一端裁决，A 不再未判定");
  e.store.close();
});

test("C：413 只让当前批失败，第二批照常处理", async () => {
  const e = env();
  for (let i = 0; i < SCENE_BATCH * 2; i++) e.put(`S${i}`);
  let calls = 0;
  const chat = (async (msgs: ChatMessage[]) => {
    if (calls++ === 0) throw http(413);
    const count = [...msgs[1].content!.matchAll(/\[S\d+\]/g)].length;
    return { message: { role: "assistant", content: JSON.stringify({ results: Array.from({ length: count }, (_, i) => ({ id: `q${i + 1}`, scenes: ["code"] })) }) } as ChatMessage, tokens: 5 };
  }) as Chat;

  const r = await runSceneBackfill(e.deps(chat), { dryRun: false, home: e.dir, concurrency: 1 });

  assert.equal(calls, 2, "413 之后第二批照常发出");
  assert.equal(e.count("tag"), SCENE_BATCH, "第二批写下");
  assert.equal(r.judged, SCENE_BATCH);
  e.store.close();
});

test("D：只选 3 条、并发 4、首批 403，剩余批数不出现负数", async () => {
  const e = env();
  for (let i = 0; i < 3; i++) e.put(`D${i}`);
  const chat = (async () => { throw http(403); }) as Chat;
  const r = await runSceneBackfill(e.deps(chat), { dryRun: false, home: e.dir, concurrency: 4 });
  assert.ok(r.problems.some((p) => p.includes("没发的 0 批")), r.problems.join("|"));
  assert.ok(!r.problems.some((p) => p.includes("-")  && /没发的 -\d/.test(p)));
  e.store.close();
});

test("D：无待判提前返回也记耗时（关系、场景、主题回填）", async () => {
  const e = env();
  e.clock.step = 7;
  const chat = (async () => { throw new Error("不该被调用"); }) as Chat;
  const rel = await runRelateBackfill(e.deps(chat), { dryRun: false, home: e.dir });
  const scn = await runSceneBackfill(e.deps(chat), { dryRun: false, home: e.dir });
  const thm = await runThemeBackfill(e.deps(chat), { dryRun: false, home: e.dir });
  for (const r of [rel, scn, thm]) {
    assert.equal(r.run, null, "没有运行文件的语义保留");
    assert.ok(r.wallMs > 0, `耗时 ${r.wallMs}`);
  }
  e.store.close();
});
