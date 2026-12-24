/**
 * 知识层 B2（设计 §5.7"知识版本（原句）"）：每个主题一份由成员原句确定性生成的知识，成员或成员内容一变就标脏，
 * 后台排空里重算；内容没变只写核对事件。假模型、假 embedding 都是确定性的，不调真实模型、不真的 sleep。运行：node --test src/knowledge.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store, type Embedder } from "./store.ts";
import type { Chat, ChatMessage } from "./llm.ts";
import { relateInput, type DeriveBody, type KnowledgePoint, type MemberBody, type PropKind, type RememberBody, type Scene } from "./l2.ts";
import { revertRun } from "./runs.ts";
import { backgroundKnowledgeTodo, checkCoverage, deriveVerbatim, knowledgeTodo, publishKnowledge } from "./knowledge.ts";
import { runKnowledgeBuild } from "./knowledge-build.ts";
import { ENV, FIX, MAIL, matterVector, modelReply } from "./theme-fixtures.ts";
import { ensureRelateWatermark, runWorkDrain, type WorkDeps } from "./work.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-knowledge-")));
process.env.HOME = base;
process.env.AB_REGISTRY = join(base, "repos");
mkdirSync(process.env.AB_REGISTRY);
let n = 0;

const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "B2 验收" };
const DRAIN = { sweep: false, dryRun: false, drainOnly: true } as const;
const matterEmbed: Embedder = Object.assign(async (texts: string[]) => texts.map((t) => Float32Array.from(matterVector(t))), { model: "fake-embed" });

type FakeChat = Chat & { themeCalls: number; relateCalls: number };
function fakeChat(): FakeChat {
  const f = (async (msgs: ChatMessage[]) => {
    const { isTheme, results } = modelReply(msgs);
    if (isTheme) f.themeCalls++;
    else f.relateCalls++;
    return { message: { role: "assistant", content: JSON.stringify({ results }) } as ChatMessage, tokens: 10 };
  }) as FakeChat;
  f.themeCalls = 0;
  f.relateCalls = 0;
  return f;
}

interface PutOpts { trigger?: string; confirmed?: boolean; scenes?: Scene[]; kind?: PropKind; global?: boolean; text?: string }

function env() {
  const dir = join(base, `e${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  const clock = { t: Date.parse("2026-12-02T00:00:00Z") };
  ensureRelateWatermark(store);
  const put = (label: string, o: PutOpts = {}): string =>
    store.remember(o.global ? null : pid, null, false, {
      kind: o.kind ?? "note", text: o.text ?? `原句 ${label}`, ...(o.trigger ? { trigger: o.trigger } : {}), ...(o.scenes ? { scenes: o.scenes } : {}),
      confirmed: o.confirmed ?? false, origin: o.confirmed ? "manual" : "extract", basis: "user_directive", evidence: [], source,
    });
  const member = (entry: string, theme: string, op: "join" | "leave", extra: Partial<MemberBody> = {}) => {
    const p = store.project().props.get(entry)!;
    const body: MemberBody = { theme, op, project_id: pid, reason: "夹具", model: "fixture", prompt_version: "v0", input: relateInput(p), ...extra };
    store.commit([{ kind: "member", project_id: pid, session_id: null, target_id: entry, body }], () => {});
  };
  /** 建一个主题：第一个成员带标题创建，其余 join。 */
  const theme = (id: string, ...entries: string[]) => entries.forEach((e, i) => member(e, id, "join", i === 0 ? { title: `主题 ${id}` } : {}));
  const relate = (from: string, to: string, outcome: string) => {
    const p = store.project().props.get(from)!;
    store.commit([{ kind: "relate", project_id: pid, session_id: null, target_id: from, body: { outcome, target: to, reason: "夹具", model: "fixture", input: relateInput(p) } }], () => {});
  };
  const deriveEvents = (): DeriveBody[] =>
    (store.workDb.prepare("SELECT body FROM events WHERE kind='derive' ORDER BY seq").all() as { body: string }[]).map((r) => JSON.parse(r.body) as DeriveBody);
  const publish = (id: string, run?: string) => publishKnowledge(store, id, { fence: () => {}, ...(run ? { run } : {}) });
  const publishAll = () => knowledgeTodo(store.project()).map((t) => publish(t.id));
  const deps = (chat: Chat): WorkDeps => ({
    store, now: () => new Date(clock.t), chat: { chat, model: "fake-llm" }, embedder: matterEmbed,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name),
  });
  const points = (id: string): KnowledgePoint[] => store.project().themes.get(id)!.knowledge!.points;
  return { store, dir, pid, clock, put, member, theme, relate, deriveEvents, publish, publishAll, deps, points };
}

