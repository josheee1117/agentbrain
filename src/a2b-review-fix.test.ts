/**
 * 修 A2b/修复 15 复审重要 1–5（任务卡 17）。假模型、假 embedding 都是确定性的。运行：node --test src/a2b-review-fix.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store, type Embedder } from "./store.ts";
import type { Chat, ChatMessage } from "./llm.ts";
import type { RememberBody } from "./l2.ts";
import { collectInbox } from "./inbox.ts";
import { linkIndex } from "./links.ts";
import { modelDuplicatesOfConfirmed, recallable } from "./visibility.ts";
import { runRelateBackfill } from "./relate-backfill.ts";
import { corroborationConfirm, ensureRelateWatermark, runWork, type WorkDeps } from "./work.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-a2bfix-")));
process.env.HOME = base;
process.env.AB_REGISTRY = join(base, "repos");
mkdirSync(process.env.AB_REGISTRY);
let n = 0;

const fakeEmbed: Embedder = Object.assign(async (texts: string[]) => texts.map((t) => {
  const v = new Float32Array(97);
  for (const ch of t) v[ch.codePointAt(0)! % 97] += 1;
  return v;
}), { model: "fake-embed" });
const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "复审修复" };
const TEXT = "hook 命令写 node 绝对路径，不依赖 PATH，路径要写全";

function env() {
  const dir = join(base, `e${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  const other = store.ensureProject("beta");
  const put = (label: string, o: { confirmed?: boolean; project?: string | null; kind?: "rule" | "note" } = {}): string =>
    store.remember(o.project === undefined ? pid : o.project, null, false, o.confirmed
      ? { kind: o.kind ?? "rule", text: `${TEXT} ${label}`, confirmed: true, source }
      : { kind: o.kind ?? "rule", text: `${TEXT} ${label}`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
  const relate = (from: string, to: string, outcome: string, extra: Record<string, unknown> = {}) =>
    store.commit([{ kind: "relate", project_id: pid, session_id: null, target_id: from, body: { outcome, target: to, reason: "假模型", model: "fixture", ...extra } }], () => {});
  const deps = (chat: Chat): WorkDeps => ({
    store, now: () => new Date(), chat: { chat, model: "fake-llm" }, embedder: fakeEmbed,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name),
  });
  return { store, pid, other, dir, put, relate, deps };
}

/** 假模型：每题回同一组结论；target 写 m1 / m2… 或 null。 */
function chatOf(relations: { relation: string; target?: string | null }[]): Chat {
  return (async (msgs: ChatMessage[]) => {
    const qs = msgs[1].content!.split("## ").slice(1);
    const results = qs.map((_, i) => ({ id: `q${i + 1}`, relations: relations.map((r) => ({ reason: "假模型", target: null, ...r })) }));
    return { message: { role: "assistant", content: JSON.stringify({ results }) } as ChatMessage, tokens: 1 };
  }) as Chat;
}

// ---------- 重要 1：同题多个替代目标 ----------

test("重要 1：同题建议替代甲、乙时，两个目标都有待确认纠正，收件箱和关联各显示两条", () => {
  const e = env();
  const x = e.put("甲", { confirmed: true });
  const y = e.put("乙", { confirmed: true });
  const nn = e.put("新");
  e.relate(nn, x, "supersedes", { input: "i" });
  e.relate(nn, y, "supersedes", { input: "i" });
  const P = e.store.project();
  assert.deepEqual(P.props.get(x)!.pending_corrections, [nn]);
  assert.deepEqual(P.props.get(y)!.pending_corrections, [nn]);
  assert.equal(P.props.get(x)!.state, "active");
  assert.equal(P.props.get(y)!.state, "active");
  const rows = collectInbox(e.store, { all: true, limit: 50 }).items.filter((it) => it.kind === "correction");
  assert.deepEqual(rows.map((r) => [r.id, r.targetId]).sort(), [[nn, x], [nn, y]].sort());
  const pending = (linkIndex(P.props, P.relations).get(nn) ?? []).filter((l) => l.type === "supersedes_pending").map((l) => l.id).sort();
  assert.deepEqual(pending, [x, y].sort());
  e.store.close();
});

