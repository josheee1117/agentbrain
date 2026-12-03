/**
 * 单 45：核验与到期标记当轮进排空（设计 §5.7）。代码变了以后，"与代码不符"、核验转正、到期归档都会改条目 fp，
 * 受影响主题的知识要在同一次后台处理里重算，不再等下一次触发。
 * 函数级用确定的假模型回复和可控时钟；CLI 级起本机假模型服务，真跑 `ab verify` 与它拉起的 `ab work --drain`。
 * 运行：node --test src/verify-into-drain.test.ts
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store, type Embedder } from "./store.ts";
import type { Chat, ChatMessage } from "./llm.ts";
import { relateInput, type MemberBody, type RememberBody } from "./l2.ts";
import { knowledgeTodo, publishKnowledge } from "./knowledge.ts";
import * as intake from "./intake.ts";
import { ensureRelateWatermark, runWork, runWorkDrain, workPending, type WorkDeps } from "./work.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-verify-drain-")));
process.env.HOME = base;
process.env.AB_REGISTRY = join(base, "repos");
mkdirSync(process.env.AB_REGISTRY);
let n = 0;

const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "单 45" };
const DRAIN = { sweep: false, dryRun: false, drainOnly: true } as const;
const flatEmbed: Embedder = Object.assign(async (texts: string[]) => texts.map(() => Float32Array.from([1, 0, 0])), { model: "fake-embed" });
const json = (o: object): ChatMessage => ({ role: "assistant", content: JSON.stringify(o) });

/** 核验模型：带工具的调用是核验（先搜一次代码，再给结论）；其余调用（关系、主题）回空结果。核验调用次数记在 verifyCalls。 */
type FakeChat = Chat & { verifyCalls: number; otherCalls: number };
function fakeChat(verdict: object): FakeChat {
  const f = (async (msgs: ChatMessage[], opts?: { tools?: unknown[] }) => {
    if (!opts?.tools) {
      f.otherCalls++;
      return { message: json({ results: [], candidates: [] }), tokens: 10 };
    }
    if (msgs.length === 2) {
      f.verifyCalls++;
      return { message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "search_code", arguments: JSON.stringify({ pattern: "VEC_MIN_SIM" }) } }] } as ChatMessage, tokens: 10 };
    }
    return { message: json(verdict), tokens: 10 };
  }) as FakeChat;
  f.verifyCalls = 0;
  f.otherCalls = 0;
  return f;
}
const CONTRADICTED = { verdict: "contradicted", evidence: [{ path: "store.ts", line_start: 1, line_end: 1, quote: "VEC_MIN_SIM = 0.45" }] };

function env() {
  const dir = join(base, `e${n++}`);
  mkdirSync(dir);
  const repo = join(dir, "alpha");
  mkdirSync(repo);
  writeFileSync(join(repo, "store.ts"), "const VEC_MIN_SIM = 0.45;\n");
  execFileSync("git", ["-C", repo, "init", "-q"]);
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "add", "."]);
  execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  const clock = { t: Date.parse("2026-12-02T00:00:00Z") };
  const put = (text: string, kind: "pitfall" | "rule" = "pitfall"): string =>
    store.remember(pid, null, false, { kind, text, confirmed: false, origin: "extract", basis: "agent_inference", evidence: [], source });
  const join_ = (entry: string, theme: string, title?: string) => {
    const p = store.project().props.get(entry)!;
    const body: MemberBody = { theme, op: "join", project_id: pid, reason: "夹具", model: "fixture", prompt_version: "v0", input: relateInput(p), ...(title ? { title } : {}) };
    store.commit([{ kind: "member", project_id: pid, session_id: null, target_id: entry, body }], () => {});
  };
  const events = (kind: string): { seq: number; target_id: string; body: Record<string, unknown> }[] =>
    (store.workDb.prepare("SELECT seq, target_id, body FROM events WHERE kind=? ORDER BY seq").all(kind) as { seq: number; target_id: string; body: string }[]).map((r) => ({ seq: r.seq, target_id: r.target_id, body: JSON.parse(r.body) }));
  const deps = (chat: Chat): WorkDeps => ({
    store, now: () => new Date(clock.t), chat: { chat, model: "fake-llm" }, embedder: flatEmbed,
    registry: [{ name: "alpha", path: repo }], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name),
  });
  /** 两条条目进同一个主题，知识版本已生成；存量条目放在覆盖水位之前，关系判定不会去碰。 */
  const seeded = () => {
    const a = put("向量门槛 VEC_MIN_SIM 是 0.35");
    const b = put("向量门槛调整要先看 VEC_MIN_SIM 的用法", "rule");
    ensureRelateWatermark(store);
    join_(a, "th000001", "向量门槛");
    join_(b, "th000001");
    for (const t of knowledgeTodo(store.project())) publishKnowledge(store, t.id, { fence: () => {} });
    return { a, b };
  };
  return { store, dir, repo, pid, clock, put, events, deps, seeded };
}

