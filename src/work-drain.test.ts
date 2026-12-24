/**
 * A4（设计 §5.7 "依赖实时维护"）：后台关系判定有活就跑到没活。
 * 假模型、假 embedding、可控时钟都是确定性的，不调真实模型、不真的 sleep。
 * 末尾一个端到端用例真跑 ab 子进程（隔离 AB_HOME / HOME，模型是本机假服务）。运行：node --test src/work-drain.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";

import { Store, type Embedder } from "./store.ts";
import type { Chat, ChatMessage } from "./llm.ts";
import type { RememberBody } from "./l2.ts";
import * as intake from "./intake.ts";
import { isThemePrompt, isolatedThemeReply } from "./theme-fixtures.ts";
import {
  DRAIN_MAX_MS, RELATE_BATCH, ensureRelateWatermark, kickWork, relateTodo, requestWork, runWork, runWorkDrain, workPending, type WorkDeps,
} from "./work.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-drain-")));
let n = 0;
const MIN = 60_000;

const fakeEmbed: Embedder = Object.assign(async (texts: string[]) => texts.map((t) => {
  const v = new Float32Array(97);
  for (const ch of t) v[ch.codePointAt(0)! % 97] += 1;
  return v;
}), { model: "fake-embed" });

const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "A4 验收" };
const BASE_TEXT = "hook 命令写 node 绝对路径，不依赖 PATH，路径要写全";

/** 假模型：每道题都判 unrelated；每次调用把可控时钟推进 stepMs，并在第 onCall 次调用里执行 side（模拟别的进程此刻写入）。 */
function fakeChat(clock: { t: number }, opts: { stepMs?: number; side?: Record<number, () => void>; fail?: boolean } = {}): Chat & { calls: ChatMessage[][] } {
  const calls: ChatMessage[][] = [];
  const f = (async (msgs: ChatMessage[]) => {
    // B1：关系判定之后多一步主题归属判定；这里只数关系判定，主题题一律答孤立
    if (isThemePrompt(msgs)) return { message: { role: "assistant", content: JSON.stringify(isolatedThemeReply(msgs)) } as ChatMessage, tokens: 0 };
    calls.push(structuredClone(msgs));
    clock.t += opts.stepMs ?? 0;
    opts.side?.[calls.length]?.();
    if (opts.fail) throw new Error("fake model down");
    const count = msgs[1].content!.split("## ").length - 1;
    const results = Array.from({ length: count }, (_, i) => ({ id: `q${i + 1}`, relations: [{ relation: "unrelated", target: null, reason: "假模型" }] }));
    return { message: { role: "assistant", content: JSON.stringify({ results }) } as ChatMessage, tokens: 10 };
  }) as Chat & { calls: ChatMessage[][] };
  f.calls = calls;
  return f;
}

