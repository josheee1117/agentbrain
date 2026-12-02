/**
 * 知识层 B1（设计 §5.7"主题与成员"）：L2 条目自动归入"讲同一件事"的主题，成员变化是可追溯、可整次撤销的 member 事件。
 * 假模型、假 embedding、可控时钟都是确定性的，不调真实模型、不真的 sleep。运行：node --test src/themes.test.ts
 *
 * 夹具是记忆库里"取用户邮箱"那 5 条的正文（e6cc360d、0e9af364、8c0429dc、279d766e、12d9ebd1）：
 * 两件事——"取邮箱用哪个字段"（e6、0e、8c）和"测试库缺 mediadb、邮件 E2E 先卡在取邮箱"（8c、27、12），8c 两件事都讲。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store, type Embedder } from "./store.ts";
import type { Chat, ChatMessage } from "./llm.ts";
import { relateInput, type MemberBody, type PropKind, type RememberBody } from "./l2.ts";
import * as intake from "./intake.ts";
import { runRelateBackfill } from "./relate-backfill.ts";
import { revertRun } from "./runs.ts";
import { themeTodo, THEME_BATCH } from "./themes.ts";
import { runThemeBackfill } from "./theme-backfill.ts";
import { ENV, FIX, MAIL, modelReply, matterVector, type ThemeQuestion } from "./theme-fixtures.ts";
import { ensureRelateWatermark, runWork, runWorkDrain, type WorkDeps } from "./work.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-themes-")));
process.env.HOME = base;
process.env.AB_REGISTRY = join(base, "repos");
mkdirSync(process.env.AB_REGISTRY);
let n = 0;
const MIN = 60_000;

const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "B1 验收" };

interface FakeOpts {
  /** 主题判定调用推进的时钟（毫秒）。 */
  themeStepMs?: number;
  /** 第几次主题判定调用时执行（模拟别的进程此刻抢走租约）。 */
  onTheme?: Record<number, () => void>;
  failTheme?: boolean;
  /** 主题回复自定义：给了就不按"读懂了"回答。 */
  themeReply?: (q: ThemeQuestion) => unknown;
}

type FakeChat = Chat & { relateCalls: number; themeCalls: number; themePrompts: string[] };

/** 假模型：回答由 theme-fixtures.ts 的 modelReply 确定；这里只记调用、推进时钟、按需注入故障。 */
function fakeChat(clock: { t: number }, opts: FakeOpts = {}): FakeChat {
  const f = (async (msgs: ChatMessage[]) => {
    const { isTheme, results } = modelReply(msgs, opts.themeReply);
    if (!isTheme) f.relateCalls++;
    else {
      f.themeCalls++;
      f.themePrompts.push(msgs[1].content!);
      clock.t += opts.themeStepMs ?? 0;
      opts.onTheme?.[f.themeCalls]?.();
      if (opts.failTheme) throw new Error("fake theme model down");
    }
    return { message: { role: "assistant", content: JSON.stringify({ results }) } as ChatMessage, tokens: 10 };
  }) as FakeChat;
  f.relateCalls = 0;
  f.themeCalls = 0;
  f.themePrompts = [];
  return f;
}

/** 向量按讲的事情摆：同一件事的条目互相接近（余弦 ≥ 0.7），不同事的正交。 */
const matterEmbed: Embedder = Object.assign(async (texts: string[]) => texts.map((t) => Float32Array.from(matterVector(t))), { model: "fake-embed" });

