/**
 * 归纳原型的纯函数测试（plan-c C1）：解析、红线、覆盖校验、校验器输出解析。不调模型。
 * 运行：node --test src/consolidate.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  assembleInduced, checkConflictSplit, buildInduceMessages, buildTidyMessages, buildVerifyMessages, checkRedline, mechanicalCheck, parseInduce, parseTidy, parseVerify, readInduce,
  readTidy, verifyAccepts, MAX_TITLE, type Member, type Point,
} from "./consolidate.ts";

const mem = (id: string, over: Partial<Member> = {}): Member => ({
  id, text: `原文 ${id}`, trigger: null, kind: "rule", project: null, confirmed: false, conflicts: [], body: null, redline: false, ...over,
});
const A = mem("aaaaaaaa-1", { trigger: "当部署时" });
const B = mem("bbbbbbbb-2", { project: "proj-1" });
const R = mem("rrrrrrrr-3", { text: "评审固定第一问：先说明风险。", redline: true, trigger: "每次评审" });
const members = [A, B, R];

test("tidy：不拆、拆分都能解析，编号映射回 id", () => {
  assert.deepEqual(parseTidy({ title: "标题", split: null }, members), { title: "标题", split: null });
  const t = parseTidy({ title: "整体", split: [{ title: "甲", members: ["M1"] }, { title: "乙", members: ["m2", "[M3]"] }] }, members);
  assert.deepEqual(t?.split, [{ title: "甲", members: [A.id] }, { title: "乙", members: [B.id, R.id] }]);
});

test("tidy：标题缺失/超长、不是对象 → null", () => {
  assert.equal(parseTidy({ split: null }, members), null);
  assert.equal(parseTidy({ title: "字".repeat(MAX_TITLE + 1), split: null }, members), null);
  assert.equal(parseTidy({ title: "字".repeat(MAX_TITLE), split: null }, members)?.title.length, MAX_TITLE);
  assert.equal(parseTidy("坏", members), null);
  assert.equal(parseTidy(null, members), null);
});

test("tidy：成员没分完、重复分、编号越界、只有一组、分组缺标题 → null", () => {
  const g = (title: string, ms: string[]) => ({ title, members: ms });
  assert.equal(parseTidy({ title: "t", split: [g("甲", ["M1"]), g("乙", ["M2"])] }, members), null, "M3 没分");
  assert.equal(parseTidy({ title: "t", split: [g("甲", ["M1", "M2"]), g("乙", ["M2", "M3"])] }, members), null, "M2 分了两次");
  assert.equal(parseTidy({ title: "t", split: [g("甲", ["M1", "M2", "M3"]), g("乙", ["M9"])] }, members), null, "M9 越界");
  assert.equal(parseTidy({ title: "t", split: [g("甲", ["M1", "M2", "M3"])] }, members), null, "只有一组");
  assert.equal(parseTidy({ title: "t", split: [g("", ["M1"]), g("乙", ["M2", "M3"])] }, members), null, "组标题空");
  assert.equal(parseTidy({ title: "t", split: [g("甲", []), g("乙", ["M1", "M2", "M3"])] }, members), null, "空组");
  const r = readTidy({ title: "t", split: [g("甲", ["M1"]), g("乙", ["M2"])] }, members);
  assert.equal(r.ok, false);
  assert.match(r.ok ? "" : r.reason, /没被分进/);
});

test("induce：红线成员不进提示词，编号只给非红线成员", () => {
  const msgs = buildInduceMessages("主题", members);
  const user = msgs[1]!.content;
  assert.ok(!user.includes("评审固定第一问"), "红线原文不能给模型");
  assert.ok(user.includes("[M1]") && user.includes("[M2]") && !user.includes("[M3]"));
  assert.ok(buildTidyMessages("主题", members)[1]!.content.includes("[M3]"), "整理要看全部成员");
});

test("induce：正常解析，scope 按所引成员算，不采信模型的 scope", () => {
  const pts = parseInduce({ points: [{ text: "合并说法", cites: ["M1", "M2"], conditions: ["当部署时"], scope: "全局" }] }, members);
  assert.ok(pts);
  assert.equal(pts![0]!.scope, "proj-1", "引用了项目成员，模型写全局也要取项目");
  assert.deepEqual(pts![0]!.cites, [A.id, B.id]);
});

test("induce：坏 JSON 结构、引用越界、引用红线成员、空引用、条件类型不对 → 失败", () => {
  assert.equal(parseInduce("坏", members), null);
  assert.equal(parseInduce({}, members), null);
  assert.equal(parseInduce({ points: [{ text: "x", cites: ["M3"], conditions: [], scope: "全局" }] }, members), null, "M3 是红线，模型没见过它");
  assert.equal(parseInduce({ points: [{ text: "x", cites: ["M7"], conditions: [], scope: "全局" }] }, members), null, "越界");
  assert.equal(parseInduce({ points: [{ text: "x", cites: [], conditions: [], scope: "全局" }] }, members), null);
  assert.equal(parseInduce({ points: [{ text: "x", cites: ["M1"], conditions: "当部署时", scope: "全局" }] }, members), null);
  assert.equal(parseInduce({ points: [{ text: "  ", cites: ["M1"], conditions: [], scope: "全局" }] }, members), null);
  assert.equal(parseInduce({ points: [{ text: "x", cites: ["M1"], conditions: [] }] }, members), null, "缺 scope");
  assert.equal(parseInduce({ points: [] }, members), null, "有非红线成员却一个要点都没有");
  const r = readInduce({ points: [{ text: "x", cites: ["M9"], conditions: [], scope: "全局" }] }, members);
  assert.equal(r.ok, false);
});

test("induce：只有红线成员时 points 为空是合法的", () => {
  assert.deepEqual(parseInduce({ points: [] }, [R]), []);
  const pts = assembleInduced([], [R]);
  assert.equal(pts.length, 1);
  assert.equal(mechanicalCheck(pts, [R]).ok, true);
});

const good: Point[] = [
  { text: "部署规则", cites: [A.id], conditions: ["当部署时"], scope: null },
  { text: "项目说法", cites: [B.id], conditions: [], scope: "proj-1" },
];

test("红线：代码原文复制，逐字相同、独立要点才算过；改一个字不过", () => {
  const all = assembleInduced(good, members);
  assert.equal(all.length, 3);
  assert.deepEqual(all[2], { text: R.text, cites: [R.id], conditions: ["每次评审"], scope: null });
  assert.equal(checkRedline(all, members).ok, true);
  assert.equal(mechanicalCheck(all, members).ok, true);

  // 把"评审固定第一问"改成"评审固定第一件事"：checkCoverage 照样通过，checkRedline 必须拦下
  const edited = all.map((p) => (p.cites[0] === R.id ? { ...p, text: p.text.replace("第一问", "第一件事") } : p));
  const m = mechanicalCheck(edited, members);
  assert.equal(m.ok, false);
  assert.match(m.missing.join(), /红线/);
  // 红线要点混进别的成员的引用里：不是独立要点
  const merged = [...good, { text: R.text, cites: [R.id, A.id], conditions: ["每次评审", "当部署时"], scope: null }];
  assert.equal(checkRedline(merged, members).ok, false);
  // 没有红线要点
  assert.equal(checkRedline(good, members).ok, false);
});

test("覆盖校验：成员没被引用、条件没进要点、引用不是成员都会拒收", () => {
  const all = assembleInduced(good, members);
  assert.equal(mechanicalCheck(all, members).ok, true);
  assert.match(mechanicalCheck(all.filter((p) => p.cites[0] !== B.id), members).missing.join(), /没被任何要点引用/);
  const noCond = all.map((p) => (p.cites[0] === A.id ? { ...p, conditions: [] } : p));
  assert.match(mechanicalCheck(noCond, members).missing.join(), /条件没进/);
  const ghost = [...all, { text: "x", cites: ["ghost"], conditions: [], scope: null }];
  assert.match(mechanicalCheck(ghost, members).missing.join(), /不是当前成员/);
});

test("覆盖校验：冲突双方分在两个要点时由代码补冲突标记；合并进一个要点现在不过（冲突检查）", () => {
  const X = mem("xxxxxxxx-1", { conflicts: ["yyyyyyyy-2"] });
  const Y = mem("yyyyyyyy-2", { conflicts: ["xxxxxxxx-1"] });
  const apart: Point[] = [{ text: "x", cites: [X.id], conditions: [], scope: null }, { text: "y", cites: [Y.id], conditions: [], scope: null }];
  assert.equal(mechanicalCheck(apart, [X, Y]).ok, true);
  const merged = mechanicalCheck([{ text: "x和y", cites: [X.id, Y.id], conditions: [], scope: null }], [X, Y]);
  assert.equal(merged.ok, false);
  assert.match(merged.missing.join(), /同一个要点/);
  assert.equal(checkConflictSplit(apart, [X, Y]).ok, true);
  assert.equal(mechanicalCheck([apart[0]!], [X, Y]).ok, false, "冲突的另一边没留下");
});

test("verify：解析逐要点结果，数量、闭集、faithful 与 type 一致性都要对", () => {
  const ok = { results: [{ index: 1, faithful: true, type: "忠实", reason: "" }, { index: 2, faithful: false, type: "扩范围", reason: "测试写成生产" }] };
  const v = parseVerify(ok, 2);
  assert.equal(v?.length, 2);
  assert.equal(verifyAccepts(v!), false);
  assert.equal(verifyAccepts(parseVerify({ results: [ok.results[0]] }, 1)!), true);
  assert.equal(parseVerify(ok, 3), null, "数量不对");
  assert.equal(parseVerify("坏", 1), null);
  assert.equal(parseVerify({ results: [{ faithful: false, type: "丢内容", reason: "缺兜底" }] }, 1)?.[0]?.type, "丢内容");
  assert.equal(parseVerify({ results: [{ faithful: true, type: "还行", reason: "" }] }, 1), null, "type 不在闭集");
  assert.equal(parseVerify({ results: [{ faithful: true, type: "丢条件", reason: "" }] }, 1), null, "faithful 与 type 矛盾");
  assert.equal(parseVerify({ results: [{ faithful: "是", type: "忠实", reason: "" }] }, 1), null, "faithful 不是布尔");
});

test("verify 提示词：只带被引成员，带条件和范围", () => {
  const msgs = buildVerifyMessages(good, members);
  const user = msgs[1]!.content;
  assert.ok(user.includes("当部署时") && user.includes("项目 proj-1"));
  assert.ok(!user.includes("评审固定第一问"), "没被引的成员不进校验提示词");
});

test("归纳和校验的提示词不带 body，整理带", () => {
  const withBody = [mem("cccccccc-4", { body: "这是一段详情文字XYZ" })];
  assert.ok(buildTidyMessages("t", withBody)[1]!.content.includes("XYZ"));
  assert.ok(!buildInduceMessages("t", withBody)[1]!.content.includes("XYZ"));
  const pts: Point[] = [{ text: "x", cites: [withBody[0]!.id], conditions: [], scope: null }];
  assert.ok(!buildVerifyMessages(pts, withBody)[1]!.content.includes("XYZ"));
});