// ---------- 生成 ----------

test("生成：每个成员一个要点，原句不改写，条件取 trigger，范围、场景、确认由被引条目推出", () => {
  const e = env();
  const a = e.put("甲", { trigger: "仅测试环境", confirmed: true, scenes: ["test"] });
  const b = e.put("乙", { scenes: ["code", "test"] });
  const c = e.put("丙", { trigger: "绑定缺失时", scenes: ["code"] });
  e.theme("th000001", a, b, c);
  assert.equal(e.store.project().themes.get("th000001")!.dirty, true, "没有知识的主题是脏的");
  const draft = deriveVerbatim(e.store.project().themes.get("th000001")!, e.store.project());
  const byCite = new Map(draft.points.map((p) => [p.cites[0], p]));
  assert.equal(draft.points.length, 3);
  assert.deepEqual(byCite.get(a), { text: "原句 甲", cites: [a], conditions: ["仅测试环境"], scope: e.pid, scenes: ["test"], conflict: null, confirmed: true });
  assert.deepEqual(byCite.get(b), { text: "原句 乙", cites: [b], conditions: [], scope: e.pid, scenes: ["code", "test"], conflict: null, confirmed: false });
  assert.deepEqual(byCite.get(c)!.conditions, ["绑定缺失时"]);
  assert.deepEqual(draft.points.map((p) => p.cites[0]), [a, b, c].sort(), "要点按引用 id 排序");
  assert.deepEqual(Object.keys(draft.basis).sort(), [a, b, c].sort());
  e.store.close();
});

test("生成：全局条目范围为 null；被引条目有任一无场景则要点场景为 []（全阶段）", () => {
  const e = env();
  const g = e.put("全局", { global: true, scenes: ["design"] });
  const dupA = e.put("同一句甲", { scenes: ["design"] });
  const dupB = e.put("同一句乙");
  e.theme("th000001", g, dupA, dupB);
  e.relate(dupA, dupB, "duplicate");
  const pts = deriveVerbatim(e.store.project().themes.get("th000001")!, e.store.project()).points;
  assert.equal(pts.find((p) => p.cites.includes(g))!.scope, null);
  const group = pts.find((p) => p.cites.includes(dupA))!;
  assert.deepEqual(group.cites, [dupA, dupB].sort());
  assert.deepEqual(group.scenes, [], "重复组里有成员没场景，整个要点算全阶段");
  assert.equal(group.scope, e.pid);
  e.store.close();
});

test("生成：已判 duplicate 的对合成一个要点，代表句取已确认的、再取最新的；条件收齐不丢", () => {
  const e = env();
  const old = e.put("旧稿", { trigger: "条件一" });
  const fresh = e.put("新稿", { trigger: "条件二" });
  const sure = e.put("确认稿", { trigger: "条件一", confirmed: true });
  const lone = e.put("孤立");
  e.theme("th000001", old, fresh, sure, lone);
  e.relate(fresh, old, "duplicate");
  let pts = deriveVerbatim(e.store.project().themes.get("th000001")!, e.store.project()).points;
  let g = pts.find((p) => p.cites.includes(old))!;
  assert.deepEqual([g.text, g.cites, g.conditions], ["原句 新稿", [old, fresh].sort(), ["条件一", "条件二"]], "没有已确认的取最新");
  e.relate(sure, old, "duplicate");
  pts = deriveVerbatim(e.store.project().themes.get("th000001")!, e.store.project()).points;
  g = pts.find((p) => p.cites.includes(old))!;
  assert.deepEqual([g.text, g.cites.length, g.confirmed], ["原句 确认稿", 3, false], "已确认优先；组里还有未确认成员，confirmed 为 false");
  assert.equal(pts.length, 2);
  e.store.close();
});

