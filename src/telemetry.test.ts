import { test } from "node:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import assert from "node:assert/strict";
import { Store } from "./store.ts";
import { cleanTranscript } from "./transcript.ts";
import { buildViewData } from "./view.ts";
import type { RememberBody } from "./l2.ts";
import { recordRecall, CITE_INSTRUCTION, citeEnabled, logInjections, logRecallRun, markFailedTurns, parseAbUsed, prune, scanSession, setCite, stripAbUsed, titleOverlap, withCiteInstruction } from "./telemetry.ts";

const src: RememberBody["source"] = { host: "pi", session_id: "s1", transcript: null, anchor: null, summary: "测试" };

test("parseAbUsed：只认最后一行 ab-used，只取括号里的 8 位 id，中英文分隔与括号都认", () => {
  const text = "正文提到 ab-used: 旧的 (11111111) 不该算\n结论……\nab-used: 调 pi/codex 测试用临时库 (7f3c2a1b)；不跑 npm i（B81D44E7）; 没有 id 的段; 重复 (7f3c2a1b)";
  assert.deepEqual(parseAbUsed(text), [
    { id: "7f3c2a1b", title: "调 pi/codex 测试用临时库" },
    { id: "b81d44e7", title: "不跑 npm i" },
  ]);
  assert.deepEqual(parseAbUsed("`ab-used: 标题 (abcdef01)`"), [{ id: "abcdef01", title: "标题" }]);
  assert.deepEqual(parseAbUsed("没有标记的回复"), []);
  assert.deepEqual(parseAbUsed("ab-used: 括号里不是 id (7f3c2a1)"), [], "7 位不算");
});

test("stripAbUsed 只去掉标记行；withCiteInstruction 插在召回块闭合前，没召回块不动", () => {
  assert.equal(stripAbUsed("回答\nab-used: x (7f3c2a1b)"), "回答");
  const block = "<agentbrain-recall>\n- [7f3c2a1b] 规则: x\n</agentbrain-recall>\n";
  assert.equal(withCiteInstruction(block), `<agentbrain-recall>\n- [7f3c2a1b] 规则: x\n${CITE_INSTRUCTION}\n</agentbrain-recall>\n`);
  assert.equal(withCiteInstruction("<agentbrain-prefs>\nx\n</agentbrain-prefs>\n"), "<agentbrain-prefs>\nx\n</agentbrain-prefs>\n");
});

test("titleOverlap：贴切的意译高，无关的标题低", () => {
  const body = "调用 pi 或 codex 做测试时，AB_HOME 指到临时库，并用 </dev/null 关掉 stdin";
  assert.ok(titleOverlap("调 pi/codex 测试用临时库", body) >= 0.3);
  assert.ok(titleOverlap("数据库迁移要先备份", body) < 0.3);
});

test("cite 开关默认关，存在 work_meta", () => {
  const s = new Store(":memory:", ":memory:");
  assert.equal(citeEnabled(s.workDb), false);
  setCite(s.workDb, true);
  assert.equal(citeEnabled(s.workDb), true);
  setCite(s.workDb, false);
  assert.equal(citeEnabled(s.workDb), false);
});

