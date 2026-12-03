/**
 * 修复 22/24 复审重要 1–3 与次要（任务卡 26）。运行：node --test src/fix-recheck25.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store, type Embedder } from "./store.ts";
import type { Chat, ChatMessage } from "./llm.ts";
import type { RememberBody } from "./l2.ts";
import * as intake from "./intake.ts";
import { runRelateBackfill } from "./relate-backfill.ts";
import { runSceneBackfill } from "./scene-backfill.ts";
import { ensureRelateWatermark, kickWork, requestWork, runWork, runWorkDrain, workPending, type WorkDeps } from "./work.ts";
import { modelDuplicatesOfConfirmed, recallable } from "./visibility.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-recheck25-")));
process.env.HOME = base;
process.env.AB_REGISTRY = join(base, "repos");
mkdirSync(process.env.AB_REGISTRY);
let n = 0;
const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "复审 25" };

function env() {
  const dir = join(base, `e${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  const put = (label: string, confirmed = false, supersedes?: string): string =>
    store.remember(pid, null, false, confirmed
      ? { kind: "pitfall", text: `条目 [${label}] 写绝对路径`, confirmed: true, supersedes, source }
      : { kind: "pitfall", text: `条目 [${label}] 写绝对路径`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
  const relate = (from: string, to: string, outcome: string) =>
    store.commit([{ kind: "relate", project_id: pid, session_id: null, target_id: from, body: { outcome, target: to, reason: "假模型", model: "fixture", input: "i" } }], () => {});
  const verify = (id: string) =>
    store.commit([{ kind: "verify", project_id: pid, session_id: null, target_id: id, body: { outcome: "verified", head: "h", refs: [], model: "fixture" } }], () => {});
  return { store, dir, pid, put, relate, verify };
}

// ---------- 重要 1：用户纠正 C 之后，T 的代码确认不能被已失效的 C 撤回 ----------

test("重要 1：T(代码确认)判为 C 的重复、X 判为 T 的重复，用户纠正 C：X 不可召回、T 保持代码确认", () => {
  const e = env();
  const c = e.put("C", true);
  const t = e.put("T");
  const x = e.put("X");
  e.verify(t);
  e.relate(t, c, "duplicate");
  e.relate(x, t, "duplicate");
  e.put("C2", true, c);
  const P = e.store.project();
  assert.equal(P.props.get(c)!.state, "superseded");
  assert.deepEqual([P.props.get(t)!.confirmed, P.props.get(t)!.confirmed_by], [true, "code"], "C 已被纠正，T 不再有争议");
  const dup = modelDuplicatesOfConfirmed(P);
  assert.equal(recallable(P.props.get(x)!, false, dup), false, "X 是已确认的 T 的重复，不能召回");
  assert.equal(recallable(P.props.get(t)!, false, dup), true);
  e.store.close();
});

test("重要 1：再加已确认 U 对 T 的模型替代建议：T 仍 active，建议只进待确认纠正", () => {
  const e = env();
  const c = e.put("C", true);
  const t = e.put("T");
  const u = e.put("U", true);
  e.verify(t);
  e.relate(t, c, "duplicate");
  e.relate(u, t, "supersedes");
  e.put("C2", true, c);
  const P = e.store.project();
  assert.deepEqual([P.props.get(t)!.state, P.props.get(t)!.confirmed_by, P.props.get(t)!.pending_corrections], ["active", "code", [u]]);
  e.store.close();
});

// ---------- 工作线 2/3 共用的夹具：可控时钟、假模型、假向量 ----------

const MIN = 60_000;
const fakeEmbed: Embedder = Object.assign(async (texts: string[]) => texts.map((t) => {
  const v = new Float32Array(97);
  for (const ch of t) v[ch.codePointAt(0)! % 97] += 1;
  return v;
}), { model: "fake-embed" });

/** 假模型：关系判定题全判 unrelated，场景题全回空场景；每次调用把时钟推进 stepMs，并在第 n 次调用里执行 side。 */
function fakeChat(clock: { t: number }, opts: { stepMs?: number; side?: Record<number, () => void> } = {}): Chat & { calls: number } {
  let calls = 0;
  const f = (async (msgs: ChatMessage[]) => {
    calls++;
    (f as { calls: number }).calls = calls;
    clock.t += opts.stepMs ?? 0;
    opts.side?.[calls]?.();
    const qs = msgs[1].content!.split("## ").slice(1);
    const results = qs.map((_, i) => ({ id: `q${i + 1}`, relations: [{ relation: "unrelated", target: null, reason: "假模型" }], scenes: [] }));
    return { message: { role: "assistant", content: JSON.stringify({ results }) } as ChatMessage, tokens: 10 };
  }) as Chat & { calls: number };
  f.calls = 0;
  return f;
}

