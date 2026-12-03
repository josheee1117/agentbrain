/**
 * 单 52 修单 45 / 41 向外审查（审查 50 的 P1a–P6）见文件后半部分；下面是单 45 原有说明。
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
import { ensureRelateWatermark, kickWork, requestVerifyWork, requestWork, runWork, runWorkDrain, workPending, type WorkDeps } from "./work.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-verify-drain-")));
process.env.HOME = base;
process.env.AB_REGISTRY = join(base, "repos");
mkdirSync(process.env.AB_REGISTRY);
let n = 0;

const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "单 45" };
const DRAIN = { sweep: false, dryRun: false, drainOnly: true } as const;
const flatEmbed: Embedder = Object.assign(async (texts: string[]) => texts.map(() => Float32Array.from([1, 0, 0])), { model: "fake-embed" });
const json = (o: object): ChatMessage => ({ role: "assistant", content: JSON.stringify(o) });

/**
 * 核验模型：带工具的调用是核验（先搜一次代码，再给结论）；其余调用（关系、主题）回空结果。核验调用次数记在 verifyCalls。
 * 条目文本里带 item-N 的按 N 记尝试次数（attempts）；fail 里的条目让模型报错；onVerify 在每次核验开始时调（可推进时钟、抢租约、入队）；
 * order 按调用先后记 "verify" / "other"；relation 不空时，关系题里有邻居就判成该关系（指向 m1）。
 */
type FakeChat = Chat & { verifyCalls: number; otherCalls: number; attempts: Record<string, number>; order: string[] };
function fakeChat(verdict: object, o: { fail?: string[]; onVerify?: (item: string, n: number) => void; relation?: string } = {}): FakeChat {
  const f = (async (msgs: ChatMessage[], opts?: { tools?: unknown[] }) => {
    const text = msgs.map((m) => m.content ?? "").join("\n");
    if (!opts?.tools) {
      f.otherCalls++;
      f.order.push("other");
      if (text.includes("## q1") && (msgs[0].content ?? "").includes("new_themes")) {
        const qs = (msgs[1].content ?? "").split("## ").slice(1);
        return { message: json({ results: qs.map((_, i) => ({ id: `q${i + 1}`, themes: [], new_themes: [], reason: "假模型" })) }), tokens: 10 };
      }
      if (text.includes("## q1")) {
        const qs = (msgs[1].content ?? "").split("## ").slice(1);
        const results = qs.map((q, i) => ({ id: `q${i + 1}`, relations: [q.includes("m1:") && o.relation ? { relation: o.relation, target: "m1", reason: "假模型" } : { relation: "unrelated", target: null, reason: "假模型" }] }));
        return { message: json({ results }), tokens: 10 };
      }
      return { message: json({ results: [], candidates: [] }), tokens: 10 };
    }
    if (msgs.length === 2) {
      const item = /item-\d+/.exec(text)?.[0] ?? "";
      f.verifyCalls++;
      f.order.push("verify");
      f.attempts[item] = (f.attempts[item] ?? 0) + 1;
      o.onVerify?.(item, f.verifyCalls);
      if (o.fail?.includes(item)) throw new Error("模型 500");
      return { message: { role: "assistant", content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "search_code", arguments: JSON.stringify({ pattern: "VEC_MIN_SIM" }) } }] } as ChatMessage, tokens: 10 };
    }
    return { message: json(verdict), tokens: 10 };
  }) as FakeChat;
  f.verifyCalls = 0;
  f.otherCalls = 0;
  f.attempts = {};
  f.order = [];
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
  const meta = (key: string): number => Number(intake.meta(store.workDb, key) ?? 0);
  const items = (count: number): string[] => Array.from({ length: count }, (_, i) => put(`队列里的坑 item-${i} VEC_MIN_SIM`)); // 先写：覆盖水位之后关系判定不去碰
  /** 和 ab verify --changed 真入队一样：进队列并登记核验唤醒。 */
  const enqueue = (ids: string[]) => { store.queueReverify(ids, new Date(clock.t)); requestVerifyWork(store); };
  /** 已经排空过一次的库（work_done_seq 不为 0，正式库的常态）：新库 done 为 0 会让 events.seq 碰巧大于它，掩盖唤醒丢失。 */
  const primed = async (count = 0) => {
    const ids = items(count);
    const x = seeded();
    requestWork(store);
    await runWorkDrain(deps(fakeChat(CONTRADICTED)), DRAIN);
    assert.ok(meta("work_done_seq") > 0, "夹具库先排空过一次");
    assert.equal(workPending(store.workDb), false);
    return { ...x, ids };
  };
  const takeover = (): (() => void) & { took: () => string | null } => {
    let other: string | null = null;
    const f = () => { clock.t += 11 * 60_000; other ??= intake.acquireLease(store.workDb, new Date(clock.t)); };
    return Object.assign(f, { took: () => other });
  };
  return { store, dir, repo, pid, clock, put, events, deps, seeded, meta, items, enqueue, primed, takeover };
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
  e.enqueue([a]);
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
  e.enqueue(extra);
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
  e.enqueue([b]); // 规则不走代码核验
  const chat = fakeChat(CONTRADICTED);
  await runWorkDrain(e.deps(chat), DRAIN);
  assert.equal(chat.verifyCalls, 0);
  assert.equal(intake.queuedReverify(e.store.workDb).size, 0);
  e.store.close();
});

