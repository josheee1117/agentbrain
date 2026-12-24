/**
 * 主题标题跟着成员走（单 63）：排空里出新版时调标题模型、写前复核、失败照常出原句版；ab knowledge --retitle 批量重写、可续跑、可整次撤销；
 * 配置缺省时行为不变。模型是确定性假模型（只放在边界：titlerFromChat 的 chat），其余走真实生产函数。运行：node --test src/retitle.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store, type Embedder } from "./store.ts";
import type { Chat, ChatMessage } from "./llm.ts";
import { promptVersion } from "./llm.ts";
import { TIDY_SYSTEM } from "./consolidate.ts";
import { relateInput, type DeriveBody, type MemberBody, type RememberBody } from "./l2.ts";
import { pinPreviousKnowledge, publishKnowledge, titleWork } from "./knowledge.ts";
import * as build from "./knowledge-build.ts";
import { loadKnowledgeConfig, titlerFromChat, type Titler } from "./retitle.ts";
import { revertRun } from "./runs.ts";
import { ENV, FIX, MAIL, matterVector, modelReply } from "./theme-fixtures.ts";
import { ensureRelateWatermark, runWorkDrain, type WorkDeps } from "./work.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-retitle-")));
process.env.HOME = base;
process.env.AB_REGISTRY = join(base, "repos");
mkdirSync(process.env.AB_REGISTRY);
let n = 0;

const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "单 63" };
const DRAIN = { sweep: false, dryRun: false, drainOnly: true } as const;
const matterEmbed: Embedder = Object.assign(async (texts: string[]) => texts.map((t) => Float32Array.from(matterVector(t))), { model: "fake-embed" });
const reply = (content: string) => ({ message: { role: "assistant", content } as ChatMessage, tokens: 10 });

/** 关系和主题归属的假模型（排空里的前两步）。 */
const lineChat: Chat = async (msgs) => reply(JSON.stringify({ results: modelReply(msgs).results }));

interface FakeTitle {
  titler: Titler;
  calls: string[];
  inflight: { now: number; max: number };
}
/** 标题假模型：新标题 = "新·" + 现标题；hook 在每次调用里运行（用来模拟调用期间成员变了、租约丢了）；fail 返回坏回复或抛错。 */
function fakeTitler(opts: { hook?: (n: number) => void | Promise<void>; fail?: "throw" | "garbage"; timeoutMs?: number; delayMs?: number; name?: (current: string) => string } = {}): FakeTitle {
  const calls: string[] = [];
  const inflight = { now: 0, max: 0 };
  const chat: Chat = async (msgs) => {
    const current = /^现标题：(.*)$/m.exec(msgs[1].content ?? "")![1];
    calls.push(current);
    inflight.now++;
    inflight.max = Math.max(inflight.max, inflight.now);
    try {
      await opts.hook?.(calls.length);
      if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
      if (opts.fail === "throw") throw new Error("网关挂了");
      if (opts.fail === "garbage") return reply("这不是 JSON");
      return reply(JSON.stringify({ title: (opts.name ?? ((c) => `新·${c}`))(current), split: "忽略我" }));
    } finally {
      inflight.now--;
    }
  };
  return { titler: titlerFromChat(chat, { model: "fake-title", timeoutMs: opts.timeoutMs, concurrency: 4 }), calls, inflight };
}