test("重要 1：用户 ab correct 的单目标替代语义不变", () => {
  const e = env();
  const old = e.put("旧", { confirmed: true });
  const fixed = e.store.remember(e.pid, null, false, { kind: "rule", text: `${TEXT} 改`, confirmed: true, source, supersedes: old });
  const P = e.store.project();
  assert.equal(P.props.get(old)!.state, "superseded");
  assert.equal(P.props.get(old)!.superseded_by, fixed);
  e.store.close();
});

// ---------- 重要 2：整题 unrelated 清掉旧关系 ----------

async function rejudge(second: { relation: string }[], userDecided = false) {
  const e = env();
  const x = e.put("甲", { confirmed: true });
  const nn = e.put("新");
  e.relate(nn, x, "duplicate", { input: "旧输入" }); // 上一轮模型判的疑似重复，指纹和现在不同，会被当成"内容变了"重判
  if (userDecided) e.store.commit([{ kind: "relate", project_id: e.pid, session_id: null, target_id: nn, body: { outcome: "unrelated", target: x, reason: "用户", model: "user" } }], () => {});
  ensureRelateWatermark(e.store);
  const r = await runWork(e.deps(chatOf(second)), { sweep: false, dryRun: false });
  return { e, x, nn, r };
}

test("重要 2：重判整题回 unrelated，旧的模型 duplicate 对被清成 unrelated，新条目恢复可召回", async () => {
  const { e, x, nn } = await rejudge([{ relation: "unrelated" }]);
  const P = e.store.project();
  assert.deepEqual(P.relations.map((r) => r.outcome), ["unrelated"]);
  assert.equal(modelDuplicatesOfConfirmed(P).has(nn), false);
  assert.equal(recallable(P.props.get(nn)!, false, modelDuplicatesOfConfirmed(P)), true);
  assert.ok(P.props.get(x));
  e.store.close();
});

test("重要 2：整题 unsure 不清旧关系；用户裁决过的对不动", async () => {
  const a = await rejudge([{ relation: "unsure" }]);
  assert.deepEqual(a.e.store.project().relations.map((r) => r.outcome), ["duplicate"]);
  a.e.store.close();
  const b = await rejudge([{ relation: "unrelated" }], true);
  assert.deepEqual(b.e.store.project().relations.map((r) => [r.outcome, r.source]), [["unrelated", "user"]]);
  b.e.store.close();
});

// ---------- 重要 3：只看未确认主语 ----------

test("重要 3：已确认项目条目判未确认全局条目为 duplicate，全局草稿不被压；反向（未确认主语对已确认目标）仍压", () => {
  const e = env();
  const confirmed = e.put("项目已确认", { confirmed: true });
  const globalDraft = e.put("全局草稿", { project: null });
  e.relate(confirmed, globalDraft, "duplicate", { input: "i" });
  let P = e.store.project();
  assert.equal(modelDuplicatesOfConfirmed(P).size, 0);
  assert.equal(recallable(P.props.get(globalDraft)!, false, modelDuplicatesOfConfirmed(P)), true);
  e.relate(globalDraft, confirmed, "duplicate", { input: "i" });
  P = e.store.project();
  assert.deepEqual([...modelDuplicatesOfConfirmed(P)], [globalDraft]);
  e.store.close();
});

// ---------- 重要 4：自动转正两个旁路 ----------