test("生成：和确认条目冲突时双方要点都在，确认条目原句不被改写", () => {
  const e = env();
  const sure = e.put("用户确认的结论", { confirmed: true, trigger: "生产环境" });
  const draft = e.put("模型草稿的相反结论");
  const other = e.put("无关成员");
  e.theme("th000001", sure, draft, other);
  e.relate(draft, sure, "conflicts");
  e.publish("th000001");
  const pts = e.points("th000001");
  const ps = pts.find((p) => p.cites[0] === sure)!;
  const pd = pts.find((p) => p.cites[0] === draft)!;
  assert.deepEqual([ps.text, ps.confirmed, ps.conflict], ["原句 用户确认的结论", true, [draft]]);
  assert.deepEqual([pd.text, pd.confirmed, pd.conflict], ["原句 模型草稿的相反结论", false, [sure]]);
  assert.equal(pts.find((p) => p.cites[0] === other)!.conflict, null);
  e.store.close();
});

test("生成：红线条目原文进要点", () => {
  const e = env();
  const text = "永远不要在生产库上跑 DROP；先备份再动手。";
  const id = e.store.remember(e.pid, null, false, { kind: "rule", text, confirmed: true, redline: true, origin: "manual", source });
  const x = e.put("同主题");
  e.theme("th000001", id, x);
  e.publish("th000001");
  assert.equal(e.points("th000001").find((p) => p.cites[0] === id)!.text, text);
  e.store.close();
});

// ---------- 校验 ----------

test("校验：每个要点有引用且引用的都是当前成员；条件覆盖三种坏输出都被拒收", () => {
  const e = env();
  const a = e.put("甲", { trigger: "仅测试环境" });
  const b = e.put("乙", { trigger: "绑定缺失时" });
  e.theme("th000001", a, b);
  const proj = e.store.project();
  const members = proj.themes.get("th000001")!.members.map((id) => proj.props.get(id)!);
  const good = deriveVerbatim(proj.themes.get("th000001")!, proj).points;
  assert.deepEqual(checkCoverage(good, members), { ok: true, missing: [] });

  const pa = good.find((p) => p.cites[0] === a)!;
  const pb = good.find((p) => p.cites[0] === b)!;
  const dropped = checkCoverage([{ ...pa, conditions: [] }, pb], members);
  assert.equal(dropped.ok, false, "缺某成员的条件");
  assert.match(dropped.missing.join("\n"), /仅测试环境/);

  const moved = checkCoverage([{ ...pa, conditions: [] }, { ...pb, conditions: [...pb.conditions, "仅测试环境"] }], members);
  assert.equal(moved.ok, false, "条件挪到引用别的条目的要点上");
  assert.match(moved.missing.join("\n"), /仅测试环境/);

  const ghost = checkCoverage([pa, pb, { ...pa, cites: ["ffffffff-0000-0000-0000-000000000000"] }], members);
  assert.equal(ghost.ok, false, "引用不存在的条目");
  assert.match(ghost.missing.join("\n"), /ffffffff/);

  assert.equal(checkCoverage([pa, { ...pb, cites: [] }], members).ok, false, "要点没有引用");
  e.store.close();
});

// ---------- 发布、早停、标脏 ----------

test("发布：第一次出新版，basis 是全部成员的 fp，之后不脏；再跑什么都不写", () => {
  const e = env();
  const a = e.put("甲", { trigger: "条件甲" });
  const b = e.put("乙");
  e.theme("th000001", a, b);
  assert.equal(e.publish("th000001").outcome, "version");
  const P = e.store.project();
  const k = P.themes.get("th000001")!.knowledge!;
  assert.deepEqual(k.basis, { [a]: P.props.get(a)!.fp, [b]: P.props.get(b)!.fp });
  assert.equal(P.themes.get("th000001")!.dirty, false);
  const ev = e.deriveEvents()[0];
  assert.deepEqual([ev.mode, ev.check, ev.points!.length], ["verbatim", { ok: true, missing: [] }, 2]);
  assert.equal(e.publish("th000001").outcome, "clean");
  assert.equal(e.deriveEvents().length, 1);
  e.store.close();
});

