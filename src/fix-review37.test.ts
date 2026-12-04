/**
 * 修单 35/36 复审的采纳问题（pm 单 44）：关系复核结论被吞、交叉改判、备用渠道溯源、回填失租记账、
 * 撤销建题运行后的待判、主题回填失租丢报告、预演泄露快照、次要三条、relate 回填默认并发。
 * 假模型、假 embedding、可控时钟都是确定性的，不调真实模型、不真的 sleep。运行：node --test src/fix-review37.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store, type Embedder } from "./store.ts";
import { WorkFailure, fallbackChat, type Chat, type ChatMessage } from "./llm.ts";
import { relateInput, type MemberBody, type RelateBody, type RememberBody } from "./l2.ts";
import * as intake from "./intake.ts";
import { RECHECK_PROMPT_VERSION, RELATE_PROMPT_VERSION } from "./relate.ts";
import { formatBackfill, runRelateBackfill, emptyBackfillReport } from "./relate-backfill.ts";
import { runThemeBackfill } from "./theme-backfill.ts";
import { runSceneBackfill, SCENE_BATCH } from "./scene-backfill.ts";
import { planThemeAppends, themeTodo, type ThemeItem } from "./themes.ts";
import { revertRun } from "./runs.ts";
import { FIX, matterVector, modelReply } from "./theme-fixtures.ts";
import { ensureRelateWatermark, relateTodo, runWork, type WorkDeps } from "./work.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-fix37-")));
process.env.HOME = base;
process.env.AB_REGISTRY = join(base, "repos");
mkdirSync(process.env.AB_REGISTRY);
let n = 0;
const MIN = 60_000;

const fakeEmbed: Embedder = Object.assign(async (texts: string[]) => texts.map((t) => {
  const v = new Float32Array(97);
  for (const ch of t) v[ch.codePointAt(0)! % 97] += 1;
  return v;
}), { model: "fake-embed" });

const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "单 44 验收" };
const BASE_TEXT = "hook 命令写 node 绝对路径，不依赖 PATH，路径要写全";

// ---------- 关系判定的假模型 ----------

interface Rel { relation: string; target: string | null; reason: string }
interface Script {
  /** 批量题：subject 是主语的标签，refs 是 { 标签 → mK }；返回这一题的全部结论（target 写标签，由这里换成 mK）。不给就答一个 unrelated。 */
  batch?: (subject: string) => { relation: string; target: string | null; reason: string }[] | undefined;
  /** 复核题：target 是被复核那一条的标签；返回结论或 "throw"。 */
  recheck?: (subject: string, target: string) => Rel | "throw";
  /** 每次调用开头跑一下（模拟租约被接管之类）。 */
  onCall?: (kind: "batch" | "recheck") => void;
  /** 按调用种类给 model 字段（备用渠道）。 */
  modelOf?: (kind: "batch" | "recheck") => string | undefined;
}
type Scripted = Chat & { batchCalls: number; recheckCalls: number };

const labelOf = (line: string): string => new RegExp(`${BASE_TEXT} (甲|乙|丙)`).exec(line)![1];

function scripted(s: Script): Scripted {
  const f = (async (msgs: ChatMessage[]) => {
    const isRecheck = msgs[0].content!.includes("复核");
    f[isRecheck ? "recheckCalls" : "batchCalls"]++;
    s.onCall?.(isRecheck ? "recheck" : "batch");
    const blocks = msgs[1].content!.split("## ").slice(1);
    const model = s.modelOf?.(isRecheck ? "recheck" : "batch");
    if (isRecheck) {
      const lines = blocks[0].split("\n");
      const subject = labelOf(lines.find((l) => l.startsWith("N: "))!);
      const target = labelOf(lines.find((l) => l.startsWith("m1: "))!);
      const r = s.recheck?.(subject, target);
      if (r === "throw" || r === undefined) throw new Error("fake recheck down");
      const results = [{ id: "q1", relations: [{ relation: r.relation, target: r.target === null ? null : "m1", reason: r.reason }] }];
      return { message: { role: "assistant", content: JSON.stringify({ results }) } as ChatMessage, tokens: 7, ...(model ? { model } : {}) };
    }
    const results = blocks.map((b, i) => {
      const lines = b.split("\n");
      const subject = labelOf(lines.find((l) => l.startsWith("N: "))!);
      const refs = new Map(lines.filter((l) => /^m\d+: /.test(l)).map((l) => [labelOf(l), l.slice(0, l.indexOf(":"))]));
      const rels = s.batch?.(subject);
      if (!rels) return { id: `q${i + 1}`, relations: [{ relation: "unrelated", target: null, reason: "无关" }] };
      return { id: `q${i + 1}`, relations: rels.map((r) => ({ relation: r.relation, target: r.target === null ? null : refs.get(r.target)!, reason: r.reason })) };
    });
    return { message: { role: "assistant", content: JSON.stringify({ results }) } as ChatMessage, tokens: 10, ...(model ? { model } : {}) };
  }) as Scripted;
  f.batchCalls = 0;
  f.recheckCalls = 0;
  return f;
}

