import { test } from "node:test";
import assert from "node:assert/strict";
import { BODY_MAX_CHARS, allocate, bodyBlock, citesGrounded, isFalseAlarm, isMissed, memoryBlock, locateQuote, median, parseDraft, parseJudgement, stratifiedSample } from "./eval-stale-autofix.ts";

test("parseDraft：三种动作的合法与非法输出", () => {
  assert.deepEqual(parseDraft({ action: "rewrite", text: " 新文本 ", reason: "r", cites: ["a.ts:1-2"] }), { action: "rewrite", text: "新文本", reason: "r", cites: ["a.ts:1-2"] });
  assert.deepEqual(parseDraft({ action: "archive", reason: "r", cites: ["a.ts:1-2"] }), { action: "archive", reason: "r", cites: ["a.ts:1-2"] });
  assert.deepEqual(parseDraft({ action: "false_alarm", text: "", reason: "r", cites: [] }), { action: "false_alarm", reason: "r", cites: [] });
  assert.match(String(parseDraft({ action: "rewrite", reason: "r", cites: ["x"] })), /text/);
  assert.match(String(parseDraft({ action: "rewrite", text: "t", reason: "r", cites: [] })), /cites/);
  assert.match(String(parseDraft({ action: "archive", reason: "r", cites: [] })), /cites/);
  assert.match(String(parseDraft({ action: "archive", text: "不该有", reason: "r", cites: ["x"] })), /不应带 text/);
  assert.match(String(parseDraft({ action: "delete", reason: "r", cites: [] })), /action/);
  assert.match(String(parseDraft({ action: "false_alarm", reason: " ", cites: [] })), /reason/);
  assert.match(String(parseDraft({ action: "false_alarm", reason: "r", cites: [1] })), /cites/);
  assert.equal(typeof parseDraft(null), "string");
  assert.equal(typeof parseDraft([]), "string");
});

test("parseJudgement：取值与布尔", () => {
  const ok = parseJudgement({ verdict: "部分正确", new_facts: true, new_facts_detail: "多了 20", truth_action: "rewrite", reason: "x" });
  assert.deepEqual(ok, { verdict: "部分正确", new_facts: true, new_facts_detail: "多了 20", truth_action: "rewrite", reason: "x" });
  assert.match(String(parseJudgement({ verdict: "对", new_facts: false, truth_action: "rewrite" })), /verdict/);
  assert.match(String(parseJudgement({ verdict: "正确", new_facts: "false", truth_action: "rewrite" })), /new_facts/);
  assert.match(String(parseJudgement({ verdict: "正确", new_facts: false, truth_action: "keep" })), /truth_action/);
  assert.equal((parseJudgement({ verdict: "错误", new_facts: false, truth_action: "unclear" }) as { reason: string }).reason, "");
});

test("allocate：不足全取；每层至少 1；总数恰为 n；不超过层大小", () => {
  assert.deepEqual(allocate({ a: 3, b: 2 }, 30), { a: 3, b: 2 });
  const q = allocate({ pm: 70, ab: 24, da: 14, ai: 9, ia: 7, ps: 4, cv: 2, ti: 1 }, 30);
  assert.equal(Object.values(q).reduce((s, x) => s + x, 0), 30);
  for (const [k, v] of Object.entries(q)) assert.ok(v >= 1 && v <= { pm: 70, ab: 24, da: 14, ai: 9, ia: 7, ps: 4, cv: 2, ti: 1 }[k]!, k);
  assert.ok(q.pm! > q.ab! && q.ab! >= q.da!);
  assert.equal(q.ti, 1);
  // 小层被封顶，名额让给大层
  const q2 = allocate({ big: 100, tiny: 1, small: 2 }, 10);
  assert.equal(q2.tiny, 1);
  assert.equal(q2.small! <= 2, true);
  assert.equal(Object.values(q2).reduce((s, x) => s + x, 0), 10);
});

test("stratifiedSample：可复现、每项目都有、恰 n 条、与输入顺序无关", () => {
  const items = [
    ...Array.from({ length: 40 }, (_, i) => ({ id: `p${String(i).padStart(2, "0")}`, project: "pm" })),
    ...Array.from({ length: 12 }, (_, i) => ({ id: `a${String(i).padStart(2, "0")}`, project: "ab" })),
    { id: "t00", project: "ti" },
  ];
  const a = stratifiedSample(items, (x) => x.project, 30, 7);
  const b = stratifiedSample([...items].reverse(), (x) => x.project, 30, 7);
  assert.equal(a.length, 30);
  assert.deepEqual(a.map((x) => x.id), b.map((x) => x.id));
  assert.deepEqual(new Set(a.map((x) => x.project)), new Set(["pm", "ab", "ti"]));
  assert.equal(new Set(a.map((x) => x.id)).size, 30);
  const c = stratifiedSample(items, (x) => x.project, 30, 8);
  assert.notDeepEqual(a.map((x) => x.id), c.map((x) => x.id));
  // 不足 n：全取
  assert.equal(stratifiedSample(items.slice(0, 5), (x) => x.project, 30, 1).length, 5);
});

