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
import { join } from "node:path";

import { Store, type Embedder } from "./store.ts";
import type { Chat, ChatMessage } from "./llm.ts";
import type { RememberBody } from "./l2.ts";
import * as intake from "./intake.ts";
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
  const r = await runWorkDrain(e.deps(chat), { ...DRAIN, drain: { deadline: new Date(e.clock.t + DRAIN_MAX_MS) } });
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
  await runWorkDrain(e.deps(chat), { ...DRAIN, drain: { deadline: new Date(e.clock.t + DRAIN_MAX_MS) } });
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
  await runWorkDrain(deps, { ...DRAIN, drain: { deadline: new Date(e.clock.t + DRAIN_MAX_MS) } });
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
  const r1 = await runWorkDrain(e.deps(chat), { ...DRAIN, drain: { deadline: new Date(e.clock.t + DRAIN_MAX_MS) } });
  assert.equal(chat.calls.length, DRAIN_MAX_MS / MIN, "每次调用 1 分钟，20 分钟上限内只做 20 次");
  assert.equal(r1.drain?.outcome, "capped");
  assert.equal(e.todo(), 5 * RELATE_BATCH);
  assert.equal(workPending(e.store.workDb), true, "标记还在，等巡检或下次触发");
  assert.equal(intake.leaseHeld(e.store.workDb, new Date(e.clock.t)), false);

  const r2 = await runWorkDrain(e.deps(chat), { ...DRAIN, drain: { deadline: new Date(e.clock.t + DRAIN_MAX_MS) } });
  assert.equal(r2.drain?.outcome, "empty");
  assert.equal(e.todo(), 0);
  assert.equal(workPending(e.store.workDb), false);
});

test("模型出错：不空转，留着标记退出", async () => {
  const e = env();
  for (let i = 0; i < 2 * RELATE_BATCH; i++) e.put(`n${i}`);
  requestWork(e.store);
  const chat = fakeChat(e.clock, { fail: true });
  const r = await runWorkDrain(e.deps(chat), { ...DRAIN, drain: { deadline: new Date(e.clock.t + DRAIN_MAX_MS) } });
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
const server = createServer(async (req: IncomingMessage, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  res.setHeader("content-type", "application/json");
  if (req.url === "/v1/embeddings") res.end(JSON.stringify({ data: body.input.map((t: string, index: number) => ({ index, embedding: vec(t) })) }));
  else if (req.url === "/v1/chat/completions") {
    relateCalls++;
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
function ab(args: string[]): Promise<{ out: string; err: string; code: number }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: repo, env: ENV });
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
  assert.match(readFileSync(join(abHome, "work.log"), "utf8"), /ab work --drain/);
});