test("scanSession：只认本会话此前注入过的召回条目；标题不符只标记；编造和别处注入的 id 丢弃；重复扫描不加倍", () => {
  const s = new Store(":memory:", ":memory:");
  const a = s.remember(null, null, false, { kind: "rule", text: "调用 pi 或 codex 做测试时，AB_HOME 指到临时库", confirmed: true, source: src });
  const b = s.remember(null, null, false, { kind: "pitfall", text: "不要在有全局软链的目录跑 npm i", confirmed: true, source: src });
  const c = s.remember(null, null, false, { kind: "rule", text: "别的会话才注入的条目", confirmed: true, source: src });
  const p = s.remember(null, null, false, { kind: "rule", text: "常驻偏好", confirmed: true, source: src });
  logRecallRun(s.workDb, { host: "pi", session_id: "s1", transcript: null, project_id: null }, "hit", 2, 10, true, new Date("2026-10-21T01:00:00Z"));
  const ctx = { host: "pi" as const, session_id: "s1", transcript: null, project_id: null };
  logInjections(s.workDb, ctx, "recall", [a, b], new Date("2026-10-21T01:00:00Z"));
  logInjections(s.workDb, { ...ctx, session_id: "other" }, "recall", [c], new Date("2026-10-21T01:00:00Z"));
  const turns = [
    // 注入之前的回复引用 a：时间上不可能依据它，不算
    { anchor: "u0", role: "user" as const, text: "上个问题", ts: "2026-10-21T00:58:00.000Z" },
    { anchor: "t0", role: "assistant" as const, final: true, text: `ab-used: 早到的 (${a.slice(0, 8)})`, ts: "2026-10-21T00:59:00.000Z" },
    { anchor: "t1", role: "user" as const, text: `ab-used: 用户说的不算 (${a.slice(0, 8)})`, ts: "2026-10-21T01:00:30.000Z" },
    { anchor: "t2", role: "assistant" as const, final: true, text: `好的\nab-used: 测试用临时库 (${a.slice(0, 8)})；数据库迁移先备份 (${b.slice(0, 8)})；别处的 (${c.slice(0, 8)})；编的 (deadbeef)；偏好 (${p.slice(0, 8)})`, ts: "2026-10-21T01:01:00.000Z" },
  ];
  const r = scanSession(s.workDb, "pi", "s1", turns, (id) => s.project().props.get(id)?.text ?? null, "cpa/glm-5.3", new Date("2026-10-21T02:00:00Z"));
  assert.deepEqual(r, { marked_turns: 1, cited: 2, dropped: 4, mismatched: 1 });
  const rows = s.workDb.prepare("SELECT prop_id,path,cited,title_mismatch,cited_title FROM inject_log WHERE session_id='s1' ORDER BY prop_id").all() as any[];
  const by = new Map(rows.map((x) => [x.prop_id, x]));
  assert.equal(by.get(a).cited, 1);
  assert.equal(by.get(a).title_mismatch, 0);
  assert.equal(by.get(b).cited, 1);
  assert.equal(by.get(b).title_mismatch, 1, "标题与正文无关：仍算引用，但标出不符");
  assert.equal(by.has(p), false, "常驻偏好不记注入，也就不会被算成引用");
  const again = scanSession(s.workDb, "pi", "s1", turns, (id) => s.project().props.get(id)?.text ?? null, "cpa/glm-5.3", new Date("2026-10-21T02:00:00Z"));
  assert.equal(again.cited, 2);
  assert.equal((s.workDb.prepare("SELECT COUNT(*) AS n FROM inject_log WHERE cited=1").get() as any).n, 2);
  assert.deepEqual({ ...(s.workDb.prepare("SELECT model FROM cite_scan WHERE session_id='s1'").get() as any) }, { model: "cpa/glm-5.3" });
  assert.equal(again.marked_turns, 1, "重复扫描不会把同一轮记两次");
});

test("prune：只删 90 天前的统计行", () => {
  const s = new Store(":memory:", ":memory:");
  const ctx = { host: "pi" as const, session_id: "s1", transcript: null, project_id: null };
  const now = new Date("2026-10-21T00:00:00Z");
  logInjections(s.workDb, ctx, "recall", ["x"], new Date(now.getTime() - 91 * 86_400_000));
  logInjections(s.workDb, ctx, "recall", ["y"], new Date(now.getTime() - 89 * 86_400_000));
  logRecallRun(s.workDb, ctx, "hit", 1, 10, false, new Date(now.getTime() - 91 * 86_400_000));
  logRecallRun(s.workDb, ctx, "nohit", 0, 10, false, now);
  assert.equal(prune(s.workDb, now), 2);
  assert.deepEqual((s.workDb.prepare("SELECT prop_id FROM inject_log").all() as any[]).map((r) => r.prop_id), ["y"]);
  assert.deepEqual((s.workDb.prepare("SELECT outcome FROM recall_runs").all() as any[]).map((r) => r.outcome), ["nohit"]);
});