/** 两条已在水位之前的旧条目（甲、丙）加一条新条目（乙）：乙是唯一的待判主语，近邻是甲和丙。 */
function renv(opts: { subject?: Partial<RememberBody>; old?: Partial<RememberBody> } = {}) {
  const dir = join(base, `r${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  const clock = { t: Date.parse("2026-12-03T00:00:00Z") };
  const put = (label: string, extra: Partial<RememberBody> = {}): string =>
    store.remember(pid, null, false, { kind: "note", text: `${BASE_TEXT} ${label}`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source, ...extra });
  const jia = put("甲", opts.old);
  const bing = put("丙", opts.old);
  const labels = new Map<string, string>([[jia, "甲"], [bing, "丙"]]);
  const early = () => {
    ensureRelateWatermark(store);
    const yi = put("乙", opts.subject);
    labels.set(yi, "乙");
    return yi;
  };
  const deps = (chat: Chat): WorkDeps => ({
    store, now: () => new Date(clock.t), chat: { chat, model: "fake-llm" }, embedder: fakeEmbed,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name),
  });
  const events = (kind: string): { target_id: string | null; body: Record<string, any> }[] =>
    (store.workDb.prepare("SELECT target_id, body FROM events WHERE kind=? ORDER BY seq").all(kind) as { target_id: string | null; body: string }[]).map((r) => ({ target_id: r.target_id, body: JSON.parse(r.body) }));
  /** 模拟租约被别的进程接管：时钟跳过租约时长，另一个持有者抢走。 */
  const takeover = () => {
    clock.t += 11 * MIN;
    return intake.acquireLease(store.workDb, new Date(clock.t));
  };
  return { store, pid, dir, clock, put, jia, bing, labels, early, deps, events, takeover, props: () => store.project().props };
}

const run = (e: ReturnType<typeof renv>, chat: Chat) => runWork(e.deps(chat), { sweep: false, dryRun: false });
const relatesOf = (e: ReturnType<typeof renv>, subject: string) => e.events("relate").filter((r) => r.target_id === subject).map((r) => r.body);

// ---------- 重要 1：多目标题里复核结论保留 target ----------

test("重要 1a：批量 [duplicate 甲, refines 丙]、复核把甲改判 unrelated：写 unrelated(甲)，旧 duplicate 立刻被覆写，不再压召回", async () => {
  const e = renv({ old: { confirmed: true } });
  const yi = e.put("乙");
  // 乙先前被判过和已确认的甲 duplicate（所以有争议、不可召回）；内容指纹对不上，等于内容变了要重判
  e.store.commit([{ kind: "relate", project_id: e.pid, session_id: null, target_id: yi, body: { outcome: "duplicate", target: e.jia, reason: "旧", model: "m", prompt_version: "p", input: "stale" } as RelateBody }], () => {});
  assert.equal(e.props().get(yi)!.disputed_by_duplicate, true, "前提：旧 duplicate 让乙有争议");
  ensureRelateWatermark(e.store);

  const chat = scripted({
    batch: (s) => s === "乙" ? [{ relation: "duplicate", target: "甲", reason: "批量：同一件事" }, { relation: "refines", target: "丙", reason: "批量：补充" }] : undefined,
    recheck: () => ({ relation: "unrelated", target: null, reason: "复核：其实无关" }),
  });
  const r = await run(e, chat);

  assert.equal(chat.recheckCalls, 1);
  const mine = relatesOf(e, yi).filter((b) => b.reason !== "旧");
  assert.deepEqual(mine.map((b) => [b.outcome, b.target]).sort(), [["refines", e.bing], ["unrelated", e.jia]].sort(), "复核的 unrelated 带着被复核的目标一起写下");
  assert.equal(mine.find((b) => b.outcome === "unrelated")!.confirmed_by_recheck, false);
  const rel = e.store.project().relations.find((x) => x.ids.includes(yi) && x.ids.includes(e.jia))!;
  assert.equal(rel.outcome, "unrelated", "甲这一对的最新判定是复核的 unrelated，旧 duplicate 被覆写");
  assert.equal(e.props().get(yi)!.disputed_by_duplicate, false, "争议随旧 duplicate 一起消失");
  assert.equal(relateTodo(e.store).length, 0);
  assert.equal(r.relate.errors, 0);
});

test("重要 1b：未确认条目批量 [refines 甲, duplicate 丙]、复核丙报错降 unsure：unsure 要写下，unreconciled 不被同题的 refines 清掉", async () => {
  const e = renv({ subject: { unreconciled: true } });
  const yi = e.early();
  assert.equal(e.props().get(yi)!.unreconciled, true);
  const chat = scripted({
    batch: (s) => s === "乙" ? [{ relation: "refines", target: "甲", reason: "批量：补充" }, { relation: "duplicate", target: "丙", reason: "批量：同一件事" }] : undefined,
    recheck: () => "throw",
  });
  await run(e, chat);

  const mine = relatesOf(e, yi);
  assert.deepEqual(mine.map((b) => [b.outcome, b.target]).sort(), [["refines", e.jia], ["unsure", e.bing]].sort(), "复核失败的 unsure 带目标写下");
  assert.equal(mine.find((b) => b.outcome === "unsure")!.confirmed_by_recheck, false);
  assert.equal(e.props().get(yi)!.unreconciled, true, "还有一对没定（unsure），关系未判定的标记不清");
  assert.equal(e.props().get(yi)!.state, "active");
});

test("重要 1c：批量 [duplicate 甲, duplicate 丙]、复核甲改判 unrelated、丙报错：两条都写，不按顺序丢掉 unsure", async () => {
  const e = renv({ subject: { unreconciled: true } });
  const yi = e.early();
  const chat = scripted({
    batch: (s) => s === "乙" ? [{ relation: "duplicate", target: "甲", reason: "批量" }, { relation: "duplicate", target: "丙", reason: "批量" }] : undefined,
    recheck: (_s, target) => target === "甲" ? { relation: "unrelated", target: null, reason: "复核：无关" } : "throw",
  });
  await run(e, chat);

  const mine = relatesOf(e, yi);
  assert.deepEqual(mine.map((b) => [b.outcome, b.target]).sort(), [["unrelated", e.jia], ["unsure", e.bing]].sort());
  assert.equal(e.props().get(yi)!.unreconciled, true, "丙那一对仍是 unsure，不解除");
  assert.equal(e.props().get(yi)!.state, "active");
});

test("重要 1：本条已经没有未解的 unsure 时，确定关系照旧解除 unreconciled", async () => {
  const e = renv({ subject: { unreconciled: true } });
  const yi = e.early();
  await run(e, scripted({ batch: (s) => s === "乙" ? [{ relation: "refines", target: "甲", reason: "补充" }] : undefined }));
  assert.equal(e.props().get(yi)!.unreconciled, false);
});

// ---------- 重要 2：高代价交叉改判 ----------

for (const [from, to] of [["supersedes", "duplicate"], ["duplicate", "supersedes"]] as const) {
  test(`重要 2：批量 ${from}、复核 ${to}：两个高代价动作都不执行，降为 unsure，理由写明分歧`, async () => {
    const e = renv();
    const yi = e.early();
    const chat = scripted({
      batch: (s) => s === "乙" ? [{ relation: from, target: "甲", reason: `批量：${from}` }] : undefined,
      recheck: () => ({ relation: to, target: "m1", reason: `复核：${to}` }),
    });
    const r = await run(e, chat);

    assert.equal(e.props().get(yi)!.state, "active", "不归档");
    assert.equal(e.events("archive").length, 0);
    assert.equal(e.props().get(e.jia)!.state, "active", "旧条目不被替代");
    const [rel] = relatesOf(e, yi);
    assert.deepEqual([rel.outcome, rel.target, rel.confirmed_by_recheck], ["unsure", e.jia, false]);
    assert.match(rel.reason, new RegExp(`批量.*${from}.*复核.*${to}|分歧`), rel.reason);
    assert.ok(rel.reason.includes("分歧"), "理由写明分歧");
    assert.deepEqual({ asked: r.recheck.asked, kept: r.recheck.kept, changed: r.recheck.changed, failed: r.recheck.failed }, { asked: 1, kept: 0, changed: 1, failed: 0 });
  });
}

// ---------- 重要 3：备用渠道溯源 ----------

test("重要 3：复核落到备用渠道：L1 记备用模型和复核提示词版本；批量没复核的结论仍记批量模型和批量版本", async () => {
  const e = renv();
  const yi = e.early();
  const reply = (relations: Rel[], recheck: boolean, model: string) => async (msgs: ChatMessage[]) => {
    const blocks = msgs[1].content!.split("## ").slice(1);
    const results = blocks.map((b, i) => {
      const subject = labelOf(b.split("\n").find((l) => l.startsWith("N: "))!);
      const refs = new Map(b.split("\n").filter((l) => /^m\d+: /.test(l)).map((l) => [labelOf(l), l.slice(0, l.indexOf(":"))]));
      const rels = subject === "乙" || recheck ? relations : [{ relation: "unrelated", target: null, reason: "无关" }];
      return { id: `q${i + 1}`, relations: rels.map((r) => ({ ...r, target: r.target === null ? null : (recheck ? "m1" : refs.get(r.target)!) })) };
    });
    return { message: { role: "assistant", content: JSON.stringify({ results }) } as ChatMessage, tokens: 5, model };
  };
  const batchRels: Rel[] = [{ relation: "duplicate", target: "甲", reason: "批量：同一件事" }, { relation: "refines", target: "丙", reason: "批量：补充" }];
  const recheckRels: Rel[] = [{ relation: "refines", target: "甲", reason: "复核：只是细化" }];
  const main: Chat = async (msgs, o) => {
    if (msgs[0].content!.includes("复核")) throw new WorkFailure("http_error", "503");
    return reply(batchRels, false, "main-deepseek")(msgs);
  };
  const backup: Chat = async (msgs) => reply(recheckRels, true, "fallback-qwen")(msgs);
  await run(e, fallbackChat([main, backup]));

  const mine = relatesOf(e, yi);
  const rechecked = mine.find((b) => b.target === e.jia)!;
  assert.deepEqual([rechecked.outcome, rechecked.model, rechecked.prompt_version, rechecked.confirmed_by_recheck], ["refines", "fallback-qwen", RECHECK_PROMPT_VERSION, false]);
  const plain = mine.find((b) => b.target === e.bing)!;
  assert.deepEqual([plain.model, plain.prompt_version], ["main-deepseek", RELATE_PROMPT_VERSION], "没复核的结论照旧记批量的模型和提示词");
});

// ---------- 重要 4：relate 回填失租 ----------

test("重要 4a：批量请求期间租约被接管：不写 relate、不多发复核、报告计数和 work_budget 对得上", async () => {
  const e = renv();
  const yi = e.early();
  const chat = scripted({
    batch: (s) => s === "乙" ? [{ relation: "duplicate", target: "甲", reason: "批量" }] : undefined,
    onCall: (kind) => { if (kind === "batch") assert.ok(e.takeover()); },
  });
  const report = await runRelateBackfill(e.deps(chat), { dryRun: false, home: e.dir, project: "alpha", concurrency: 1 });

  assert.equal(chat.recheckCalls, 0, "失租后不再发复核");
  assert.equal(e.events("relate").length, 0);
  assert.ok(report.problems.some((p) => p.includes("接管")), report.problems.join("|"));
  const budget = intake.budget(e.store.workDb, new Date(e.clock.t));
  assert.deepEqual([report.calls, report.tokens], [budget.calls, budget.tokens]);
  assert.equal(e.props().get(yi)!.judged, null);
});

test("重要 4b：复核请求期间租约被接管：不写 relate；复核花掉的调用和 token 仍记进报告，和 work_budget 一致", async () => {
  const e = renv();
  e.early();
  const chat = scripted({
    batch: (s) => s === "乙" ? [{ relation: "duplicate", target: "甲", reason: "批量" }] : undefined,
    recheck: () => ({ relation: "duplicate", target: "m1", reason: "复核" }),
    onCall: (kind) => { if (kind === "recheck") assert.ok(e.takeover()); },
  });
  const report = await runRelateBackfill(e.deps(chat), { dryRun: false, home: e.dir, project: "alpha", concurrency: 1 });

  assert.equal(chat.recheckCalls, 1);
  assert.equal(e.events("relate").length, 0);
  const budget = intake.budget(e.store.workDb, new Date(e.clock.t));
  assert.deepEqual({ calls: report.calls, tokens: report.tokens, asked: report.recheck.asked, recheckTokens: report.recheck.tokens }, { calls: budget.calls, tokens: budget.tokens, asked: 1, recheckTokens: 7 });
  assert.deepEqual([report.calls, report.tokens], [2, 17]);
});

test("重要 4c：后台 ab work 的复核期间失租：报告里的复核次数和 token 同样不漏", async () => {
  const e = renv();
  e.early();
  const chat = scripted({
    batch: (s) => s === "乙" ? [{ relation: "duplicate", target: "甲", reason: "批量" }] : undefined,
    recheck: () => ({ relation: "duplicate", target: "m1", reason: "复核" }),
    onCall: (kind) => { if (kind === "recheck") assert.ok(e.takeover()); },
  });
  const r = await run(e, chat);
  assert.equal(e.events("relate").length, 0);
  assert.deepEqual({ asked: r.recheck.asked, tokens: r.recheck.tokens }, { asked: 1, tokens: 7 });
});

// ---------- 次要 ----------

test("次要：relate 回填默认并发降到 2；显式给的照旧", async () => {
  const e = renv();
  e.early();
  const chat = scripted({});
  const report = await runRelateBackfill(e.deps(chat), { dryRun: false, home: e.dir, project: "alpha" });
  assert.equal(report.concurrency, 2);
  const e2 = renv();
  e2.early();
  const report2 = await runRelateBackfill(e2.deps(scripted({})), { dryRun: false, home: e2.dir, project: "alpha", concurrency: 4 });
  assert.equal(report2.concurrency, 4);
});

test("次要：模型没回 token 用量（tokens 为 0）时，复核占比不出 NaN%", () => {
  const report = emptyBackfillReport();
  Object.assign(report, { run: "relate-20261203000000-aaaa", pending: 1, selected: 1, judged: 1, file: "/x.json", concurrency: 2 });
  report.recheck = { asked: 1, kept: 1, changed: 0, failed: 0, tokens: 0 };
  const text = formatBackfill(report, false);
  assert.ok(!text.includes("NaN"), text);
  assert.match(text, /占总数 0%/);
});

test("次要：复核维持 duplicate、却因详情不同被降成 refines：confirmed_by_recheck 记 false，不让统计误读成确认过 duplicate", async () => {
  const e = renv({ old: { body: "甲的详情正文" }, subject: { body: "乙的详情正文" } });
  const yi = e.early();
  const chat = scripted({
    batch: (s) => s === "乙" ? [{ relation: "duplicate", target: "甲", reason: "批量" }] : undefined,
    recheck: () => ({ relation: "duplicate", target: "m1", reason: "复核：确是同一件事" }),
  });
  const r = await run(e, chat);
  const [rel] = relatesOf(e, yi);
  assert.deepEqual([rel.outcome, rel.confirmed_by_recheck], ["refines", false]);
  assert.equal(e.props().get(yi)!.state, "active");
  assert.equal(r.recheck.kept, 1, "复核本身确实维持了批量结论，只是落成补充");
});

test("次要：项目条目建项目主题时，全局邻居不写 peer join（全局条目自己判归属时看不到项目主题样本）", () => {
  const dir = join(base, `t${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const alpha = store.ensureProject("alpha");
  const mk = (pid: string | null, text: string) => store.remember(pid, null, false, { kind: "note", text, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
  const g = mk(null, "全局规范：取邮箱读 biz_mail");
  const near = mk(alpha, "alpha 取邮箱同样读 biz_mail");
  const a = mk(alpha, "alpha 接口取邮箱要读 biz_mail");
  const proj = store.project();
  const item: ThemeItem = { prop: proj.props.get(a)!, themes: [], neighbors: [], samples: new Map() };
  const plan = planThemeAppends(proj, item, { themes: [], created: [{ title: "alpha 邮箱取数", with: [proj.props.get(g)!, proj.props.get(near)!] }], reason: "r" }, "m")!;

  const targets = plan.appends.map((x) => x.target_id);
  assert.ok(targets.includes(near), "同项目邻居照旧 peer join");
  assert.ok(!targets.includes(g), "全局邻居不写 peer join");
  assert.equal(plan.created.length, 1);
  store.close();
});

// ---------- 重要 5：撤销建题运行 ----------

test("重要 5：撤销建题运行：双主题条目、迁入被撤主题并退出旧主题的条目都回到待判；撤销之后的新判定不受影响", () => {
  const dir = join(base, `v${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  const mk = (text: string) => store.remember(pid, null, false, { kind: "note", text, confirmed: false, origin: "extract", basis: "agent_inference", evidence: [], source });
  const [a, b, x, c, y] = ["甲", "乙", "叉", "丙", "丁"].map((t) => mk(`条目 ${t}`));
  const judge = (from: string, to: string) => store.commit([{ kind: "relate", project_id: pid, session_id: null, target_id: from, body: { outcome: "refines", target: to, reason: "r", model: "m", prompt_version: "p", input: relateInput(store.project().props.get(from)!) } as RelateBody }], () => {});
  judge(a, b); judge(b, a); judge(x, a); judge(c, x); judge(y, c);
  const member = (entry: string, theme: string, op: "join" | "leave", extra: Partial<MemberBody> = {}) => {
    const body: MemberBody = { theme, op, project_id: pid, reason: "r", model: "m", prompt_version: "p", input: relateInput(store.project().props.get(entry)!), ...extra };
    return { kind: "member" as const, project_id: pid, session_id: null, target_id: entry, body };
  };
  const run1 = "themes-20261203000000-aaaa";
  const T1 = "th111111";
  const T2 = "th222222";
  store.commit([member(a, T1, "join", { title: "主题一", run: run1 }), member(b, T1, "join", { peer: true, run: run1 })], () => {});
  store.commit([member(c, T2, "join", { title: "主题二" })], () => {});
  store.commit([member(x, T1, "join"), member(x, T2, "join")], () => {}); // 双主题：同一次后台判定写两个 join
  store.commit([member(y, T2, "join")], () => {});
  store.commit([member(y, T1, "join"), member(y, T2, "leave")], () => {}); // 迁入 T1、退出 T2

  assert.ok(!themeTodo(store.project()).some((p) => [x, y].includes(p.id)), "前提：撤销前 x、y 都判完了");
  revertRun(store, run1, "撤销建题运行");
  const after = store.project();
  assert.deepEqual([...after.themes.keys()], [T2], "T1 随创建 join 一起消失");
  const todo = themeTodo(after).map((p) => p.id);
  assert.ok(todo.includes(x), "双主题条目回到待判");
  assert.ok(todo.includes(y), "迁入被撤主题并退出旧主题的条目回到待判，不沦为永不重判的孤立条目");
  assert.ok(todo.includes(a) && todo.includes(b), "建题运行写下的条目照旧回到待判");
  assert.ok(!todo.includes(c), "和被撤主题无关的 c 不受影响");

  store.commit([member(x, T2, "join")], () => {}); // 撤销之后重新判过 x
  assert.ok(!themeTodo(store.project()).some((p) => p.id === x), "撤销之后的新判定不受影响，x 不再待判");
  store.close();
});

// ---------- 重要 6：主题回填失租仍落报告 ----------

test("重要 6：主题回填批内第二条提交前失租：已提交的批仍汇总，报告落盘，计数和库一致", async () => {
  const dir = join(base, `b${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  const mk = (tag: string) => store.remember(pid, null, false, { kind: FIX[tag].kind, text: FIX[tag].text, confirmed: false, origin: "extract", basis: "agent_inference", evidence: [], source });
  const [a1, a2, b1, b2] = ["e6", "0e", "27", "12"].map(mk);
  const judge = (from: string, to: string) => store.commit([{ kind: "relate", project_id: pid, session_id: null, target_id: from, body: { outcome: "refines", target: to, reason: "r", model: "m", prompt_version: "p", input: relateInput(store.project().props.get(from)!) } as RelateBody }], () => {});
  judge(a2, a1);
  judge(b2, b1);
  const clock = { t: Date.parse("2026-12-03T00:00:00Z") };
  const embed: Embedder = Object.assign(async (texts: string[]) => texts.map((t) => Float32Array.from(matterVector(t))), { model: "fake-embed" });
  const orig = store.commit.bind(store);
  let memberCommits = 0;
  (store as any).commit = (appends: any[], fence: any) => {
    if (appends.some((x) => x.kind === "member") && ++memberCommits === 2) {
      clock.t += 11 * MIN;
      intake.acquireLease(store.workDb, new Date(clock.t)); // 第一条已提交，第二条提交前租约被接管
    }
    return orig(appends, fence);
  };
  const chat: Chat = async (msgs) => ({ message: { role: "assistant", content: JSON.stringify({ results: modelReply(msgs).results }) } as ChatMessage, tokens: 10 });
  const report = await runThemeBackfill({
    store, now: () => new Date(clock.t), chat: { chat, model: "fake-llm" }, embedder: embed,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name),
  }, { dryRun: false, home: dir, concurrency: 1 });

  assert.equal(report.judged, 1, "第一条已经提交");
  assert.ok(report.errors >= 1 && report.problems.some((p) => p.includes("接管")), report.problems.join("|"));
  const live = store.project();
  assert.equal(report.themesCreated, live.themes.size, "报告里的新建主题数和库里一致");
  assert.ok(report.themesCreated >= 1);
  assert.ok(report.file && existsSync(report.file), "失租停下的运行也落报告文件");
  const saved = JSON.parse(readFileSync(report.file!, "utf8"));
  assert.deepEqual([saved.judged, saved.themesCreated, saved.errors], [report.judged, report.themesCreated, report.errors]);
  store.close();
});

// ---------- 重要 7：预演报错不泄露只读快照 ----------

const CLI = join(import.meta.dirname, "cli.ts");
function ab(abHome: string, tmp: string, args: string[]): Promise<{ out: string; err: string; code: number }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: base,
      env: { ...process.env, AB_HOME: abHome, AB_REGISTRY: process.env.AB_REGISTRY, HOME: base, TMPDIR: tmp },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ out, err, code: code ?? -1 }));
    child.stdin.end("");
  });
}