test("巡检：核验写下“与代码不符”后，同一次 runWork 结束时所在主题已有新的 derive（seq 大于核验事件）", async () => {
  const e = env();
  const { a } = e.seeded();
  const versions = e.events("derive").length;
  assert.equal(versions, 1, "夹具已生成一版知识");
  const chat = fakeChat(CONTRADICTED);
  const r = await runWork(e.deps(chat), { sweep: true, dryRun: false, changeScan: false });
  assert.equal(r.verify.contradicted, 1);
  assert.equal(e.store.project().props.get(a)!.stale?.refs.length, 1, "条目被标与代码不符");
  const verify = e.events("verify").filter((v) => v.target_id === a);
  assert.equal(verify.length, 1);
  const derives = e.events("derive");
  assert.equal(derives.length, 2, "同一次巡检里主题重算出新版");
  assert.ok(derives[1].seq > verify[0].seq, "新版在核验事件之后");
  assert.equal(derives[1].body.theme, "th000001");
  assert.equal(e.store.project().themes.get("th000001")!.dirty, false);
  e.store.close();
});

test("排空：核验队列有到期项时先核验、再重算主题知识（同一进程同一租约）", async () => {
  const e = env();
  const { a } = e.seeded();
  e.store.queueReverify([a], new Date(e.clock.t));
  const chat = fakeChat(CONTRADICTED);
  const r = await runWorkDrain(e.deps(chat), DRAIN);
  assert.equal(r.drain?.outcome, "empty");
  assert.equal(chat.verifyCalls, 1, "排空里核验了队列项");
  assert.equal(r.verify.contradicted, 1);
  assert.equal(intake.queuedReverify(e.store.workDb).has(a), false, "核验完出队");
  const verify = e.events("verify").find((v) => v.target_id === a)!;
  const derives = e.events("derive");
  assert.equal(derives.length, 2);
  assert.ok(derives[1].seq > verify.seq, "先核验后重算");
  assert.equal(intake.leaseHeld(e.store.workDb, new Date(e.clock.t)), false);
  e.store.close();
});

test("排空：核验队列为空时不调核验模型，也不顺手核验没入队的未确认条目", async () => {
  const e = env();
  e.seeded();
  e.put("另一条未确认的坑 VEC_MIN_SIM");
  const chat = fakeChat(CONTRADICTED);
  const r = await runWorkDrain(e.deps(chat), DRAIN);
  assert.equal(chat.verifyCalls, 0);
  assert.equal(r.verify.contradicted + r.verify.verified + r.verify.inconclusive, 0);
  assert.equal(e.events("verify").length, 0);
  e.store.close();
});

test("排空：队列比单次核验上限（3 条）长时一次排空核完，后入队的不被排在前面的挤住", async () => {
  const e = env();
  const extra = Array.from({ length: 4 }, (_, i) => e.put(`队列里的坑 ${i} VEC_MIN_SIM`)); // 先写，覆盖水位之后关系判定不去碰
  e.seeded();
  e.store.queueReverify(extra, new Date(e.clock.t));
  const chat = fakeChat({ verdict: "inconclusive", evidence: [] });
  const r = await runWorkDrain(e.deps(chat), DRAIN);
  assert.equal(chat.verifyCalls, 4, "4 条全核了，不止 MAX_VERIFY_PER_RUN");
  assert.equal(r.verify.inconclusive, 4);
  assert.equal(intake.queuedReverify(e.store.workDb).size, 0);
  assert.equal(r.drain?.outcome, "empty");
  e.store.close();
});

test("排空：队列里没有可核验的项（已失效）时出队，同样不调核验模型", async () => {
  const e = env();
  const { b } = e.seeded();
  e.store.queueReverify([b], new Date(e.clock.t)); // 规则不走代码核验
  const chat = fakeChat(CONTRADICTED);
  await runWorkDrain(e.deps(chat), DRAIN);
  assert.equal(chat.verifyCalls, 0);
  assert.equal(intake.queuedReverify(e.store.workDb).size, 0);
  e.store.close();
});

// ---------- CLI：ab verify 入队、手工核验后叫醒后台 ----------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const CLI = join(import.meta.dirname, "cli.ts");