test("模型调用失败的回合（召回后没有助手回复）不进标注率分母、不算命中、不算注入用量", () => {
  const s = new Store(":memory:", ":memory:");
  const a = s.remember(null, null, false, { kind: "rule", text: "调用 pi 或 codex 做测试时，AB_HOME 指到临时库", confirmed: true, source: src });
  const ctx = { host: "claude" as const, session_id: "s9", transcript: null, project_id: null };
  const t1 = new Date("2026-10-21T01:00:00Z"); // 这一轮额度用尽，模型没回答
  const t2 = new Date("2026-10-21T01:05:00Z"); // 重试成功
  for (const t of [t1, t2]) {
    logRecallRun(s.workDb, ctx, "hit", 1, 10, true, t);
    logInjections(s.workDb, ctx, "recall", [a], t);
  }
  // 失败那轮宿主写的提示已在 transcript 解析时丢掉，所以这里 01:00–01:05 之间没有助手回复
  const turns = [
    { anchor: "u1", role: "user" as const, text: "问题", ts: "2026-10-21T01:00:00.000Z" },
    { anchor: "u2", role: "user" as const, text: "问题", ts: "2026-10-21T01:05:00.000Z" },
    { anchor: "a2", role: "assistant" as const, final: true, text: `回答\nab-used: 测试用临时库 (${a.slice(0, 8)})`, ts: "2026-10-21T01:06:00.000Z" },
  ];
  scanSession(s.workDb, "claude", "s9", turns, (id) => s.project().props.get(id)?.text ?? null, "claude-opus-5-5", new Date("2026-10-21T02:00:00Z"));
  const d = buildViewData(s, new Date("2026-10-21T02:00:00Z"));
  const h = d.telemetry.hosts.find((x) => x.host === "claude")!;
  assert.equal(h.recall_turns, 1, "分母只算模型回答了的那轮");
  assert.equal(h.marked_turns, 1);
  assert.equal(d.telemetry.recall_runs.hit, 1);
  assert.equal(d.telemetry.recall_runs.model_failed, 1);
  const e = d.entries.find((x) => x.id === a)!;
  assert.equal(e.usage.inject_total, 1, "失败那轮的注入不算用量");
  assert.equal(e.usage.cited_total, 1);
});

test("对话里一条带时间的回复都没有时判断不了失败，保持原样（不把整段会话当失败）", () => {
  const s = new Store(":memory:", ":memory:");
  const ctx = { host: "codex" as const, session_id: "s8", transcript: null, project_id: null };
  logRecallRun(s.workDb, ctx, "hit", 1, 10, true, new Date("2026-10-21T01:00:00Z"));
  assert.equal(markFailedTurns(s.workDb, "codex", "s8", [{ anchor: "0", role: "assistant", text: "回答" }]), 0);
  assert.equal((s.workDb.prepare("SELECT failed FROM recall_runs").get() as any).failed, 0);
});

test("parseAbUsed：段尾标点、顿号和逗号分隔都认", () => {
  assert.deepEqual(parseAbUsed("ab-used: 标题 (7f3c2a1b)。"), [{ id: "7f3c2a1b", title: "标题" }]);
  assert.deepEqual(parseAbUsed("ab-used: 标题 (7f3c2a1b)."), [{ id: "7f3c2a1b", title: "标题" }]);
  const two = [{ id: "7f3c2a1b", title: "甲" }, { id: "b81d44e7", title: "乙" }];
  assert.deepEqual(parseAbUsed("ab-used: 甲 (7f3c2a1b)、乙 (b81d44e7)"), two);
  assert.deepEqual(parseAbUsed("ab-used: 甲 (7f3c2a1b)，乙 (b81d44e7)"), two);
  assert.deepEqual(parseAbUsed("ab-used: 甲 (7f3c2a1b), 乙 (b81d44e7)"), two);
  assert.deepEqual(parseAbUsed("ab-used: 先读配置、再改代码 (7f3c2a1b)"), [{ id: "7f3c2a1b", title: "先读配置、再改代码" }], "标题里的顿号不切开");
});