function env() {
  const dir = join(base, `e${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  const clock = { t: Date.parse("2026-12-02T00:00:00Z") };
  const tags = new Map<string, string>(); // 条目 id → 夹具标记
  const putFix = (tag: string): string => {
    const f = FIX[tag];
    const id = store.remember(pid, null, false, { kind: f.kind, text: f.text, trigger: f.trigger, body: f.body, confirmed: false, origin: "extract", basis: "agent_inference", evidence: [], source });
    tags.set(id, tag);
    return id;
  };
  const put = (label: string, kind: PropKind = "note"): string =>
    store.remember(pid, null, false, { kind, text: `hook 命令写绝对路径 ${label}`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
  ensureRelateWatermark(store);
  const deps = (chat: Chat, extra: Partial<WorkDeps> = {}): WorkDeps => ({
    store, now: () => new Date(clock.t), chat: { chat, model: "fake-llm" }, embedder: matterEmbed,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name), ...extra,
  });
  const count = (kind: string) => Number((store.workDb.prepare("SELECT COUNT(*) AS n FROM events WHERE kind=?").get(kind) as { n: number }).n);
  /** 直接写一条 member 事件（直接测投影用）。 */
  const member = (entry: string, theme: string, op: "join" | "leave", extra: Partial<MemberBody> = {}) => {
    const body: MemberBody = { theme, op, project_id: pid, reason: "夹具", model: "fixture", prompt_version: "v0", input: "x", ...extra };
    store.commit([{ kind: "member", project_id: pid, session_id: null, target_id: entry, body }], () => {});
  };
  /** 直接写一条 relate 事件，input 取条目当前 relateInput（相当于第 2 层判过）。 */
  const judge = (from: string, to: string, outcome = "refines") => {
    const p = store.project().props.get(from)!;
    store.commit([{ kind: "relate", project_id: pid, session_id: null, target_id: from, body: { outcome, target: to, reason: "夹具", model: "fixture", input: relateInput(p) } }], () => {});
  };
  /** 全库主题按"成员标记"列出：[[标题, [标记…]]…]，稳定排序。 */
  const partition = () => [...store.project().themes.values()]
    .filter((t) => t.members.length)
    .map((t) => [t.title, t.members.map((m) => tags.get(m) ?? m).sort()] as [string, string[]])
    .sort((a, b) => (a[0] < b[0] ? -1 : 1));
  return { store, dir, pid, clock, tags, putFix, put, deps, count, member, judge, partition };
}

const DRAIN = { sweep: false, dryRun: false, drainOnly: true } as const;
const themesOf = (store: Store, id: string) => store.project().props.get(id)!.themes;

// ---------- 投影 ----------

test("投影：join / leave 按 seq 应用；members 按 id 排序；条目 themes 同步", () => {
  const e = env();
  const [a, b, c] = [e.put("甲"), e.put("乙"), e.put("丙")];
  e.member(b, "th000001", "join", { title: "同一件事" });
  e.member(a, "th000001", "join");
  e.member(c, "th000001", "join");
  e.member(c, "th000001", "leave");
  const P = e.store.project();
  assert.deepEqual([...P.themes.keys()], ["th000001"]);
  const t = P.themes.get("th000001")!;
  assert.deepEqual([t.title, t.project_id, t.members], ["同一件事", e.pid, [a, b].sort()]);
  assert.deepEqual([P.props.get(a)!.themes, P.props.get(b)!.themes, P.props.get(c)!.themes], [["th000001"], ["th000001"], []]);
  e.store.close();
});

test("投影：归档、被替代的条目自动不算成员，恢复后回来；不写 leave", () => {
  const e = env();
  const [a, b] = [e.put("甲"), e.put("乙")];
  e.member(a, "th000001", "join", { title: "t" });
  e.member(b, "th000001", "join");
  const events = () => e.count("member");
  const before = events();
  e.store.lifecycle("archive", a, null, {});
  assert.deepEqual(e.store.project().themes.get("th000001")!.members, [b]);
  assert.deepEqual(themesOf(e.store, a), [], "归档的条目不属于任何主题");
  e.store.lifecycle("reactivate", a, null, {});
  assert.deepEqual(e.store.project().themes.get("th000001")!.members, [a, b].sort());
  assert.deepEqual(themesOf(e.store, a), ["th000001"]);
  assert.equal(events(), before, "归档与恢复都没有写 member 事件");
  e.store.close();
});

test("投影：成员关系不改条目本身——fp 不变，用户确认过的条目也能入主题且仍是已确认", () => {
  const e = env();
  const a = e.put("甲");
  e.store.lifecycle("confirm", a, null, {});
  const fp = e.store.project().props.get(a)!.fp;
  e.member(a, "th000001", "join", { title: "t" });
  const p = e.store.project().props.get(a)!;
  assert.deepEqual([p.fp, p.confirmed, p.themes], [fp, true, ["th000001"]]);
  e.store.close();
});

test("投影：themed 记最后一次以本条为主语的判定；peer 事件不算；空主题的 leave 只记 input", () => {
  const e = env();
  const [a, b] = [e.put("甲"), e.put("乙")];
  assert.equal(e.store.project().props.get(a)!.themed, null);
  e.member(a, "th000001", "join", { title: "t", input: "in-1" });
  e.member(b, "th000001", "join", { input: "in-b", peer: true });
  const P = e.store.project();
  assert.deepEqual(P.props.get(a)!.themed?.input, "in-1");
  assert.equal(P.props.get(b)!.themed, null, "peer join 不代表 b 自己判过");
  assert.deepEqual(P.props.get(b)!.themes, ["th000001"], "但 b 确实在主题里");
  e.member(a, "", "leave", { input: "in-2" });
  const p = e.store.project().props.get(a)!;
  assert.equal(p.themed?.input, "in-2");
  assert.deepEqual(p.themes, ["th000001"], "空主题的 leave 不改成员");
  assert.deepEqual([...e.store.project().themes.keys()], ["th000001"], "也不凭空多出一个主题");
  e.store.close();
});

test("投影：带 run 的 member 事件被 ab revert 整批跳过，成员集合回到运行前；其余运行不受影响", () => {
  const e = env();
  const [a, b, c] = [e.put("甲"), e.put("乙"), e.put("丙")];
  e.member(a, "th000001", "join", { title: "手写主题" });
  const run = "themes-20261202100000-ab12";
  e.member(b, "th000002", "join", { title: "运行里建的", run });
  e.member(c, "th000002", "join", { run, peer: true });
  e.member(a, "th000001", "leave", { run });
  assert.deepEqual([...e.store.project().themes.keys()].sort(), ["th000001", "th000002"]);
  assert.deepEqual(e.store.project().themes.get("th000001")!.members, []);
  revertRun(e.store, run, "测试");
  const P = e.store.project();
  assert.deepEqual([...P.themes.keys()], ["th000001"], "运行里新建的主题整个消失");
  assert.deepEqual(P.themes.get("th000001")!.members, [a], "运行里的 leave 也撤销了");
  assert.deepEqual([P.props.get(b)!.themes, P.props.get(b)!.themed], [[], null]);
  assert.equal(P.reverted, 3);
  e.store.close();
});

// ---------- 待判 ----------

test("待判：必须已判过关系；themed.input 等于当前输入就不再判；内容变了先重判关系", () => {
  const e = env();
  const [a, b] = [e.put("甲"), e.put("乙")];
  const todo = () => themeTodo(e.store.project()).map((p) => p.id);
  assert.deepEqual(todo(), [], "没判过关系的不判主题");
  e.judge(b, a);
  assert.deepEqual(todo(), [b]);
  assert.deepEqual(themeTodo(e.store.project(), "no-such-project"), [], "按项目过滤");
  e.member(b, "", "leave", { input: relateInput(e.store.project().props.get(b)!) });
  assert.deepEqual(todo(), [], "判过主题且输入没变");
  e.store.detail(b, null, { body: "补了详情正文，输入变了" });
  assert.deepEqual(todo(), [], "关系判定的输入也变了：先等关系重判，再判主题");
  e.judge(b, a);
  assert.deepEqual(todo(), [b], "关系重判完后，主题输入对不上，要重判");
  e.store.lifecycle("archive", b, null, {});
  assert.deepEqual(todo(), [], "归档的条目不判");
  e.store.close();
});

// ---------- 端到端：邮箱 5 条 ----------

const ORDERS = [
  ["e6", "0e", "8c", "27", "12"],
  ["12", "27", "8c", "0e", "e6"],
  ["e6", "27", "8c", "0e", "12"],
  ["8c", "12", "e6", "27", "0e"],
];
const EXPECT: [string, string[]][] = [
  [ENV, ["12", "27", "8c"]],
  [MAIL, ["0e", "8c", "e6"]],
].sort((a, b) => (a[0] < b[0] ? -1 : 1)) as [string, string[]][];

for (const order of ORDERS) {
  test(`邮箱 5 条按 ${order.join("→")} 写入：两个主题、成员一致；8c 同时在两个主题；没有重复主题`, async () => {
    const e = env();
    order.forEach((t) => e.putFix(t));
    const chat = fakeChat(e.clock);
    const r = await runWorkDrain(e.deps(chat), DRAIN);
    assert.equal(r.drain?.outcome, "empty");
    assert.deepEqual(e.partition(), EXPECT);
    const id8c = [...e.tags].find(([, t]) => t === "8c")![0];
    assert.equal(themesOf(e.store, id8c).length, 2, "同一条进了两个主题");
    for (const [id, t] of e.tags) if (t !== "8c") assert.equal(themesOf(e.store, id).length, 1, `${t} 只在一个主题里`);
    assert.equal(e.store.project().themes.size, 2, "相同主题没有重复新建");
    for (const t of e.store.project().themes.values()) assert.ok(t.members.length >= 2, "没有单成员主题");
    // 追溯：每个主题第一条 join 带标题，每条事件带模型和提示词版本，范围是本项目
    const rows = e.store.workDb.prepare("SELECT body FROM events WHERE kind='member' ORDER BY seq").all() as { body: string }[];
    const bodies = rows.map((x) => JSON.parse(x.body) as MemberBody);
    assert.equal(bodies.filter((b) => b.title).length, 2);
    assert.ok(bodies.every((b) => b.model === "fake-llm" && /^[0-9a-f]+$/.test(b.prompt_version) && b.project_id === e.pid && b.run === undefined && b.reason));
    assert.ok(bodies.every((b) => b.theme === "" || /^th[0-9a-f]{6}$/.test(b.theme)));
    // 再排空一次：没有待判，不再调模型、不写事件
    const events = e.count("member");
    const calls = chat.themeCalls;
    await runWorkDrain(e.deps(chat), DRAIN);
    assert.deepEqual([e.count("member"), chat.themeCalls], [events, calls]);
    e.store.close();
  });
}

test("邮箱 5 条：成员归档后主题不再列它，恢复后回来；输入变了会重判", async () => {
  const e = env();
  ["e6", "0e", "8c", "27", "12"].forEach((t) => e.putFix(t));
  await runWorkDrain(e.deps(fakeChat(e.clock)), DRAIN);
  const id = (tag: string) => [...e.tags].find(([, t]) => t === tag)![0];
  e.store.lifecycle("archive", id("8c"), null, {});
  assert.deepEqual(e.partition(), [[MAIL, ["0e", "e6"]], [ENV, ["12", "27"]]]);
  e.store.lifecycle("reactivate", id("8c"), null, {});
  assert.deepEqual(e.partition(), EXPECT);

  // 新来两条不属于任何主题的条目，判完后给 x 补了详情：输入变了 → 关系重判 → 主题重判，留下带新 input 的判定记录
  const chat = fakeChat(e.clock);
  e.put("无关的甲");
  const x = e.put("无关的乙");
  await runWorkDrain(e.deps(chat), DRAIN);
  assert.deepEqual(e.partition(), EXPECT, "x 不讲这两件事，成员集合不变");
  const [calls, events] = [chat.themeCalls, e.count("member")];
  await runWorkDrain(e.deps(chat), DRAIN);
  assert.deepEqual([chat.themeCalls, e.count("member")], [calls, events], "输入没变不重判");
  e.store.detail(x, null, { body: "补了详情正文，输入变了" });
  await runWorkDrain(e.deps(chat), DRAIN);
  assert.ok(chat.themeCalls > calls, "输入变了，主题重判");
  assert.ok(e.count("member") > events, "重判留下了新的判定记录（带新 input）");
  assert.deepEqual(e.partition(), EXPECT);
  e.store.close();
});

test("条目退出：重判后不再讲同一件事，member leave 让它从旧主题消失，旧主题不再列它", async () => {
  const e = env();
  const [a, b, c] = [e.put("甲"), e.put("乙"), e.put("丙")];
  e.judge(b, a);
  e.judge(c, a);
  e.judge(c, b);
  // 第一轮：全都说是同一件事，主题 {a,b,c}；第二轮：c 的内容变了，模型回答它不属于
  let same = true;
  const chat = fakeChat(e.clock, {
    themeReply: ({ candidates, neighbors }) => {
      if (candidates.length) return { themes: same ? [candidates[0].ref] : [], new_themes: [], reason: "测试" };
      return { themes: [], new_themes: [{ title: "同一件事", with: neighbors.map((x) => x.ref) }], reason: "测试" };
    },
  });
  await runWorkDrain(e.deps(chat), DRAIN);
  assert.deepEqual(e.store.project().themes.size, 1);
  assert.deepEqual([...e.store.project().themes.values()][0].members, [a, b, c].sort());
  same = false;
  e.store.detail(c, null, { body: "c 现在讲的是别的事" });
  e.judge(c, a, "unrelated"); // 关系重判
  e.judge(c, b, "unrelated");
  await runWorkDrain(e.deps(chat), DRAIN);
  assert.deepEqual([...e.store.project().themes.values()][0].members, [a, b].sort(), "c 退出，旧主题不再列它");
  assert.deepEqual(themesOf(e.store, c), []);
  const leaves = e.store.workDb.prepare("SELECT target_id, body FROM events WHERE kind='member'").all() as { target_id: string; body: string }[];
  assert.ok(leaves.some((x) => x.target_id === c && JSON.parse(x.body).op === "leave"), "退出是一条可追溯的 leave 事件");
  e.store.close();
});

test("相同主题不重复新建：同一批里两条都要求新开同一主题，后一条并进已开的那个", async () => {
  const e = env();
  const [x, y, z] = [e.put("甲"), e.put("乙"), e.put("丙")];
  e.judge(y, x);
  e.judge(z, x);
  e.judge(z, y);
  // 假模型不看候选，永远要求新开一个主题、和全部邻居一起（同一批里 z 的提示词里还没有 y 开的主题）
  const chat = fakeChat(e.clock, { themeReply: ({ neighbors }) => ({ themes: [], new_themes: [{ title: "同一件事", with: neighbors.map((x) => x.ref) }], reason: "测试" }) });
  await runWorkDrain(e.deps(chat), DRAIN);
  assert.equal(chat.themeCalls, 1, "两条在同一次调用里判");
  const themes = [...e.store.project().themes.values()];
  assert.equal(themes.length, 1, "只有一个主题");
  assert.deepEqual(themes[0].members, [x, y, z].sort());
  e.store.close();
});

test("模型回复不合格：整题按没判处理，不写事件，留到下次", async () => {
  const e = env();
  const [a, b] = [e.put("甲"), e.put("乙")];
  e.judge(b, a);
  for (const reply of [
    { themes: ["t9"], new_themes: [], reason: "引用了不存在的候选" },
    { themes: [], new_themes: [{ title: "没有邻居", with: ["m9"] }], reason: "邻居越界" },
    { themes: [], new_themes: [{ title: "", with: ["m1"] }], reason: "没有标题" },
    { reason: "格式不对" },
  ]) {
    const chat = fakeChat(e.clock, { themeReply: () => reply });
    const r = await runWorkDrain(e.deps(chat), DRAIN);
    assert.equal(e.count("member"), 0, JSON.stringify(reply));
    assert.equal(r.drain?.outcome, "errors");
    assert.ok(r.problems.some((p) => p.includes("主题")), r.problems.join("|"));
  }
  e.store.close();
});

test("孤立条目：模型说没有同一件事的邻居，写一条空主题的 leave 记下已判，不新建主题，也不再重判", async () => {
  const e = env();
  const [a, b] = [e.put("甲"), e.put("乙")];
  e.judge(b, a, "unrelated");
  const chat = fakeChat(e.clock, { themeReply: () => ({ themes: [], new_themes: [], reason: "各讲各的" }) });
  await runWorkDrain(e.deps(chat), DRAIN);
  assert.equal(e.store.project().themes.size, 0);
  const rows = e.store.workDb.prepare("SELECT target_id, body FROM events WHERE kind='member'").all() as { target_id: string; body: string }[];
  assert.deepEqual(rows.map((r) => [r.target_id, JSON.parse(r.body).theme, JSON.parse(r.body).op]), [[b, "", "leave"]]);
  const calls = chat.themeCalls;
  await runWorkDrain(e.deps(chat), DRAIN);
  assert.equal(chat.themeCalls, calls);
  e.store.close();
});

// ---------- 排空循环里的位置 ----------

test("排空：接在关系判定之后、同一租约；一次 runWorkDrain 关系和主题都判完，report.theme 有计数", async () => {
  const e = env();
  ["e6", "0e", "8c"].forEach((t) => e.putFix(t));
  const chat = fakeChat(e.clock);
  const r = await runWorkDrain(e.deps(chat), DRAIN);
  assert.ok(chat.relateCalls >= 1 && chat.themeCalls >= 1);
  assert.equal(r.theme.created, 1);
  assert.ok(r.theme.judged >= 1);
  assert.equal(r.theme.errors, 0);
  assert.equal(intake.leaseHeld(e.store.workDb, new Date(e.clock.t)), false, "退出时已释放租约");
  e.store.close();
});

test("不带 drain 的 runWork：这一轮关系判完才轮到主题，下一轮接着做", async () => {
  const e = env();
  ["e6", "0e", "8c"].forEach((t) => e.putFix(t));
  const chat = fakeChat(e.clock);
  await runWork(e.deps(chat), DRAIN);
  assert.equal(chat.themeCalls, 0, "关系这一轮还有新判的，主题等下一轮");
  await runWork(e.deps(chat), DRAIN);
  assert.ok(chat.themeCalls >= 1);
  assert.equal(e.store.project().themes.size, 1);
  e.store.close();
});

test("墙钟上限：关系判定用完时间就不进主题，outcome 记 capped", async () => {
  const e = env();
  ["e6", "0e", "8c"].forEach((t) => e.putFix(t));
  const chat = fakeChat(e.clock);
  const slow: Chat = (async (msgs: ChatMessage[], o?: unknown) => { e.clock.t += 21 * MIN; return (chat as unknown as (m: ChatMessage[], o?: unknown) => Promise<unknown>)(msgs, o); }) as Chat;
  const r = await runWorkDrain(e.deps(slow), DRAIN);
  assert.equal(r.drain?.outcome, "capped");
  assert.equal(chat.themeCalls, 0);
  assert.equal(e.count("member"), 0);
  e.store.close();
});

test("租约被接管：主题模型返回后旧进程不写 member，记接管问题", async () => {
  const e = env();
  ["e6", "0e", "8c"].forEach((t) => e.putFix(t));
  let other: string | null = null;
  const chat = fakeChat(e.clock, { themeStepMs: 11 * MIN, onTheme: { 1: () => { other = intake.acquireLease(e.store.workDb, new Date(e.clock.t)); } } });
  const r = await runWorkDrain(e.deps(chat), DRAIN);
  assert.ok(other, "另一持有者接管了租约");
  assert.equal(chat.themeCalls, 1, "旧进程不再发下一批");
  assert.equal(e.count("member"), 0, "旧进程一条 member 都没写");
  assert.equal(r.drain?.outcome, "errors");
  assert.ok(r.problems.some((p) => p.includes("接管")), r.problems.join("|"));
  assert.equal(intake.leaseHeld(e.store.workDb, new Date(e.clock.t)), true, "接管者的租约还在");
  e.store.close();
});

test("主题模型出错：不空转，原因写进 problems，待判留着", async () => {
  const e = env();
  ["e6", "0e", "8c"].forEach((t) => e.putFix(t));
  const chat = fakeChat(e.clock, { failTheme: true });
  const r = await runWorkDrain(e.deps(chat), DRAIN);
  assert.equal(r.drain?.outcome, "errors");
  assert.equal(r.theme.errors, 1);
  assert.ok(r.problems.some((p) => p.includes("fake theme model down")), r.problems.join("|"));
  assert.ok(themeTodo(e.store.project()).length > 0);
  e.store.close();
});

// ---------- 批量命令 ----------

/** 主题回填的运行目录：和关系回填分开，才能单独断言"没写事件就不留报告"。 */
const homeOf = (e: { dir: string }) => join(e.dir, "th");

/** 关系先用 A3 回填判完（只记关系），主题留给 themes --backfill。 */
async function relatedFive(order = ["e6", "0e", "8c", "27", "12"]) {
  const e = env();
  order.forEach((t) => e.putFix(t));
  const chat = fakeChat(e.clock);
  const rel = await runRelateBackfill(e.deps(chat), { dryRun: false, home: e.dir });
  assert.equal(rel.errors, 0);
  return { e, chat };
}

test("themes --backfill --dry-run：报全库待判数与预计调用，不调模型、不写库", async () => {
  const { e, chat } = await relatedFive();
  const before = [e.count("member"), chat.themeCalls];
  const r = await runThemeBackfill(e.deps(chat), { dryRun: true, home: homeOf(e) });
  assert.equal(r.pending, themeTodo(e.store.project()).length);
  assert.ok(r.pending >= 3);
  assert.deepEqual([r.selected, r.batches, r.calls], [r.pending, Math.ceil(r.pending / THEME_BATCH), Math.ceil(r.pending / THEME_BATCH)]);
  assert.deepEqual([e.count("member"), chat.themeCalls], before);
  assert.equal(r.run, null);
  assert.equal(existsSync(join(homeOf(e), "runs")), false, "dry-run 不落运行文件");
  e.store.close();
});

test("themes --backfill：事件带运行 id、报告原子落盘、统计对得上；再跑一次没有待判", async () => {
  const { e, chat } = await relatedFive();
  const r = await runThemeBackfill(e.deps(chat), { dryRun: false, home: homeOf(e) });
  assert.match(r.run!, /^themes-\d{14}-[0-9a-f]{4}$/);
  assert.deepEqual(e.partition(), EXPECT);
  assert.deepEqual([r.themesCreated, r.singleMemberThemes, r.multiThemeEntries, r.errors], [2, 0, 1, 0]);
  assert.equal(r.avgMembers, 3);
  assert.equal(r.calls, chat.themeCalls);
  assert.equal(r.tokens, chat.themeCalls * 10);
  const rows = e.store.workDb.prepare("SELECT body FROM events WHERE kind='member'").all() as { body: string }[];
  assert.ok(rows.length > 0 && rows.every((x) => JSON.parse(x.body).run === r.run), "每条 member 事件都带本次运行 id");
  const file = JSON.parse(readFileSync(join(homeOf(e), "runs", `${r.run}.json`), "utf8"));
  assert.deepEqual([file.run, file.themesCreated, file.judged], [r.run, 2, r.judged]);
  const again = await runThemeBackfill(e.deps(chat), { dryRun: false, home: homeOf(e) });
  assert.deepEqual([again.run, again.pending], [null, 0]);
  e.store.close();
});

test("themes --backfill 后 ab revert：成员集合回到空，之后可以重跑", async () => {
  const { e, chat } = await relatedFive();
  const r = await runThemeBackfill(e.deps(chat), { dryRun: false, home: homeOf(e) });
  assert.equal(e.store.project().themes.size, 2);
  revertRun(e.store, r.run!, "测试");
  const P = e.store.project();
  assert.equal(P.themes.size, 0, "成员集合恢复为空");
  assert.ok([...P.props.values()].every((p) => p.themes.length === 0 && p.themed === null));
  const again = await runThemeBackfill(e.deps(chat), { dryRun: false, home: homeOf(e) });
  assert.notEqual(again.run, r.run);
  assert.deepEqual(e.partition(), EXPECT);
  e.store.close();
});

test("themes --backfill --limit：断点续跑，两次合起来和一次跑完一致", async () => {
  const { e, chat } = await relatedFive();
  const first = await runThemeBackfill(e.deps(chat), { dryRun: false, limit: 1, home: homeOf(e) });
  assert.deepEqual([first.selected, first.judged], [1, 1]);
  assert.ok(first.pending > first.selected);
  const rest = await runThemeBackfill(e.deps(chat), { dryRun: false, home: homeOf(e) });
  assert.notEqual(rest.run, first.run);
  assert.deepEqual(e.partition(), EXPECT);
  e.store.close();
});

test("themes --backfill：有后台租约时报忙；模型失败记 errors、不留空报告；释放租约后调 afterRelease", async () => {
  const { e, chat } = await relatedFive();
  const held = intake.acquireLease(e.store.workDb, new Date(e.clock.t))!;
  const busy = await runThemeBackfill(e.deps(chat), { dryRun: false, home: homeOf(e) });
  assert.equal(busy.busy, true);
  intake.releaseLease(e.store.workDb, held);

  let released = 0;
  const bad = fakeChat(e.clock, { failTheme: true });
  const r = await runThemeBackfill(e.deps(bad, { afterRelease: () => { released++; } }), { dryRun: false, home: homeOf(e) });
  assert.equal(r.errors, 1);
  assert.equal(e.count("member"), 0);
  assert.equal(existsSync(join(homeOf(e), "runs")), false, "一条都没写就不留报告");
  assert.equal(released, 1);
  assert.equal(intake.leaseHeld(e.store.workDb, new Date(e.clock.t)), false);
  e.store.close();
});

test("themes --backfill --project：只判该项目的条目；库里没有的项目名报错", async () => {
  const { e, chat } = await relatedFive();
  await assert.rejects(runThemeBackfill(e.deps(chat), { project: "nope", dryRun: true, home: homeOf(e) }), /库里没有项目 nope/);
  const r = await runThemeBackfill(e.deps(chat), { project: "alpha", dryRun: true, home: homeOf(e) });
  assert.equal(r.pending, themeTodo(e.store.project()).length);
  e.store.close();
});

// ---------- 提示词 ----------

test("提示词：带版本号；候选主题给标题和成员摘要；邻居带编号", async () => {
  const e = env();
  ["e6", "0e", "8c"].forEach((t) => e.putFix(t));
  const chat = fakeChat(e.clock);
  await runWorkDrain(e.deps(chat), DRAIN);
  e.putFix("27"); // 27 和 8c 有关系，8c 已在"取邮箱字段"主题里：这个主题作为候选出现
  await runWorkDrain(e.deps(chat), DRAIN);
  const last = chat.themePrompts.at(-1)!;
  assert.match(last, /t1 「取用户邮箱要读的字段」/, "候选主题带标题");
  assert.match(last, /\n {2}- \[事实/, "候选主题下列成员摘要");
  assert.match(last, /\nm1: /, "邻居带编号");
  const body = JSON.parse((e.store.workDb.prepare("SELECT body FROM events WHERE kind='member' ORDER BY seq DESC LIMIT 1").get() as { body: string }).body) as MemberBody;
  assert.match(body.prompt_version, /^[0-9a-f]+$/i);
  e.store.close();
});

test("提示词：候选主题最多列 5 条成员摘要", async () => {
  const e = env();
  const members = Array.from({ length: 7 }, (_, i) => e.put(`成员${i}`));
  members.forEach((m, i) => e.member(m, "th000001", "join", { title: i === 0 ? "大主题" : undefined, input: relateInput(e.store.project().props.get(m)!) }));
  const s = e.put("新来的");
  e.judge(s, members[0]);
  const chat = fakeChat(e.clock, { themeReply: () => ({ themes: [], new_themes: [], reason: "" }) });
  await runWorkDrain(e.deps(chat), DRAIN);
  const block = chat.themePrompts.join("\n").split("## ").find((q) => q.includes("N: ") && q.includes("新来的"))!;
  assert.ok(block.includes("t1 「大主题」"), block);
  const lines = block.split("\n").filter((l) => l.startsWith("  - "));
  assert.equal(lines.length, 5);
  assert.ok(lines.every((l) => /成员\d/.test(l)), "摘要是成员正文，不是 id");
  e.store.close();
});