/** 本机假模型服务：核验调用先要一次 search_code 再给结论，结论由 verdictOf() 决定；向量全相同。 */
let verdictOf: () => object = () => CONTRADICTED_CLI;
const CONTRADICTED_CLI = { verdict: "contradicted", evidence: [{ path: "中文.ts", line_start: 20, line_end: 20, quote: "CACHE_LIMIT = 99" }] };
let modelCalls = 0;
const server = createServer(async (req, res) => {
  let raw = "";
  for await (const c of req) raw += c;
  const body = JSON.parse(raw || "{}");
  res.setHeader("content-type", "application/json");
  if (req.url === "/v1/embeddings") return void res.end(JSON.stringify({ data: body.input.map((_: string, index: number) => ({ index, embedding: [1, 0, 0] })) }));
  if (req.url !== "/v1/chat/completions") return void res.writeHead(404).end("{}");
  modelCalls++;
  if (!body.tools) return void res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify({ results: [], candidates: [] }) } }], usage: { total_tokens: 1 } }));
  const searched = (body.messages as { role: string }[]).some((m) => m.role === "tool");
  const message = searched
    ? { role: "assistant", content: JSON.stringify(verdictOf()) }
    : { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "search_code", arguments: JSON.stringify({ pattern: "CACHE_LIMIT" }) } }] };
  res.end(JSON.stringify({ choices: [{ message }], usage: { total_tokens: 1 } }));
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
after(() => server.close());
const port = (server.address() as AddressInfo).port;

function cliEnv() {
  const dir = join(base, `cli${n++}`);
  const home = join(dir, "ab");
  const repo = join(dir, "repo");
  const regs = join(dir, "repos");
  const fake = join(dir, "home");
  const bin = join(dir, "bin");
  for (const d of [home, repo, regs, fake, bin]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "security"), "#!/bin/sh\necho fixture-key\n"); // 钥匙串里的假密钥
  chmodSync(join(bin, "security"), 0o755);
  writeFileSync(join(home, "embedding.json"), JSON.stringify({ baseUrl: `http://127.0.0.1:${port}/v1`, model: "fake-embed" }));
  writeFileSync(join(home, "extract.json"), JSON.stringify({ baseUrl: `http://127.0.0.1:${port}/v1`, model: "fake-llm" }));
  writeFileSync(join(regs, "sample.md"), `- 路径：\`${repo}\`\n- 主干：\`main\`\n`);
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { encoding: "utf8" }).trim();
  git("init", "-qb", "main");
  const lines = Array.from({ length: 40 }, (_, i) => `// filler row ${i + 1}`);
  lines[19] = "const CACHE_LIMIT = 42;";
  const write = (l: string[]) => writeFileSync(join(repo, "中文.ts"), l.join("\n") + "\n");
  write(lines);
  git("add", ".");
  git("commit", "-qm", "base");
  const baseHead = git("rev-parse", "HEAD");
  const changeCode = () => { lines[19] = "const CACHE_LIMIT = 99;"; write(lines); git("add", "."); git("commit", "-qm", "改常量"); };
  const env = { ...process.env, AB_HOME: home, AB_REGISTRY: regs, HOME: fake, PATH: `${bin}:${process.env.PATH}` };
  const ab = (args: string[]) => new Promise<{ out: string; err: string; code: number }>((resolve) => {
    const c = spawn(process.execPath, [CLI, ...args], { cwd: repo, env });
    let out = "", err = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (err += d));
    c.on("close", (code) => resolve({ out, err, code: code ?? -1 }));
    c.stdin.end("");
  });
  const peek = <T>(f: (s: Store) => T): T => {
    const s = new Store(join(home, "store.db"), join(home, "index.db"));
    try { return f(s); } finally { s.close(); }
  };
  /** 一条已核验过的确认条目（代码证据在 CACHE_LIMIT = 42 那一行）和同主题的另一条，知识版本已生成。 */
  const seeded = () => {
    const s = new Store(join(home, "store.db"), join(home, "index.db"));
    const pid = s.ensureProject("sample");
    const mk = (text: string, confirmed: boolean) => s.remember(pid, null, false, { kind: "note", text, confirmed, origin: confirmed ? "manual" : "extract", basis: "agent_inference", evidence: [], source });
    const a = mk("缓存常量 CACHE_LIMIT 是 42", true);
    const b = mk("缓存常量改动要同步文档", false);
    ensureRelateWatermark(s);
    s.commit([{ kind: "verify", project_id: pid, session_id: null, target_id: a, body: { outcome: "verified", head: baseHead, refs: [{ path: "中文.ts", line_start: 20, line_end: 20, quote: "CACHE_LIMIT = 42" }] } }], () => {});
    for (const [id, title] of [[a, "缓存常量"], [b, undefined]] as const) {
      const p = s.project().props.get(id)!;
      const body: MemberBody = { theme: "th000001", op: "join", project_id: pid, reason: "夹具", model: "fixture", prompt_version: "v0", input: relateInput(p), ...(title ? { title } : {}) };
      s.commit([{ kind: "member", project_id: pid, session_id: null, target_id: id, body }], () => {});
    }
    for (const t of knowledgeTodo(s.project())) publishKnowledge(s, t.id, { fence: () => {} });
    s.close();
    return { a, b };
  };
  const requested = () => peek((s) => Number(intake.meta(s.workDb, "work_requested_seq") ?? 0));
  const settled = async () => {
    for (let i = 0; i < 100; i++) {
      await sleep(200);
      const st = peek((s) => ({ pending: workPending(s.workDb), held: intake.leaseHeld(s.workDb, new Date()), queued: intake.queuedReverify(s.workDb).size }));
      if (existsSync(join(home, "work.log")) && !st.pending && !st.held && st.queued === 0) return;
    }
    throw new Error("后台排空没有收敛");
  };
  return { home, repo, ab, peek, seeded, changeCode, requested, settled };
}