function env() {
  const dir = join(base, `e${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  const clock = { t: Date.parse("2026-12-02T00:00:00Z") };
  const put = (label: string) => store.remember(pid, null, false, { kind: "rule", text: `${BASE_TEXT} ${label}`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
  put("base");
  ensureRelateWatermark(store);
  const deps = (chat: Chat, extra: Partial<WorkDeps> = {}): WorkDeps => ({
    store, now: () => new Date(clock.t), chat: { chat, model: "fake-llm" }, embedder: fakeEmbed,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name), ...extra,
  });
  /** 写入方：提交一条新记忆，再记"有活"。 */
  const write = (label: string) => { const id = put(label); requestWork(store); return id; };
  return { store, dir, clock, put, write, deps, todo: () => relateTodo(store).length };
}

const DRAIN = { sweep: false, dryRun: false } as const;
const DRAIN_ONLY = { ...DRAIN, drainOnly: true } as const;

test("待判 25 批：ab work --drain 一个进程判完；不带 drain 一轮最多 10 次调用", async () => {
  const legacy = env();
  for (let i = 0; i < 25 * RELATE_BATCH; i++) legacy.put(`n${i}`);
  const c0 = fakeChat(legacy.clock);
  await runWork(legacy.deps(c0), DRAIN);
  assert.equal(c0.calls.length, 10, "旧行为：一轮最多 10 次调用");
  assert.equal(legacy.todo(), 15 * RELATE_BATCH, "旧行为：还剩 15 批要等下一轮巡检");

  const e = env();
  for (let i = 0; i < 25 * RELATE_BATCH; i++) e.put(`n${i}`);
  const chat = fakeChat(e.clock);
  const r = await runWorkDrain(e.deps(chat), DRAIN_ONLY);
  assert.equal(chat.calls.length, 25);
  assert.equal(r.relate.unrelated, 25 * RELATE_BATCH);
  assert.equal(e.todo(), 0);
  assert.equal(r.drain?.outcome, "empty");
  assert.equal(intake.leaseHeld(e.store.workDb, new Date(e.clock.t)), false, "退出时已释放租约");
});

test("持有者处理中途有新写入：退出前会再判新条目，标记清零", async () => {
  const e = env();
  for (let i = 0; i < 2 * RELATE_BATCH; i++) e.put(`n${i}`);
  let late = "";
  const chat = fakeChat(e.clock, { side: { 1: () => { late = e.write("late"); } } });
  await runWorkDrain(e.deps(chat), DRAIN_ONLY);
  assert.equal(chat.calls.length, 3, "两批存量 + 一批中途写入的");
  assert.ok(chat.calls.some((c) => c[1].content!.includes("late")), "中途写入的条目被判了");
  assert.equal(e.store.project().props.get(late)!.judged !== null, true);
  assert.equal(e.todo(), 0);
  assert.equal(workPending(e.store.workDb), false);
});

test("释放后再查：写入方在持有者最后一次检查之后、释放之前写入，不丢", async () => {
  const e = env();
  for (let i = 0; i < RELATE_BATCH; i++) e.put(`n${i}`);
  let spawns = 0;
  let verdict = "";
  let late = "";
  let fired = false;
  const chat = fakeChat(e.clock);
  const deps = e.deps(chat, {
    beforeRelease: () => {
      if (fired) return;
      fired = true;
      late = e.write("late"); // 此刻持有者已做完最后一次检查，租约还没放
      verdict = kickWork(e.store.workDb, new Date(e.clock.t), () => { spawns++; });
    },
  });
  await runWorkDrain(deps, DRAIN_ONLY);
  assert.equal(verdict, "held", "写入方看到忙，不拉新进程");
  assert.equal(spawns, 0);
  assert.equal(e.store.project().props.get(late)!.judged !== null, true, "释放后再查把它判了");
  assert.equal(e.todo(), 0);
  assert.equal(workPending(e.store.workDb), false);
});

test("撞上硬上限：退出并保留标记，下一次接着做完", async () => {
  const e = env();
  for (let i = 0; i < 25 * RELATE_BATCH; i++) e.put(`n${i}`);
  requestWork(e.store);
  const chat = fakeChat(e.clock, { stepMs: MIN });
  const r1 = await runWorkDrain(e.deps(chat), DRAIN_ONLY);
  assert.equal(chat.calls.length, DRAIN_MAX_MS / MIN, "每次调用 1 分钟，20 分钟上限内只做 20 次");
  assert.equal(r1.drain?.outcome, "capped");
  assert.equal(e.todo(), 5 * RELATE_BATCH);
  assert.equal(workPending(e.store.workDb), true, "标记还在，等巡检或下次触发");
  assert.equal(intake.leaseHeld(e.store.workDb, new Date(e.clock.t)), false);

  const r2 = await runWorkDrain(e.deps(chat), DRAIN_ONLY);
  assert.equal(r2.drain?.outcome, "empty");
  assert.equal(e.todo(), 0);
  assert.equal(workPending(e.store.workDb), false);
});

test("模型出错：不空转，留着标记退出", async () => {
  const e = env();
  for (let i = 0; i < 2 * RELATE_BATCH; i++) e.put(`n${i}`);
  requestWork(e.store);
  const chat = fakeChat(e.clock, { fail: true });
  const r = await runWorkDrain(e.deps(chat), DRAIN_ONLY);
  assert.equal(chat.calls.length, 1);
  assert.equal(r.drain?.outcome, "errors");
  assert.equal(workPending(e.store.workDb), true);
});

test("kickWork：已有存活持有者不拉新进程，没有或租约过期才拉", () => {
  const e = env();
  const db = e.store.workDb;
  let spawns = 0;
  const spawnOne = () => { spawns++; };
  const now = new Date(e.clock.t);
  assert.equal(kickWork(db, now, spawnOne), "spawned");
  assert.equal(spawns, 1);

  const holder = intake.acquireLease(db, now)!;
  assert.equal(kickWork(db, now, spawnOne), "held");
  assert.equal(spawns, 1, "持有者在，不拉");

  assert.equal(kickWork(db, new Date(e.clock.t + 11 * MIN), spawnOne), "spawned", "租约过期了不算持有");
  assert.equal(spawns, 2);
  intake.releaseLease(db, holder);
});

test("requestWork：标记只增不减，等于提交后的 L1 最大 seq", () => {
  const e = env();
  e.write("a");
  const first = requestWork(e.store);
  const max = (e.store.workDb.prepare("SELECT MAX(seq) AS m FROM events").get() as { m: number }).m;
  assert.equal(first, max);
  assert.equal(Number(intake.meta(e.store.workDb, "work_requested_seq")), max);
  assert.equal(workPending(e.store.workDb), true);
  assert.equal(requestWork(e.store), max, "没有新事件时不变");
});

// ---------- A4 审查修复（卡 24） ----------

const requestedSeq = (store: Store) => Number(intake.meta(store.workDb, "work_requested_seq") ?? 0);
const doneSeq = (store: Store) => Number(intake.meta(store.workDb, "work_done_seq") ?? 0);
const vecTotal = (dir: string) => {
  const db = new DatabaseSync(join(dir, "index.db"));
  try { return (db.prepare("SELECT COUNT(*) AS n FROM vecs").get() as { n: number }).n; } finally { db.close(); }
};

test("向量积压超过单次 200 条：排空到没有积压再判，新条目被判、水位不提前", async () => {
  const dir = join(base, `e${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  const clock = { t: Date.parse("2026-12-02T00:00:00Z") };
  for (let i = 0; i < 205; i++) store.remember(pid, null, false, { kind: "rule", text: `${BASE_TEXT} old${i}`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
  ensureRelateWatermark(store);
  const fresh = store.remember(pid, null, false, { kind: "rule", text: `${BASE_TEXT} fresh`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
  requestWork(store);
  const chat = fakeChat(clock);
  const deps: WorkDeps = {
    store, now: () => new Date(clock.t), chat: { chat, model: "fake-llm" }, embedder: fakeEmbed,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name),
  };
  const r = await runWorkDrain(deps, DRAIN_ONLY);
  assert.equal(r.drain?.outcome, "empty");
  assert.equal(vecTotal(dir), 206, "206 条向量都算完了");
  assert.notEqual(store.project().props.get(fresh)!.judged, null, "新条目被判了");
  assert.equal(workPending(store.workDb), false);
});

test("向量排空中途撞墙钟上限：按撞上限处理，不推进 work_done_seq", async () => {
  const dir = join(base, `e${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  const clock = { t: Date.parse("2026-12-02T00:00:00Z") };
  for (let i = 0; i < 205; i++) store.remember(pid, null, false, { kind: "rule", text: `${BASE_TEXT} old${i}`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
  ensureRelateWatermark(store);
  store.remember(pid, null, false, { kind: "rule", text: `${BASE_TEXT} fresh`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
  requestWork(store);
  const slowEmbed: Embedder = Object.assign(async (texts: string[]) => { clock.t += DRAIN_MAX_MS + 1; return fakeEmbed(texts); }, { model: "fake-embed" });
  const chat = fakeChat(clock);
  const deps: WorkDeps = {
    store, now: () => new Date(clock.t), chat: { chat, model: "fake-llm" }, embedder: slowEmbed,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name),
  };
  const r = await runWorkDrain(deps, DRAIN_ONLY);
  assert.equal(r.drain?.outcome, "capped");
  assert.equal(chat.calls.length, 0, "向量没同步完不判");
  assert.equal(doneSeq(store), 0, "水位没动");
  assert.equal(workPending(store.workDb), true);
});

test("租约被接管：旧进程模型返回后不写 relate、不推 work_done_seq", async () => {
  const e = env();
  for (let i = 0; i < 2 * RELATE_BATCH; i++) e.put(`n${i}`);
  requestWork(e.store);
  const judgedCount = () => [...e.store.project().props.values()].filter((x) => x.judged !== null).length;
  const before = judgedCount();
  let other: string | null = null;
  const chat = fakeChat(e.clock, {
    stepMs: 11 * MIN, // 这次调用比租约时长（10 分钟）还久
    side: { 1: () => { other = intake.acquireLease(e.store.workDb, new Date(e.clock.t)); } },
  });
  const r = await runWorkDrain(e.deps(chat), DRAIN_ONLY);
  assert.ok(other, "另一持有者接管了租约");
  assert.equal(chat.calls.length, 1, "旧进程不再发下一批");
  assert.equal(r.drain?.outcome, "errors");
  assert.equal(judgedCount(), before, "旧进程没写任何 relate");
  assert.equal(doneSeq(e.store), 0, "水位没推");
  assert.ok(r.problems.some((p) => p.includes("接管")), r.problems.join("|"));
  assert.equal(intake.leaseHeld(e.store.workDb, new Date(e.clock.t)), true, "接管者的租约还在，旧进程没误删");
});

test("模型不可用：relatePass 把原因写进 problems", async () => {
  const e = env();
  e.put("x");
  requestWork(e.store);
  const r = await runWorkDrain(e.deps(fakeChat(e.clock), { chat: { error: "no_config", message: "没配 extract.json" } as WorkDeps["chat"] }), DRAIN_ONLY);
  assert.equal(r.drain?.outcome, "errors");
  assert.ok(r.problems.some((p) => p.includes("没配 extract.json")), r.problems.join("|"));
});

test("向量服务不可用：原因写进 problems", async () => {
  const e = env();
  e.put("x");
  requestWork(e.store);
  const r = await runWorkDrain(e.deps(fakeChat(e.clock), { embedder: null }), DRAIN_ONLY);
  assert.equal(r.drain?.outcome, "errors");
  assert.ok(r.problems.some((p) => p.includes("向量服务不可用")), r.problems.join("|"));
});

test("释放后再查撞上限且仍有活：outcome 记 capped，不报 empty", async () => {
  const e = env();
  e.put("x");
  requestWork(e.store);
  let fired = false;
  const chat = fakeChat(e.clock);
  const deps = e.deps(chat, {
    beforeRelease: () => {
      if (fired) return;
      fired = true;
      e.write("late");
      e.clock.t += DRAIN_MAX_MS + 1;
    },
  });
  const r = await runWorkDrain(deps, DRAIN_ONLY);
  assert.equal(workPending(e.store.workDb), true);
  assert.equal(r.drain?.outcome, "capped");
});

// ---------- 端到端：真跑 ab 子进程 ----------

const dir = realpathSync(mkdtempSync(join(tmpdir(), "ab-drain-e2e-")));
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

const vec = (t: string) => {
  const v = new Array(97).fill(0);
  for (const ch of t) v[ch.codePointAt(0)! % 97] += 1;
  return v;
};
let relateCalls = 0;
/** 模型收到下一次请求时先跑这个（此刻发起请求的命令还持着租约），只跑一次。 */
let duringChat: (() => Promise<void>) | null = null;
const server = createServer(async (req: IncomingMessage, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  res.setHeader("content-type", "application/json");
  if (req.url === "/v1/embeddings") res.end(JSON.stringify({ data: body.input.map((t: string, index: number) => ({ index, embedding: vec(t) })) }));
  else if (req.url === "/v1/chat/completions" && isThemePrompt(body.messages)) {
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify(isolatedThemeReply(body.messages)) } }], usage: { total_tokens: 0 } }));
  } else if (req.url === "/v1/chat/completions") {
    relateCalls++;
    const hook = duringChat;
    duringChat = null;
    await hook?.();
    const count = (body.messages[1].content as string).split("## ").length - 1;
    const results = Array.from({ length: count }, (_, i) => ({ id: `q${i + 1}`, relations: [{ relation: "unrelated", target: null, reason: "假模型" }] }));
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify({ results }) } }], usage: { total_tokens: 7 } }));
  } else res.writeHead(404).end("{}");
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const port = (server.address() as AddressInfo).port;
writeFileSync(join(abHome, "embedding.json"), JSON.stringify({ baseUrl: `http://127.0.0.1:${port}/v1`, model: "fake-embed" }));
writeFileSync(join(abHome, "extract.json"), JSON.stringify({ model: "fake-llm" }));
after(() => server.close());

const CLI = join(import.meta.dirname, "cli.ts");
const ENV = { ...process.env, AB_HOME: abHome, AB_REGISTRY: repos, HOME: fakeHome, PATH: `${bin}:${process.env.PATH}` };
function ab(args: string[], home = abHome): Promise<{ out: string; err: string; code: number }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: repo, env: { ...ENV, AB_HOME: home } });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ out, err, code: code ?? -1 }));
    child.stdin.end("");
  });
}
const peek = <T>(f: (s: Store) => T, home = abHome): T => {
  const s = new Store(join(home, "store.db"), join(home, "index.db"));
  try { return f(s); } finally { s.close(); }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("端到端：批量命令不拉后台；手工 ab remember 拉起 ab work --drain 把新条目判完", async () => {
  const seed = new Store(join(abHome, "store.db"), join(abHome, "index.db"));
  const pid = seed.ensureProject("alpha");
  for (const l of ["甲", "乙"]) seed.remember(pid, null, false, { kind: "rule", text: `${BASE_TEXT} ${l}`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
  ensureRelateWatermark(seed);
  seed.close();

  const bf = await ab(["relate", "--backfill"]);
  assert.equal(bf.code, 0, bf.err);
  assert.ok(relateCalls >= 1, "回填真的调了模型");
  assert.equal(peek((s) => intake.meta(s.workDb, "work_requested_seq")), null, "批量命令不记标记");
  await sleep(300);
  assert.equal(existsSync(join(abHome, "work.log")), false, "批量命令不拉 ab work");

  for (const l of ["丙", "丁"]) {
    const r = await ab(["remember", "--kind", "rule", "--text", `${BASE_TEXT} ${l}`, "--summary", "A4 端到端"]);
    assert.equal(r.code, 0, r.err);
  }
  assert.notEqual(peek((s) => intake.meta(s.workDb, "work_requested_seq")), null, "手工写入记了标记");

  let state = { todo: -1, pending: true, held: true };
  for (let i = 0; i < 150; i++) {
    await sleep(200);
    state = peek((s) => ({ todo: relateTodo(s).length, pending: workPending(s.workDb), held: intake.leaseHeld(s.workDb, new Date()) }));
    if (state.todo === 0 && !state.pending && !state.held) break;
  }
  assert.deepEqual(state, { todo: 0, pending: false, held: false });
  assert.match(await drainLog(abHome), /ab work --drain/);
});

/** 后台进程先放开租约、再写日志，所以要等日志写出来再读。 */
async function drainLog(home: string): Promise<string> {
  let text = "";
  for (let i = 0; i < 50 && !text.includes("ab work --drain"); i++) {
    if (i) await sleep(200);
    text = readFileSync(join(home, "work.log"), "utf8");
  }
  return text;
}

/** 另起一个隔离库，配置同一个本机假服务；种子条目写在覆盖水位之前（回填才会判），再写几条水位之后的。 */
function freshHome(name: string, before: string[], after: string[]): string {
  const home = join(dir, name);
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, "embedding.json"), JSON.stringify({ baseUrl: `http://127.0.0.1:${port}/v1`, model: "fake-embed" }));
  writeFileSync(join(home, "extract.json"), JSON.stringify({ model: "fake-llm" }));
  const s = new Store(join(home, "store.db"), join(home, "index.db"));
  const pid = s.ensureProject("alpha");
  const put = (l: string) => s.remember(pid, null, false, { kind: "rule", text: `${BASE_TEXT} ${l}`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
  before.forEach(put);
  ensureRelateWatermark(s);
  after.forEach(put);
  s.close();
  return home;
}

async function settle(home: string): Promise<{ todo: number; pending: boolean; held: boolean }> {
  let state = { todo: -1, pending: true, held: true };
  for (let i = 0; i < 150; i++) {
    await sleep(200);
    state = peek((s) => ({ todo: relateTodo(s).length, pending: workPending(s.workDb), held: intake.leaseHeld(s.workDb, new Date()) }), home);
    if (state.todo === 0 && !state.pending && !state.held) break;
  }
  return state;
}

for (const [label, args, before, after] of [
  ["ab relate --backfill", ["relate", "--backfill"], ["甲", "乙"], []],
  ["无参 ab work", ["work"], ["甲"], ["乙"]],
] as const) {
  test(`端到端：${label} 持租约期间 ab remember，释放后拉起 --drain 判完`, async () => {
    const home = freshHome(`kick-${before.length}${after.length}`, [...before], [...after]);
    duringChat = async () => {
      const r = await ab(["remember", "--kind", "rule", "--text", `${BASE_TEXT} 期间写入`, "--summary", "A4 修复"], home);
      assert.equal(r.code, 0, r.err);
    };
    const r = await ab([...args], home);
    assert.equal(r.code, 0, r.err);
    assert.equal(duringChat, null, "模型请求时钩子已跑过（命令此刻持着租约）");
    const state = await settle(home);
    assert.deepEqual(state, { todo: 0, pending: false, held: false });
    assert.match(await drainLog(home), /ab work --drain/);
    const props = peek((s) => [...s.project().props.values()].filter((p) => p.text.includes("期间写入")), home);
    assert.equal(props.length, 1);
    assert.notEqual(props[0].judged, null, "期间写入的条目被判了");
  });
}

test("端到端：ab work --drain --dry-run 报错退出；纯 --drain 不扫 agy", async () => {
  const home = freshHome("drain-dry", ["甲"], []);
  const bad = await ab(["work", "--drain", "--dry-run"], home);
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /--drain/);
  assert.equal(bad.out.includes("没有待处理的会话"), false);

  const ok = await ab(["work", "--drain"], home);
  assert.equal(ok.code, 0, ok.err);
  assert.equal(/agy/.test(ok.out), false, `纯排空不扫 agy：${ok.out}`);
});

test("端到端：ab synthesize 真写入新条目后记请求标记", async () => {
  const sdir = join(dir, "synth");
  const srepo = join(sdir, "repo");
  const sreg = join(sdir, "repos");
  const shome = join(sdir, "home");
  for (const d of [join(srepo, "src"), sreg, shome]) mkdirSync(d, { recursive: true });
  const git = (...a: string[]) => new Promise<void>((res, rej) => {
    const c = spawn("git", ["-C", srepo, "-c", "user.name=v", "-c", "user.email=v@local", ...a]);
    c.on("close", (code) => (code === 0 ? res() : rej(new Error(`git ${a.join(" ")} 失败`))));
  });
  await git("init", "-qb", "main");
  writeFileSync(join(srepo, "src/m.ts"), "export const V = 1;\n");
  await git("add", ".");
  await git("commit", "-qm", "init");
  await git("checkout", "-qb", "feat");
  writeFileSync(join(srepo, "src/m.ts"), "export const V = 2;\n");
  await git("add", ".");
  await git("commit", "-qm", "bump");
  writeFileSync(join(sreg, "synthrepo.md"), `- 路径：\`${srepo}\`\n- 主干：\`main\`\n`);
  writeFileSync(join(sdir, "spec.md"), "# 定谱\n模块版本定为 2。\n");
  const synth = createServer(async (req, res) => {
    for await (const _ of req) { /* 读完 */ }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify({ candidates: [{ kind: "decision", text: "收口决定：模块版本定为 2", why: "A4 修复", anchors: ["src/m.ts"] }] }) } }], usage: { total_tokens: 5 } }));
  });
  await new Promise<void>((r) => synth.listen(0, "127.0.0.1", r));
  after(() => synth.close());
  writeFileSync(join(shome, "extract.json"), JSON.stringify({ baseUrl: `http://127.0.0.1:${(synth.address() as AddressInfo).port}/v1`, model: "fake-llm" }));
  const r = await new Promise<{ code: number; err: string }>((resolve) => {
    const c = spawn(process.execPath, [CLI, "synthesize", "synthrepo", "--spec", join(sdir, "spec.md"), "--diff-base", "main", "--json"], { cwd: srepo, env: { ...ENV, AB_HOME: shome, AB_REGISTRY: sreg } });
    let err = "";
    c.stderr.on("data", (d) => (err += d));
    c.on("close", (code) => resolve({ code: code ?? -1, err }));
    c.stdin.end("");
  });
  assert.equal(r.code, 0, r.err);
  assert.notEqual(peek((s) => intake.meta(s.workDb, "work_requested_seq"), shome), null, "synthesize 写入后记了请求标记");
});
