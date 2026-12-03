/**
 * 修 A2 向内审查重要 1、向外审查重要 1/2/4 与次要（任务卡 15）。
 * 断言用户能看到的行为：inbox / brief / recall / links / lifecycle 清单 / 撤销结果。运行：node --test src/fix-a2-review.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store, type Embedder } from "./store.ts";
import { relateInput, type Proposition, type RememberBody } from "./l2.ts";
import { applyVerdict, applyVerdicts, type MergePolicy } from "./relate.ts";
import { isConfirmedCorrection, modelDuplicatesOfConfirmed, recallable } from "./visibility.ts";
import { briefInboxBlock, collectInbox } from "./inbox.ts";
import { linkIndex } from "./links.ts";
import { recall } from "./recall.ts";
import { runLifecyclePass } from "./lifecycle.ts";
import { workerQuoteAudit } from "./audit.ts";
import { undoTopicRun } from "./topic.ts";
import { short } from "./present.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "ab-fixa2-")));
const repos = join(dir, "pm/repos");
const alpha = join(dir, "alpha");
for (const d of [repos, alpha]) mkdirSync(d, { recursive: true });
writeFileSync(join(repos, "alpha.md"), `- 路径：\`${alpha}\`\n`);
process.env.AB_REGISTRY = repos;

const SRC: RememberBody["source"] = { host: "pi", session_id: "sess-1", transcript: null, anchor: "#1", summary: "fix-a2" };
const absorb: MergePolicy = { mode: "absorb-new", corroborate: () => null };

function relateEvent(s: Store, pid: string, from: string, outcome: string, target: string, model = "m") {
  const p = s.project().props.get(from)!;
  s.commit([{ kind: "relate", project_id: pid, session_id: null, target_id: from, body: { outcome: outcome as any, target, reason: "r", model, prompt_version: "v", ...(model === "user" ? {} : { input: relateInput(p) }) } }], () => {});
}

// ---------- 1. 已确认端的重复不能先被改记成补充 ----------

const withBody = (id: string, body: string, extra: Record<string, unknown> = {}) =>
  ({ id, text: id, kind: "decision", project_id: "P", confirmed: false, confirmed_by: null, basis: "user_quote", body,
     source: { host: "codex", session_id: `s-${id}` }, evidence: [], ...extra }) as unknown as Proposition;

for (const c of [
  { name: "目标已确认", p: {}, t: { confirmed: true, confirmed_by: "user" } },
  { name: "主语已确认", p: { confirmed: true, confirmed_by: "user" }, t: {} },
]) {
  test(`重复：${c.name}且正文不同 → 仍记 duplicate（疑似重复），不改记补充、不并入`, () => {
    const p = withBody("new", "主语的详情", c.p), t = withBody("old", "目标的另一份详情", c.t);
    const one = applyVerdict(p, t, { outcome: "duplicate", target: t, reason: "r" }, "m", absorb);
    assert.equal(one.outcome, "duplicate");
    assert.equal(one.merge, null);
    assert.deepEqual(one.appends.map((a) => [a.kind, (a.body as any).outcome]), [["relate", "duplicate"]]);
    const multi = applyVerdicts(p, [{ outcome: "duplicate", target: t, reason: "r" }], "m", absorb);
    assert.deepEqual(multi.appends.map((a) => [a.kind, (a.body as any).outcome]), [["relate", "duplicate"]], "多目标路径同样");
    assert.equal(multi.applied[0].outcome, "duplicate");
  });
}

test("重复：两端都未确认且正文不同仍改记补充（原有行为不变）", () => {
  const p = withBody("new", "主语的详情"), t = withBody("old", "目标的另一份详情");
  assert.equal(applyVerdict(p, t, { outcome: "duplicate", target: t, reason: "r" }, "m", absorb).outcome, "refines");
});

// ---------- 2. 模型建议的替代不能被说成已生效 ----------

/** O 已确认；N 未确认，模型判 N 替代 O；之后用户确认了 N（确认 N 改不了已确认的 O）。 */
function modelSupersede() {
  const s = new Store(":memory:", ":memory:");
  const pid = s.ensureProject("alpha");
  const O = s.remember(pid, "s", false, { kind: "rule", text: "lockfile 放根目录 HOT", confirmed: true, source: SRC });
  const N = s.remember(pid, "s", false, { kind: "rule", text: "lockfile 放 packages/app HOT", confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source: SRC });
  relateEvent(s, pid, N, "supersedes", O);
  return { s, pid, O, N };
}

