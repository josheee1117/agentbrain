/**
 * 批量命令并发（pm 单 39）：ab scenes / relate --backfill 同时多批在途，提交仍按批次顺序、在租约内逐批写；ab curate 同样按 --concurrency 并发。
 * 假模型由测试手动放行（不真的 sleep、不调真实模型）。主题回填的并发测试在 themes.test.ts。
 * 运行：node --test src/backfill-concurrency.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

import { Store, type Embedder } from "./store.ts";
import type { Chat, ChatMessage } from "./llm.ts";
import type { RememberBody, Scene } from "./l2.ts";
import { connectPanel } from "./curate.ts";
import { runPanel } from "./curate.ts";
import { validateReviewConfig, type CandidateInput } from "./review.ts";
import { runRelateBackfill } from "./relate-backfill.ts";
import { runSceneBackfill, SCENE_BATCH } from "./scene-backfill.ts";
import { ensureRelateWatermark, RELATE_BATCH, type WorkDeps } from "./work.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-conc-")));
process.env.HOME = base;
process.env.AB_REGISTRY = join(base, "repos");
mkdirSync(process.env.AB_REGISTRY);
let n = 0;

const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "单 39 并发" };
const tick = () => new Promise<void>((r) => setImmediate(r));

/** 让出事件循环直到条件成立；不成立就报错（代码没并发时请求发不出来，测试要红在断言上而不是挂住）。 */
async function until(cond: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 300 && !cond(); i++) await tick();
  assert.ok(cond(), what);
}

interface Gate { labels: string[]; release: () => void }

/** 手动放行的假模型：每次调用先停在门口，记下这一批的标签；test 按需 release。peak 是同时在途的最大请求数。 */
function gatedChat(answer: (labels: string[], msgs: ChatMessage[]) => unknown, fail?: (labels: string[]) => boolean) {
  const gates: Gate[] = [];
  let inflight = 0;
  const state = { peak: 0, calls: 0 };
  const f = (async (msgs: ChatMessage[]) => {
    const labels = [...msgs[1].content!.matchAll(/\[(L\d+)\]/g)].map((m) => m[1]);
    state.calls++;
    inflight++;
    state.peak = Math.max(state.peak, inflight);
    await new Promise<void>((release) => gates.push({ labels, release }));
    inflight--;
    if (fail?.(labels)) throw new Error("网络断了");
    return { message: { role: "assistant", content: JSON.stringify(answer(labels, msgs)) } as ChatMessage, tokens: 7 };
  }) as Chat;
  /** 按批的第一个标签放行。 */
  const release = (first: string) => gates.find((g) => g.labels[0] === first)!.release();
  return { chat: f, gates, state, release };
}

// ---------- 场景回填 ----------