function workEnv(daysAhead = 20) {
  const dir = join(base, `w${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  // 默认时钟放在 20 天后：自动抽取的草稿都满 14 天零采纳，巡检的生命周期会去归档它们
  // 单 45 起巡检先做生命周期、后做关系判定：要在关系判定里被接管的用例传 0，别让生命周期先把待判条目归档
  const clock = { t: Date.now() + daysAhead * 86_400_000 };
  const put = (label: string) => store.remember(pid, null, false, { kind: "rule", text: `hook 命令写 node 绝对路径，路径要写全 ${label}`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
  const deps = (chat: Chat, extra: Partial<WorkDeps> = {}): WorkDeps => ({
    store, now: () => new Date(clock.t), chat: { chat, model: "fake-llm" }, embedder: fakeEmbed,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name), ...extra,
  });
  const events = () => store.workDb.prepare("SELECT seq, kind FROM events ORDER BY seq").all() as { seq: number; kind: string }[];
  return { store, dir, clock, put, deps, events };
}

/** 写入方：提交一条记忆、登记"有活"，并像 cmdRemember 那样问 kickWork（有持有者就不拉进程）。 */
function writerWakes(e: ReturnType<typeof workEnv>, label: string): "spawned" | "held" {
  e.put(label);
  requestWork(e.store);
  return kickWork(e.store.workDb, new Date(e.clock.t), () => {});
}

// ---------- 重要 2：非排空持有者异常释放后，持租约期间登记的唤醒不能丢 ----------

test("重要 2：ab relate --backfill 向量服务报错异常退出：释放租约后补查，唤醒被拉起一次", async () => {
  const e = workEnv();
  e.put("base");
  ensureRelateWatermark(e.store);
  let wrote: "spawned" | "held" | null = null;
  const brokenEmbed: Embedder = Object.assign(async () => {
    wrote = writerWakes(e, "late"); // 持租约期间写入：看到有持有者，什么都不拉
    throw new Error("向量服务超时");
  }, { model: "fake-embed" });
  let spawns = 0;
  const afterRelease = () => { if (workPending(e.store.workDb)) kickWork(e.store.workDb, new Date(e.clock.t), () => { spawns++; }); };
  await assert.rejects(runRelateBackfill(e.deps(fakeChat(e.clock), { embedder: brokenEmbed, afterRelease }), { dryRun: false, home: e.dir }), /向量服务超时/);
  assert.equal(wrote, "held");
  assert.equal(intake.leaseHeld(e.store.workDb, new Date(e.clock.t)), false);
  assert.equal(spawns, 1, "放租约后补查到了持租约期间的请求");
  e.store.close();
});

test("重要 2：ab scenes --backfill 写报告抛错异常退出：释放租约后同样补查", async () => {
  const e = workEnv();
  e.put("base");
  let wrote: "spawned" | "held" | null = null;
  const chat = fakeChat(e.clock, { side: { 1: () => { wrote = writerWakes(e, "late"); } } });
  const notADir = join(e.dir, "home-is-a-file");
  writeFileSync(notADir, "x");
  let spawns = 0;
  const afterRelease = () => { if (workPending(e.store.workDb)) kickWork(e.store.workDb, new Date(e.clock.t), () => { spawns++; }); };
  await assert.rejects(runSceneBackfill(e.deps(chat, { afterRelease }), { dryRun: false, home: notADir }));
  assert.equal(wrote, "held");
  assert.equal(spawns, 1);
  e.store.close();
});

test("重要 2：无参 ab work 放租约后调 afterRelease；排空（runWorkDrain）不靠它也不报错", async () => {
  const e = workEnv();
  e.put("base");
  let heldAtCall: boolean | null = null;
  await runWork(e.deps(fakeChat(e.clock), { afterRelease: () => { heldAtCall = intake.leaseHeld(e.store.workDb, new Date(e.clock.t)); } }), { sweep: false, dryRun: false });
  assert.equal(heldAtCall, false, "调用时租约已经放掉，补查拉起的进程才抢得到");
  e.store.close();
});

// ---------- 重要 3：失租后巡检不能再以旧身份写 L1 ----------

test("重要 3：--sweep 模型调用中被接管：旧进程写下的 L1 事件零条（各种类），last_run 不动，不误删接管者的租约", async () => {
  const e = workEnv(0);
  e.put("base");
  ensureRelateWatermark(e.store);
  for (let i = 0; i < 3; i++) e.put(`n${i}`);
  requestWork(e.store);
  const before = e.events();
  let other: string | null = null;
  let afterReleaseCalls = 0;
  const chat = fakeChat(e.clock, { stepMs: 11 * MIN, side: { 1: () => { other = intake.acquireLease(e.store.workDb, new Date(e.clock.t)); } } });
  const r = await runWorkDrain(e.deps(chat, { afterRelease: () => { afterReleaseCalls++; } }), { sweep: true, dryRun: false });
  assert.ok(other, "另一持有者接管了租约");
  assert.equal(r.drain?.outcome, "errors");
  assert.ok(r.problems.some((p) => p.includes("接管")), r.problems.join("|"));
  const after = e.events();
  assert.deepEqual(after.slice(before.length), [], `接管后旧进程写下了 ${JSON.stringify(after.slice(before.length).map((x) => x.kind))}`);
  assert.equal(intake.meta(e.store.workDb, "last_run"), null, "last_run 不能由旧进程更新");
  assert.equal(intake.leaseHeld(e.store.workDb, new Date(e.clock.t)), true, "接管者的租约还在");
  assert.ok(afterReleaseCalls <= 1);
  e.store.close();
});

test("重要 3：向量续租发现被接管：排空不推水位、不判，--sweep 接管后也不再写任何事件", async () => {
  const e = workEnv(0);
  e.put("base");
  ensureRelateWatermark(e.store);
  e.put("n0");
  requestWork(e.store);
  const before = e.events();
  let other: string | null = null;
  const takeoverEmbed: Embedder = Object.assign(async (texts: string[]) => {
    e.clock.t += 11 * MIN;
    other ??= intake.acquireLease(e.store.workDb, new Date(e.clock.t));
    return fakeEmbed(texts);
  }, { model: "fake-embed" });
  const chat = fakeChat(e.clock);
  const r = await runWorkDrain(e.deps(chat, { embedder: takeoverEmbed }), { sweep: true, dryRun: false });
  assert.ok(other);
  assert.equal(chat.calls, 0);
  assert.equal(r.drain?.outcome, "errors");
  assert.deepEqual(e.events().slice(before.length), []);
  assert.equal(intake.meta(e.store.workDb, "work_done_seq"), null, "水位没推");
  assert.equal(intake.meta(e.store.workDb, "last_run"), null);
  e.store.close();
});

test("重要 3：向量请求报错且期间被接管：旧进程不写任何 L1、不写 last_run（失租优先于向量失败）", async () => {
  const e = workEnv(0);
  e.put("base");
  ensureRelateWatermark(e.store);
  e.put("n0");
  requestWork(e.store);
  const before = e.events();
  let other: string | null = null;
  const brokenTakeover: Embedder = Object.assign(async () => {
    e.clock.t += 11 * MIN;
    other ??= intake.acquireLease(e.store.workDb, new Date(e.clock.t));
    throw new Error("HTTP 503");
  }, { model: "fake-embed" });
  const r = await runWorkDrain(e.deps(fakeChat(e.clock), { embedder: brokenTakeover }), { sweep: true, dryRun: false });
  assert.ok(other, "另一持有者接管了租约");
  assert.ok(r.problems.some((p) => p.includes("接管")), r.problems.join("|"));
  assert.deepEqual(e.events().slice(before.length).map((x) => x.kind), [], "接管后旧进程不写任何事件");
  assert.equal(intake.meta(e.store.workDb, "last_run"), null, "last_run 不能由旧进程更新");
  assert.equal(intake.leaseHeld(e.store.workDb, new Date(e.clock.t)), true, "接管者的租约还在");
  e.store.close();
});

test("重要 3 对照：仍持租时向量报错，只是这一轮不判，巡检照常写 last_run", async () => {
  const e = workEnv();
  e.put("base");
  ensureRelateWatermark(e.store);
  e.put("n0");
  requestWork(e.store);
  const broken: Embedder = Object.assign(async () => { throw new Error("HTTP 503"); }, { model: "fake-embed" });
  const r = await runWorkDrain(e.deps(fakeChat(e.clock), { embedder: broken }), { sweep: true, dryRun: false });
  assert.ok(r.problems.some((p) => p.includes("向量没更新")), r.problems.join("|"));
  assert.ok(!r.problems.some((p) => p.includes("接管")), r.problems.join("|"));
  assert.notEqual(intake.meta(e.store.workDb, "last_run"), null, "仍持租的巡检照常收尾");
  assert.equal(intake.meta(e.store.workDb, "work_done_seq"), null, "向量没算完不推水位");
  e.store.close();
});
