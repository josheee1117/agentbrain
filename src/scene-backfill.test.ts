/**
 * 知识层 S2（设计 §11.10.2 2026-12-02 补充）：场景回填 ab scenes --backfill。
 * 运行：node --test src/scene-backfill.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store } from "./store.ts";
import type { Chat, ChatMessage } from "./llm.ts";
import type { PropKind, RememberBody, Scene } from "./l2.ts";
import * as intake from "./intake.ts";
import { revertRun } from "./runs.ts";
import { runSceneBackfill, SCENE_BATCH } from "./scene-backfill.ts";
import type { WorkDeps } from "./work.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-scenes-")));
process.env.HOME = base;
process.env.AB_REGISTRY = join(base, "repos");
mkdirSync(process.env.AB_REGISTRY);
let n = 0;

const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "S2 验收" };

/** 假模型：按条目标签（正文里的 [Lxx]）查表回答；表里没有的标签回 []；missing 里的标签整题不回；记下每次收到的提示词。 */
function fakeChat(table: Record<string, unknown>, missing: string[] = []): Chat & { calls: number; prompts: string[]; onCall?: () => void } {
  const f = (async (msgs: ChatMessage[]) => {
    f.calls++;
    f.prompts.push(msgs[1].content!);
    f.onCall?.();
    const qs = msgs[1].content!.split("## ").slice(1);
    const results = qs.flatMap((q, i) => {
      const label = /\[(L\d+)\]/.exec(q)![1];
      return missing.includes(label) ? [] : [{ id: `q${i + 1}`, scenes: label in table ? table[label] : [] }];
    });
    return { message: { role: "assistant", content: JSON.stringify({ results }) } as ChatMessage, tokens: 7 };
  }) as Chat & { calls: number; prompts: string[]; onCall?: () => void };
  f.calls = 0;
  f.prompts = [];
  return f;
}

