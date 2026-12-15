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
import { backgroundThemeTodo, buildThemeItem, relateWontCome, themeTodo, THEME_BATCH } from "./themes.ts";
import { formatThemeBackfill, runThemeBackfill } from "./theme-backfill.ts";
import { ENV, FIX, MAIL, modelReply, matterVector, type ThemeQuestion } from "./theme-fixtures.ts";
import { RELATE_WATERMARK_KEY, ensureRelateWatermark, relateTodo, runWork, runWorkDrain, type WorkDeps } from "./work.ts";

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
  const putGlobal = (label: string): string =>
    store.remember(null, null, false, { kind: "note", text: `hook 命令写绝对路径 ${label}`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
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
  return { store, dir, pid, clock, tags, putFix, put, putGlobal, deps, count, member, judge, partition };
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
    themeReply: ({ n, candidates, neighbors }) => {
      if (candidates.length) return { themes: same || !n.includes("丙") ? [candidates[0].ref] : [], new_themes: [], reason: "测试" }; // 只有 c（丙）在第二轮说"不再属于"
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

test("相同主题不重复新建：同一批里两条都要求新开同一主题，后一条的答案作废，下一批带着新主题重判后并进去", async () => {
  const e = env();
  const [x, y, z] = [e.put("甲"), e.put("乙"), e.put("丙")];
  e.judge(y, x);
  e.judge(z, x);
  e.judge(z, y);
  // 假模型有候选就归候选，没有就新开一个主题、和全部邻居一起；同一批里 z 的提示词里看不到 y 刚开的主题
  const chat = fakeChat(e.clock, { themeReply: ({ candidates, neighbors }) => (candidates.length
    ? { themes: [candidates[0].ref], new_themes: [], reason: "测试" }
    : { themes: [], new_themes: [{ title: "同一件事", with: neighbors.map((x) => x.ref) }], reason: "测试" }) });
  await runWorkDrain(e.deps(chat), DRAIN);
  assert.equal(chat.themeCalls, 3, "第二条的旧答案作废，下一批重判；甲没当过关系主语，最后自己判一次（并进已开的主题）");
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
    { themes: [], reason: "缺 new_themes：不能当成孤立" },
    { new_themes: [], reason: "缺 themes：不能当成孤立" },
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
  assert.deepEqual(rows.map((r) => [r.target_id, JSON.parse(r.body).theme, JSON.parse(r.body).op]), [[b, "", "leave"], [a, "", "leave"]], "乙判过关系先判；甲被乙判过、自己不会当关系主语，随后也判");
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
  assert.equal(themeTodo(e.store.project()).length, 4, "判过关系的 4 条");
  assert.equal(r.pending, 5, "加上最早那条：被后来者判过关系、自己不会当关系主语");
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
  assert.deepEqual([r.calls, r.errors], [2, 2], "两批（判过关系的 4 条、最早那条）都失败");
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
  assert.equal(r.pending, 5);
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
  const last = chat.themePrompts.join("\n"); // 8c 因为新关系重判时，它所属的主题作为候选出现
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

// ---------- B1 审查修复（单 36） ----------

function permutations<T>(xs: readonly T[]): T[][] {
  if (xs.length <= 1) return [[...xs]];
  return xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((rest) => [x, ...rest]));
}

const FIVE = ["e6", "0e", "8c", "27", "12"] as const;
const idOf = (e: { tags: Map<string, string> }, tag: string) => [...e.tags].find(([, t]) => t === tag)![0];

test("邮箱 5 条每写一条就排空：120 种顺序都得到两个正确主题，8c 同属两个，没有单成员主题", async () => {
  const bad: string[] = [];
  for (const order of permutations(FIVE)) {
    const e = env();
    const chat = fakeChat(e.clock);
    for (const tag of order) {
      e.putFix(tag);
      await runWorkDrain(e.deps(chat), DRAIN);
    }
    const ok = JSON.stringify(e.partition()) === JSON.stringify(EXPECT)
      && e.store.project().themes.size === 2
      && themesOf(e.store, idOf(e, "8c")).length === 2;
    if (!ok) bad.push(`${order.join("→")}: ${JSON.stringify(e.partition())}`);
    e.store.close();
  }
  assert.deepEqual(bad, []);
});

test("邮箱 5 条：--limit 1 分段回填和一次回填得到同样的两个主题", async () => {
  const orders = permutations(FIVE).filter((_, i) => i % 4 === 0); // 30 种，确定性抽样
  const bad: string[] = [];
  for (const order of orders) {
    const { e, chat } = await relatedFive([...order]);
    let guard = 0;
    for (;;) {
      const r = await runThemeBackfill(e.deps(chat), { dryRun: false, limit: 1, home: homeOf(e) });
      if (!r.run || ++guard > 20) break;
    }
    if (JSON.stringify(e.partition()) !== JSON.stringify(EXPECT)) bad.push(`${order.join("→")}: ${JSON.stringify(e.partition())}`);
    e.store.close();
  }
  assert.deepEqual(bad, []);
  const whole = await relatedFive();
  await runThemeBackfill(whole.e.deps(whole.chat), { dryRun: false, home: homeOf(whole.e) });
  assert.deepEqual(whole.e.partition(), EXPECT);
  whole.e.store.close();
});

test("模型已看过某主题仍要求新开：尊重它，不因邻居是旧主题成员子集就并进去", async () => {
  const e = env();
  const [a, b, c] = [e.put("甲"), e.put("乙"), e.put("丙")];
  e.judge(a, b);
  e.judge(b, a);
  e.member(a, "th000001", "join", { title: "旧主题", input: relateInput(e.store.project().props.get(a)!) });
  e.member(b, "th000001", "join", { input: relateInput(e.store.project().props.get(b)!) });
  e.judge(c, a);
  e.judge(c, b);
  // 丙看过"旧主题"仍要求新开；甲乙因为多了关系被唤醒重判，保持原样
  const chat = fakeChat(e.clock, { themeReply: ({ n, candidates, neighbors }) => (n.includes("丙")
    ? { themes: [], new_themes: [{ title: "另一件事", with: neighbors.map((x) => x.ref) }], reason: `看过 ${candidates.length} 个候选` }
    : { themes: candidates.map((x) => x.ref), new_themes: [], reason: "保持" }) });
  await runWorkDrain(e.deps(chat), DRAIN);
  const P = e.store.project();
  assert.deepEqual([...P.themes.values()].map((t) => t.title).sort(), ["另一件事", "旧主题"]);
  assert.equal(P.props.get(c)!.themes.length, 1);
  assert.notEqual(P.props.get(c)!.themes[0], "th000001", "丙进了新开的主题，不是旧主题");
  e.store.close();
});

test("存量不被后台抢走：M2 式回填判出的条目，后台排空不写成员；themes --backfill 接着判，可整次撤销", async () => {
  const { e, chat } = await relatedFive();
  const themeCalls = chat.themeCalls;
  const drained = await runWorkDrain(e.deps(chat), DRAIN);
  assert.equal(drained.drain?.outcome, "empty");
  assert.deepEqual([e.count("member"), chat.themeCalls], [0, themeCalls], "后台没有碰存量");
  assert.ok(themeTodo(e.store.project()).length >= 3, "存量仍然待判");

  const r = await runThemeBackfill(e.deps(chat), { dryRun: false, home: homeOf(e) });
  assert.ok(r.judged > 0 && r.errors === 0);
  assert.deepEqual(e.partition(), EXPECT);
  const rows = e.store.workDb.prepare("SELECT body FROM events WHERE kind='member'").all() as { body: string }[];
  assert.ok(rows.every((x) => JSON.parse(x.body).run === r.run), "存量的成员事件全部带运行 id");

  revertRun(e.store, r.run!, "测试");
  assert.equal(e.store.project().themes.size, 0);
  await runWorkDrain(e.deps(chat), DRAIN);
  assert.equal(e.count("member"), rows.length, "撤销后存量仍归 M3，后台照样不写");
  e.store.close();
});

test("存量之外的新条目照常由后台判：存量条目不动，新条目自己的判定不带运行 id", async () => {
  const { e, chat } = await relatedFive();
  const early = e.put("无关的甲");
  const fresh = e.put("无关的乙"); // 两条互为近邻，后到的这条由后台判关系，再判主题；甲被后台判过、自己不当关系主语，也由后台判主题
  await runWorkDrain(e.deps(chat), DRAIN);
  const rows = e.store.workDb.prepare("SELECT target_id, body FROM events WHERE kind='member'").all() as { target_id: string; body: string }[];
  assert.deepEqual(rows.map((r) => r.target_id), [fresh, early], "只有两条新条目自己写了判定，存量没动");
  assert.ok(rows.every((r) => JSON.parse(r.body).run === undefined));
  e.store.close();
});

test("撤销建题运行后：没有无标题主题，指向它的后续 join 不再建主题，受影响主语回到待判", async () => {
  const { e, chat } = await relatedFive();
  const r = await runThemeBackfill(e.deps(chat), { dryRun: false, home: homeOf(e) });
  const mail = [...e.store.project().themes.values()].find((t) => t.title === MAIL)!;
  const x = e.put("后来的条目");
  const a = e.store.project().props.get(idOf(e, "e6"))!;
  e.judge(x, a.id);
  e.member(x, mail.id, "join", { input: relateInput(e.store.project().props.get(x)!) }); // 无运行 id、无标题的普通 join
  revertRun(e.store, r.run!, "测试");
  const P = e.store.project();
  assert.equal(P.themes.size, 0, "建题运行撤销后，没有无标题的残留主题");
  assert.deepEqual([P.props.get(x)!.themes, P.props.get(x)!.themed], [[], null], "x 没被标成已判");
  assert.ok(themeTodo(P).some((p) => p.id === x), "x 回到待判");
  e.store.close();
});

test("写成员事件的范围取主题对象：全局主题的 join 保留 null，不写成条目的项目", async () => {
  const e = env();
  const [g, h] = [e.putGlobal("全局甲"), e.putGlobal("全局乙")];
  const s = e.put("项目里的条目");
  e.member(g, "th000001", "join", { title: "全局主题", project_id: null, input: relateInput(e.store.project().props.get(g)!) });
  e.member(h, "th000001", "join", { project_id: null, input: relateInput(e.store.project().props.get(h)!) });
  e.judge(s, g);
  const chat = fakeChat(e.clock, { themeReply: ({ candidates }) => ({ themes: candidates.map((c) => c.ref), new_themes: [], reason: "项目条目归入全局主题" }) });
  await runWorkDrain(e.deps(chat), DRAIN);
  const rows = e.store.workDb.prepare("SELECT target_id, body FROM events WHERE kind='member' AND target_id=?").all(s) as { target_id: string; body: string }[];
  assert.equal(rows.length, 1);
  assert.equal(JSON.parse(rows[0].body).project_id, null, "全局主题的范围是 null");
  assert.equal(e.store.project().themes.get("th000001")!.project_id, null);
  e.store.close();
});

test("关系邻居不越过项目范围：全局主语看不到项目条目，项目主语仍能引全局；主题样本同样按本题范围过滤", async () => {
  const e = env();
  const beta = e.store.ensureProject("beta");
  const g = e.putGlobal("全局甲");
  const g2 = e.putGlobal("全局乙");
  const alphaItem = e.put("alpha 的条目");
  const betaItem = e.store.remember(beta, null, false, { kind: "note", text: "beta 的条目", confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
  e.judge(g, alphaItem);
  e.judge(g, g2);
  e.judge(alphaItem, g);
  const P0 = e.store.project();
  const globalItem = buildThemeItem(e.store, P0, P0.props.get(g)!);
  assert.deepEqual(globalItem.neighbors.map((n) => n.prop.id), [g2], "全局主语的邻居里没有项目条目");
  const projItem = buildThemeItem(e.store, P0, P0.props.get(alphaItem)!);
  assert.deepEqual(projItem.neighbors.map((n) => n.prop.id), [g], "项目主语能引全局条目");

  // 全局主题里混着 beta 的成员：alpha 主语的样本里不能出现 beta 的正文
  e.member(g, "th000001", "join", { title: "全局主题", project_id: null });
  e.member(betaItem, "th000001", "join", { project_id: null });
  const P1 = e.store.project();
  const seen = buildThemeItem(e.store, P1, P1.props.get(alphaItem)!);
  assert.deepEqual(seen.samples.get("th000001")!.map((m) => m.id), [g], "样本按主语的范围过滤，beta 条目不可见");
  e.store.close();
});

test("关系变了要重判主题：用户 ab relate --coexist、模型把相关改成无关，两端都回到待判", async () => {
  const e = env();
  const [a, b, c] = [e.put("甲"), e.put("乙"), e.put("丙")];
  e.judge(a, b);
  e.judge(b, a);
  e.judge(c, a);
  const mark = (id: string) => e.member(id, "", "leave", { input: relateInput(e.store.project().props.get(id)!) });
  [a, b, c].forEach(mark);
  const todo = () => themeTodo(e.store.project()).map((p) => p.id).sort();
  assert.deepEqual(todo(), []);
  // 用户裁决：b 与 a 无关
  e.store.commit([{ kind: "relate", project_id: e.pid, session_id: null, target_id: b, body: { outcome: "unrelated", target: a, reason: "用户改判", model: "user" } }], () => {});
  assert.deepEqual(todo(), [a, b].sort(), "关系两端都回到待判");
  [a, b].forEach(mark);
  assert.deepEqual(todo(), []);
  // 模型重判把 c 与 a 从相关改成无关
  e.judge(c, a, "unrelated");
  assert.deepEqual(todo(), [a, c].sort());
  [a, c].forEach(mark);
  assert.deepEqual(todo(), [], "判完后不再反复待判");
  e.store.close();
});

test("向量差 2 条：回填不写成员，也不留运行；向量补齐后才判", async () => {
  const e = env();
  const fillers = Array.from({ length: 200 }, (_, i) => e.put(`填充 ${i}`));
  const [m1, m2] = [e.putFix("e6"), e.putFix("0e")];
  [...fillers, m1, m2].forEach((id, i) => { if (i > 0) e.judge(id, fillers[0]); });
  e.judge(fillers[0], fillers[1]);
  let embedCalls = 0;
  const flaky: Embedder = Object.assign(async (texts: string[]) => {
    if (++embedCalls > 1) throw new Error("embedding 服务掉线");
    return texts.map((t) => Float32Array.from(matterVector(t)));
  }, { model: "fake-embed" });
  const chat = fakeChat(e.clock);
  const r = await runThemeBackfill(e.deps(chat, { embedder: flaky }), { dryRun: false, home: homeOf(e) });
  assert.equal(e.count("member"), 0, "向量没齐就不写成员");
  assert.ok(r.errors > 0 && r.run === null, JSON.stringify(r.problems));
  assert.equal(chat.themeCalls, 0);

  const ok = await runThemeBackfill(e.deps(chat), { dryRun: false, home: homeOf(e) });
  assert.equal(ok.errors, 0);
  const theme = [...e.store.project().themes.values()].find((t) => t.title === MAIL);
  assert.deepEqual(theme?.members.sort(), [m1, m2].sort(), "补齐向量后两条互为近邻，进了同一个主题");
  e.store.close();
});

test("回填被接管租约：模型返回后旧进程一条 member 都不写，报告记接管", async () => {
  const { e } = await relatedFive();
  let other: string | null = null;
  const chat = fakeChat(e.clock, { themeStepMs: 11 * MIN, onTheme: { 1: () => { other = intake.acquireLease(e.store.workDb, new Date(e.clock.t)); } } });
  const r = await runThemeBackfill(e.deps(chat), { dryRun: false, home: homeOf(e), concurrency: 1 }); // 串行：第一批就失租，看下一批还发不发
  assert.ok(other, "另一持有者接管了租约");
  assert.equal(chat.themeCalls, 1, "失租后不再发下一批");
  assert.equal(e.count("member"), 0);
  assert.ok(r.errors > 0 && r.problems.some((p) => p.includes("接管")), r.problems.join("|"));
  assert.equal(r.judged, 0);
  assert.equal(intake.leaseHeld(e.store.workDb, new Date(e.clock.t)), true, "接管者的租约还在，旧进程没有释放它");
  e.store.close();
});

/** 邮箱 5 条再加几条互不相干的已判关系条目：待判够多批，才看得出并发。 */
async function relatedMany() {
  const { e, chat } = await relatedFive();
  const first = [...e.store.project().props.keys()][0];
  for (let i = 0; i < 6; i++) e.judge(e.put(`额外${i}`), first, "unrelated");
  assert.ok(themeTodo(e.store.project()).length > 2 * THEME_BATCH);
  return { e, chat };
}

/** 记下同时在途的主题请求数；每次请求让出一次事件循环，让并发的批真的重叠（不 sleep）。 */
function overlapping(chat: FakeChat): { chat: FakeChat; state: { peak: number } } {
  const state = { peak: 0 };
  let inflight = 0;
  const wrapped = (async (msgs: ChatMessage[], o: Parameters<Chat>[1]) => {
    const theme = msgs[0].content!.includes("主题");
    if (theme) state.peak = Math.max(state.peak, ++inflight);
    await new Promise<void>((r) => setImmediate(r));
    try {
      return await chat(msgs, o);
    } finally {
      if (theme) inflight--;
    }
  }) as FakeChat;
  return { chat: Object.assign(wrapped, { relateCalls: 0, themeCalls: 0, themePrompts: [] }), state };
}

test("themes --backfill --concurrency 2：两批同时在途；报告记并发数、耗时和作废数；跑完没有待判", async () => {
  const { e, chat } = await relatedMany();
  const o = overlapping(chat);
  const start = e.clock.t;
  const r = await runThemeBackfill(e.deps(o.chat), { dryRun: false, concurrency: 2, home: homeOf(e) });
  assert.equal(o.state.peak, 2, "两批同时在途");
  assert.deepEqual([r.errors, r.concurrency, r.wallMs], [0, 2, e.clock.t - start]);
  assert.ok(r.answered >= r.judged && r.invalidated >= 0 && r.invalidated <= r.answered, `${r.answered}/${r.invalidated}`);
  const saved = JSON.parse(readFileSync(join(homeOf(e), "runs", `${r.run}.json`), "utf8"));
  assert.deepEqual([saved.concurrency, saved.invalidated], [2, r.invalidated]);
  const rest = await runThemeBackfill(e.deps(chat), { dryRun: false, home: homeOf(e) });
  assert.deepEqual([rest.run, rest.pending], [null, 0], "作废的条目在本次里已经重判完，没有遗留");
  assert.equal([...e.store.project().themes.values()].filter((t) => t.members.length === 1).length, 0, "没有单成员主题");
  e.store.close();
});

test("themes --backfill 不给 --concurrency：默认并发 2（并发 4 实测作废超过 30%）", async () => {
  const { e, chat } = await relatedMany();
  const o = overlapping(chat);
  const r = await runThemeBackfill(e.deps(o.chat), { dryRun: false, home: homeOf(e) });
  assert.deepEqual([r.concurrency, o.state.peak], [2, 2]);
  e.store.close();
});

test("themes --backfill --concurrency 2：两批在途时租约被接管，一条 member 都不写、不再发新请求", async () => {
  const { e } = await relatedMany();
  let other: string | null = null;
  const chat = fakeChat(e.clock, { onTheme: { 1: () => { other = intake.acquireLease(e.store.workDb, new Date(e.clock.t + 11 * MIN)); } }, themeStepMs: 11 * MIN });
  const r = await runThemeBackfill(e.deps(overlapping(chat).chat), { dryRun: false, concurrency: 2, home: homeOf(e) });
  assert.ok(other, "另一持有者接管了租约");
  assert.equal(chat.themeCalls, 2, "两批都已经发出，失租后没有第三批");
  assert.equal(e.count("member"), 0);
  assert.ok(r.errors > 0 && r.problems.some((p) => p.includes("接管")), r.problems.join("|"));
  e.store.close();
});

test("回复缺字段：回填和后台都整题保留待判，不写孤立记号；新主题数量不设上限", async () => {
  const { e } = await relatedFive();
  for (const reply of [{ themes: [], reason: "缺 new_themes" }, { new_themes: [], reason: "缺 themes" }]) {
    const chat = fakeChat(e.clock, { themeReply: () => reply });
    const r = await runThemeBackfill(e.deps(chat), { dryRun: false, home: homeOf(e) });
    assert.equal(e.count("member"), 0, JSON.stringify(reply));
    assert.ok(r.errors > 0);
  }
  e.store.close();

  const many = env();
  const [a, b] = [many.put("甲"), many.put("乙")];
  many.judge(b, a);
  // 乙先判、开 4 个主题带上甲；甲随后自己判时 4 个主题都是候选，全归进去
  const chat = fakeChat(many.clock, { themeReply: ({ candidates, neighbors }) => (candidates.length
    ? { themes: candidates.map((c) => c.ref), new_themes: [], reason: "四件事" }
    : { themes: [], new_themes: ["一", "二", "三", "四"].map((title) => ({ title, with: [neighbors[0].ref] })), reason: "四件事" }) });
  await runWorkDrain(many.deps(chat), DRAIN);
  assert.equal(many.store.project().themes.size, 4, "第 4 个新主题不再被整题拒收");
  many.store.close();
});

test("回填报告：首批请求就抛错也如实计调用，没写事件就没有文件路径和可撤销运行", async () => {
  const { e } = await relatedFive();
  const bad = fakeChat(e.clock, { failTheme: true });
  const r = await runThemeBackfill(e.deps(bad), { dryRun: false, home: homeOf(e) });
  assert.deepEqual([r.calls, r.tokens, r.errors, r.file], [2, 0, 2, null], "两批都发出、都失败");
  assert.equal(existsSync(join(homeOf(e), "runs")), false);
  assert.match(formatThemeBackfill(r, false), /没有可撤销的运行/);
  assert.doesNotMatch(formatThemeBackfill(r, false), /逐条结论/);
  e.store.close();
});

/** 按标签给向量：正文里带「#标签」的条目取对应向量，其余落在第 4 维（和谁都不近）。 */
function labelEmbed(vectors: Record<string, number[]>): Embedder {
  return Object.assign(async (texts: string[]) => texts.map((t) => {
    const hit = Object.keys(vectors).find((k) => t.includes(`#${k}`));
    return Float32Array.from(hit ? vectors[hit] : [0, 0, 0, 1]);
  }), { model: "label-embed" });
}

test("孤立条目也判主题：近邻都不到 0.7、关系判定不会来的新条目，后台照样判主题；水位线之前的孤立存量留给回填", async () => {
  const e = env();
  const stock = e.put("#S 存量里的孤立条目");
  intake.setMeta(e.store.workDb, RELATE_WATERMARK_KEY, String(e.store.project().props.get(stock)!.seq));
  const a = e.put("#A 回复要短");
  const b = e.put("#B 结论先行"); // 和 A 余弦 0.65：不够关系门槛 0.7，够主题邻居下限 0.6
  const embedder = labelEmbed({ A: [1, 0, 0, 0], B: [0.65, Math.sqrt(1 - 0.65 ** 2), 0, 0], S: [0, 0, 1, 0] });
  const chat = fakeChat(e.clock, {
    themeReply: ({ candidates, neighbors }) => {
      const have = candidates.filter((t) => t.title === "回复风格").map((t) => t.ref);
      return { themes: have, new_themes: have.length || !neighbors.length ? [] : [{ title: "回复风格", with: neighbors.map((x) => x.ref) }], reason: "同一件事" };
    },
  });
  await runWorkDrain(e.deps(chat, { embedder }), DRAIN);
  assert.equal(chat.relateCalls, 0, "近邻都不到 0.7，关系判定没有题");
  assert.deepEqual(e.partition(), [["回复风格", [a, b].sort()]], "A、B 没判过关系也进了同一个主题");
  const P = e.store.project();
  assert.equal(P.props.get(stock)!.themed, null, "水位线之前的孤立存量后台不碰");
  assert.ok(themeTodo(P, undefined, (p) => relateWontCome(e.store, P, p)).some((p) => p.id === stock), "回填看得到它");
  e.store.close();
});

test("按主题向量补候选：和每个成员都不到 0.6、和主题整体相近的条目，候选里有这个主题", async () => {
  const e = env();
  const x = e.put("#X 报告列明细");
  const y = e.put("#Y 汇报带数字");
  for (const id of [x, y]) e.member(id, "th000001", "join", { title: "汇报写法", input: relateInput(e.store.project().props.get(id)!) });
  const c = e.put("#C 结果逐条列"); // 和 X、Y 各 0.55，和主题向量（X+Y 归一）0.78
  const embedder = labelEmbed({ X: [1, 0, 0, 0], Y: [0, 1, 0, 0], C: [0.55, 0.55, Math.sqrt(1 - 2 * 0.55 ** 2), 0] });
  const chat = fakeChat(e.clock, { themeReply: ({ candidates }) => ({ themes: candidates.filter((t) => t.title === "汇报写法").map((t) => t.ref), new_themes: [], reason: "同一件事" }) });
  await runWorkDrain(e.deps(chat, { embedder }), DRAIN);
  assert.ok(chat.themePrompts.some((p) => p.includes("「汇报写法」")), "提示词的候选里有按主题向量补进来的主题");
  assert.deepEqual(themesOf(e.store, c), ["th000001"], "C 归入已有主题");
  e.store.close();
});

test("先到的条目被后来者判过关系、自己永远不会当主语：也进主题判定，不卡在关系判定上", async () => {
  const e = env();
  const a = e.put("#A 先到的条目");
  const b = e.put("#B 后到的条目"); // 和 A 余弦 0.9：关系判定由后到的 B 去判 A，A 自己的 judged 永远是 null
  const embedder = labelEmbed({ A: [1, 0, 0, 0], B: [0.9, Math.sqrt(1 - 0.81), 0, 0] });
  const chat = fakeChat(e.clock, { themeReply: () => ({ themes: [], new_themes: [], reason: "各讲各的" }) });
  await runWorkDrain(e.deps(chat, { embedder }), DRAIN);
  const P = e.store.project();
  assert.equal(chat.relateCalls, 1, "只有 B 当主语判了一次关系");
  assert.equal(P.props.get(a)!.judged, null, "A 没当过主语");
  assert.notEqual(P.props.get(b)!.themed, null);
  assert.notEqual(P.props.get(a)!.themed, null, "A 也判过主题");
  e.store.close();
});

test("项目条目遇到后写入的全局条目：全局条目看不到它，由项目条目自己当主语判关系，再判主题", async () => {
  const e = env();
  const p = e.put("#A 项目条目先到");
  const g = e.putGlobal("#B 全局条目后到"); // 余弦 0.9，但 g 的近邻只看全局，轮不到它去判 p
  const embedder = labelEmbed({ A: [1, 0, 0, 0], B: [0.9, Math.sqrt(1 - 0.81), 0, 0] });
  const chat = fakeChat(e.clock, { themeReply: () => ({ themes: [], new_themes: [], reason: "各讲各的" }) });
  await runWorkDrain(e.deps(chat, { embedder }), DRAIN);
  const P = e.store.project();
  assert.equal(chat.relateCalls, 1, "这一对由项目条目判一次");
  assert.notEqual(P.props.get(p)!.judged, null, "项目条目当过主语");
  assert.notEqual(P.props.get(p)!.themed, null, "项目条目判过主题");
  assert.notEqual(P.props.get(g)!.themed, null, "全局条目判过主题");
  assert.deepEqual(relateTodo(e.store), [], "判完不再回到待判");
  e.store.close();
});

test("旧关系记录没记内容指纹、近邻都是判过的后来者：回填认得出它不会再判关系；水位线之前的后台不碰", async () => {
  const e = env();
  const a = e.put("#A 旧记录");
  const b = e.put("#B 后来者");
  const far = e.put("#S 不相近的条目");
  await e.store.syncVectors(labelEmbed({ A: [1, 0, 0, 0], B: [0.9, Math.sqrt(1 - 0.81), 0, 0], S: [0, 0, 1, 0] }), "label-embed");
  e.store.commit([{ kind: "relate", project_id: e.pid, session_id: null, target_id: a, body: { outcome: "refines", target: far, reason: "旧版", model: "fixture" } }], () => {});
  e.judge(b, a);
  const P = e.store.project();
  assert.equal(P.props.get(a)!.judged?.input, null, "旧记录没有指纹");
  assert.deepEqual(relateTodo(e.store, {}).map((x) => x.prop.id).filter((id) => id === a), [], "关系回填也不会再判它");
  const backfill = themeTodo(P, undefined, (x) => relateWontCome(e.store, P, x)).map((x) => x.id);
  assert.ok(backfill.includes(a), "主题回填看得到它");
  const watermark = P.props.get(far)!.seq;
  const background = backgroundThemeTodo(P, (x) => relateWontCome(e.store, P, x, undefined, true), watermark).map((x) => x.id);
  assert.ok(!background.includes(a), "存量留给回填，后台不碰");
  e.store.close();
});
