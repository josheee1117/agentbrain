/**
 * 关系 duplicate / supersedes 单对复核（设计 §9.4.5 2026-12-02）：
 * 批量判定里给出高代价结论（duplicate 会让记忆不可召回或被归档，supersedes 会让旧记忆失效）时，
 * 写关系之前对这一对单独再问一次，用复核结论替换批量结论。
 * 假模型、假 embedding 都是确定性的，不调真实模型、不真的 sleep。运行：node --test src/relate-recheck.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store, type Embedder } from "./store.ts";
import type { Chat, ChatMessage } from "./llm.ts";
import type { RememberBody } from "./l2.ts";
import * as intake from "./intake.ts";
import { runRelateBackfill, formatBackfill } from "./relate-backfill.ts";
import { isThemePrompt, isolatedThemeReply } from "./theme-fixtures.ts";
import * as work from "./work.ts";
import { ensureRelateWatermark, runWork, type WorkDeps } from "./work.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-recheck-")));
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

const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "关系复核验收" };
const BASE_TEXT = "hook 命令写 node 绝对路径，不依赖 PATH，路径要写全";

interface Reply { relation: string; target?: string | null; reason: string }
type Recheck = Reply | "throw" | "garbage";

/** 假模型：批量题一律按 batch 回答；复核提示词（系统提示含"复核"）按 recheck 回答，throw 是调用报错，garbage 是回复读不出。 */
function fakeChat(batch: Reply, recheck: Recheck, side?: () => void, onlyQuestion?: number): Chat & { batchCalls: ChatMessage[][]; recheckCalls: ChatMessage[][] } {
  const batchCalls: ChatMessage[][] = [];
  const recheckCalls: ChatMessage[][] = [];
  const f = (async (msgs: ChatMessage[]) => {
    if (isThemePrompt(msgs)) return { message: { role: "assistant", content: JSON.stringify(isolatedThemeReply(msgs)) } as ChatMessage, tokens: 0 };
    const isRecheck = msgs[0].content!.includes("复核");
    (isRecheck ? recheckCalls : batchCalls).push(structuredClone(msgs));
    if (isRecheck) {
      side?.();
      if (recheck === "throw") throw new Error("fake recheck down");
      if (recheck === "garbage") return { message: { role: "assistant", content: "不是 JSON" } as ChatMessage, tokens: 7 };
    }
    const reply = isRecheck ? (recheck as Reply) : batch;
    const count = msgs[1].content!.split("## ").length - 1;
    // onlyQuestion：批量里只有这一题（从 0 数）按 reply 答，其余题答 unrelated
    const results = Array.from({ length: count }, (_, i) => onlyQuestion !== undefined && !isRecheck && i !== onlyQuestion
      ? { id: `q${i + 1}`, relations: [{ relation: "unrelated", target: null, reason: "无关" }] }
      : { id: `q${i + 1}`, relations: [{ relation: reply.relation, target: reply.target === undefined ? "m1" : reply.target, reason: reply.reason }] });
    return { message: { role: "assistant", content: JSON.stringify({ results }) } as ChatMessage, tokens: isRecheck ? 7 : 10 };
  }) as Chat & { batchCalls: ChatMessage[][]; recheckCalls: ChatMessage[][] };
  f.batchCalls = batchCalls;
  f.recheckCalls = recheckCalls;
  return f;
}