function env() {
  const dir = join(base, `e${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  const clock = { t: Date.parse("2026-12-02T00:00:00Z") };
  ensureRelateWatermark(store);
  const put = (label: string, text = `原句 ${label}`): string =>
    store.remember(pid, null, false, { kind: "note", text, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
  const member = (entry: string, theme: string, op: "join" | "leave", extra: Partial<MemberBody> = {}) => {
    const p = store.project().props.get(entry)!;
    store.commit([{ kind: "member", project_id: pid, session_id: null, target_id: entry, body: { theme, op, project_id: pid, reason: "夹具", model: "fixture", prompt_version: "v0", input: relateInput(p), ...extra } }], () => {});
  };
  const theme = (id: string, ...entries: string[]) => entries.forEach((e, i) => member(e, id, "join", i === 0 ? { title: `主题 ${id}` } : {}));
  const derives = (): DeriveBody[] => (store.workDb.prepare("SELECT body FROM events WHERE kind='derive' ORDER BY seq").all() as { body: string }[]).map((r) => JSON.parse(r.body) as DeriveBody);
  const deps = (titler?: Titler | null, extra: Partial<WorkDeps> = {}): WorkDeps => ({
    store, now: () => new Date(clock.t), chat: { chat: lineChat, model: "fake-llm" }, embedder: matterEmbed,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name),
    ...(titler !== undefined ? { titler } : {}), ...extra,
  });
  const publish = (id: string, title?: Parameters<typeof publishKnowledge>[2]["title"], run?: string) => publishKnowledge(store, id, { fence: () => {}, ...(title ? { title } : {}), ...(run ? { run } : {}) });
  const title = (id: string): string => store.project().themes.get(id)!.title;
  /** 邮箱夹具 5 条，排空建出 MAIL 和 ENV 两个主题。 */
  const mailbox = (tags = Object.keys(FIX)): Map<string, string> =>
    new Map(tags.map((tag) => {
      const f = FIX[tag];
      return [tag, store.remember(pid, null, false, { kind: f.kind, text: f.text, trigger: f.trigger, body: f.body, confirmed: false, origin: "extract", basis: "agent_inference", evidence: [], source })] as const;
    }));
  const byTitle = (t: string) => [...store.project().themes.values()].find((x) => x.title === t)!;
  return { store, dir, pid, clock, put, member, theme, derives, deps, publish, title, mailbox, byTitle };
}

// ---------- ① 配置缺省 ----------

test("① 配置缺省（没有 titler）：排空只出原句版，事件里没有任何标题字段，标题还是建主题时的", async () => {
  const e = env();
  e.mailbox();
  const report = await runWorkDrain(e.deps(), DRAIN);
  assert.equal(report.knowledge.derived, 2);
  assert.ok(e.derives().length >= 2 && e.derives().every((d) => !("title" in d) && !("title_by" in d) && !("title_failed" in d)));
  const P = e.store.project();
  assert.deepEqual([...P.themes.values()].map((t) => t.title).sort(), [ENV, MAIL].sort());
  assert.ok([...P.themes.values()].every((t) => t.knowledge!.title === null && t.knowledge!.title_by === null));
  assert.deepEqual(P.titling, []);
  e.store.close();
});

test("① knowledge.json 不存在 = 不改标题；写坏了报错；字段齐全且默认值正确", () => {
  const dir = join(base, "cfg");
  mkdirSync(dir);
  assert.equal(loadKnowledgeConfig(dir), null);
  writeFileSync(join(dir, "knowledge.json"), "{坏");
  assert.match((loadKnowledgeConfig(dir) as { error: string }).error, /不是合法 JSON/);
  writeFileSync(join(dir, "knowledge.json"), JSON.stringify({ baseUrl: "http://x/v1", model: "m" }));
  assert.match((loadKnowledgeConfig(dir) as { error: string }).error, /缺 keyService/);
  writeFileSync(join(dir, "knowledge.json"), JSON.stringify({ baseUrl: "http://x/v1", model: "m", keyService: "k", extraBody: { reasoning_effort: "max" } }));
  assert.deepEqual(loadKnowledgeConfig(dir), { baseUrl: "http://x/v1", model: "m", keyService: "k", extraBody: { reasoning_effort: "max" }, timeoutMs: 300_000, concurrency: 8 });
  writeFileSync(join(dir, "knowledge.json"), JSON.stringify({ baseUrl: "http://x/v1", model: "m", keyService: "k", timeoutMs: 1000, concurrency: 2 }));
  assert.deepEqual([(loadKnowledgeConfig(dir) as { timeoutMs: number }).timeoutMs, (loadKnowledgeConfig(dir) as { concurrency: number }).concurrency], [1000, 2]);
  writeFileSync(join(dir, "knowledge.json"), JSON.stringify({ baseUrl: "http://x/v1", model: "m", keyService: "k", concurrency: 0 }));
  assert.match((loadKnowledgeConfig(dir) as { error: string }).error, /concurrency/);
});

// ---------- ② ③ 出新版换标题，只写核对不调模型 ----------

test("② 出新版时标题换成模型给的；③ 只写核对事件时不调模型", async () => {
  const e = env();
  const ids = e.mailbox();
  const t = fakeTitler();
  const report = await runWorkDrain(e.deps(t.titler), DRAIN);
  assert.equal(report.drain?.outcome, "empty");
  assert.equal(t.calls.length, 2, "两个主题各调一次");
  assert.deepEqual([...t.calls].sort(), [ENV, MAIL].sort());
  assert.deepEqual(report.knowledge, { derived: 2, checked: 0, rejected: 0, retitled: 2, titleFailed: 0, stale: 0 });
  const P = e.store.project();
  assert.deepEqual([...P.themes.values()].map((x) => x.title).sort(), [`新·${ENV}`, `新·${MAIL}`].sort());
  const k = [...P.themes.values()][0].knowledge!;
  assert.deepEqual(k.title_by, { model: "fake-title", prompt_version: promptVersion(TIDY_SYSTEM) });
  assert.equal(P.titling.length, 2);
  assert.ok(P.titling.every((x) => !x.failed));
  assert.ok(e.derives().every((d) => d.title?.startsWith("新·") && d.points !== null));

  // ③ 改按需标签：要点没变，只写核对事件，不调模型，标题不变
  const callsBefore = t.calls.length;
  e.store.lifecycle("tag", ids.get("0e")!, null, { on_demand: true });
  const again = await runWorkDrain(e.deps(t.titler), DRAIN);
  assert.equal(t.calls.length, callsBefore, "只写核对事件不调标题模型");
  assert.deepEqual([again.knowledge.derived, again.knowledge.checked, again.knowledge.retitled], [0, 1, 0]);
  const last = e.derives().at(-1)!;
  assert.equal(last.points, null);
  assert.ok(!("title" in last));
  assert.equal(e.byTitle(`新·${MAIL}`).knowledge!.title, `新·${MAIL}`, "核对事件不丢标题");
  e.store.close();
});

test("② 两条成员沿用标题写原句，恢复到三条时重新调用模型并记凭证", async () => {
  const e = env();
  const ids = e.mailbox(["e6", "0e", "8c"]);
  const t = fakeTitler({ name: (c) => (c.startsWith("新·") ? c : `新·${c}`) });
  await runWorkDrain(e.deps(t.titler), DRAIN);
  const mail = e.byTitle(`新·${MAIL}`);
  e.store.lifecycle("archive", ids.get("8c")!, null, {});
  const report = await runWorkDrain(e.deps(t.titler), DRAIN);
  assert.equal(e.store.project().themes.get(mail.id)!.title, `新·${MAIL}`);
  assert.equal(report.knowledge.retitled, 0);
  assert.equal(t.calls.length, 1);
  const two = e.derives().at(-1)!;
  assert.ok(two.points !== null && !("title" in two));
  e.store.lifecycle("reactivate", ids.get("8c")!, null, {});
  await runWorkDrain(e.deps(t.titler), DRAIN);
  assert.equal(t.calls.length, 2);
  const last = e.derives().at(-1)!;
  assert.ok(last.points !== null && last.title === `新·${MAIL}` && last.title_by?.model === "fake-title");
  e.store.close();
});

// ---------- ④ 写前复核 ----------

test("④ 模型调用期间成员变了：写前复核丢掉这次结果，没写新版、主题仍脏；下一轮再来", async () => {
  const e = env();
  const ids = e.mailbox();
  await runWorkDrain(e.deps(null), DRAIN); // 先出原句版
  const mail = e.byTitle(MAIL);
  const added = e.put("只加入邮件主题的成员");
  e.member(added, mail.id, "join"); // 只有 MAIL 的要点变了
  const before = e.derives().length;
  const t = fakeTitler({ hook: () => { e.store.lifecycle("archive", ids.get("8c")!, null, {}); } }); // 调用期间 MAIL 又少了一个成员
  const report = await runWorkDrain(e.deps(t.titler), DRAIN);
  assert.equal(t.calls.length, 1);
  assert.deepEqual([report.knowledge.stale, report.knowledge.derived, report.knowledge.retitled], [1, 0, 0]);
  assert.equal(e.derives().length, before, "没写任何版本");
  assert.equal(e.store.project().themes.get(mail.id)!.dirty, true, "主题保持脏");
  assert.equal(e.title(mail.id), MAIL, "模型给的标题没有进库");
  assert.equal(report.drain?.outcome, "empty", "不算出错");
  assert.deepEqual(report.problems, []);
  // 下一轮再来：两个主题（8c 同时在两个主题里）都按现在的成员带新标题出新版
  const t2 = fakeTitler();
  await runWorkDrain(e.deps(t2.titler), DRAIN);
  assert.equal(t2.calls.length, 1);
  assert.equal([...e.store.project().themes.values()].filter((x) => x.dirty).length, 0);
  assert.equal(e.title(mail.id), `新·${MAIL}`);
  e.store.close();
});

// ---------- ⑤ 模型失败 ----------

for (const fail of ["throw", "garbage"] as const) {
  test(`⑤ 模型${fail === "throw" ? "报错" : "回了解析不过的内容"}：照常写原句新版，标题不变，计一次标题失败，不算出错`, async () => {
    const e = env();
    e.mailbox();
    const t = fakeTitler({ fail });
    const report = await runWorkDrain(e.deps(t.titler), DRAIN);
    assert.deepEqual(report.knowledge, { derived: 2, checked: 0, rejected: 0, retitled: 0, titleFailed: 2, stale: 0 });
    assert.equal(report.drain?.outcome, "empty");
    assert.deepEqual(report.problems, [], "不进 problems 刷屏");
    const P = e.store.project();
    assert.deepEqual([...P.themes.values()].map((x) => x.title).sort(), [ENV, MAIL].sort());
    assert.ok(e.derives().every((d) => d.title_failed === true && !("title" in d) && d.points !== null));
    assert.deepEqual(P.titling.map((x) => x.failed), [true, true]);
    assert.ok([...P.themes.values()].every((x) => !x.dirty), "原句版照常写，主题不脏");
    e.store.close();
  });
}

test("⑤ 失败的版本沿用更早版本的标题，不回到建主题时的旧标题", async () => {
  const e = env();
  e.mailbox(["e6", "0e", "8c"]);
  await runWorkDrain(e.deps(fakeTitler().titler), DRAIN);
  const mail = e.byTitle(`新·${MAIL}`);
  e.member(e.put("邮件主题另一条原句"), mail.id, "join");
  const report = await runWorkDrain(e.deps(fakeTitler({ fail: "throw" }).titler), DRAIN);
  assert.equal(report.knowledge.titleFailed, 1);
  assert.ok(e.byTitle(`新·${MAIL}`), "标题沿用上一版");
  e.store.close();
});

// ---------- 排空截止 ----------

test("排空快到截止：不再发起新的标题调用，要出新版的主题不写、保持脏，留到下一轮", async () => {
  const e = env();
  e.mailbox();
  const t = fakeTitler({ timeoutMs: 25 * 60_000 }); // 排空上限 20 分钟，一次调用最长要 25 分钟：剩余时间不够跑完一次
  const report = await runWorkDrain(e.deps(t.titler), DRAIN);
  assert.equal(t.calls.length, 0);
  assert.equal(e.derives().length, 0, "没有写不带新标题的原句版");
  assert.ok([...e.store.project().themes.values()].every((x) => x.dirty));
  assert.equal(report.drain?.outcome, "capped");
  e.store.close();
});

// ---------- ⑥ --retitle ----------

function seedKnowledge(e: ReturnType<typeof env>, themes: number): string[] {
  const ids: string[] = [];
  for (let i = 0; i < themes; i++) {
    const a = e.put(`a${i}`), b = e.put(`b${i}`);
    e.theme(`th00000${i + 1}`, a, b);
    e.publish(`th00000${i + 1}`);
    ids.push(`th00000${i + 1}`);
  }
  return ids;
}
const retitleOpts = (e: ReturnType<typeof env>, extra: Partial<build.RetitleOptions> = {}): build.RetitleOptions => ({ dryRun: false, home: join(e.dir, "home"), ...extra });

test("⑥ --retitle：给已有知识的主题写带运行 id 的新版；重跑跳过；ab revert 后标题回到原来", async () => {
  const e = env();
  const ids = seedKnowledge(e, 3);
  const old = new Map(ids.map((id) => [id, e.title(id)]));
  const knowledgeBefore = new Map(ids.map((id) => [id, e.store.project().themes.get(id)!.knowledge!]));
  const t = fakeTitler();
  const r = await build.runKnowledgeRetitle({ store: e.store, now: () => new Date(e.clock.t), titler: t.titler }, retitleOpts(e));
  assert.match(r.run!, /^retitle-\d{14}-[0-9a-f]{4}$/);
  assert.deepEqual([r.pending, r.selected, r.changed, r.failed, r.errors], [3, 3, 3, 0, 0]);
  for (const id of ids) {
    const th = e.store.project().themes.get(id)!;
    assert.equal(th.title, `新·${old.get(id)}`);
    const before = knowledgeBefore.get(id)!;
    assert.deepEqual(th.knowledge!.points, before.points, "要点照抄");
    assert.deepEqual([th.knowledge!.basis, th.knowledge!.groups], [before.basis, before.groups]);
    assert.equal(th.dirty, false);
  }
  assert.ok(e.derives().slice(-3).every((d) => (d as DeriveBody & { run?: string }).run === r.run));
  assert.ok(readFileSync(r.file!, "utf8").includes(r.run!));

  const again = await build.runKnowledgeRetitle({ store: e.store, now: () => new Date(e.clock.t), titler: t.titler }, retitleOpts(e));
  assert.deepEqual([again.changed, again.skipped, t.calls.length], [0, 3, 3], "重跑跳过已经是新标题的主题，不再调模型");
  assert.equal(again.run, null);

  revertRun(e.store, r.run!, "测试撤销");
  for (const id of ids) assert.equal(e.title(id), old.get(id), "撤销后标题回到原来");
  assert.ok(e.store.project().themes.get(ids[0])!.knowledge!.title === null);
  e.store.close();
});

test("⑥ --retitle：--limit、dry-run、模型失败跳过该主题（重试一次）、新标题和现标题相同不写", async () => {
  const e = env();
  const ids = seedKnowledge(e, 3);
  const dry = await build.runKnowledgeRetitle({ store: e.store, now: () => new Date(e.clock.t), titler: fakeTitler().titler }, retitleOpts(e, { dryRun: true }));
  assert.deepEqual([dry.pending, dry.selected, dry.run], [3, 3, null]);
  assert.equal(e.derives().length, 3, "dry-run 不写库");

  const flaky = fakeTitler({ name: (c) => { if (c === `主题 ${ids[0]}`) throw new Error("第一个主题永远失败"); return `新·${c}`; } });
  const r = await build.runKnowledgeRetitle({ store: e.store, now: () => new Date(e.clock.t), titler: flaky.titler }, retitleOpts(e, { limit: 2 }));
  assert.deepEqual([r.selected, r.changed, r.failed, r.errors], [2, 1, 1, 0], "失败的主题记失败、不算 errored、跳过");
  assert.equal(flaky.calls.filter((c) => c === `主题 ${ids[0]}`).length, 2, "失败的那个主题重试了一次");
  assert.equal(e.title(ids[0]), `主题 ${ids[0]}`);

  const same = fakeTitler({ name: (c) => c });
  const r2 = await build.runKnowledgeRetitle({ store: e.store, now: () => new Date(e.clock.t), titler: same.titler }, retitleOpts(e));
  assert.equal(r2.changed, 0, "新标题和现标题相同不写版");
  assert.ok(r2.themes.some((x) => x.outcome === "same"));
  e.store.close();
});

test("⑥ --retitle 并发：同时在途不超过并发数、不止一个；每个结果回来就提交（不攒批）", async () => {
  const e = env();
  seedKnowledge(e, 6);
  const t = fakeTitler({ delayMs: 15 });
  const seen: number[] = [];
  const store = e.store;
  const origCommit = store.commitFrom.bind(store);
  store.commitFrom = ((plan: Parameters<typeof origCommit>[0], work: Parameters<typeof origCommit>[1]) => { seen.push(t.calls.length); return origCommit(plan, work); }) as typeof store.commitFrom;
  const r = await build.runKnowledgeRetitle({ store, now: () => new Date(e.clock.t), titler: t.titler }, retitleOpts(e, { concurrency: 3 }));
  assert.equal(r.changed, 6);
  assert.ok(t.inflight.max > 1 && t.inflight.max <= 3, `在途 ${t.inflight.max}`);
  assert.ok(seen[0] < 6, "第一次提交时模型调用还没发完：回来一个提交一个");
  e.store.close();
});

test("⑥ --retitle 失租：停止派发新调用，已在飞的结果丢弃不写", async () => {
  const e = env();
  const ids = seedKnowledge(e, 6);
  const t = fakeTitler({ delayMs: 10, hook: (k) => { if (k === 2) e.store.workDb.exec("UPDATE work_lease SET holder='别的进程'"); } });
  const before = e.derives().length;
  const r = await build.runKnowledgeRetitle({ store: e.store, now: () => new Date(e.clock.t), titler: t.titler }, retitleOpts(e, { concurrency: 2 }));
  assert.ok(r.errors >= 1 && r.problems.some((p) => /租约/.test(p)));
  assert.ok(t.calls.length < 6, `失租后不再派发（调了 ${t.calls.length} 次）`);
  assert.ok(e.derives().length - before <= 1, "失租后在飞的结果不写");
  assert.ok(ids.length === 6);
  e.store.close();
});

// ---------- ⑦ ab knowledge revert ----------

test("⑦ ab knowledge revert 把上一版的标题一起钉回；上一版没有标题就不带，标题回到更早的", async () => {
  const e = env();
  const a = e.put("a"), b = e.put("b");
  e.theme("th000001", a, b);
  e.publish("th000001"); // v1：没有标题
  const c = e.put("c");
  e.member(c, "th000001", "join");
  e.publish("th000001", { change: { value: "标题乙", by: { model: "m", prompt_version: "p" } }, snapshot: { basis: titleWork(e.store.project(), "th000001")!.snapshot.basis, groups: [], titleSessions: [] } }); // v2：标题乙
  assert.equal(e.title("th000001"), "标题乙");
  pinPreviousKnowledge(e.store, "th000001");
  const pin = e.derives().at(-1)!;
  assert.ok(pin.pinned && !("title" in pin), "上一版没有标题就不带");
  assert.equal(e.title("th000001"), "主题 th000001", "标题回到建主题时的，不被更晚的标题乙顶着");

  // 上一版有标题：钉回带上
  const d = e.put("d");
  e.member(d, "th000001", "join");
  const snap = () => ({ basis: titleWork(e.store.project(), "th000001")!.snapshot.basis, groups: [] as string[], titleSessions: [] as string[] });
  e.publish("th000001", { change: { value: "标题丙", by: { model: "m", prompt_version: "p" } }, snapshot: snap() }); // v4：标题丙（dirty 由新成员 d 引起）
  const e2 = e.put("e");
  e.member(e2, "th000001", "join");
  e.publish("th000001", { change: { value: "标题丁", by: { model: "m", prompt_version: "p" } }, snapshot: snap() });
  assert.equal(e.title("th000001"), "标题丁");
  pinPreviousKnowledge(e.store, "th000001");
  assert.ok(!("title" in e.derives().at(-1)!), "标题不复制到钉回事件上，沿着 pinned 取那一版现在有效的标题");
  assert.equal(e.title("th000001"), "标题丙");
  e.store.close();
});

test("publishKnowledge 带 snapshot：依据和快照不一致返回 stale 且不写事件", () => {
  const e = env();
  const a = e.put("a"), b = e.put("b");
  e.theme("th000001", a, b);
  const w = titleWork(e.store.project(), "th000001")!;
  const c = e.put("c");
  e.member(c, "th000001", "join");
  const before = e.derives().length;
  const r = e.publish("th000001", { change: { value: "标题", by: { model: "m", prompt_version: "p" } }, snapshot: w.snapshot });
  assert.equal(r.outcome, "stale");
  assert.equal(e.derives().length, before);
  assert.equal(e.store.project().themes.get("th000001")!.dirty, true);
  e.store.close();
});
