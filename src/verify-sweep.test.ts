/**
 * 单 56：代码变更核验只在 30 分钟一次的巡检（ab work --sweep）和手动 ab verify --changed --run / ab verify <id> 里做，后台排空不碰核验队列。
 * 时延目标：代码变更入队后，下一次巡检开始处理，每轮最多核验 10 条，积压按巡检轮次消化。
 * 函数级用确定的假模型回复和可控时钟；CLI 级起本机假模型服务，真跑 `ab verify`、`ab work --sweep`。
 * 运行：node --test src/verify-sweep.test.ts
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
import { WorkFailure, type Chat, type ChatMessage } from "./llm.ts";
import { relateInput, type MemberBody, type RememberBody } from "./l2.ts";
import { knowledgeTodo, publishKnowledge } from "./knowledge.ts";
import * as intake from "./intake.ts";
import { ensureRelateWatermark, requestWork, runWork, runWorkDrain, verifyQueuedForProject, workPending, MAX_VERIFY_PER_RUN, type WorkDeps } from "./work.ts";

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
 * order 按调用先后记 "verify" / "other"；relation 不空时，关系题里有邻居就判成该关系（指向 m1）；failOther 让关系 / 主题 / 知识调用都报错。
 */
type FakeChat = Chat & { verifyCalls: number; otherCalls: number; attempts: Record<string, number>; order: string[] };
function fakeChat(verdict: object, o: { fail?: string[]; onVerify?: (item: string, n: number) => void; relation?: string; failOther?: boolean } = {}): FakeChat {
  const f = (async (msgs: ChatMessage[], opts?: { tools?: unknown[] }) => {
    const text = msgs.map((m) => m.content ?? "").join("\n");
    if (!opts?.tools) {
      f.otherCalls++;
      f.order.push("other");
      if (o.failOther) throw new Error("关系模型 500");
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
  const put = (text: string, kind: "pitfall" | "rule" = "pitfall"): string => {
    const id = store.remember(pid, null, false, { kind, text, confirmed: false, origin: "extract", basis: "agent_inference", evidence: [], source });
    // 事件时间也从假时钟来，不和真实时钟混用
    store.workDb.prepare("UPDATE events SET ts=? WHERE id=?").run(new Date(clock.t).toISOString(), id);
    return id;
  };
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
  /** 和 ab verify --changed 真入队一样：只进队列，不登记任何唤醒。 */
  const enqueue = (ids: string[]) => store.queueReverify(ids, new Date(clock.t));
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

const SWEEP = { sweep: true, dryRun: false, changeScan: false } as const;
const INCONCLUSIVE = { verdict: "inconclusive", evidence: [] };
const DAY = 86_400_000;
const MIN = 60_000;
const verifyCount = (e: ReturnType<typeof env>) => e.events("verify").length;

test("巡检：核验写下“与代码不符”后，同一次 runWork 结束时所在主题已有新的 derive（seq 大于核验事件）", async () => {
  const e = env();
  const { a } = e.seeded();
  assert.equal(e.events("derive").length, 1, "夹具已生成一版知识");
  const chat = fakeChat(CONTRADICTED);
  const r = await runWork(e.deps(chat), SWEEP);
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

test("排空不碰核验队列：队列里有到期项，ab work --drain 一轮也不调核验模型、不写 verify、不出队", async () => {
  const e = env();
  const { ids } = await e.primed(3);
  e.enqueue(ids);
  requestWork(e.store); // 有活，排空会跑；但跑的只是关系 / 主题 / 知识
  const chat = fakeChat(CONTRADICTED);
  const r = await runWorkDrain(e.deps(chat), DRAIN);
  assert.equal(chat.verifyCalls, 0);
  assert.equal(e.events("verify").length, 0);
  assert.equal(intake.queuedReverify(e.store.workDb).size, 3, "队列原样留给巡检");
  assert.equal(r.drain?.outcome, "empty");
  assert.equal(workPending(e.store.workDb), false, "入队本身不登记任何有活标记，排空不会因队列非空空转");
  assert.equal(intake.meta(e.store.workDb, "verify_requested_gen"), null);
  e.store.close();
});

test("P2a 手动 --run 核验时租约被接管：旧进程立刻收手，不写 verify、不删队列、不再调模型", async () => {
  const e = env();
  const { ids } = await e.primed(4);
  e.enqueue(ids);
  const took = e.takeover();
  const chat = fakeChat(CONTRADICTED, { onVerify: (_, n) => { if (n === 1) took(); } });
  const holder = intake.acquireLease(e.store.workDb, new Date(e.clock.t));
  assert.ok(holder);
  const head = execFileSync("git", ["-C", e.repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  await assert.rejects(verifyQueuedForProject(e.deps(chat), { name: "alpha", path: e.repo }, head, holder), /接管/);
  assert.ok(took.took(), "另一进程接管了租约");
  assert.equal(chat.verifyCalls, 1, "失租后不再核下一条");
  assert.equal(verifyCount(e), 0, "旧进程写下 0 条 verify");
  assert.equal(intake.queuedReverify(e.store.workDb).size, 4, "队列不被误删");
  e.store.close();
});

test("P2b 巡检核验时租约被接管：旧进程不写 verify，也不再跑生命周期（0 条 archive）", async () => {
  const e = env();
  await e.primed(1);
  e.clock.t += 30 * DAY; // 抽取草稿都满 30 天零采纳：生命周期会去归档
  const took = e.takeover();
  const chat = fakeChat(CONTRADICTED, { onVerify: (_, n) => { if (n === 1) took(); } });
  const lastRun = intake.meta(e.store.workDb, "last_run");
  const before = e.events("verify").length + e.events("archive").length;
  const r = await runWorkDrain(e.deps(chat), SWEEP);
  assert.ok(took.took());
  assert.equal(chat.verifyCalls, 1);
  assert.equal(e.events("verify").length + e.events("archive").length, before, "旧进程写下 0 条 verify / archive");
  assert.equal(r.lifecycle, undefined, "失租后不跑生命周期");
  assert.equal(intake.meta(e.store.workDb, "last_run"), lastRun, "last_run 不能由旧进程更新");
  e.store.close();
});

test("巡检一次最多核 10 条：12 条入队只核 10 条，剩下 2 条留队给下一次巡检", async () => {
  const e = env();
  const { ids } = await e.primed(12);
  e.enqueue(ids);
  assert.equal(MAX_VERIFY_PER_RUN, 10);
  const chat = fakeChat(INCONCLUSIVE);
  await runWork(e.deps(chat), SWEEP);
  assert.equal(chat.verifyCalls, 10);
  assert.equal(intake.queuedReverify(e.store.workDb).size, 2);
  const next = fakeChat(INCONCLUSIVE);
  await runWork(e.deps(next), SWEEP);
  assert.ok(next.verifyCalls >= 2, "下一次巡检接着核（另有首次未确认条目也排在队列项之后核）");
  assert.equal(intake.queuedReverify(e.store.workDb).size, 0);
  e.store.close();
});

test("巡检的核验尊重截止时间：到点后不再开新的核验", async () => {
  const e = env();
  const { ids } = await e.primed(5);
  e.enqueue(ids);
  const chat = fakeChat(INCONCLUSIVE, { onVerify: (_, n) => { if (n === 2) e.clock.t += 21 * MIN; } });
  await runWorkDrain(e.deps(chat), SWEEP);
  assert.equal(chat.verifyCalls, 2, "第 2 条核完时已过截止，后面的留队");
  assert.equal(intake.queuedReverify(e.store.workDb).size, 3);
  e.store.close();
});

/** 按正文分两类向量：带"无关"的和别的条目不相近，待判条目不会拿它比对。 */
const splitEmbed: Embedder = Object.assign(
  async (texts: string[]) => texts.map((t) => Float32Array.from(t.includes("无关") ? [0, 1, 0] : [1, 0, 0])),
  { model: "fake-embed" },
);

/** 一条已确认旧条目和一条满 30 天、关系还没判的草稿；返回草稿 id。settled 里的草稿写在覆盖水位之前，不用再判关系。 */
function agedDraft(e: ReturnType<typeof env>, settled: string[] = []): string {
  const c = e.put("已确认的旧规则 VEC_MIN_SIM", "pitfall");
  e.store.lifecycle("confirm", c, null);
  settled.forEach((text) => e.put(text));
  ensureRelateWatermark(e.store);
  const d = e.put("满 30 天还没判关系的草稿 VEC_MIN_SIM");
  e.clock.t += 30 * DAY;
  return d;
}
const expiredArchive = (e: ReturnType<typeof env>, id: string) => e.events("archive").some((x) => x.target_id === id && x.body.reason === "expired");
const archivedByText = (e: ReturnType<typeof env>, text: string) => expiredArchive(e, [...e.store.project().props.values()].find((p) => p.text.includes(text))!.id);

test("B1 关系判定出错：没判完的草稿和它要比对的旧草稿先留着，无关的到期草稿照样归档；核验照做", async () => {
  const e = env();
  const d = agedDraft(e, ["同一件事的旧草稿 VEC_MIN_SIM", "无关的到期草稿"]);
  const [queuedItem] = e.items(1);
  e.enqueue([queuedItem]);
  const chat = fakeChat(INCONCLUSIVE, { failOther: true });
  const r = await runWork({ ...e.deps(chat), embedder: splitEmbed }, SWEEP);
  assert.ok(r.relate.errors > 0, "关系判定确实出错了");
  assert.equal(expiredArchive(e, d), false, "待判草稿没被归档");
  assert.equal(e.store.project().props.get(d)!.state, "active");
  assert.equal(archivedByText(e, "同一件事的旧草稿"), false, "待判草稿要拿它比对，先不归档");
  assert.equal(archivedByText(e, "无关的到期草稿"), true, "不等关系的到期草稿照样归档");
  assert.ok(chat.verifyCalls >= 1, "核验独立于关系结果照做");
  e.store.close();
});

test("B1 关系排空撞墙钟（capped）：待判草稿留着，不等关系的到期草稿照样归档", async () => {
  const e = env();
  const d = agedDraft(e, ["无关的到期草稿"]);
  let late = false;
  const embed: Embedder = Object.assign(async (texts: string[]) => {
    if (!late) { late = true; e.clock.t += 21 * MIN; } // 向量同步期间过了排空截止时间
    return splitEmbed(texts);
  }, { model: "fake-embed" });
  const r = await runWorkDrain({ ...e.deps(fakeChat(CONTRADICTED)), embedder: embed }, SWEEP);
  assert.ok(late);
  assert.equal(r.drain?.outcome, "capped");
  assert.equal(expiredArchive(e, d), false, "待判草稿没被归档");
  assert.equal(archivedByText(e, "无关的到期草稿"), true, "不等关系的到期草稿照样归档");
  e.store.close();
});

test("向量服务出错：还没有向量的新草稿找不到近邻，也算没判完，先不归档；不等关系的照样归档", async () => {
  const e = env();
  const d = agedDraft(e, ["无关的到期草稿"]);
  const embed: Embedder = Object.assign(async () => { throw new WorkFailure("embed_unavailable", "向量服务 500"); }, { model: "fake-embed" });
  const r = await runWork({ ...e.deps(fakeChat(INCONCLUSIVE)), embedder: embed }, SWEEP);
  assert.ok(r.relate.errors > 0, "向量确实没算成");
  assert.equal(expiredArchive(e, d), false, "没有向量的待判草稿没被归档");
  assert.equal(archivedByText(e, "无关的到期草稿"), true, "不等关系的到期草稿照样归档");
  e.store.close();
});

/** 主题归属题发出去时先跑 before：可推进假时钟（撞墙钟）或抛错（主题模型失败）；关系题和核验题照常。 */
const onThemeCall = (inner: FakeChat, before: () => void): Chat => (async (msgs, opts) => {
  if (!opts?.tools && (msgs[0].content ?? "").includes("new_themes")) before();
  return inner(msgs, opts);
}) as Chat;

test("关系判完、后面的主题归属撞墙钟：到期草稿照常归档，不等主题做完", async () => {
  const e = env();
  const d = agedDraft(e);
  let themeCalls = 0;
  const r = await runWorkDrain(e.deps(onThemeCall(fakeChat(CONTRADICTED), () => { if (++themeCalls === 1) e.clock.t += 21 * MIN; })), SWEEP);
  assert.equal(themeCalls, 1, "确实走到了主题归属");
  assert.equal(r.drain?.outcome, "capped", "主题没做完，标记照旧留着");
  assert.ok(e.store.project().props.get(d)!.judged, "草稿的关系已经判过");
  assert.ok(r.lifecycle, "关系判完就跑生命周期");
  assert.equal(expiredArchive(e, d), true);
  assert.ok(!r.problems.some((x) => x.includes("生命周期")), r.problems.join("|"));
  e.store.close();
});

test("关系判完、主题模型出错：到期草稿照常归档", async () => {
  const e = env();
  const d = agedDraft(e);
  const r = await runWorkDrain(e.deps(onThemeCall(fakeChat(CONTRADICTED), () => { throw new Error("主题模型 500"); })), SWEEP);
  assert.ok(r.theme.errors > 0, "主题确实出错了");
  assert.equal(expiredArchive(e, d), true);
  e.store.close();
});

test("关系判到一半撞墙钟：没判到的到期草稿都留着，不等关系的到期草稿照样归档", async () => {
  const e = env();
  const old = agedDraft(e, ["无关的到期草稿"]);
  const extra = Array.from({ length: 8 }, (_, i) => e.put(`后写入的草稿 ${i} VEC_MIN_SIM`));
  e.clock.t += 30 * DAY;
  const inner = fakeChat(CONTRADICTED);
  let first = true;
  const chat: Chat = (async (msgs, opts) => {
    if (first && !opts?.tools) { first = false; e.clock.t += 21 * MIN; } // 第一批关系题期间过了截止时间
    return inner(msgs, opts);
  }) as Chat;
  await runWorkDrain({ ...e.deps(chat), embedder: splitEmbed }, SWEEP);
  const unjudged = [old, ...extra].filter((id) => !e.store.project().props.get(id)!.judged);
  assert.ok(unjudged.length > 0 && unjudged.length < 9, `只判了一部分：剩 ${unjudged.length}`);
  assert.deepEqual(unjudged.filter((id) => expiredArchive(e, id)), [], "没判到的一条都没归档");
  assert.equal(archivedByText(e, "无关的到期草稿"), true, "不等关系的到期草稿照样归档");
  e.store.close();
});

test("核对代码单独配了模型：核验只问它、事件记它的名字，关系和主题仍用抽取模型", async () => {
  const e = env();
  const { ids } = await e.primed(1);
  e.enqueue(ids);
  const main = fakeChat(CONTRADICTED), verify = fakeChat(CONTRADICTED);
  e.put("新草稿 VEC_MIN_SIM");
  await runWorkDrain({ ...e.deps(main), verifyChat: { chat: verify, model: "verify-llm" } }, SWEEP);
  assert.equal(main.verifyCalls, 0);
  assert.ok(verify.verifyCalls >= 1);
  assert.equal(verify.otherCalls, 0);
  assert.ok(main.otherCalls >= 1);
  assert.deepEqual([...new Set(e.events("verify").map((x) => x.body.model))], ["verify-llm"]);
  e.store.close();
});

test("核对代码的渠道登录失效（401）：第一条就停，不逐条空报；归档和其余步骤照做", async () => {
  const e = env();
  const { ids } = await e.primed(4);
  e.enqueue(ids);
  let calls = 0;
  const dead: Chat = async () => { calls++; const f = new WorkFailure("http_error", "模型接口 HTTP 401: 登录失效"); f.status = 401; throw f; };
  const r = await runWorkDrain({ ...e.deps(fakeChat(CONTRADICTED)), verifyChat: { chat: dead, model: "dead" } }, SWEEP);
  assert.equal(calls, 1);
  assert.equal(r.verify.errors, 1);
  assert.equal(intake.queuedReverify(e.store.workDb).size, 4, "都留在队里，登录恢复后再核");
  assert.ok(r.lifecycle);
  e.store.close();
});

test("关系排空干净做完：巡检照常跑生命周期（满 30 天零采纳的草稿归档）", async () => {
  const e = env();
  e.put("一条无关紧要的草稿 VEC_MIN_SIM");
  ensureRelateWatermark(e.store);
  e.clock.t += 30 * DAY;
  const r = await runWork(e.deps(fakeChat(CONTRADICTED)), SWEEP);
  assert.ok(r.lifecycle);
  assert.ok(r.lifecycle!.archivedDrafts.length > 0);
  e.store.close();
});

test("P4 巡检先判关系、后跑生命周期：满 30 天的待判草稿先被判成“替代已确认条目”，不被先归档", async () => {
  const e = env();
  const d = agedDraft(e);
  requestWork(e.store);
  const chat = fakeChat(CONTRADICTED, { relation: "supersedes" });
  const r = await runWorkDrain(e.deps(chat), SWEEP);
  assert.ok(chat.otherCalls > 0, "待判草稿先过了关系判定");
  assert.equal(expiredArchive(e, d), false, "草稿没被生命周期先归档");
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
  const requestedWork = () => peek((s) => Number(intake.meta(s.workDb, "work_requested_seq") ?? 0));
  const settled = async () => {
    for (let i = 0; i < 100; i++) {
      await sleep(200);
      const st = peek((s) => ({ pending: workPending(s.workDb), held: intake.leaseHeld(s.workDb, new Date()), queued: intake.queuedReverify(s.workDb).size }));
      if (existsSync(join(home, "work.log")) && !st.pending && !st.held && st.queued === 0) return;
    }
    throw new Error("后台排空没有收敛");
  };
  return { home, repo, ab, peek, seeded, changeCode, requestedWork, settled, git };
}

test("ab verify --changed 只入队：提示下一次巡检开始处理，不登记有活、不拉 ab work；巡检（ab work --sweep）才核验并在同一次里重算主题", async () => {
  verdictOf = () => CONTRADICTED_CLI;
  const c = cliEnv();
  const { a } = c.seeded();
  c.changeCode();
  const r = await c.ab(["verify", "--changed", "sample"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /入队 1/);
  assert.match(r.out, /下一次巡检（约 30 分钟内）开始处理，每轮最多核验 10 条；积压或失败项留待后续巡检/);
  await sleep(600);
  assert.equal(existsSync(join(c.home, "work.log")), false, "没拉 ab work");
  assert.equal(c.peek((s) => intake.meta(s.workDb, "verify_requested_gen")), null, "不登记核验请求");
  assert.equal(c.peek((s) => workPending(s.workDb)), false);
  assert.equal(c.peek((s) => intake.queuedReverify(s.workDb).size), 1);
  const t0 = Date.now();
  const sweep = await c.ab(["work", "--sweep"]);
  const secs = (Date.now() - t0) / 1000;
  assert.equal(sweep.code, 0, sweep.err);
  console.log(`# sweep 耗时 ${secs.toFixed(1)}s`);
  assert.match(sweep.out, /代码核验: 转正 0，还成立 0，与代码不符 [12]/, "巡检打出代码核验行（顺带核了另一条首次未确认条目）");
  const verify = c.peek((s) => (s.workDb.prepare("SELECT seq FROM events WHERE kind='verify' AND target_id=? ORDER BY seq DESC").get(a) as { seq: number }).seq);
  const derives = c.peek((s) => s.workDb.prepare("SELECT seq FROM events WHERE kind='derive' ORDER BY seq").all() as { seq: number }[]);
  assert.equal(derives.length, 2, "同一次巡检里主题重算出新版");
  assert.ok(derives[1].seq > verify, "主题新版在核验事件之后");
  assert.equal(c.peek((s) => s.project().props.get(a)!.stale?.refs.length), 1);
  assert.equal(c.peek((s) => intake.queuedReverify(s.workDb).size), 0);
});

test("ab verify --changed --dry-run 与入队数为 0 时不入队、不拉后台", async () => {
  const c = cliEnv();
  c.seeded();
  c.changeCode();
  const dry = await c.ab(["verify", "--changed", "sample", "--dry-run"]);
  assert.equal(dry.code, 0, dry.err);
  assert.equal(c.peek((s) => intake.queuedReverify(s.workDb).size), 0);
  const quiet = cliEnv();
  quiet.seeded(); // 代码没变：预筛后入队 0
  const none = await quiet.ab(["verify", "--changed", "sample"]);
  assert.match(none.out, /入队 0/);
  assert.doesNotMatch(none.out, /下一次巡检/, "没入队就不提示等巡检");
  await sleep(300);
  assert.equal(existsSync(join(quiet.home, "work.log")), false, "没拉后台");
});

test("ab verify --changed --ref <非主干> 不带 --run：报错退出、不入队，提示加 --run；--ref 等于主干照常入队", async () => {
  const c = cliEnv();
  c.seeded();
  c.git("checkout", "-qb", "feat");
  c.changeCode();
  c.git("checkout", "-q", "main");
  const r = await c.ab(["verify", "--changed", "sample", "--ref", "feat", "--json"]);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /非主干 ref 请加 --run 当场核验/);
  assert.match(r.err, /最多当场核 3 条，余项不会按此 ref 自动续核，需逐条 ab verify <id> --ref feat/);
  assert.equal(c.peek((s) => intake.queuedReverify(s.workDb).size), 0, "没入队");
  const dry = await c.ab(["verify", "--changed", "sample", "--ref", "feat", "--dry-run"]);
  assert.notEqual(dry.code, 0, "预演也不能给出“预计入队”的假象");
  c.git("merge", "-q", "--ff-only", "feat");
  const ok = await c.ab(["verify", "--changed", "sample", "--ref", "main", "--json"]);
  assert.equal(ok.code, 0, ok.err);
  assert.equal(JSON.parse(ok.out).enqueued, 1, "--ref 等于主干时照常入队");
});

test("ab verify --changed --ref <非主干> --run：只当场核 3 条，列出余项逐条用法 ab verify <id> --ref <ref>", async () => {
  verdictOf = () => CONTRADICTED_CLI;
  const c = cliEnv();
  c.seeded();
  const baseHead = c.git("rev-parse", "HEAD");
  const extra = c.peek((s) => {
    const pid = s.ensureProject("sample");
    const ids = Array.from({ length: 4 }, (_, i) => s.remember(pid, null, false, { kind: "note", text: `缓存常量 CACHE_LIMIT 额外条目 ${i}`, confirmed: true, origin: "manual", basis: "agent_inference", evidence: [], source }));
    for (const id of ids) s.commit([{ kind: "verify", project_id: pid, session_id: null, target_id: id, body: { outcome: "verified", head: baseHead, refs: [{ path: "中文.ts", line_start: 20, line_end: 20, quote: "CACHE_LIMIT = 42" }] } }], () => {});
    return ids;
  });
  c.git("checkout", "-qb", "feat");
  c.changeCode();
  c.git("checkout", "-q", "main");
  const r = await c.ab(["verify", "--changed", "sample", "--ref", "feat", "--run"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /--run 最多当场核 3 条，余项不会按 ref feat 自动续核；逐条用法 ab verify <id> --ref feat，余项：/);
  const left = c.peek((s) => [...intake.queuedReverify(s.workDb)]);
  console.log(`# 非主干 --run 输出：\n${r.out}`);
  assert.equal(left.length, 2, "入队 5 条、当场核 3 条，余 2 条");
  assert.ok(left.every((id) => extra.includes(id)));
  for (const id of left) assert.ok(r.out.includes(id.slice(0, 8)), `列出余项 ${id.slice(0, 8)}`);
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

test("有 verify.json 时 ab verify <id> 用它的模型；写坏了直接报错，不悄悄退回 extract.json", async () => {
  const c = cliEnv();
  const { a } = c.seeded();
  const file = join(c.home, "verify.json");
  writeFileSync(file, JSON.stringify({ baseUrl: `http://127.0.0.1:${port}/v1`, model: "verify-llm" }));
  c.changeCode();
  verdictOf = () => CONTRADICTED_CLI;
  const r = await c.ab(["verify", a]);
  assert.equal(r.code, 0, r.err);
  const models = c.peek((s) => (s.workDb.prepare("SELECT body FROM events WHERE kind='verify' ORDER BY seq").all() as { body: string }[]).map((x) => JSON.parse(x.body).model));
  assert.equal(models.at(-1), "verify-llm");
  assert.match((await c.ab(["status"])).out, /核验模型: verify-llm @ 127\.0\.0\.1/);

  writeFileSync(file, "{");
  const bad = await c.ab(["verify", a]);
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /verify\.json/);
  assert.match((await c.ab(["status"])).out, /核验模型不可用/);
});