// ---------- 单 52：审查 50 的函数级复现（P1b、P2、P3、P4、P6）；测试库都先排空过一次 ----------

const MIN = 60_000;
const verifyCount = (e: ReturnType<typeof env>) => e.events("verify").length;

test("P1b 排空进行中（向量同步期间）又有 ab verify --changed 入队：同一次排空里被核验，不丢活", async () => {
  const e = env();
  const { a } = await e.primed();
  e.put("向量同步期间才来的新条目 VEC_MIN_SIM"); // 有待判条目，关系判定会去同步向量
  requestWork(e.store);
  let fired = false;
  const embed: Embedder = Object.assign(async (texts: string[]) => {
    if (!fired) { fired = true; e.enqueue([a]); }
    return texts.map(() => Float32Array.from([1, 0, 0]));
  }, { model: "fake-embed" });
  const chat = fakeChat(CONTRADICTED);
  const r = await runWorkDrain({ ...e.deps(chat), embedder: embed }, DRAIN);
  assert.ok(fired, "入队发生在排空途中");
  assert.equal(chat.verifyCalls, 1);
  assert.equal(intake.queuedReverify(e.store.workDb).size, 0);
  assert.equal(r.drain?.outcome, "empty");
  assert.equal(workPending(e.store.workDb), false);
  assert.equal(e.meta("verify_done_gen"), e.meta("verify_requested_gen"));
  e.store.close();
});

test("P1a 核验请求计数单独记：已排空的库里入队后 workPending 为真，持租者放租约后一次排空就核完", async () => {
  const e = env();
  const { a } = await e.primed();
  const holder = intake.acquireLease(e.store.workDb, new Date(e.clock.t));
  assert.ok(holder);
  e.enqueue([a]);
  let spawns = 0;
  assert.equal(kickWork(e.store.workDb, new Date(e.clock.t), () => spawns++), "held");
  intake.releaseLease(e.store.workDb, holder);
  assert.equal(workPending(e.store.workDb), true, "持租期间的入队没有丢");
  assert.equal(e.meta("work_requested_seq"), e.meta("work_done_seq"), "events 水位没动：旧实现就是这里看不见");
  const chat = fakeChat(CONTRADICTED);
  await runWorkDrain(e.deps(chat), DRAIN);
  assert.equal(chat.verifyCalls, 1);
  assert.equal(workPending(e.store.workDb), false);
  e.store.close();
});

test("P2a 排空核验时租约被接管：旧进程立刻收手，不写 verify、不删队列、不再调模型", async () => {
  const e = env();
  const { ids } = await e.primed(4);
  e.enqueue(ids);
  const took = e.takeover();
  const chat = fakeChat(CONTRADICTED, { onVerify: (_, n) => { if (n === 1) took(); } });
  const before = verifyCount(e);
  const r = await runWorkDrain(e.deps(chat), DRAIN);
  assert.ok(took.took(), "另一进程接管了租约");
  assert.equal(chat.verifyCalls, 1, "失租后不再核下一条");
  assert.equal(verifyCount(e), before, "旧进程写下 0 条 verify");
  assert.equal(intake.queuedReverify(e.store.workDb).size, 4, "队列不被误删");
  assert.equal(r.drain?.outcome, "errors");
  assert.ok(r.problems.some((x) => x.includes("接管")), r.problems.join("|"));
  assert.equal(workPending(e.store.workDb), true);
  e.store.close();
});