test("变化追踪①：和成员没有关系边、但被判入主题的例外条目 → 标脏，新版含它的条件", () => {
  const e = env();
  const a = e.put("甲");
  const b = e.put("乙");
  e.theme("th000001", a, b);
  e.publish("th000001");
  const exception = e.put("例外", { trigger: "仅当绑定缺失时用手机号兜底" });
  assert.equal(e.store.project().themes.get("th000001")!.dirty, false, "还没入主题不影响");
  e.member(exception, "th000001", "join");
  assert.equal(e.store.project().themes.get("th000001")!.dirty, true);
  assert.equal(e.publish("th000001").outcome, "version");
  assert.deepEqual(e.points("th000001").find((p) => p.cites[0] === exception)!.conditions, ["仅当绑定缺失时用手机号兜底"]);
  e.store.close();
});

test("变化追踪②：一条新增同时进两个主题，两个都出新版；无关主题不标脏、不写事件", () => {
  const e = env();
  const [a, b, c, d, f, g] = ["a", "b", "c", "d", "f", "g"].map((l) => e.put(l));
  e.theme("th000001", a, b);
  e.theme("th000002", c, d);
  e.theme("th000003", f, g);
  e.publishAll();
  const before = e.deriveEvents().length;
  const both = e.put("同时讲两件事", { trigger: "两边都要" });
  e.member(both, "th000001", "join");
  e.member(both, "th000002", "join");
  const P = e.store.project();
  assert.deepEqual(["th000001", "th000002", "th000003"].map((id) => P.themes.get(id)!.dirty), [true, true, false]);
  assert.deepEqual(knowledgeTodo(P).map((t) => t.id), ["th000001", "th000002"]);
  e.publishAll();
  assert.equal(e.deriveEvents().length, before + 2, "只给受影响的两个主题写事件");
  for (const id of ["th000001", "th000002"]) assert.ok(e.points(id).some((p) => p.cites[0] === both));
  assert.equal(e.points("th000003").length, 2);
  e.store.close();
});

test("变化追踪③：成员被归档再恢复，版本随之变化，恢复后与归档前内容相同", () => {
  const e = env();
  const a = e.put("甲", { trigger: "条件甲" });
  const b = e.put("乙");
  e.theme("th000001", a, b);
  e.publish("th000001");
  const original = structuredClone(e.points("th000001"));
  e.store.lifecycle("archive", a, null, {});
  assert.equal(e.publish("th000001").outcome, "version");
  assert.deepEqual(e.points("th000001").map((p) => p.cites), [[b]]);
  e.store.lifecycle("reactivate", a, null, {});
  assert.equal(e.store.project().themes.get("th000001")!.dirty, true);
  assert.equal(e.publish("th000001").outcome, "version");
  assert.deepEqual(e.points("th000001"), original);
  e.store.close();
});

test("变化追踪④：主题拆分（成员 leave 后入新主题），两个主题各自正确", () => {
  const e = env();
  const [a, b, c, d] = ["a", "b", "c", "d"].map((l) => e.put(l, { trigger: `条件${l}` }));
  e.theme("th000001", a, b, c, d);
  e.publish("th000001");
  for (const x of [c, d]) {
    e.member(x, "th000001", "leave");
    e.member(x, "th000002", "join", x === c ? { title: "拆出来的新主题" } : {});
  }
  const P = e.store.project();
  assert.deepEqual([P.themes.get("th000001")!.dirty, P.themes.get("th000002")!.dirty], [true, true]);
  e.publishAll();
  assert.deepEqual(e.points("th000001").flatMap((p) => p.cites).sort(), [a, b].sort());
  assert.deepEqual(e.points("th000002").flatMap((p) => p.cites).sort(), [c, d].sort());
  assert.deepEqual(e.points("th000002").flatMap((p) => p.conditions).sort(), ["条件c", "条件d"]);
  e.store.close();
});