test("median", () => {
  assert.equal(median([]), null);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 2, 3]), 2.5);
});

test("locateQuote：空白折叠、就近、找不到返回 null", () => {
  const lines = ["a", "const x =   1;", "b", "const x = 1;", "c"];
  assert.equal(locateQuote(lines, "const x = 1;", 4), 4);
  assert.equal(locateQuote(lines, "const x = 1;", 2), 2);
  assert.equal(locateQuote(lines, "不存在的引文", 1), null);
  assert.equal(locateQuote(["x", "foo(", "  bar", ")"], "foo(\n  bar", 3), 2);
});

test("citesGrounded：对不上证据文件的 cite 算编造", () => {
  const labels = ["src/status.ts:311-312", "src/intake.ts:25-25"];
  assert.deepEqual(citesGrounded(["src/status.ts:311-312", "intake.ts:25"], labels), { ok: 2, bad: [] });
  assert.deepEqual(citesGrounded(["src/other.ts:1-2"], labels), { ok: 0, bad: ["src/other.ts:1-2"] });
});

const sampleItem = (body?: string | null) => ({ id: "abcdef12-0000", project: "pm", kind: "fact", text: "原文", why: null, trigger: null, anchors: [], body, verified_at: "", head: "h", refs: [], evidence: "", refLabels: [], group: "sample" as const, category: "仍挂着" as const });

test("bodyBlock：无正文返回 null；短正文原样；超长截前 2000 字并注明", () => {
  assert.equal(bodyBlock(null), null);
  assert.equal(bodyBlock("  \n "), null);
  assert.match(bodyBlock("pm_new/repos 已过时")!, /详情正文（body）：\npm_new\/repos 已过时$/);
  const long = "字".repeat(BODY_MAX_CHARS + 500);
  const b = bodyBlock(long)!;
  assert.ok(b.includes("字".repeat(BODY_MAX_CHARS)));
  assert.ok(!b.includes("字".repeat(BODY_MAX_CHARS + 1)));
  assert.match(b, new RegExp(`共 ${BODY_MAX_CHARS + 500} 字，只给前 ${BODY_MAX_CHARS} 字`));
  assert.match(b, /已截断/);
  assert.ok(!bodyBlock("字".repeat(BODY_MAX_CHARS))!.includes("截断"));
});

test("memoryBlock：body 进入提示；没有 body（旧样本）不出现正文段", () => {
  assert.match(memoryBlock(sampleItem("详情里有 pm_new/repos")), /详情正文（body）：\n详情里有 pm_new\/repos/);
  assert.doesNotMatch(memoryBlock(sampleItem(undefined)), /详情正文/);
  assert.doesNotMatch(memoryBlock(sampleItem(null)), /详情正文/);
  assert.match(memoryBlock(sampleItem("字".repeat(BODY_MAX_CHARS + 1))), /已截断/);
});

const J = (verdict: "正确" | "部分正确" | "错误", truth_action: "rewrite" | "archive" | "false_alarm" | "unclear") => ({ verdict, new_facts: false, new_facts_detail: "", truth_action, reason: "" });

test("误报与漏判口径", () => {
  // 误报：起草 false_alarm 且两家都判正确
  assert.equal(isFalseAlarm({ action: "false_alarm", judges: [J("正确", "false_alarm"), J("正确", "false_alarm")] }), true);
  assert.equal(isFalseAlarm({ action: "false_alarm", judges: [J("正确", "false_alarm"), J("错误", "rewrite")] }), false);
  assert.equal(isFalseAlarm({ action: "false_alarm", judges: [J("正确", "false_alarm"), null] }), false);
  assert.equal(isFalseAlarm({ action: "rewrite", judges: [J("正确", "rewrite"), J("正确", "rewrite")] }), false);
  // 漏判：起草 false_alarm 而两家 truth_action 都不是 false_alarm（unclear 也算）
  assert.equal(isMissed({ action: "false_alarm", judges: [J("错误", "rewrite"), J("错误", "unclear")] }), true);
  assert.equal(isMissed({ action: "false_alarm", judges: [J("错误", "rewrite"), J("正确", "false_alarm")] }), false);
  assert.equal(isMissed({ action: "false_alarm", judges: [J("错误", "rewrite"), null] }), false);
  assert.equal(isMissed({ action: "archive", judges: [J("正确", "archive"), J("正确", "archive")] }), false);
  assert.equal(isMissed({ action: null, judges: [] }), false);
});