test("替代：模型建议的替代，确认了建议方也不算已生效的纠正（不占召回保底位）", () => {
  const { s, N } = modelSupersede();
  s.lifecycle("confirm", N, null, { by: "user" });
  const p = s.project().props.get(N)!;
  assert.equal(p.supersedes_by_relate, true);
  assert.equal(isConfirmedCorrection(p), false);
});

test("替代：召回不把模型建议的替代写成『纠正，替代』", async () => {
  const { s, N, O } = modelSupersede();
  s.lifecycle("confirm", N, null, { by: "user" });
  const e: Embedder = Object.assign(async (texts: string[]) => texts.map(() => Float32Array.from([1, 0])), { model: "fake" });
  await s.syncVectors(e, "fake");
  const out = await recall(s, "lockfile HOT", alpha, () => e);
  assert.match(out, new RegExp(`\\[${short(O)}\\]`), "旧条仍在");
  assert.doesNotMatch(out, /纠正，替代/);
});

test("替代：brief 高信号纠正行用条目自己的处理动作，不写死 ab confirm 建议方", () => {
  const { s, N, O } = modelSupersede();
  const block = briefInboxBlock(s, "alpha", false, new Date())!;
  assert.ok(block, "有高信号项");
  assert.doesNotMatch(block, new RegExp(`ab confirm ${short(N)}`));
  assert.match(block, new RegExp(`ab archive ${short(O)}`));
});

test("替代：关联列表不把未生效的建议标成『纠正了』/『被纠正』", () => {
  const { s, N, O } = modelSupersede();
  const { props, relations } = s.project();
  const links = linkIndex(props, relations);
  const types = (id: string) => (links.get(id) ?? []).map((l) => l.type);
  assert.ok(!types(N).includes("supersedes"));
  assert.ok(types(N).includes("supersedes_pending"), "ab get 里标『提议替代（未生效）』");
  assert.ok(!types(O).includes("corrected_by"));
});

test("替代：用户自己的纠正（ab correct）照旧标『纠正了』", () => {
  const s = new Store(":memory:", ":memory:");
  const pid = s.ensureProject("alpha");
  const O = s.remember(pid, "s", false, { kind: "rule", text: "旧说法", confirmed: true, source: SRC });
  const N = s.remember(pid, "s", false, { kind: "rule", text: "新说法", confirmed: true, supersedes: O, source: SRC });
  const { props, relations } = s.project();
  assert.ok((linkIndex(props, relations).get(N) ?? []).some((l) => l.type === "supersedes"));
  assert.equal(isConfirmedCorrection(props.get(N)!), true);
});

// ---------- 3. 与已确认条目的模型重复算有争议 ----------

function corroboratedDraft(s: Store, pid: string, text: string, sid: string): string {
  const id = s.remember(pid, "s1", false, { kind: "pitfall", text, confirmed: false, origin: "extract", basis: "observed_failure", evidence: [{ anchor: "#1", role: "tool", quote_sha256: `q-${sid}-1` }], source: { ...SRC, session_id: `${sid}-a` } });
  s.commit([{ kind: "evidence", project_id: pid, session_id: `${sid}-b`, target_id: id, body: { source: { ...SRC, session_id: `${sid}-b` }, basis: "observed_failure", evidence: [{ anchor: "#2", role: "tool", quote_sha256: `q-${sid}-2` }], window_id: `w-${sid}` } }], () => {});
  return id;
}

function dupOfConfirmed(model: string) {
  const s = new Store(":memory:", ":memory:");
  const pid = s.ensureProject("alpha");
  const O = s.remember(pid, "s", false, { kind: "pitfall", text: "测试库缺 mediadb HOT", confirmed: true, source: SRC });
  const X = corroboratedDraft(s, pid, "测试库没有 mediadb HOT 副本", "x");
  const Y = corroboratedDraft(s, pid, "完全无关的另一个坑 HOT", "y");
  relateEvent(s, pid, X, "duplicate", O, model);
  return { s, pid, O, X, Y };
}