test("标注率按召回轮一一对应：一轮里两条回复都写 ab-used 只算一轮；没召回的轮写了也不算", () => {
  const s = new Store(":memory:", ":memory:");
  const a = s.remember(null, null, false, { kind: "rule", text: "调用 pi 做测试时用临时库", confirmed: true, source: src });
  const ctx = { host: "claude" as const, session_id: "s7", transcript: null, project_id: null };
  const t1 = new Date("2026-10-21T01:00:00Z");
  logRecallRun(s.workDb, ctx, "hit", 1, 1, true, t1);
  logInjections(s.workDb, ctx, "recall", [a], t1);
  logRecallRun(s.workDb, ctx, "nohit", 0, 1, true, new Date("2026-10-21T01:10:00Z"));
  const id = a.slice(0, 8);
  scanSession(s.workDb, "claude", "s7", [
    { anchor: "u1", role: "user", text: "问题", ts: "2026-10-21T01:00:00.000Z" },
    { anchor: "x1", role: "assistant", final: false, text: `先说一半\nab-used: 临时库 (${id})`, ts: "2026-10-21T01:01:00.000Z" },
    { anchor: "x2", role: "assistant", final: true, text: `再说一半\nab-used: 临时库 (${id})`, ts: "2026-10-21T01:02:00.000Z" },
    { anchor: "u2", role: "user", text: "继续", ts: "2026-10-21T01:10:00.000Z" },
    { anchor: "x3", role: "assistant", final: true, text: `下一轮没召回\nab-used: 临时库 (${id})`, ts: "2026-10-21T01:11:00.000Z" },
  ], () => "调用 pi 做测试时用临时库", null, new Date("2026-10-21T02:00:00Z"));
  const h = buildViewData(s, new Date("2026-10-21T02:00:00Z")).telemetry.hosts.find((x) => x.host === "claude")!;
  assert.deepEqual({ recall_turns: h.recall_turns, marked_turns: h.marked_turns }, { recall_turns: 1, marked_turns: 1 });
});

test("开发期建的统计表（带 rank 列）打开时删掉重建，之后的写入照常", () => {
  const dir = mkdtempSync(join(tmpdir(), "ab-telemetry-old-"));
  const old = new DatabaseSync(join(dir, "store.db"));
  old.exec("CREATE TABLE inject_log(id INTEGER PRIMARY KEY, ts TEXT NOT NULL, host TEXT, session_id TEXT, transcript TEXT, project_id TEXT, prop_id TEXT NOT NULL, path TEXT NOT NULL, rank INTEGER NOT NULL); CREATE TABLE recall_runs(id INTEGER PRIMARY KEY, ts TEXT NOT NULL, host TEXT, session_id TEXT, project_id TEXT, outcome TEXT NOT NULL, n_hits INTEGER NOT NULL, ms INTEGER NOT NULL);");
  old.close();
  const s = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const ctx = { host: "pi" as const, session_id: "s1", transcript: null, project_id: null };
  recordRecall(s.workDb, ctx, "hit", ["aaaaaaaa"], 1, false, new Date("2026-10-22T00:00:00Z"));
  assert.equal((s.workDb.prepare("SELECT COUNT(*) AS n FROM inject_log").get() as { n: number }).n, 1);
  assert.equal((s.workDb.prepare("SELECT marked FROM recall_runs").get() as { marked: number }).marked, 0);
  s.close();
});