test("P2b 巡检核验时租约被接管：旧进程不写 verify，也不再跑生命周期（0 条 archive）", async () => {
  const e = env();
  await e.primed(1);
  e.clock.t += 20 * 86_400_000; // 抽取草稿都满 14 天零采纳：生命周期会去归档
  const took = e.takeover();
  const chat = fakeChat(CONTRADICTED, { onVerify: (_, n) => { if (n === 1) took(); } });
  const lastRun = intake.meta(e.store.workDb, "last_run");
  const before = e.events("verify").length + e.events("archive").length;
  const r = await runWorkDrain(e.deps(chat), { sweep: true, dryRun: false, changeScan: false });
  assert.ok(took.took());
  assert.equal(chat.verifyCalls, 1);
  assert.equal(e.events("verify").length + e.events("archive").length, before, "旧进程写下 0 条 verify / archive");
  assert.equal(r.lifecycle, undefined, "失租后不跑生命周期");
  assert.equal(intake.meta(e.store.workDb, "last_run"), lastRun, "last_run 不能由旧进程更新");
  e.store.close();
});

test("P3a 一条核验出错留队：同进程只试一次，其余照常核完，outcome 如实是 errors，核验水位不推", async () => {
  const e = env();
  const { ids } = await e.primed(7);
  e.enqueue(ids);
  const chat = fakeChat({ verdict: "inconclusive", evidence: [] }, { fail: ["item-0"] });
  const r = await runWorkDrain(e.deps(chat), DRAIN);
  assert.equal(chat.attempts["item-0"], 1, "失败项同进程不重打");
  assert.equal(r.verify.errors, 1);
  assert.equal(r.verify.inconclusive, 6);
  assert.equal(intake.queuedReverify(e.store.workDb).size, 1, "只剩出错的那条");
  assert.equal(r.drain?.outcome, "errors");
  assert.ok(e.meta("verify_done_gen") < e.meta("verify_requested_gen"), "没干净做完，不推核验水位");
  assert.equal(workPending(e.store.workDb), true);
  e.store.close();
});

test("P3b 队首 3 条出错也不饿死后面的好项", async () => {
  const e = env();
  const { ids } = await e.primed(7);
  e.enqueue(ids);
  const chat = fakeChat({ verdict: "inconclusive", evidence: [] }, { fail: ["item-0", "item-1", "item-2"] });
  const r = await runWorkDrain(e.deps(chat), DRAIN);
  assert.equal(r.verify.inconclusive, 4, "后 4 条好项都核了");
  assert.equal(r.verify.errors, 3);
  assert.equal(intake.queuedReverify(e.store.workDb).size, 3);
  assert.equal(r.drain?.outcome, "errors");
  e.store.close();
});

test("P3c 核验期间又入队：按核验请求计数再来一轮，新入队的当轮也核完，不因队列没变短提前停", async () => {
  const e = env();
  const { ids } = await e.primed(6);
  e.enqueue(ids.slice(0, 3));
  const chat = fakeChat({ verdict: "inconclusive", evidence: [] }, { onVerify: (_, n) => { if (n === 1) e.enqueue(ids.slice(3)); } });
  const r = await runWorkDrain(e.deps(chat), DRAIN);
  assert.equal(chat.verifyCalls, 6);
  assert.equal(intake.queuedReverify(e.store.workDb).size, 0);
  assert.equal(r.drain?.outcome, "empty");
  assert.equal(e.meta("verify_done_gen"), e.meta("verify_requested_gen"));
  e.store.close();
});