test("重要 7：ab themes --backfill --dry-run --project nope 报错退出后，系统临时目录没有 ab-themes-ro-* 残留", async () => {
  const home = join(base, `h${n++}`);
  const tmp = join(base, `tmp${n++}`);
  mkdirSync(home);
  mkdirSync(tmp);
  const s = new Store(join(home, "store.db"), join(home, "index.db"));
  s.ensureProject("alpha");
  s.close();
  const r = await ab(home, tmp, ["themes", "--backfill", "--dry-run", "--project", "nope"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /nope/);
  assert.deepEqual(readdirSync(tmp).filter((f) => f.startsWith("ab-")), []);
});

test("重要 7：ab knowledge --build --dry-run --project nope、ab inbox 项目名不存在，同样不留快照", async () => {
  const home = join(base, `h${n++}`);
  const tmp = join(base, `tmp${n++}`);
  mkdirSync(home);
  mkdirSync(tmp);
  const s = new Store(join(home, "store.db"), join(home, "index.db"));
  s.ensureProject("alpha");
  s.close();
  const k = await ab(home, tmp, ["knowledge", "--build", "--dry-run", "--project", "nope"]);
  assert.equal(k.code, 1);
  assert.match(k.err, /nope/);
  const i = await ab(home, tmp, ["inbox", "nope"]);
  assert.equal(i.code, 1, i.err);
  assert.deepEqual(readdirSync(tmp).filter((f) => f.startsWith("ab-")), []);
});


// ---------- 单 39 审查重要 1：整体故障停发新批 ----------

function sceneEnv(count: number) {
  const dir = join(base, `s${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const alpha = store.ensureProject("alpha");
  const clock = { t: Date.parse("2026-12-03T00:00:00Z") };
  for (let i = 0; i < count; i++) store.remember(alpha, null, false, { kind: "rule", text: `条目 ${i} 写绝对路径`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
  const deps = (chat: Chat): WorkDeps => ({
    store, now: () => new Date(clock.t), chat: { chat, model: "fake-llm" }, embedder: null,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name),
  });
  return { store, dir, clock, deps };
}

function failingChat(make: () => Error): Chat & { calls: number } {
  const f = (async () => { f.calls++; throw make(); }) as unknown as Chat & { calls: number };
  f.calls = 0;
  return f;
}

const authError = () => Object.assign(new WorkFailure("http_error", "401 没权限"), { status: 401 });

for (const [name, make, concurrency, maxCalls] of [
  ["传输失败（断连）", () => new WorkFailure("network", "连不上"), 2, 2],
  ["传输失败（并发 1 同样适用）", () => new WorkFailure("timeout", "超时"), 1, 1],
  ["鉴权失败", authError, 2, 2],
  ["限流", () => new WorkFailure("http_429", "429"), 2, 2],
] as const) {
  test(`单 39 重要 1：场景回填遇${name}：在途窗口都失败就停发新批（8 批只发 ≤${maxCalls} 个请求），未提交的留待判`, async () => {
    const e = sceneEnv(SCENE_BATCH * 8);
    const chat = failingChat(make);
    const report = await runSceneBackfill(e.deps(chat), { dryRun: false, home: e.dir, concurrency });
    assert.ok(chat.calls <= maxCalls, `发了 ${chat.calls} 个请求`);
    assert.equal(report.judged, 0);
    assert.ok(report.errors >= 1);
    assert.ok(report.problems.some((p) => p.includes("停发")), report.problems.join("|"));
    const budget = intake.budget(e.store.workDb, new Date(e.clock.t));
    assert.deepEqual([report.calls, budget.calls], [chat.calls, chat.calls], "调用数 = 实际发出的请求数 = work_budget");
    e.store.close();
  });
}

test("单 39 重要 1：单批漏答（回复读不出）照旧继续发后面的批", async () => {
  const e = sceneEnv(SCENE_BATCH * 4);
  let calls = 0;
  const chat: Chat = async (msgs) => {
    calls++;
    const count = msgs[1].content!.split("## ").length - 1;
    const content = calls === 1 ? "不是 JSON" : JSON.stringify({ results: Array.from({ length: count }, (_, i) => ({ id: `q${i + 1}`, scenes: ["code"] })) });
    return { message: { role: "assistant", content } as ChatMessage, tokens: 5 };
  };
  const report = await runSceneBackfill(e.deps(chat), { dryRun: false, home: e.dir, concurrency: 1 });
  assert.equal(calls, 4);
  assert.equal(report.judged, SCENE_BATCH * 3);
  e.store.close();
});

test("单 39 重要 1：本地 SQLite 写错（额度表写不进）直接抛出，不当模型错误吞掉", async () => {
  const e = sceneEnv(SCENE_BATCH * 2);
  e.store.workDb.exec("DROP TABLE work_budget");
  const chat: Chat = async (msgs) => {
    const count = msgs[1].content!.split("## ").length - 1;
    return { message: { role: "assistant", content: JSON.stringify({ results: Array.from({ length: count }, (_, i) => ({ id: `q${i + 1}`, scenes: ["code"] })) }) } as ChatMessage, tokens: 5 };
  };
  await assert.rejects(() => runSceneBackfill(e.deps(chat), { dryRun: false, home: e.dir, concurrency: 1 }), /work_budget/);
  e.store.close();
});

test("单 39 重要 1：关系回填、主题回填遇断连同样停发（并发 2 只发 2 个请求）", async () => {
  const e = renv();
  for (let i = 0; i < 40; i++) e.put(`补${i}`);
  ensureRelateWatermark(e.store);
  const chat = failingChat(() => new WorkFailure("network", "连不上"));
  const report = await runRelateBackfill(e.deps(chat), { dryRun: false, home: e.dir, project: "alpha", concurrency: 2 });
  assert.ok(chat.calls <= 2, `关系回填发了 ${chat.calls} 个请求`);
  assert.equal(report.judged, 0);
  assert.deepEqual([report.calls, intake.budget(e.store.workDb, new Date(e.clock.t)).calls], [chat.calls, chat.calls]);

  const dir = join(base, `t${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  const mk = (t: string) => store.remember(pid, null, false, { kind: "note", text: t, confirmed: false, origin: "extract", basis: "agent_inference", evidence: [], source });
  const ids = Array.from({ length: 40 }, (_, i) => mk(`主题条目 ${i}`));
  for (const id of ids) store.commit([{ kind: "relate", project_id: pid, session_id: null, target_id: id, body: { outcome: "unrelated", target: null, reason: "r", model: "m", prompt_version: "p", input: relateInput(store.project().props.get(id)!) } as RelateBody }], () => {});
  const chat2 = failingChat(() => new WorkFailure("network", "连不上"));
  const clock = { t: Date.parse("2026-12-03T00:00:00Z") };
  const embed: Embedder = Object.assign(async (texts: string[]) => texts.map(() => new Float32Array([0, 0, 1])), { model: "fake-embed" });
  const rep = await runThemeBackfill({
    store, now: () => new Date(clock.t), chat: { chat: chat2, model: "fake-llm" }, embedder: embed,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name),
  }, { dryRun: false, home: dir, concurrency: 2 });
  assert.ok(chat2.calls <= 2, `主题回填发了 ${chat2.calls} 个请求`);
  assert.deepEqual([rep.calls, intake.budget(store.workDb, new Date(clock.t)).calls], [chat2.calls, chat2.calls]);
  store.close();
});

// ---------- 单 39 审查重要 2：调用和 token 一个口径 ----------

test("单 39 重要 2：主题回填模型回复后失租：报告调用数、token 和 work_budget 一致", async () => {
  const dir = join(base, `t${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  const mk = (tag: string) => store.remember(pid, null, false, { kind: FIX[tag].kind, text: FIX[tag].text, confirmed: false, origin: "extract", basis: "agent_inference", evidence: [], source });
  const [a1, a2] = ["e6", "0e"].map(mk);
  store.commit([{ kind: "relate", project_id: pid, session_id: null, target_id: a2, body: { outcome: "refines", target: a1, reason: "r", model: "m", prompt_version: "p", input: relateInput(store.project().props.get(a2)!) } as RelateBody }], () => {});
  const clock = { t: Date.parse("2026-12-03T00:00:00Z") };
  const embed: Embedder = Object.assign(async (texts: string[]) => texts.map((t) => Float32Array.from(matterVector(t))), { model: "fake-embed" });
  const chat: Chat = async (msgs) => {
    clock.t += 11 * MIN;
    intake.acquireLease(store.workDb, new Date(clock.t));
    return { message: { role: "assistant", content: JSON.stringify({ results: modelReply(msgs).results }) } as ChatMessage, tokens: 10 };
  };
  const rep = await runThemeBackfill({
    store, now: () => new Date(clock.t), chat: { chat, model: "fake-llm" }, embedder: embed,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name),
  }, { dryRun: false, home: dir, concurrency: 1 });
  const budget = intake.budget(store.workDb, new Date(clock.t));
  assert.deepEqual([rep.calls, rep.tokens, rep.judged], [1, 10, 0]);
  assert.deepEqual([budget.calls, budget.tokens], [1, 10]);
  store.close();
});

test("单 39 重要 2：场景回填模型回复后失租：报告和 work_budget 一致；请求报错也记一次调用", async () => {
  const e = sceneEnv(SCENE_BATCH);
  const chat: Chat = async (msgs) => {
    e.clock.t += 11 * MIN;
    intake.acquireLease(e.store.workDb, new Date(e.clock.t));
    const count = msgs[1].content!.split("## ").length - 1;
    return { message: { role: "assistant", content: JSON.stringify({ results: Array.from({ length: count }, (_, i) => ({ id: `q${i + 1}`, scenes: ["code"] })) }) } as ChatMessage, tokens: 9 };
  };
  const report = await runSceneBackfill(e.deps(chat), { dryRun: false, home: e.dir, concurrency: 1 });
  const budget = intake.budget(e.store.workDb, new Date(e.clock.t));
  assert.deepEqual([report.calls, report.tokens, report.judged], [1, 9, 0]);
  assert.deepEqual([budget.calls, budget.tokens], [1, 9]);
  e.store.close();
});

// ---------- 单 39 审查次要 ----------

test("单 39 次要 1：手工 relate --coexist 和 curate --undo 带 --concurrency 直接报错，不执行", async () => {
  const home = join(base, `h${n++}`);
  const tmp = join(base, `tmp${n++}`);
  mkdirSync(home);
  mkdirSync(tmp);
  const s = new Store(join(home, "store.db"), join(home, "index.db"));
  const pid = s.ensureProject("alpha");
  const a = s.remember(pid, null, false, { kind: "note", text: "甲", confirmed: false, origin: "extract", basis: "agent_inference", evidence: [], source });
  const b = s.remember(pid, null, false, { kind: "note", text: "乙", confirmed: false, origin: "extract", basis: "agent_inference", evidence: [], source });
  s.close();
  const r = await ab(home, tmp, ["relate", a.slice(0, 8), b.slice(0, 8), "--coexist", "--concurrency", "3"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /concurrency/);
  const peek = new Store(join(home, "store.db"), join(home, "index.db"));
  assert.equal(Number((peek.workDb.prepare("SELECT COUNT(*) AS n FROM events WHERE kind='relate'").get() as { n: number }).n), 0, "没写关系事件");
  peek.close();
  const u = await ab(home, tmp, ["curate", "--undo", "curate-20261203000000-1", "--concurrency", "3"]);
  assert.equal(u.code, 1);
  assert.match(u.err, /concurrency/);
});

test("单 39 次要 2：主题回填模型漏答（没有合格结论）的题不计入 answered", async () => {
  const dir = join(base, `t${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  const mk = (tag: string) => store.remember(pid, null, false, { kind: FIX[tag].kind, text: FIX[tag].text, confirmed: false, origin: "extract", basis: "agent_inference", evidence: [], source });
  const [a1, a2] = ["e6", "0e"].map(mk);
  store.commit([{ kind: "relate", project_id: pid, session_id: null, target_id: a2, body: { outcome: "refines", target: a1, reason: "r", model: "m", prompt_version: "p", input: relateInput(store.project().props.get(a2)!) } as RelateBody }], () => {});
  const clock = { t: Date.parse("2026-12-03T00:00:00Z") };
  const embed: Embedder = Object.assign(async (texts: string[]) => texts.map((t) => Float32Array.from(matterVector(t))), { model: "fake-embed" });
  const chat: Chat = async () => ({ message: { role: "assistant", content: JSON.stringify({ results: [] }) } as ChatMessage, tokens: 4 });
  const rep = await runThemeBackfill({
    store, now: () => new Date(clock.t), chat: { chat, model: "fake-llm" }, embedder: embed,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name),
  }, { dryRun: false, home: dir, concurrency: 1 });
  assert.deepEqual([rep.answered, rep.invalidated, rep.errors >= 1], [0, 0, true]);
  store.close();
});

test("单 39 次要 3：wallMs 从入口开始计，含向量同步和规划", async () => {
  const e = renv();
  e.early();
  const slowEmbed: Embedder = Object.assign(async (texts: string[]) => { e.clock.t += 5000; return fakeEmbed(texts); }, { model: "fake-embed" });
  const deps = { ...e.deps(scripted({})), embedder: slowEmbed };
  const report = await runRelateBackfill(deps, { dryRun: false, home: e.dir, project: "alpha", concurrency: 1 });
  assert.ok(report.wallMs >= 5000, `wallMs=${report.wallMs}`);
});

test("curate --skip-run：跳过那次运行审过的候选和它改写新建的条目；报告不存在直接报错", async () => {
  const home = join(base, `h${n++}`);
  const tmp = join(base, `tmp${n++}`);
  mkdirSync(home);
  mkdirSync(tmp);
  const s = new Store(join(home, "store.db"), join(home, "index.db"));
  const pid = s.ensureProject("alpha");
  const reviewed = s.remember(pid, null, false, { kind: "note", text: "甲", confirmed: false, origin: "extract", basis: "agent_inference", evidence: [], source });
  const rewritten = s.remember(pid, null, false, { kind: "note", text: "乙", confirmed: false, origin: "extract", basis: "agent_inference", evidence: [], source });
  s.close();
  // 主审连不上就停在"审稿团连不上"：走到这一步说明还有候选要审
  writeFileSync(join(home, "review.json"), JSON.stringify({ mode: "primary", primary: "m", panel: [{ name: "m", baseUrl: "http://127.0.0.1:9", model: "x", keyService: "ab-test-no-such-key" }] }));
  mkdirSync(join(home, "curate"));
  writeFileSync(join(home, "curate", "curate-r1.json"), JSON.stringify({ run: "curate-r1", results: [{ id: reviewed }], applied: [{ op: "rewrite", id: reviewed, events: [], created: rewritten }] }));
  const all = await ab(home, tmp, ["curate"]);
  assert.equal(all.code, 1);
  assert.match(all.err, /审稿团连不上/, "不跳过时两条都是候选");
  const skip = await ab(home, tmp, ["curate", "--skip-run", "curate-r1"]);
  assert.equal(skip.code, 0, skip.err);
  assert.match(skip.out, /没有要审的（--skip-run 跳过已审 2 条）/);
  const missing = await ab(home, tmp, ["curate", "--skip-run", "curate-nope"]);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /找不到审稿报告 curate-nope/);
});