test("变化追踪⑤：只改成员的按需标签 → 标脏（fp 变了），要点没变就只写核对事件", () => {
  const e = env();
  const a = e.put("甲", { trigger: "条件甲" });
  const b = e.put("乙");
  e.theme("th000001", a, b);
  e.publish("th000001");
  const first = e.store.project().themes.get("th000001")!.knowledge!;
  e.store.lifecycle("tag", a, null, { on_demand: true });
  const P = e.store.project();
  assert.equal(P.themes.get("th000001")!.dirty, true);
  assert.notEqual(P.props.get(a)!.fp, first.basis[a]);
  const result = e.publish("th000001");
  assert.equal(result.outcome, "check");
  const events = e.deriveEvents();
  assert.equal(events.length, 2);
  assert.equal(events[1].points, null);
  const after = e.store.project().themes.get("th000001")!;
  assert.deepEqual([after.dirty, after.knowledge!.event_id, after.knowledge!.points], [false, first.event_id, first.points], "版本不变");
  assert.equal(after.knowledge!.basis[a], e.store.project().props.get(a)!.fp, "依据快照更新到当前 fp");
  e.store.close();
});

test("变化追踪⑥：正文不变但引用要换（重复组成员变化）→ 必须出新版", () => {
  const e = env();
  const a = e.put("同一句");
  const b = e.put("同一句");
  e.theme("th000001", a, b);
  e.publish("th000001");
  assert.equal(e.points("th000001").length, 2);
  e.relate(b, a, "duplicate");
  const t = e.store.project().themes.get("th000001")!;
  assert.equal(t.dirty, true, "重复关系不进 fp，靠分组记录发现");
  assert.equal(e.publish("th000001").outcome, "version");
  const pts = e.points("th000001");
  assert.deepEqual(pts.map((p) => [p.text, p.cites]), [["原句 同一句", [a, b].sort()]]);
  e.store.close();
});

test("变化追踪⑥：重复组里的一个成员被归档，组缩小，引用变了出新版", () => {
  const e = env();
  const [a, b, c] = [e.put("同一句"), e.put("同一句"), e.put("同一句")];
  e.theme("th000001", a, b, c);
  e.relate(b, a, "duplicate");
  e.relate(c, a, "duplicate");
  e.publish("th000001");
  assert.deepEqual(e.points("th000001")[0].cites, [a, b, c].sort());
  e.store.lifecycle("archive", c, null, {});
  assert.equal(e.publish("th000001").outcome, "version");
  assert.deepEqual(e.points("th000001")[0].cites, [a, b].sort());
  e.store.close();
});

test("成员全部失效：写一版空知识，之后不再脏；成员回来再出新版。从没有过知识的空主题不列", () => {
  const e = env();
  const [a, b] = [e.put("甲"), e.put("乙")];
  e.theme("th000001", a, b);
  e.theme("th000002", e.put("丙"));
  e.store.lifecycle("archive", e.store.project().themes.get("th000002")!.members[0], null, {});
  assert.deepEqual(knowledgeTodo(e.store.project()).map((t) => t.id), ["th000001"], "没有成员也没有知识的主题不脏");
  e.publish("th000001");
  e.store.lifecycle("archive", a, null, {});
  e.store.lifecycle("archive", b, null, {});
  assert.equal(e.store.project().themes.get("th000001")!.dirty, true);
  assert.equal(e.publish("th000001").outcome, "version");
  const t = e.store.project().themes.get("th000001")!;
  assert.deepEqual([t.dirty, t.knowledge!.points, t.knowledge!.basis], [false, [], {}]);
  e.store.lifecycle("reactivate", a, null, {});
  assert.equal(e.publish("th000001").outcome, "version");
  assert.deepEqual(e.points("th000001").map((p) => p.cites), [[a]]);
  e.store.close();
});

test("事务：围栏抛错整笔不写；事务内读到的是最新投影（比较和生成同一快照）", () => {
  const e = env();
  const [a, b] = [e.put("甲"), e.put("乙")];
  e.theme("th000001", a, b);
  assert.throws(() => publishKnowledge(e.store, "th000001", { fence: () => { throw new Error("lease lost"); } }), /lease lost/);
  assert.equal(e.deriveEvents().length, 0);
  assert.equal(e.store.project().themes.get("th000001")!.dirty, true);
  e.store.close();
});