test("ab verify --changed 入队后登记“有活”并拉起 drain：drain 先核验，再重算主题", async () => {
  verdictOf = () => CONTRADICTED_CLI;
  const c = cliEnv();
  const { a } = c.seeded();
  c.changeCode();
  assert.equal(c.requested(), 0);
  const r = await c.ab(["verify", "--changed", "sample"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /入队 1/);
  assert.ok(c.requested() > 0, "入队登记了有活标记");
  await c.settled();
  assert.match(readFileSync(join(c.home, "work.log"), "utf8"), /ab work --drain|排空/, "拉起了 ab work --drain");
  const verify = c.peek((s) => (s.workDb.prepare("SELECT seq FROM events WHERE kind='verify' AND target_id=? ORDER BY seq DESC").get(a) as { seq: number }).seq);
  const derives = c.peek((s) => s.workDb.prepare("SELECT seq FROM events WHERE kind='derive' ORDER BY seq").all() as { seq: number }[]);
  assert.equal(derives.length, 2);
  assert.ok(derives[1].seq > verify, "主题新版在核验事件之后");
  assert.equal(c.peek((s) => s.project().props.get(a)!.stale?.refs.length), 1);
});

test("ab verify --changed --dry-run 与入队数为 0 时不登记、不拉后台", async () => {
  const c = cliEnv();
  c.seeded();
  c.changeCode();
  const dry = await c.ab(["verify", "--changed", "sample", "--dry-run"]);
  assert.equal(dry.code, 0, dry.err);
  assert.equal(c.requested(), 0);
  const quiet = cliEnv();
  quiet.seeded(); // 代码没变：预筛后入队 0
  const none = await quiet.ab(["verify", "--changed", "sample"]);
  assert.match(none.out, /入队 0/);
  assert.equal(quiet.requested(), 0);
  await sleep(300);
  assert.equal(existsSync(join(quiet.home, "work.log")), false, "没拉后台");
});

test("ab verify --changed：本次没新入队但之前留下的入队项还在，同样拉起 drain 把它们核完", async () => {
  verdictOf = () => CONTRADICTED_CLI;
  const c = cliEnv();
  const { a } = c.seeded();
  c.changeCode();
  c.peek((s) => s.queueReverify([a], new Date())); // 上一次没核完留下的
  const r = await c.ab(["verify", "--changed", "sample"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /入队 0/);
  assert.ok(c.requested() > 0, "队列里还有项，登记有活");
  await c.settled();
  assert.equal(c.peek((s) => s.project().props.get(a)!.stale?.refs.length), 1, "留下的项被 drain 核验了");
});

test("ab verify <id> 写下结论后 work_requested_seq 前进；没写事件（证据不足）不登记", async () => {
  const c = cliEnv();
  const { b } = c.seeded();
  verdictOf = () => ({ verdict: "inconclusive", evidence: [] });
  const none = await c.ab(["verify", b.slice(0, 8)]);
  assert.equal(none.code, 0, none.err);
  assert.equal(c.requested(), 0, "没写事件，不登记");
  verdictOf = () => ({ verdict: "verified", evidence: [{ path: "中文.ts", line_start: 20, line_end: 20, quote: "CACHE_LIMIT = 42" }] });
  const before = c.requested();
  const r = await c.ab(["verify", b.slice(0, 8)]);
  assert.equal(r.code, 0, r.err);
  assert.ok(c.requested() > before, "写下核验结论后登记有活");
  await c.settled();
});