test("重要 4：疑似重复的未确认条目，即时跨会话印证不转正；没有争议时照常转正", () => {
  const e = env();
  const x = e.put("甲", { confirmed: true });
  const nn = e.store.remember(e.pid, null, false, { kind: "decision", text: `${TEXT} 新`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [{ anchor: "a", role: "user", quote_sha256: "h1" }], source: { ...source, session_id: "s1" } });
  const extra = { source: { ...source, session_id: "s2" }, basis: "user_directive" as const, evidence: [{ anchor: "b", role: "user" as const, quote_sha256: "h2" }] };
  assert.ok(corroborationConfirm(e.store.project().props.get(nn)!, extra), "没争议时两个独立会话转正");
  e.relate(nn, x, "duplicate", { input: "i" });
  assert.equal(corroborationConfirm(e.store.project().props.get(nn)!, extra), null);
  e.store.close();
});

test("重要 4：疑似重复的未确认条目，代码核验记下核验事实但不转正；没有争议时照常转正", () => {
  const e = env();
  const x = e.put("甲", { confirmed: true, kind: "note" });
  const dup = e.put("乙", { kind: "note" });
  const clean = e.put("丙-无争议", { kind: "note" });
  e.relate(dup, x, "duplicate", { input: "i" });
  const verified = (id: string) => e.store.commit([{ kind: "verify", project_id: e.pid, session_id: null, target_id: id, body: { outcome: "verified", head: "h", refs: [], model: "fixture" } }], () => {});
  verified(dup);
  verified(clean);
  const P = e.store.project();
  assert.deepEqual([P.props.get(dup)!.confirmed, P.props.get(dup)!.confirmed_by], [false, null]);
  assert.deepEqual(P.props.get(dup)!.code_evidence, { head: "h", refs: [] }, "核验事实照常记录");
  assert.deepEqual([P.props.get(clean)!.confirmed, P.props.get(clean)!.confirmed_by], [true, "code"]);
  e.store.close();
});

test("重要 4：目标是代码核验转正的条目时，作主语的未确认重复条目同样有争议", () => {
  const e = env();
  const x = e.put("甲", { kind: "note" });
  const dup = e.put("乙", { kind: "note" });
  e.store.commit([{ kind: "verify", project_id: e.pid, session_id: null, target_id: x, body: { outcome: "verified", head: "h", refs: [], model: "fixture" } }], () => {});
  e.relate(dup, x, "duplicate", { input: "i" });
  const P = e.store.project();
  assert.equal(P.props.get(x)!.confirmed_by, "code");
  assert.equal(P.props.get(dup)!.disputed_by_duplicate, true);
  e.store.close();
});

// ---------- 重要 5：指纹纳入争议布尔 ----------

test("重要 5：条目因模型重复变得不可召回时 fp 变；用户裁决解除后 fp 回来", () => {
  const e = env();
  const x = e.put("甲", { confirmed: true });
  const nn = e.put("新");
  const before = e.store.project().props.get(nn)!.fp;
  e.relate(nn, x, "duplicate", { input: "i" });
  const during = e.store.project().props.get(nn)!.fp;
  assert.notEqual(during, before);
  e.store.commit([{ kind: "relate", project_id: e.pid, session_id: null, target_id: nn, body: { outcome: "unrelated", target: x, reason: "用户", model: "user" } }], () => {});
  assert.equal(e.store.project().props.get(nn)!.fp, before);
  e.store.close();
});

test("重要 2：回填路径同样清旧关系（整题 unrelated 逐对写 unrelated，带同一运行 id，撤销后旧关系回来）", async () => {
  const e = env();
  const x = e.put("甲", { confirmed: true });
  const nn = e.put("新");
  e.store.commit([{ kind: "relate", project_id: e.pid, session_id: null, target_id: nn, body: { outcome: "duplicate", target: x, reason: "旧", model: "fixture" } }], () => {}); // 旧结论没记 input，回填会重判
  const r = await runRelateBackfill(e.deps(chatOf([{ relation: "unrelated" }])), { dryRun: false, home: e.dir });
  assert.deepEqual(e.store.project().relations.map((rel) => rel.outcome), ["unrelated"]);
  const { revertRun } = await import("./runs.ts");
  revertRun(e.store, r.run!, "测试");
  assert.deepEqual(e.store.project().relations.map((rel) => rel.outcome), ["duplicate"]);
  e.store.close();
});