test("derive 的 sessions：成员来源会话与关系、成员事件的会话取并集，排序", () => {
  const e = env();
  const a = e.store.remember(e.pid, "sess-a", false, { kind: "note", text: "甲", confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source: { ...source, session_id: "src-a" } });
  const b = e.put("乙");
  e.theme("th000001", a, b);
  e.store.commit([{ kind: "relate", project_id: e.pid, session_id: "sess-r", target_id: b, body: { outcome: "refines", target: a, reason: "x", model: "fixture", input: relateInput(e.store.project().props.get(b)!) } }], () => {});
  e.publish("th000001");
  assert.deepEqual(e.deriveEvents()[0].sessions, ["sess-a", "sess-r", "src-a"]);
  e.store.close();
});

// ---------- 后台排空 ----------

test("后台：存量主题（成员由批量运行建立、从没有过知识）后台不碰，留给 ab knowledge --build", async () => {
  const e = env();
  const [a, b, c, d] = ["a", "b", "c", "d"].map((l) => e.put(l));
  e.member(a, "th000001", "join", { title: "存量", run: "themes-20261202000000-abcd" });
  e.member(b, "th000001", "join", { run: "themes-20261202000000-abcd" });
  e.theme("th000002", c, d);
  assert.deepEqual(backgroundKnowledgeTodo(e.store.project()).map((t) => t.id), ["th000002"]);
  assert.deepEqual(knowledgeTodo(e.store.project()).map((t) => t.id), ["th000001", "th000002"]);
  e.store.close();
});

test("后台排空：邮箱 5 条建出两个主题，知识要点各自正确、条件齐全、没多调模型；改按需标签只写核对事件", async () => {
  const e = env();
  const chat = fakeChat();
  const ids = new Map(Object.keys(FIX).map((tag) => {
    const f = FIX[tag];
    const id = e.store.remember(e.pid, null, false, { kind: f.kind, text: f.text, trigger: f.trigger, body: f.body, confirmed: false, origin: "extract", basis: "agent_inference", evidence: [], source });
    return [tag, id] as const;
  }));
  const report = await runWorkDrain(e.deps(chat), DRAIN);
  assert.equal(report.drain?.outcome, "empty");
  const P = e.store.project();
  const mail = [...P.themes.values()].find((t) => t.title === MAIL)!;
  const env_ = [...P.themes.values()].find((t) => t.title === ENV)!;
  const pointsOf = (t: typeof mail) => t.knowledge!.points.map((p) => [p.cites, p.text, p.conditions] as const);
  const expectPoints = (tags: string[]) => tags.map((tag) => [[ids.get(tag)!], FIX[tag].text, [FIX[tag].trigger]] as const).sort((x, y) => (x[0][0] < y[0][0] ? -1 : 1));
  assert.deepEqual(pointsOf(mail), expectPoints(["e6", "0e", "8c"]));
  assert.deepEqual(pointsOf(env_), expectPoints(["8c", "27", "12"]));
  for (const t of [mail, env_]) {
    assert.equal(t.dirty, false);
    assert.deepEqual(checkCoverage(t.knowledge!.points, t.members.map((id) => P.props.get(id)!)), { ok: true, missing: [] });
  }
  assert.equal(report.knowledge.derived, 2);
  const themeCallsBefore = chat.themeCalls;
  const relateCallsBefore = chat.relateCalls;

  e.store.lifecycle("tag", ids.get("0e")!, null, { on_demand: true });
  await runWorkDrain(e.deps(chat), DRAIN);
  assert.deepEqual([chat.themeCalls, chat.relateCalls], [themeCallsBefore, relateCallsBefore], "改标签不触发任何模型调用");
  const events = e.deriveEvents();
  assert.equal(events.length, 3, "2 个新版 + 1 条核对（只有 0e 所在的主题）");
  assert.equal(events[2].points, null);
  assert.equal(events[2].theme, mail.id);
  assert.equal(e.store.project().themes.get(env_.id)!.knowledge!.event_id, env_.knowledge!.event_id, "无关主题不动");
  e.store.close();
});