function env() {
  const dir = join(base, `e${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  ensureRelateWatermark(store);
  const clock = { t: Date.parse("2026-12-02T00:00:00Z") };
  const put = (label: string, extra: Partial<RememberBody> = {}): string =>
    store.remember(pid, null, false, { kind: "rule", text: `${BASE_TEXT} ${label}`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source, ...extra });
  const deps = (chat: Chat): WorkDeps => ({
    store, now: () => new Date(clock.t), chat: { chat, model: "fake-llm" }, embedder: fakeEmbed,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name),
  });
  const run = (chat: Chat) => runWork(deps(chat), { sweep: false, dryRun: false });
  const relates = () => (store.workDb.prepare("SELECT body FROM events WHERE kind='relate' ORDER BY seq").all() as { body: string }[]).map((r) => JSON.parse(r.body));
  const count = (kind: string) => Number((store.workDb.prepare("SELECT COUNT(*) AS n FROM events WHERE kind=?").get(kind) as { n: number }).n);
  return { store, pid, dir, clock, put, deps, run, relates, count, props: () => store.project().props };
}

/** 只有 note 等非规则类条目能带详情正文。 */
const NOTE: Partial<RememberBody> = { kind: "note", trigger: "当写 hook 命令时" };
const DUP: Reply = { relation: "duplicate", reason: "批量理由：同一件事" };
const SUP: Reply = { relation: "supersedes", reason: "批量理由：N 改口了" };

test("批量给 duplicate、复核给 refines：写 refines，不归档，理由用复核的；复核只看 N 和这一个目标", async () => {
  const e = env();
  e.put("甲", { ...NOTE, body: "目标详情正文" });
  e.put("丙", { ...NOTE, body: "另一条近邻的正文" });
  const subject = e.put("乙", { ...NOTE, body: "主语详情正文" });
  const chat = fakeChat(DUP, { relation: "refines", reason: "复核理由：只是细化" }, undefined, 1); // 两道题：丙（只近邻甲）答无关，乙答 duplicate
  const r = await e.run(chat);

  assert.equal(e.props().get(subject)!.state, "active", "复核改判后主语不归档");
  assert.equal(e.props().get(subject)!.merged_into, null);
  assert.equal(e.count("archive"), 0);
  const rel = e.relates().filter((b) => b.outcome !== "unrelated").at(-1);
  assert.equal(rel.outcome, "refines");
  assert.equal(rel.reason, "复核理由：只是细化");
  assert.equal(rel.confirmed_by_recheck, false);
  assert.equal(r.relate.duplicate, 0);
  assert.equal(r.relate.refines, 1);

  assert.equal(chat.batchCalls.length, 1);
  assert.equal(chat.recheckCalls.length, 1, "只对 duplicate 这一对复核一次");
  const asked = chat.recheckCalls[0][1].content!;
  assert.equal((asked.match(/^N: /gm) ?? []).length, 1);
  assert.equal((asked.match(/^m\d+: /gm) ?? []).length, 1, "只带这一个目标");
  assert.ok(asked.includes("主语详情正文"), "带主语详情正文");
  assert.ok(asked.includes("目标详情正文") || asked.includes("另一条近邻的正文"), "带目标详情正文");
  assert.ok(!(asked.includes("目标详情正文") && asked.includes("另一条近邻的正文")), "不带别的候选");
  assert.deepEqual({ asked: r.recheck.asked, kept: r.recheck.kept, changed: r.recheck.changed }, { asked: 1, kept: 0, changed: 1 });
});

test("批量给 supersedes、复核仍 supersedes：照原逻辑，理由用复核的，confirmed_by_recheck 为 true", async () => {
  const e = env();
  const old = e.put("甲");
  const draft = e.put("乙");
  const chat = fakeChat(SUP, { relation: "supersedes", reason: "复核理由：N 明确改口" });
  const r = await e.run(chat);

  assert.equal(e.props().get(old)!.superseded_draft, draft, "未确认的旧条被草稿取代，和不复核时一样");
  const rel = e.relates().at(-1);
  assert.equal(rel.outcome, "supersedes");
  assert.equal(rel.reason, "复核理由：N 明确改口");
  assert.equal(rel.confirmed_by_recheck, true);
  assert.equal(chat.recheckCalls.length, 1);
  assert.deepEqual({ asked: r.recheck.asked, kept: r.recheck.kept, changed: r.recheck.changed }, { asked: 1, kept: 1, changed: 0 });
});

test("批量给 duplicate、复核仍 duplicate：照旧并入", async () => {
  const e = env();
  const target = e.put("甲");
  const subject = e.put("乙");
  const r = await e.run(fakeChat(DUP, { relation: "duplicate", reason: "复核理由：确是同一件事" }));
  assert.deepEqual([e.props().get(subject)!.state, e.props().get(subject)!.merged_into], ["archived", target]);
  assert.equal(e.relates().at(-1).confirmed_by_recheck, true);
  assert.equal(r.recheck.kept, 1);
});

test("复核调用报错：写 unsure（不并入、不归档），带着被复核的目标，不重试", async () => {
  const e = env();
  const target = e.put("甲");
  const subject = e.put("乙");
  const chat = fakeChat(DUP, "throw");
  const r = await e.run(chat);

  assert.equal(e.props().get(subject)!.state, "active");
  assert.equal(e.count("archive"), 0);
  const rel = e.relates().at(-1);
  assert.equal(rel.outcome, "unsure");
  assert.equal(rel.target, target, "多目标题里它要和同题别的结论一起写下，所以带着被复核的目标");
  assert.equal(rel.confirmed_by_recheck, false);
  assert.equal(chat.recheckCalls.length, 1, "失败不重试");
  assert.deepEqual({ asked: r.recheck.asked, kept: r.recheck.kept, changed: r.recheck.changed, failed: r.recheck.failed }, { asked: 1, kept: 0, changed: 1, failed: 1 });
  assert.ok(r.problems.some((p) => p.includes("复核") && p.includes("fake recheck down")), r.problems.join("|"));
});

test("复核回复读不出：同样写 unsure", async () => {
  const e = env();
  e.put("甲");
  const subject = e.put("乙");
  await e.run(fakeChat(DUP, "garbage"));
  assert.equal(e.props().get(subject)!.state, "active");
  assert.equal(e.relates().at(-1).outcome, "unsure");
});

for (const relation of ["refines", "conflicts", "unrelated", "unsure"]) {
  test(`批量给 ${relation}：不复核（只有一次批量调用）`, async () => {
    const e = env();
    e.put("甲");
    e.put("乙");
    const target = relation === "unrelated" || relation === "unsure" ? null : "m1";
    const chat = fakeChat({ relation, target, reason: "批量理由" }, { relation: "unrelated", target: null, reason: "不该被问到" });
    const r = await e.run(chat);
    assert.equal(chat.batchCalls.length, 1);
    assert.equal(chat.recheckCalls.length, 0);
    assert.equal(r.recheck.asked, 0);
    assert.equal(e.relates().at(-1).confirmed_by_recheck, undefined, "没复核的不带这个字段");
  });
}

test("复核期间租约被接管：旧进程不写任何关系事件", async () => {
  const e = env();
  e.put("甲");
  const subject = e.put("乙");
  let other: string | null = null;
  const chat = fakeChat(DUP, { relation: "duplicate", reason: "复核理由" }, () => {
    e.clock.t += 11 * MIN; // 这次复核比租约时长（10 分钟）还久
    other = intake.acquireLease(e.store.workDb, new Date(e.clock.t));
  });
  const r = await e.run(chat);

  assert.ok(other, "另一持有者接管了租约");
  assert.equal(chat.recheckCalls.length, 1);
  assert.equal(e.count("relate"), 0, "旧进程没写 relate");
  assert.equal(e.count("archive"), 0);
  assert.equal(e.props().get(subject)!.state, "active");
  assert.ok(r.problems.some((p) => p.includes("接管")), r.problems.join("|"));
});

test("ab relate --backfill：duplicate 经复核改判 refines，写 refines 并带运行 id；运行报告和输出带复核次数", async () => {
  const e = env();
  e.put("甲");
  const subject = e.put("乙");
  const chat = fakeChat(DUP, { relation: "refines", reason: "复核理由：只是细化" });
  const report = await runRelateBackfill(e.deps(chat), { dryRun: false, home: e.dir, project: "alpha" });

  assert.equal(report.outcomes.duplicate, 0);
  assert.equal(report.outcomes.refines, 1);
  const rel = e.relates().at(-1);
  assert.deepEqual([rel.outcome, rel.reason, rel.confirmed_by_recheck, rel.run], ["refines", "复核理由：只是细化", false, report.run]);
  assert.equal(chat.recheckCalls.length, 1);
  assert.equal(e.props().get(subject)!.state, "active");

  assert.deepEqual({ asked: report.recheck.asked, kept: report.recheck.kept, changed: report.recheck.changed }, { asked: 1, kept: 0, changed: 1 });
  assert.equal(report.recheck.tokens, 7);
  assert.equal(report.tokens, 17, "额度含复核的 token");
  const saved = JSON.parse(readFileSync(report.file!, "utf8"));
  assert.equal(saved.recheck.asked, 1);
  assert.equal(saved.verdicts[0].reason, "复核理由：只是细化");
  assert.ok(formatBackfill(report, false).includes("复核 1 次、维持 0 次、改判 1 次"));
});

test("复核计数的文案：复核 N 次、维持 M 次、改判 K 次", () => {
  assert.equal(work.formatRecheck({ asked: 3, kept: 2, changed: 1, failed: 0, tokens: 21 }), "复核 3 次、维持 2 次、改判 1 次");
});