function sceneEnv() {
  const dir = join(base, `s${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const alpha = store.ensureProject("alpha");
  const clock = { t: Date.parse("2026-12-02T00:00:00Z") };
  const ids = new Map<string, string>(); // 条目 id → 标签
  const put = (label: string): string => {
    const id = store.remember(alpha, null, false, { kind: "rule", text: `条目 [${label}] 写绝对路径`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
    ids.set(id, label);
    return id;
  };
  const deps = (chat: Chat): WorkDeps => ({
    store, now: () => new Date(clock.t), chat: { chat, model: "fake-llm" }, embedder: null,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name),
  });
  /** 写下的 tag 事件，按提交顺序：[标签, 场景]。 */
  const written = (): [string, Scene[]][] =>
    (store.workDb.prepare("SELECT target_id, body FROM events WHERE kind='tag' ORDER BY seq").all() as { target_id: string; body: string }[]).map((r) => [ids.get(r.target_id)!, JSON.parse(r.body).scenes]);
  return { store, dir, clock, put, deps, written };
}

const labelsOf = (count: number) => Array.from({ length: count }, (_, i) => `L${String(i + 1).padStart(2, "0")}`);
/** 按标签末位决定场景，不同条目答案不同。 */
const sceneAnswer = (labels: string[]) => ({ results: labels.map((l, i) => ({ id: `q${i + 1}`, scenes: Number(l.slice(1)) % 3 === 0 ? [] : Number(l.slice(1)) % 2 ? ["code"] : ["test", "review"] })) });

test("场景回填：并发 4 与并发 1 写下的事件集合与顺序完全相同，且请求确实同时在途", async () => {
  const labels = labelsOf(SCENE_BATCH * 5);
  const results: { written: [string, Scene[]][]; peak: number }[] = [];
  for (const concurrency of [1, 4]) {
    const e = sceneEnv();
    labels.forEach((l) => e.put(l));
    let inflight = 0;
    const state = { peak: 0 };
    // 后发的批先回：第 k 批多让出 (5-k) 次事件循环，逼出乱序返回
    const chat = (async (msgs: ChatMessage[]) => {
      const labs = [...msgs[1].content!.matchAll(/\[(L\d+)\]/g)].map((m) => m[1]);
      const batch = Math.floor((Number(labs[0].slice(1)) - 1) / SCENE_BATCH);
      inflight++;
      state.peak = Math.max(state.peak, inflight);
      for (let i = 0; i < 5 - batch; i++) await tick();
      inflight--;
      return { message: { role: "assistant", content: JSON.stringify(sceneAnswer(labs)) } as ChatMessage, tokens: 7 };
    }) as Chat;
    const r = await runSceneBackfill(e.deps(chat), { dryRun: false, home: e.dir, concurrency });
    assert.deepEqual([r.errors, r.judged, r.calls, r.tokens], [0, labels.length, 5, 35]);
    assert.equal(r.concurrency, concurrency);
    results.push({ written: e.written(), peak: state.peak });
    e.store.close();
  }
  assert.equal(results[0].peak, 1);
  assert.ok(results[1].peak >= 4, `并发 4 时同时在途的请求数是 ${results[1].peak}`);
  assert.deepEqual(results[1].written, results[0].written);
  assert.deepEqual(results[0].written.map(([l]) => l), labels, "按批次和批内原顺序写");
});

test("场景回填：不给 --concurrency 默认并发 4", async () => {
  const e = sceneEnv();
  labelsOf(SCENE_BATCH * 5).forEach((l) => e.put(l));
  const g = gatedChat(sceneAnswer);
  const running = runSceneBackfill(e.deps(g.chat), { dryRun: false, home: e.dir });
  await until(() => g.gates.length === 4, "默认同时发 4 批");
  await tick();
  assert.equal(g.gates.length, 4, "第 5 批要等有空位");
  g.gates.forEach((x) => x.release());
  await until(() => g.gates.length === 5, "有空位后发第 5 批");
  g.gates[4].release();
  const r = await running;
  assert.deepEqual([r.concurrency, r.errors, r.judged], [4, 0, SCENE_BATCH * 5]);
  e.store.close();
});

test("场景回填：第 3 批先返回、第 1 批后返回，仍按 1、2、3 提交；前一批没提交后一批先等着", async () => {
  const e = sceneEnv();
  labelsOf(SCENE_BATCH * 3).forEach((l) => e.put(l));
  const g = gatedChat(sceneAnswer);
  const running = runSceneBackfill(e.deps(g.chat), { dryRun: false, home: e.dir, concurrency: 3 });
  await until(() => g.gates.length === 3, "三批请求同时发出");

  g.release("L21");
  await tick();
  await tick();
  assert.equal(e.written().length, 0, "第 3 批回来了但前面两批没提交，不能先写");
  g.release("L01");
  await until(() => e.written().length === SCENE_BATCH, "第 1 批提交");
  assert.equal(e.written().length, SCENE_BATCH, "第 2 批没回来，第 3 批仍然等着");
  g.release("L11");
  const r = await running;

  assert.deepEqual(e.written().map(([l]) => l), labelsOf(SCENE_BATCH * 3));
  assert.deepEqual([r.errors, r.judged, r.calls], [0, SCENE_BATCH * 3, 3]);
  e.store.close();
});

test("场景回填：请求在途时租约被接管，不写任何一批、不再发新请求、报告记接管", async () => {
  const e = sceneEnv();
  labelsOf(SCENE_BATCH * 4).forEach((l) => e.put(l));
  const g = gatedChat(sceneAnswer);
  const running = runSceneBackfill(e.deps(g.chat), { dryRun: false, home: e.dir, concurrency: 2 });
  await until(() => g.gates.length === 2, "两批请求同时发出");
  // 别的进程接管租约（原持有者的行被改写）
  e.store.workDb.prepare("UPDATE work_lease SET holder='other-process' WHERE name='work'").run();
  g.gates.forEach((x) => x.release());
  const r = await running;

  assert.equal(e.written().length, 0, "失租后一批都不写");
  assert.equal(g.state.calls, 2, "失租后不再发新请求");
  assert.ok(r.errors > 0 && r.problems.some((p) => p.includes("接管")), r.problems.join("|"));
  assert.equal(r.judged, 0);
  e.store.close();
});

test("场景回填：某批模型出错只记 errors，其他批照常写；报告记并发数和墙钟耗时", async () => {
  const e = sceneEnv();
  const labels = labelsOf(SCENE_BATCH * 3);
  labels.forEach((l) => e.put(l));
  const start = e.clock.t;
  const g = gatedChat(sceneAnswer, (labs) => labs[0] === "L11");
  const running = runSceneBackfill(e.deps(g.chat), { dryRun: false, home: e.dir, concurrency: 3 });
  await until(() => g.gates.length === 3, "三批请求同时发出");
  e.clock.t += 42_000;
  g.gates.forEach((x) => x.release());
  const r = await running;

  assert.deepEqual([r.errors, r.judged], [1, SCENE_BATCH * 2]);
  assert.match(r.problems[0], /网络断了/);
  assert.deepEqual(e.written().map(([l]) => l), [...labels.slice(0, SCENE_BATCH), ...labels.slice(SCENE_BATCH * 2)], "第 1、3 批写了，第 2 批留到下次");
  assert.deepEqual([r.concurrency, r.wallMs], [3, e.clock.t - start]);
  const saved = JSON.parse(readFileSync(r.file!, "utf8"));
  assert.deepEqual([saved.concurrency, saved.wallMs], [3, 42_000]);
  e.store.close();
});

test("CLI：--concurrency 必须是 1 到 8 的整数", () => {
  const dir = join(base, `cli${n++}`);
  mkdirSync(dir);
  const ab = (...args: string[]) => spawnSync("node", [join(import.meta.dirname, "cli.ts"), ...args], { encoding: "utf8", env: { ...process.env, AB_HOME: dir } });
  for (const bad of ["0", "9", "x", "2.5"]) {
    const r = ab("scenes", "--backfill", "--dry-run", "--concurrency", bad);
    assert.notEqual(r.status, 0, bad);
    assert.match(r.stderr, /--concurrency/, bad);
  }
  assert.equal(ab("scenes", "--backfill", "--dry-run", "--concurrency", "8", "--json").status, 0);
  assert.match(ab("--help").stdout, /ab scenes --backfill .*--concurrency/);
});

// ---------- 关系回填 ----------

const fakeEmbed: Embedder = Object.assign(async (texts: string[]) => texts.map((t) => {
  const v = new Float32Array(97);
  for (const ch of t) v[ch.codePointAt(0)! % 97] += 1;
  return v;
}), { model: "fake-embed" });

function relateEnv() {
  const dir = join(base, `r${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  ensureRelateWatermark(store);
  const clock = { t: Date.parse("2026-12-02T00:00:00Z") };
  const labels = new Map<string, string>();
  const put = (label: string): string => {
    const id = store.remember(pid, null, false, { kind: "rule", text: `hook 命令写 node 绝对路径，不依赖 PATH，路径要写全 ${label}`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
    labels.set(id, label);
    return id;
  };
  const deps = (chat: Chat): WorkDeps => ({
    store, now: () => new Date(clock.t), chat: { chat, model: "fake-llm" }, embedder: fakeEmbed,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name),
  });
  /** 写下的 relate 事件，按提交顺序：[主语标签, 结论]。 */
  const written = (): [string, string][] =>
    (store.workDb.prepare("SELECT target_id, body FROM events WHERE kind='relate' ORDER BY seq").all() as { target_id: string; body: string }[]).map((r) => [labels.get(r.target_id)!, JSON.parse(r.body).outcome]);
  return { store, dir, clock, put, deps, written };
}

/** 假模型：批量题按题号奇偶给 refines / unrelated；复核提示词（系统提示含"复核"）一律维持 duplicate。 */
function relateChat(onCall: (isRecheck: boolean) => Promise<void> | void) {
  const stats = { batch: 0, recheck: 0 };
  const f = (async (msgs: ChatMessage[]) => {
    const isRecheck = msgs[0].content!.includes("复核");
    isRecheck ? stats.recheck++ : stats.batch++;
    await onCall(isRecheck);
    const count = msgs[1].content!.split("## ").length - 1;
    const results = Array.from({ length: count }, (_, i) => ({
      id: `q${i + 1}`,
      relations: [{ relation: isRecheck ? "duplicate" : i % 3 === 0 ? "duplicate" : i % 2 ? "refines" : "unrelated", target: "m1", reason: "假理由" }],
    }));
    return { message: { role: "assistant", content: JSON.stringify(isRecheck ? results[0] : { results }) } as ChatMessage, tokens: isRecheck ? 5 : 11 };
  }) as Chat;
  return { chat: f, stats };
}

test("关系回填：并发 4 与并发 1 写下的 relate 事件集合与顺序相同；调用数和 token 对得上（含复核）", async () => {
  const labels = labelsOf(RELATE_BATCH * 4);
  const out: { written: [string, string][]; peak: number }[] = [];
  for (const concurrency of [1, 4]) {
    const e = relateEnv();
    labels.forEach((l) => e.put(l));
    let inflight = 0;
    let peak = 0;
    const c = relateChat(async () => {
      inflight++;
      peak = Math.max(peak, inflight);
      for (let i = 0; i < 4; i++) await tick();
      inflight--;
    });
    const r = await runRelateBackfill(e.deps(c.chat), { dryRun: false, home: e.dir, concurrency });
    assert.equal(r.errors, 0, r.problems.join("|"));
    assert.equal(r.calls, c.stats.batch + c.stats.recheck, "calls 含复核，并发时不重复计也不漏计");
    assert.equal(r.recheck.asked, c.stats.recheck);
    assert.equal(r.tokens, c.stats.batch * 11 + c.stats.recheck * 5);
    assert.ok(c.stats.recheck > 0, "夹具要覆盖复核");
    out.push({ written: e.written(), peak });
    e.store.close();
  }
  assert.equal(out[0].peak, 1);
  assert.ok(out[1].peak >= 4, `并发 4 时同时在途的请求数是 ${out[1].peak}`);
  assert.deepEqual(out[1].written, out[0].written);
});

test("关系回填：请求在途时租约被接管，不写任何 relate 事件", async () => {
  const e = relateEnv();
  labelsOf(RELATE_BATCH * 3).forEach((l) => e.put(l));
  const hold: (() => void)[] = [];
  const c = relateChat(() => new Promise<void>((r) => hold.push(r)));
  const running = runRelateBackfill(e.deps(c.chat), { dryRun: false, home: e.dir, concurrency: 3 });
  await until(() => hold.length === 3, "三批请求同时发出");
  e.store.workDb.prepare("UPDATE work_lease SET holder='other-process' WHERE name='work'").run();
  hold.forEach((r) => r());
  const r = await running;

  assert.equal(e.written().length, 0);
  assert.ok(r.errors > 0 && r.problems.some((p) => p.includes("接管")), r.problems.join("|"));
  e.store.close();
});

// ---------- ab curate ----------

const cand = (id: string): CandidateInput => ({ id, kind: "rule", scope: "global", project: null, text: `正文${id}`, context: null, worker: false, neighbors: [] });

test("runPanel：同时多批在途，结果仍按输入顺序", async () => {
  let inflight = 0;
  let peak = 0;
  const j: Chat = async (msgs) => {
    inflight++;
    peak = Math.max(peak, inflight);
    for (let i = 0; i < 3; i++) await tick();
    inflight--;
    const ids = [...msgs[1].content!.matchAll(/c\d+/g)].map((m) => m[0]);
    return { message: { role: "assistant", content: JSON.stringify({ verdicts: [...new Set(ids)].map((id) => ({ id, verdict: "discard", class: "none", reason: "一次性" })) }) }, tokens: 3 };
  };
  const inputs = Array.from({ length: 8 }, (_, i) => cand(`n${i}`));
  const results = await runPanel(inputs, [{ name: "a", chat: j }], { name: "a", chat: j }, 2, [], 4);
  assert.deepEqual(results.map((r) => r.id), inputs.map((c) => c.id));
  assert.ok(peak >= 4, `同时在途 ${peak}`);
});

test("connectPanel：每个成员同时在途的请求数跟着 --concurrency 走", async () => {
  let inflight = 0;
  let peak = 0;
  const server = createServer((_req, res) => {
    inflight++;
    peak = Math.max(peak, inflight);
    setTimeout(() => {
      inflight--;
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "{}" } }], usage: { total_tokens: 1 } }));
    }, 20);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  try {
    const port = (server.address() as { port: number }).port;
    const cfg = validateReviewConfig({ panel: [{ name: "a", baseUrl: `http://127.0.0.1:${port}`, model: "m", keyService: "k-a" }], arbiter: "a" });
    assert.ok(!("error" in cfg));
    for (const [concurrency, expected] of [[1, 1], [4, 4]] as const) {
      peak = 0;
      const { panel } = connectPanel(cfg, { read: () => "key" }, undefined, concurrency);
      await Promise.all(Array.from({ length: 6 }, () => panel[0].chat([{ role: "user", content: "x" }])));
      assert.equal(peak, expected, `并发 ${concurrency}`);
    }
  } finally {
    server.close();
  }
});