test("后台排空：新判入主题的条目带来新的知识版本", async () => {
  const e = env();
  const chat = fakeChat();
  for (const tag of ["e6", "0e"]) {
    const f = FIX[tag];
    e.store.remember(e.pid, null, false, { kind: f.kind, text: f.text, trigger: f.trigger, body: f.body, confirmed: false, origin: "extract", basis: "agent_inference", evidence: [], source });
  }
  await runWorkDrain(e.deps(chat), DRAIN);
  const mail = [...e.store.project().themes.values()].find((t) => t.title === MAIL)!;
  assert.equal(mail.knowledge!.points.length, 2);
  const f = FIX["8c"];
  const id = e.store.remember(e.pid, null, false, { kind: f.kind, text: f.text, trigger: f.trigger, body: f.body, confirmed: false, origin: "extract", basis: "agent_inference", evidence: [], source });
  await runWorkDrain(e.deps(chat), DRAIN);
  const after = e.store.project().themes.get(mail.id)!;
  assert.equal(after.knowledge!.points.length, 3);
  assert.ok(after.knowledge!.points.some((p) => p.cites[0] === id && p.conditions[0] === f.trigger));
  e.store.close();
});

// ---------- 批量命令 ----------

test("ab knowledge --build：给全部脏主题写带运行 id 的版本，撤销后知识清空；dry-run 不写库", async () => {
  const e = env();
  const [a, b, c, d] = ["a", "b", "c", "d"].map((l) => e.put(l, { trigger: `条件${l}` }));
  e.member(a, "th000001", "join", { title: "存量一", run: "themes-20261202000000-abcd" });
  e.member(b, "th000001", "join", { run: "themes-20261202000000-abcd" });
  e.theme("th000002", c, d);
  const home = join(e.dir, "home");
  const chat = fakeChat();
  const dry = await runKnowledgeBuild(e.deps(chat), { dryRun: true, home });
  assert.deepEqual([dry.pending, dry.selected, dry.run], [2, 2, null]);
  assert.equal(e.deriveEvents().length, 0);

  const report = await runKnowledgeBuild(e.deps(chat), { dryRun: false, home });
  assert.deepEqual([report.versions, report.checks, report.rejected, report.errors, report.points, report.avgPoints], [2, 0, 0, 0, 4, 2]);
  assert.match(report.run!, /^knowledge-\d{14}-[0-9a-f]{4}$/);
  assert.ok(readFileSync(report.file!, "utf8").includes(report.run!));
  assert.ok(e.deriveEvents().every((ev) => (ev as DeriveBody & { run?: string }).run === report.run));
  assert.deepEqual([chat.themeCalls, chat.relateCalls], [0, 0], "全程不调模型");
  assert.equal(knowledgeTodo(e.store.project()).length, 0);

  revertRun(e.store, report.run!, "测试撤销");
  const P = e.store.project();
  assert.deepEqual([...P.themes.values()].map((t) => t.knowledge), [null, null]);
  assert.equal(knowledgeTodo(P).length, 2, "撤销后回到待建");
  assert.deepEqual(backgroundKnowledgeTodo(P).map((t) => t.id), ["th000002"], "存量主题仍留给批量命令");
  e.store.close();
});

test("ab knowledge --build：--limit 只处理前 N 个，--project 只限本项目的主题", async () => {
  const e = env();
  const other = e.store.ensureProject("beta");
  const mk = (id: string, label: string, project: string | null) => {
    const x = e.store.remember(project, null, false, { kind: "note", text: `原句 ${label}`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
    e.member(x, id, "join", { title: id, project_id: project });
  };
  mk("th000001", "a", e.pid);
  mk("th000001", "a2", e.pid);
  mk("th000002", "b", e.pid);
  mk("th000002", "b2", e.pid);
  mk("th000003", "c", other);
  mk("th000003", "c2", other);
  const home = join(e.dir, "home");
  const r = await runKnowledgeBuild(e.deps(fakeChat()), { dryRun: false, home, project: "alpha", limit: 1 });
  assert.deepEqual([r.pending, r.selected, r.versions], [2, 1, 1]);
  assert.deepEqual([...e.store.project().themes.values()].filter((t) => t.knowledge).map((t) => t.id), ["th000001"]);
  e.store.close();
});