test("争议：与已确认条目的模型重复不自动转正、不注入；没有关系的同条件草稿照常转正", async () => {
  const { s, X, Y } = dupOfConfirmed("m");
  const rep = runLifecyclePass(s, { dryRun: true });
  assert.deepEqual(rep.promotedCorroboration.map((x) => x.id), [Y]);
  assert.equal(rep.promotedCorroboration.some((x) => x.id === X), false);
  assert.equal(recallable(s.project().props.get(X)!, false, modelDuplicatesOfConfirmed(s.project())), false);
  assert.equal(recallable(s.project().props.get(Y)!, false, modelDuplicatesOfConfirmed(s.project())), true);
});

test("争议：用户裁决过这一对（共存）后不再算争议", () => {
  const { s, pid, O, X } = dupOfConfirmed("m");
  relateEvent(s, pid, X, "unrelated", O, "user");
  assert.deepEqual(runLifecyclePass(s, { dryRun: true }).promotedCorroboration.map((x) => x.id).includes(X), true);
  assert.equal(recallable(s.project().props.get(X)!, false, modelDuplicatesOfConfirmed(s.project())), true);
});

test("争议：worker 原话审计不再豁免『和已确认条目的未并入模型重复』，已确认补充和用户裁决的重复仍豁免", () => {
  const s = new Store(":memory:", ":memory:");
  const pid = s.ensureProject("alpha");
  const draft = (text: string, sid: string) => s.remember(pid, "s", false, { kind: "rule", text, confirmed: false, origin: "extract", basis: "user_directive", evidence: [{ anchor: "#1", role: "user", quote_sha256: `q-${sid}` }], source: { ...SRC, session_id: sid } });
  const O = s.remember(pid, "s", false, { kind: "rule", text: "用户确认的规则", confirmed: true, source: SRC });
  const dup = draft("模型判重复的草稿", "w1"), ref = draft("模型判补充的草稿", "w2"), userDup = draft("用户裁决重复的草稿", "w3");
  relateEvent(s, pid, dup, "duplicate", O);
  relateEvent(s, pid, ref, "refines", O);
  const { props, relations } = s.project();
  const rels = [...relations, { ids: [userDup, O].sort() as [string, string], from: userDup, to: O, outcome: "duplicate" as const, source: "user" as const, event_id: "e", session_id: null, ts: "t" }];
  const plan = workerQuoteAudit(props.values(), rels as any, () => "t", () => true);
  assert.deepEqual(plan.demote.map((p) => p.id).sort(), [dup].sort());
});

// ---------- 4. 撤销话题沉淀保留用户关联过的条目 ----------

test("撤销话题沉淀：用户用 ab relate 关联过的条目不归档，请手动看", () => {
  const s = new Store(":memory:", ":memory:");
  const pid = s.ensureProject("alpha");
  const topic = { run: "topic-r1", window_id: "w", trigger: "idle" as const, from: null, to: "x", part: null, class: "A" as const };
  const mk = (text: string) => s.remember(pid, null, false, { kind: "decision", text, confirmed: false, origin: "extract", basis: "agent_inference", evidence: [], topic, source: SRC });
  const touched = mk("话题条目甲"), plain = mk("话题条目乙");
  const other = s.remember(pid, "s", false, { kind: "rule", text: "别的规则", confirmed: true, source: SRC });
  relateEvent(s, pid, touched, "unrelated", other, "user");
  const r = undoTopicRun(s, "topic-r1");
  assert.deepEqual(r.archived, [plain]);
  assert.equal(r.kept.length, 1);
  assert.equal(r.kept[0].id, touched);
  assert.match(r.kept[0].why, /用户/);
  assert.equal(s.project().props.get(touched)!.state, "active");
});

// ---------- 5. 收件箱疑似重复的处理文案可直接跑 ----------

test("收件箱疑似重复：处理文案带双方短 id，没有 <id> 占位", () => {
  const s = new Store(":memory:", ":memory:");
  const pid = s.ensureProject("alpha");
  const A = s.remember(pid, "s", false, { kind: "rule", text: "重复甲", confirmed: true, source: SRC });
  const B = s.remember(pid, "s", false, { kind: "rule", text: "重复乙", confirmed: false, source: SRC });
  relateEvent(s, pid, B, "duplicate", A);
  const item = collectInbox(s, { all: true, limit: 20 }).items.find((i) => i.kind === "duplicate")!;
  assert.ok(item);
  assert.doesNotMatch(item.action, /<id>/);
  assert.match(item.action, new RegExp(`ab archive ${short(A)}`));
  assert.match(item.action, new RegExp(`ab archive ${short(B)}`));
});