function piSession(name: string, entries: unknown[]): string {
  const f = join(mkdtempSync(join(tmpdir(), "ab-pi-scan-")), name);
  writeFileSync(f, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
  return f;
}

function piTurn(id: string, parentId: string, ts: string, message: unknown) {
  return { type: "message", id, parentId, timestamp: ts, message };
}

test("调用过工具后模型报错、没有文字回答的那轮记为失败；有文字回答的不算", () => {
  const s = new Store(":memory:", ":memory:");
  const a = s.remember(null, null, false, { kind: "rule", text: "两个说明文件要同内容", confirmed: true, source: src });
  const run = (sid: string, last: unknown) => {
    const ctx = { host: "pi" as const, session_id: sid, transcript: null, project_id: null };
    const t0 = new Date("2026-10-22T02:55:20.542Z");
    logRecallRun(s.workDb, ctx, "hit", 1, 1, true, t0);
    logInjections(s.workDb, ctx, "recall", [a], t0);
    const file = piSession(`${sid}.jsonl`, [
      { type: "session", id: "h", cwd: "/repo" },
      piTurn("u", "h", "2026-10-22T02:55:20.575Z", { role: "user", content: "改完说明文件了，还有别的要一起改吗？" }),
      { type: "custom_message", id: "cm", parentId: "u", customType: "agentbrain-recall", content: "<agentbrain-recall>\n- [x] 规则\n</agentbrain-recall>" },
      piTurn("a1", "cm", "2026-10-22T02:55:22.046Z", { role: "assistant", stopReason: "toolUse", content: [{ type: "thinking", thinking: "" }, { type: "toolCall", id: "k1", name: "ls", arguments: { path: "/repo" } }, { type: "toolCall", id: "k2", name: "find", arguments: { pattern: "**/*.md" } }] }),
      piTurn("r1", "a1", "2026-10-22T02:55:22.077Z", { role: "toolResult", toolCallId: "k1", content: [{ type: "text", text: "a.md b.md" }] }),
      piTurn("a2", "r1", "2026-10-22T02:55:23.319Z", { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "k3", name: "read", arguments: { path: "/repo/a.md" } }] }),
      piTurn("r2", "a2", "2026-10-22T02:55:23.323Z", { role: "toolResult", toolCallId: "k3", content: [{ type: "text", text: "内容" }] }),
      piTurn("a3", "r2", "2026-10-22T02:55:24.924Z", last),
    ]);
    scanSession(s.workDb, "pi", sid, cleanTranscript("pi", file).turns, () => null, null, new Date("2026-10-22T03:00:00Z"));
    return (s.workDb.prepare("SELECT failed FROM recall_runs WHERE session_id=?").get(sid) as { failed: number }).failed;
  };
  assert.equal(run("err", { role: "assistant", stopReason: "error", errorMessage: "400 bad request", content: [] }), 1);
  assert.equal(run("ok", { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "还要同步另一个说明文件。" }] }), 0);
});

test("回答里提到 <agentbrain-recall> 标签不影响后面的 ab-used 行被认出", () => {
  const s = new Store(":memory:", ":memory:");
  const a = s.remember(null, null, false, { kind: "pitfall", text: "断言检索结果顺序时别假设按插入顺序", confirmed: true, source: src });
  const ctx = { host: "pi" as const, session_id: "q11", transcript: null, project_id: null };
  const t0 = new Date("2026-10-22T02:52:49.632Z");
  logRecallRun(s.workDb, ctx, "hit", 1, 1, true, t0);
  logInjections(s.workDb, ctx, "recall", [a], t0);
  const reply = `不稳。\n1. 第 4 条不存在，所以正常输出里 \`<agentbrain-recall>\` 块的条目行只有 1~3 行。\n2. 顺序按相关度，不按时间。\n\nab-used: 断言顺序别假设插入序 (${a.slice(0, 8)})`;
  const file = piSession("q11.jsonl", [
    { type: "session", id: "h", cwd: "/repo" },
    piTurn("u", "h", "2026-10-22T02:52:49.600Z", { role: "user", content: "断言召回输出第 4 条是最新插入的，稳吗？" }),
    piTurn("a1", "u", "2026-10-22T02:53:02.016Z", { role: "assistant", stopReason: "stop", content: [{ type: "text", text: reply }] }),
  ]);
  const r = scanSession(s.workDb, "pi", "q11", cleanTranscript("pi", file).turns, () => "断言检索结果顺序时别假设按插入顺序", null, new Date("2026-10-22T03:00:00Z"));
  assert.equal(r.cited, 1);
  assert.equal((s.workDb.prepare("SELECT marked FROM recall_runs").get() as { marked: number }).marked, 1);
});