test("P6 每进程最多核 10 条：12 条队列只核 10 条，outcome 是 capped，核验水位不推，剩下的留给下次", async () => {
  const e = env();
  const { ids } = await e.primed(12);
  e.enqueue(ids);
  const chat = fakeChat({ verdict: "inconclusive", evidence: [] });
  const r = await runWorkDrain(e.deps(chat), DRAIN);
  assert.equal(chat.verifyCalls, 10);
  assert.equal(intake.queuedReverify(e.store.workDb).size, 2);
  assert.equal(r.drain?.outcome, "capped");
  assert.ok(e.meta("verify_done_gen") < e.meta("verify_requested_gen"));
  assert.equal(workPending(e.store.workDb), true);
  const next = fakeChat({ verdict: "inconclusive", evidence: [] });
  const r2 = await runWorkDrain(e.deps(next), DRAIN);
  assert.equal(next.verifyCalls, 2, "下一个进程接着核");
  assert.equal(r2.drain?.outcome, "empty");
  assert.equal(workPending(e.store.workDb), false);
  e.store.close();
});

test("P6 新写入的重算排在核验之前：积压的核验队列饿不死手工写入", async () => {
  const e = env();
  const { ids } = await e.primed(12);
  e.enqueue(ids);
  e.put("排空期间新记的条目 VEC_MIN_SIM");
  requestWork(e.store);
  const chat = fakeChat({ verdict: "inconclusive", evidence: [] });
  await runWorkDrain(e.deps(chat), DRAIN);
  assert.ok(chat.otherCalls > 0, "新条目的关系判定做了");
  assert.equal(chat.order.indexOf("other") < chat.order.indexOf("verify"), true, "关系判定先于核验");
  e.store.close();
});

test("没人请求核验时排空不核验（普通写入触发的排空不消费队列），--session 拉起的进程即使有请求也不核验", async () => {
  const e = env();
  const { ids } = await e.primed(2);
  e.store.queueReverify(ids, new Date(e.clock.t)); // 队列里有项，但没有核验请求
  const idle = fakeChat(CONTRADICTED);
  await runWorkDrain(e.deps(idle), DRAIN);
  assert.equal(idle.verifyCalls, 0);
  assert.equal(intake.queuedReverify(e.store.workDb).size, 2);
  requestVerifyWork(e.store);
  const hook = fakeChat(CONTRADICTED);
  await runWorkDrain(e.deps(hook), { sweep: false, dryRun: false, session: { host: "claude", session_id: "00000000-0000-0000-0000-000000000000" } });
  assert.equal(hook.verifyCalls, 0, "钩子拉起的进程不替别的项目清队列");
  assert.equal(intake.queuedReverify(e.store.workDb).size, 2);
  assert.equal(workPending(e.store.workDb), true);
  e.store.close();
});