function env() {
  const dir = join(base, `e${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const alpha = store.ensureProject("alpha");
  const put = (label: string, extra: Partial<RememberBody> = {}, pid: string | null = alpha): string =>
    store.remember(pid, null, false, { kind: "rule", text: `条目 [${label}] 写绝对路径`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source, ...extra });
  const deps = (chat: Chat): WorkDeps => ({
    store, now: () => new Date(), chat: { chat, model: "fake-llm" }, embedder: null,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name),
  });
  const tagEvents = () => (store.workDb.prepare("SELECT target_id, body FROM events WHERE kind='tag' ORDER BY seq").all() as { target_id: string; body: string }[]).map((r) => ({ id: r.target_id, body: JSON.parse(r.body) }));
  const scenes = (id: string): Scene[] => store.project().props.get(id)!.scenes;
  return { store, dir, alpha, put, deps, tagEvents, scenes };
}

const run = (e: ReturnType<typeof env>, chat: Chat, opts: { limit?: number; dryRun?: boolean; project?: string; kind?: PropKind } = {}) =>
  runSceneBackfill(e.deps(chat), { dryRun: false, home: e.dir, ...opts });

test("只判 active、场景为空、非 guidance 的条目；给了场景的只写 tag（只带 scenes 和 run），用户确认过的也加但单独计数", async () => {
  const e = env();
  const a = e.put("L01"); // 待判，模型给 code
  const own = e.put("L02", { kind: "pitfall", confirmed: true }); // 用户确认的坑，也判
  const tagged = e.put("L03", { scenes: ["test"] }); // 已有场景：不判
  const pref = e.put("L04", { guidance: true, confirmed: true }); // 偏好：不判
  const gone = e.put("L05");
  e.store.lifecycle("archive", gone, null, {}); // 归档：不判
  const dec = e.put("L06", { kind: "decision", why: "因为" }); // 模型给空
  const chat = fakeChat({ L01: ["code"], L02: ["design", "review"], L03: ["code"], L04: ["code"], L05: ["code"] });
  const r = await run(e, chat);

  assert.deepEqual([r.pending, r.selected, r.calls, r.tokens, chat.calls], [3, 3, 1, 7, 1]);
  for (const label of ["L03", "L04", "L05"]) assert.ok(!chat.prompts[0].includes(`[${label}]`), `${label} 不该送进模型`);
  assert.match(r.run!, /^scenes-\d{14}-[0-9a-f]{4}$/);
  assert.deepEqual([r.judged, r.tagged, r.empty, r.taggedConfirmed], [3, 2, 1, 1]);
  assert.deepEqual(e.tagEvents(), [
    { id: a, body: { scenes: ["code"], run: r.run } },
    { id: own, body: { scenes: ["design", "review"], run: r.run } },
    { id: dec, body: { scenes: [], run: r.run } }, // 空场景也写事件，记下判过
  ]);
  assert.deepEqual([e.scenes(a), e.scenes(own), e.scenes(tagged), e.scenes(pref), e.scenes(dec)], [["code"], ["design", "review"], ["test"], [], []]);
  assert.equal(e.store.project().props.get(own)!.confirmed, true, "不改确认状态");
  assert.deepEqual(r.verdicts.map((v) => [v.entry, v.kind, v.scenes, v.confirmed]), [[a, "rule", ["code"], false], [own, "pitfall", ["design", "review"], true], [dec, "decision", [], false]]);
  assert.deepEqual([r.byKind.rule.tagged, r.byKind.pitfall.scenes.design, r.byKind.decision.empty], [1, 1, 1]);
  const file = JSON.parse(readFileSync(join(e.dir, "runs", `${r.run}.json`), "utf8"));
  assert.deepEqual([file.calls, file.tokens, file.verdicts.length, file.taggedConfirmed], [1, 7, 3, 1]);
  e.store.close();
});

test("提示词给模型种类、正文、理由、触发条件和详情正文前 500 字，且带版本号", async () => {
  const e = env();
  e.put("L01", { kind: "decision", why: "理由XYZ", trigger: "当触发ABC时", body: "正".repeat(500) + "尾巴不该出现" });
  const chat = fakeChat({});
  const r = await run(e, chat);
  const prompt = chat.prompts[0];
  for (const part of ["decision", "[L01]", "理由XYZ", "当触发ABC时", "正".repeat(500)]) assert.ok(prompt.includes(part), part);
  assert.ok(!prompt.includes("尾巴不该出现"), "只给正文前 500 字");
  assert.match(r.prompt_version, /^[0-9a-f]{12}$/);
  e.store.close();
});

test("模型给空场景：也写 scenes 为空的 tag 事件，下次不再判；撤销后恢复待判", async () => {
  const e = env();
  const a = e.put("L01");
  e.put("L02");
  const chat = fakeChat({ L01: ["code"] });
  const first = await run(e, chat);
  assert.deepEqual([first.tagged, first.empty, e.tagEvents().length], [1, 1, 2]);

  const again = await run(e, chat);
  assert.deepEqual([again.pending, again.run, chat.calls], [0, null, 1], "判过的空场景不再重判");

  revertRun(e.store, first.run!, "测试");
  assert.deepEqual(e.scenes(a), []);
  const dry = await run(e, chat, { dryRun: true });
  assert.equal(dry.pending, 2, "撤销后这次运行判过的条目都回到待判");
  e.store.close();
});

test("ab revert 后场景全部恢复为空", async () => {
  const e = env();
  const ids = ["L01", "L02", "L03"].map((l) => e.put(l));
  const r = await run(e, fakeChat({ L01: ["design"], L02: ["code", "test"], L03: ["review"] }));
  assert.deepEqual(ids.map(e.scenes), [["design"], ["code", "test"], ["review"]]);
  revertRun(e.store, r.run!, "测试");
  assert.deepEqual(ids.map(e.scenes), [[], [], []]);
  e.store.close();
});

test("--limit 分两次与一次结果相同（跨批、跨次）", async () => {
  const labels = Array.from({ length: SCENE_BATCH * 2 + 3 }, (_, i) => `L${String(i + 1).padStart(2, "0")}`);
  const table = Object.fromEntries(labels.map((l, i) => [l, i % 3 === 0 ? [] : i % 3 === 1 ? ["code"] : ["design", "test"]]));
  const seed = () => {
    const e = env();
    labels.forEach((l) => e.put(l));
    return e;
  };
  const snapshot = (e: ReturnType<typeof env>) => [...e.store.project().props.values()].map((p) => `${p.text.slice(4, 7)}:${p.scenes.join("+")}`).sort();

  const all = seed();
  const chatAll = fakeChat(table);
  const rAll = await run(all, chatAll);
  assert.deepEqual([rAll.batches, rAll.calls], [3, 3]);

  const split = seed();
  const chat = fakeChat(table);
  const first = await run(split, chat, { limit: SCENE_BATCH + 4 });
  assert.deepEqual([first.pending, first.selected, first.batches, first.calls], [labels.length, SCENE_BATCH + 4, 2, 2]);
  const second = await run(split, chat, { limit: 100 });
  assert.deepEqual([second.pending, second.selected], [labels.length - first.selected, labels.length - first.selected]);
  assert.deepEqual(snapshot(split), snapshot(all));
  assert.equal((await run(split, chat, { dryRun: true })).pending, 0);
  all.store.close();
  split.store.close();
});

test("--dry-run：按种类报待判数、批数、预计调用次数，零写库、零模型调用、不建 runs 目录、不占租约", async () => {
  const e = env();
  e.put("L01"); e.put("L02");
  e.put("L03", { kind: "pitfall" });
  e.put("L04", { kind: "note" });
  e.put("L05", { kind: "decision" });
  const chat = fakeChat({ L01: ["code"] });
  const before = e.store.workDb.prepare("SELECT COUNT(*) AS n, MAX(seq) AS m FROM events").get();
  const r = await run(e, chat, { dryRun: true });
  assert.deepEqual([r.pending, r.selected, r.batches, r.calls, r.run, r.file], [5, 5, 1, 1, null, null]);
  assert.deepEqual(r.pendingByKind, { rule: 2, pitfall: 1, note: 1, decision: 1 });
  assert.equal(chat.calls, 0);
  assert.deepEqual(e.store.workDb.prepare("SELECT COUNT(*) AS n, MAX(seq) AS m FROM events").get(), before);
  assert.equal(existsSync(join(e.dir, "runs")), false);
  assert.equal(intake.acquireLease(e.store.workDb, new Date()) !== null, true, "dry-run 没留租约");
  e.store.close();
});

test("非法场景值被丢弃；全是非法值按空判；重复值去重；整题回复缺失的条目留到下次", async () => {
  const e = env();
  const a = e.put("L01");
  const b = e.put("L02");
  const c = e.put("L03");
  const d = e.put("L04");
  const chat = fakeChat({ L01: ["code", "dev", "TEST", "review", "code"], L02: ["开发", 3, null], L03: "code" }, ["L04"]);
  const r = await run(e, chat);
  assert.deepEqual([e.scenes(a), e.scenes(b), e.scenes(c), e.scenes(d)], [["code", "review"], [], [], []]);
  assert.deepEqual([r.judged, r.tagged, r.empty, r.errors], [2, 1, 1, 2], "L03 的 scenes 不是数组、L04 没回复，都算出错不算判过");
  assert.equal(r.problems.length, 2);
  assert.equal((await run(e, fakeChat({}), { dryRun: true })).pending, 2, "没判成的两条仍待判");
  e.store.close();
});

test("模型调用失败：这一批不写、记问题、已判的批保留；租约释放", async () => {
  const e = env();
  const labels = Array.from({ length: SCENE_BATCH + 2 }, (_, i) => `L${String(i + 1).padStart(2, "0")}`);
  labels.forEach((l) => e.put(l));
  let calls = 0;
  const flaky = (async (msgs: ChatMessage[]) => {
    if (++calls === 2) throw new Error("网络断了");
    return fakeChat(Object.fromEntries(labels.map((l) => [l, ["code"]])))(msgs);
  }) as Chat;
  const r = await run(e, flaky);
  assert.deepEqual([r.judged, r.errors, r.calls], [SCENE_BATCH, 1, 2], "失败的请求也算发出过一次调用");
  assert.match(r.problems[0], /网络断了/);
  assert.equal(e.tagEvents().length, SCENE_BATCH);
  assert.ok(intake.acquireLease(e.store.workDb, new Date()), "租约已释放");
  e.store.close();
});

test("--project、--kind 只限定范围；没有的项目报错", async () => {
  const e = env();
  const beta = e.store.ensureProject("beta");
  e.put("L01");
  e.put("L02", { kind: "pitfall" });
  e.put("L03", {}, beta);
  const dry = (o: { project?: string; kind?: PropKind }) => run(e, fakeChat({}), { dryRun: true, ...o });
  assert.equal((await dry({})).pending, 3);
  assert.equal((await dry({ project: "alpha" })).pending, 2);
  assert.equal((await dry({ project: "beta" })).pending, 1);
  assert.equal((await dry({ kind: "pitfall" })).pending, 1);
  assert.equal((await dry({ project: "alpha", kind: "pitfall" })).pending, 1);
  await assert.rejects(dry({ project: "nope" }), /没有项目/);
  const real = await run(e, fakeChat({ L01: ["code"], L02: ["test"], L03: ["design"] }), { kind: "pitfall" });
  assert.deepEqual(real.verdicts.map((v) => v.kind), ["pitfall"]);
  e.store.close();
});

test("判的当中条目被归档或已被别处打了场景：不覆盖、不写事件", async () => {
  const e = env();
  const a = e.put("L01");
  const b = e.put("L02");
  const c = e.put("L03");
  const chat = fakeChat({ L01: ["code"], L02: ["code"], L03: ["code"] });
  chat.onCall = () => {
    e.store.lifecycle("archive", a, null, {});
    e.store.lifecycle("tag", b, null, { scenes: ["design"] });
  };
  const r = await run(e, chat);
  assert.deepEqual([e.scenes(a), e.scenes(b), e.scenes(c)], [[], ["design"], ["code"]]);
  assert.equal(e.tagEvents().filter((t) => t.body.run).length, 1);
  assert.equal(r.tagged, 1);
  e.store.close();
});

test("后台 ab work 持租约时不动：busy，不调模型", async () => {
  const e = env();
  e.put("L01");
  const holder = intake.acquireLease(e.store.workDb, new Date());
  assert.ok(holder);
  const chat = fakeChat({ L01: ["code"] });
  const r = await run(e, chat);
  assert.equal(r.busy, true);
  assert.equal(chat.calls, 0);
  e.store.close();
});

test("CLI：ab scenes --backfill --dry-run --json 报待判数；用法错误报错退出", () => {
  const e = env();
  e.put("L01");
  e.put("L02", { kind: "note" });
  e.store.close();
  const cli = (args: string[], status = 0) => {
    const r = spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], { cwd: e.dir, env: { ...process.env, AB_HOME: e.dir, AGENTBRAIN_HOME: e.dir, AB_REGISTRY: process.env.AB_REGISTRY, HOME: base, NODE_OPTIONS: "" }, encoding: "utf8" });
    assert.equal(r.status, status, r.stderr);
    return r.status === 0 ? r.stdout : r.stderr;
  };
  const j = JSON.parse(cli(["scenes", "--backfill", "--dry-run", "--json"]));
  assert.deepEqual([j.pending, j.batches, j.calls, j.pendingByKind], [2, 1, 1, { rule: 1, pitfall: 0, note: 1, decision: 0 }]);
  assert.match(cli(["scenes", "--backfill", "--dry-run"]), /待判 2 条.*rule 1.*note 1.*dry-run/);
  assert.match(cli(["scenes"], 1), /用法: ab scenes --backfill/);
  assert.match(cli(["scenes", "--backfill", "--kind", "guidance"], 1), /--kind 必须是/);
  assert.match(cli(["scenes", "--backfill", "--limit", "0"], 1), /--limit 必须是正整数/);
  assert.equal(existsSync(join(e.dir, "runs")), false);
});