test("引用扫描取交付行：非 summary 的优先，再按时间取最近；只有 summary 时记在 summary 行", () => {
  const s = new Store(":memory:", ":memory:");
  const a = s.remember(null, null, false, { kind: "rule", text: "取邮箱读 biz_mail 不读 email", confirmed: true, source: src });
  const ctx = { host: "pi" as const, session_id: "sum1", transcript: null, project_id: null };
  const t = new Date("2026-12-23T02:00:00Z");
  logInjections(s.workDb, ctx, "get", [a], t);
  logInjections(s.workDb, ctx, "summary", [a], t);
  const turns = [
    { anchor: "u1", role: "user" as const, text: "取邮箱读哪个字段", ts: "2026-12-23T01:59:00.000Z" },
    { anchor: "a2", role: "assistant" as const, final: true, text: `读 biz_mail\nab-used: 取邮箱读 biz_mail (${a.slice(0, 8)})`, ts: "2026-12-23T02:01:00.000Z" },
  ];
  scanSession(s.workDb, "pi", "sum1", turns, () => "取邮箱读 biz_mail 不读 email", null, new Date("2026-12-23T03:00:00Z"));
  const rows = s.workDb.prepare("SELECT path, cited FROM inject_log WHERE prop_id=? AND session_id='sum1' ORDER BY id").all(a) as { path: string; cited: number }[];
  assert.deepEqual(rows.map((r) => ({ path: r.path, cited: r.cited })), [{ path: "get", cited: 1 }, { path: "summary", cited: 0 }], "同时间时非 summary 的 get 行优先");

  const ctx2 = { ...ctx, session_id: "sum2" };
  logInjections(s.workDb, ctx2, "summary", [a], t);
  const turns2 = [
    { anchor: "u1", role: "user" as const, text: "取邮箱读哪个字段", ts: "2026-12-23T01:59:00.000Z" },
    { anchor: "a2", role: "assistant" as const, final: true, text: `读 biz_mail\nab-used: 取邮箱读 biz_mail (${a.slice(0, 8)})`, ts: "2026-12-23T02:01:00.000Z" },
  ];
  scanSession(s.workDb, "pi", "sum2", turns2, () => "取邮箱读 biz_mail 不读 email", null, new Date("2026-12-23T03:00:00Z"));
  assert.equal((s.workDb.prepare("SELECT cited FROM inject_log WHERE session_id='sum2' AND path='summary'").get() as { cited: number }).cited, 1);

  // 先看总结、再打开、再引用：引用记在 get 行，答复里引用的依据编号核对得上
  const ctx3 = { ...ctx, session_id: "sum3" };
  logInjections(s.workDb, ctx3, "summary", [a], new Date("2026-12-23T02:00:00Z"));
  logInjections(s.workDb, ctx3, "get", [a], new Date("2026-12-23T02:00:30Z"));
  const turns3 = [
    { anchor: "u1", role: "user" as const, text: "取邮箱读哪个字段", ts: "2026-12-23T01:59:00.000Z" },
    { anchor: "a2", role: "assistant" as const, final: true, text: `读 biz_mail\nab-used: 取邮箱读 biz_mail (${a.slice(0, 8)})`, ts: "2026-12-23T02:01:00.000Z" },
  ];
  scanSession(s.workDb, "pi", "sum3", turns3, () => "取邮箱读 biz_mail 不读 email", null, new Date("2026-12-23T03:00:00Z"));
  const rows3 = (s.workDb.prepare("SELECT path, cited FROM inject_log WHERE session_id='sum3' ORDER BY id").all() as { path: string; cited: number }[]).map((r) => ({ path: r.path, cited: r.cited }));
  assert.deepEqual(rows3, [{ path: "summary", cited: 0 }, { path: "get", cited: 1 }]);
  const report = s.workDb.prepare("SELECT verified FROM memory_report_ids WHERE session_id='sum3' AND short_id=?").get(a.slice(0, 8)) as { verified: number } | undefined;
  assert.equal(report?.verified, 1, "答复里引用依据编号能核对上");
});

test("引用说明：常驻偏好不列，只列这次专门用到的记忆", () => {
  assert.match(CITE_INSTRUCTION, /常驻偏好[^。]*不列/);
  assert.doesNotMatch(CITE_INSTRUCTION, /包括常驻偏好/);
});