test("P4 巡检先判关系、后跑生命周期：满 14 天的待判草稿先被判成“替代已确认条目”，不被先归档", async () => {
  const e = env();
  const c = e.put("已确认的旧规则 VEC_MIN_SIM", "pitfall");
  e.store.lifecycle("confirm", c, null);
  ensureRelateWatermark(e.store);
  const d = e.put("满 14 天还没判关系的草稿 VEC_MIN_SIM");
  e.clock.t += 20 * 86_400_000;
  requestWork(e.store);
  const chat = fakeChat(CONTRADICTED, { relation: "supersedes" });
  const r = await runWorkDrain(e.deps(chat), { sweep: true, dryRun: false, changeScan: false });
  assert.ok(chat.otherCalls > 0, "待判草稿先过了关系判定");
  assert.equal(e.events("archive").some((x) => x.target_id === d && x.body.reason === "expired"), false, "草稿没被生命周期先归档");
  assert.equal(e.store.project().props.get(d)!.state, "active");
  assert.ok(r.relate.supersedes > 0);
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
  const requested = () => peek((s) => Number(intake.meta(s.workDb, "verify_requested_gen") ?? 0));
  const requestedWork = () => peek((s) => Number(intake.meta(s.workDb, "work_requested_seq") ?? 0));
  const settled = async () => {
    for (let i = 0; i < 100; i++) {
      await sleep(200);
      const st = peek((s) => ({ pending: workPending(s.workDb), held: intake.leaseHeld(s.workDb, new Date()), queued: intake.queuedReverify(s.workDb).size }));
      if (existsSync(join(home, "work.log")) && !st.pending && !st.held && st.queued === 0) return;
    }
    throw new Error("后台排空没有收敛");
  };
  return { home, repo, ab, peek, seeded, changeCode, requested, requestedWork, settled, git };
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

test("P5b ab verify --changed：本次没新入队、只是之前留下的入队项还在：不登记、不拉后台（卡死的队列不会每次拉进程）", async () => {
  verdictOf = () => CONTRADICTED_CLI;
  const c = cliEnv();
  const { a } = c.seeded();
  c.changeCode();
  c.peek((s) => s.queueReverify([a], new Date())); // 上一次没核完留下的
  for (let i = 0; i < 2; i++) {
    const r = await c.ab(["verify", "--changed", "sample", "--json"]);
    assert.equal(r.code, 0, r.err);
    const j = JSON.parse(r.out);
    assert.equal(j.enqueued, 0);
    assert.equal(j.skipped.already_queued, 1);
  }
  assert.equal(c.requested(), 0, "没有真入队，不抬核验请求");
  await sleep(500);
  assert.equal(existsSync(join(c.home, "work.log")), false, "没拉后台");
});

test("P5a ab verify --changed --ref <非主干>：入队但不登记、不拉只认主干的 drain（队列留着，不被静默清空）", async () => {
  const c = cliEnv();
  c.seeded();
  c.git("checkout", "-qb", "feat");
  c.changeCode();
  c.git("checkout", "-q", "main");
  const r = await c.ab(["verify", "--changed", "sample", "--ref", "feat", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).enqueued, 1);
  assert.equal(c.requested(), 0);
  await sleep(500);
  assert.equal(existsSync(join(c.home, "work.log")), false, "没拉后台");
  assert.equal(c.peek((s) => intake.queuedReverify(s.workDb).size), 1, "队列项还在");
});

test("P1a 已排空的库里，别的进程持租期间 ab verify --changed 入队：请求不丢，持租者放手后一次 ab work --drain 核完并在 work.log 打出代码核验行", async () => {
  verdictOf = () => CONTRADICTED_CLI;
  const c = cliEnv();
  const { a } = c.seeded();
  c.peek((s) => requestWork(s));
  const prime = await c.ab(["work", "--drain"]);
  assert.equal(prime.code, 0, prime.err);
  assert.ok(c.peek((s) => Number(intake.meta(s.workDb, "work_done_seq") ?? 0)) > 0, "先排空过一次");
  c.changeCode();
  const holder = c.peek((s) => intake.acquireLease(s.workDb, new Date()));
  assert.ok(holder);
  const r = await c.ab(["verify", "--changed", "sample", "--json"]);
  assert.equal(r.code, 0, r.err);
  assert.equal(JSON.parse(r.out).enqueued, 1);
  c.peek((s) => intake.releaseLease(s.workDb, holder));
  assert.equal(c.requested(), 1);
  assert.equal(c.peek((s) => workPending(s.workDb)), true, "持租期间的入队没丢");
  assert.equal(existsSync(join(c.home, "work.log")), false, "持租期间不拉新进程");
  const drain = await c.ab(["work", "--drain"]);
  assert.equal(drain.code, 0, drain.err);
  assert.match(drain.out, /代码核验: 转正 0，与代码不符 1/);
  assert.equal(c.peek((s) => workPending(s.workDb)), false);
  assert.equal(c.peek((s) => s.project().props.get(a)!.stale?.refs.length), 1);
});

test("ab verify <id> 写下结论后 work_requested_seq 前进；没写事件（证据不足）不登记", async () => {
  const c = cliEnv();
  const { b } = c.seeded();
  verdictOf = () => ({ verdict: "inconclusive", evidence: [] });
  const none = await c.ab(["verify", b.slice(0, 8)]);
  assert.equal(none.code, 0, none.err);
  assert.equal(c.requestedWork(), 0, "没写事件，不登记");
  verdictOf = () => ({ verdict: "verified", evidence: [{ path: "中文.ts", line_start: 20, line_end: 20, quote: "CACHE_LIMIT = 42" }] });
  const before = c.requestedWork();
  const r = await c.ab(["verify", b.slice(0, 8)]);
  assert.equal(r.code, 0, r.err);
  assert.ok(c.requestedWork() > before, "写下核验结论后登记有活");
  await c.settled();
});
