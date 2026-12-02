/**
 * 知识层 A2（设计 §9.4.5 2026-12-01 修订）：第 2 层关系判定扩到全部来源和确认状态，
 * 模型判定永远不归档、不替代已确认条目，也不覆盖用户用 ab relate 裁决的关系对。
 * 假模型、假 embedding 都是确定性的。运行：node --test src/relate-coverage.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store, type Embedder } from "./store.ts";
import type { Chat, ChatMessage } from "./llm.ts";
import { fold, relateInput, type EventRow, type RelateBody, type RememberBody } from "./l2.ts";
import { collectInbox } from "./inbox.ts";
import { isThemePrompt, isolatedThemeReply } from "./theme-fixtures.ts";
import { ensureRelateWatermark, runWork, type WorkDeps } from "./work.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-relcov-")));
process.env.HOME = base;
process.env.AB_REGISTRY = join(base, "repos");
mkdirSync(process.env.AB_REGISTRY);
let n = 0;

const fakeEmbed: Embedder = Object.assign(async (texts: string[]) => texts.map((t) => {
  const v = new Float32Array(97);
  for (const ch of t) v[ch.codePointAt(0)! % 97] += 1;
  return v;
}), { model: "fake-embed" });

const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "A2 验收" };
const BASE_TEXT = "hook 命令写 node 绝对路径，不依赖 PATH，路径要写全";

interface Asked { subject: string; neighbors: string[] }
type Decide = (q: Asked, index: number) => { relation: string; target?: string | null; reason?: string };

/** 假模型：按每道题的主语和近邻文本决定结论；记下每次调用问了哪些题。 */
function relateChat(decide: Decide): Chat & { calls: ChatMessage[][]; asked: () => Asked[] } {
  const calls: ChatMessage[][] = [];
  const f = (async (msgs: ChatMessage[]) => {
    // B1：关系判定之后多一步主题归属判定；这里只数关系判定，主题题一律答孤立
    if (isThemePrompt(msgs)) return { message: { role: "assistant", content: JSON.stringify(isolatedThemeReply(msgs)) } as ChatMessage, tokens: 0 };
    calls.push(structuredClone(msgs));
    const results = parseQuestions(msgs).map((q, i) => ({ id: `q${i + 1}`, reason: "假模型", target: "m1", ...decide(q, i) }));
    return { message: { role: "assistant", content: JSON.stringify({ results }) } as ChatMessage, tokens: 10 };
  }) as Chat & { calls: ChatMessage[][]; asked: () => Asked[] };
  f.calls = calls;
  f.asked = () => calls.flatMap(parseQuestions);
  return f;
}

function parseQuestions(msgs: ChatMessage[]): Asked[] {
  return msgs[1].content!.split("## ").slice(1).map((blk) => {
    const lines = blk.split("\n");
    return {
      subject: lines.find((l) => l.startsWith("N: "))!,
      neighbors: lines.filter((l) => /^m\d+: /.test(l)),
    };
  });
}

function env(opts: { watermark?: boolean } = {}) {
  const dir = join(base, `e${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  if (opts.watermark !== false) ensureRelateWatermark(store);
  const run = (chat: Chat) => {
    const deps: WorkDeps = {
      store, now: () => new Date(), chat: { chat, model: "fake-llm" }, embedder: fakeEmbed,
      registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name),
    };
    return runWork(deps, { sweep: false, dryRun: false });
  };
  type Confirm = "none" | "user" | "code";
  const put = (label: string, confirm: Confirm = "none", extra: Partial<RememberBody> = {}): string => {
    const text = `${BASE_TEXT} ${label}`;
    const id = confirm === "user"
      ? store.remember(pid, null, false, { kind: "rule", text, confirmed: true, source, ...extra })
      : store.remember(pid, null, false, { kind: "rule", text, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source, ...extra });
    if (confirm === "code") store.lifecycle("confirm", id, null, { by: "code" });
    return id;
  };
  const count = (kind: string, target?: string) => Number((target
    ? store.workDb.prepare("SELECT COUNT(*) AS n FROM events WHERE kind=? AND target_id=?").get(kind, target)
    : store.workDb.prepare("SELECT COUNT(*) AS n FROM events WHERE kind=?").get(kind))!.n);
  const props = () => store.project().props;
  return { store, pid, dir, run, put, count, props };
}

const all = (relation: string): Decide => () => ({ relation });
const inboxOf = (e: ReturnType<typeof env>, kind: "duplicate" | "correction") => collectInbox(e.store, { all: true, limit: 50 }).items.filter((it) => it.kind === kind);

// ---------- 已确认条目保护（反方阻断 1）----------

const DUP_CASES = [
  { name: "主语已确认（用户）+ duplicate", subject: "user", target: "none" },
  { name: "目标用户确认 + duplicate", subject: "none", target: "user" },
  { name: "目标代码确认 + duplicate", subject: "none", target: "code" },
] as const;

for (const c of DUP_CASES) {
  test(`保护：${c.name} → 两条都留着，只记关系，收件箱出现疑似重复`, async () => {
    const e = env();
    const target = e.put("甲", c.target);
    const subject = e.put("乙", c.subject);
    const confirmsBefore = e.count("confirm");
    const r = await e.run(relateChat(all("duplicate")));
    assert.equal(r.relate.duplicate, 1);
    const P = e.props();
    assert.deepEqual([P.get(target)!.state, P.get(subject)!.state], ["active", "active"]);
    assert.equal(e.count("archive"), 0, "没有任何 archive 事件");
    assert.equal(e.count("evidence"), 0, "不追加来源");
    assert.equal(e.count("confirm"), confirmsBefore, "不转正");
    assert.equal(P.get(subject)!.merged_into, null);
    const dups = inboxOf(e, "duplicate");
    assert.equal(dups.length, 1);
    assert.deepEqual([...dups[0].pairIds!].sort(), [subject, target].sort());
    assert.deepEqual(e.store.project().relations.map((x) => [x.outcome, x.source]), [["duplicate", "relate"]]);
  });
}

test("保护：主语用户确认 + supersedes 已确认目标 → 目标仍 active，只进待确认纠正", async () => {
  const e = env();
  const target = e.put("甲", "user");
  const subject = e.put("乙", "user");
  await e.run(relateChat(all("supersedes")));
  const P = e.props();
  assert.deepEqual([P.get(target)!.state, P.get(target)!.superseded_by, P.get(target)!.pending_corrections], ["active", undefined, [subject]]);
  assert.equal(P.get(subject)!.state, "active");
  assert.equal(e.count("archive"), 0);
  const corr = inboxOf(e, "correction");
  assert.deepEqual(corr.map((it) => [it.id, it.targetId]), [[subject, target]], "主语已确认的建议替代也列出");
});

test("保护：主语未确认 + supersedes 用户确认的目标 → 目标仍 active，待确认纠正", async () => {
  const e = env();
  const target = e.put("甲", "user");
  const subject = e.put("乙", "none");
  await e.run(relateChat(all("supersedes")));
  const P = e.props();
  assert.deepEqual([P.get(target)!.state, P.get(target)!.pending_corrections], ["active", [subject]]);
  assert.equal(e.count("archive"), 0);
  assert.deepEqual(inboxOf(e, "correction").map((it) => [it.id, it.targetId]), [[subject, target]]);
});

test("不退化：两边都未确认的 duplicate 照旧并入，supersedes 草稿退场照旧", async () => {
  const e = env();
  const target = e.put("甲");
  const subject = e.put("乙");
  const r = await e.run(relateChat(all("duplicate")));
  assert.equal(r.relate.duplicate, 1);
  assert.deepEqual([e.props().get(subject)!.state, e.props().get(subject)!.merged_into], ["archived", target]);
  assert.deepEqual(inboxOf(e, "duplicate"), [], "已归档的不算疑似重复");

  const f = env();
  const old = f.put("甲");
  const draft = f.put("乙");
  await f.run(relateChat(all("supersedes")));
  assert.deepEqual([f.props().get(old)!.superseded_draft, f.props().get(old)!.state], [draft, "active"]);
});

// ---------- 覆盖 ----------

test("覆盖：水位后新写的手记、已确认、导入条目进待判；水位前没判过的不进", async () => {
  const e = env({ watermark: false });
  e.put("旧甲", "user");
  e.put("旧乙");
  ensureRelateWatermark(e.store);
  e.put("新手记", "user");
  e.put("新抽取");
  e.put("新导入", "none", { origin: "import", import_ref: { system: "pensieve", id: "i1", path: "/x/i1.md", sha256: "abc" } });
  const chat = relateChat(all("unrelated"));
  await e.run(chat);
  const subjects = chat.asked().map((q) => q.subject);
  assert.equal(subjects.length, 3);
  for (const label of ["新手记", "新抽取", "新导入"]) assert.ok(subjects.some((s) => s.includes(label)), `${label} 要进待判`);
  assert.ok(!subjects.some((s) => s.includes("旧")), "水位前的存量不由 worker 判");
});

test("覆盖：水位只在第一次运行时记下，之后不再变", async () => {
  const e = env({ watermark: false });
  e.put("旧甲");
  await e.run(relateChat(all("unrelated")));
  const chat = relateChat(all("unrelated"));
  e.put("新乙");
  await e.run(chat);
  assert.deepEqual(chat.asked().map((q) => q.subject.includes("新乙")), [true], "第一次运行时已有的旧甲不判，之后写的新乙判");
  const stored = e.store.workDb.prepare("SELECT value FROM work_meta WHERE key='relate_watermark_seq'").get() as { value: string };
  const again = relateChat(all("unrelated"));
  await e.run(again);
  assert.equal(e.store.workDb.prepare("SELECT value FROM work_meta WHERE key='relate_watermark_seq'").get()!.value, stored.value);
});

test("覆盖：detail 补正文后重判一次，补完不再重复进", async () => {
  const e = env();
  e.put("甲", "none", { kind: "decision" });
  const x = e.put("乙", "none", { kind: "decision" });
  const chat = relateChat(all("unrelated"));
  await e.run(chat);
  assert.equal(chat.calls.length, 1);
  await e.run(chat);
  assert.equal(chat.calls.length, 1, "内容没变，第二轮模型调用 0 次");
  e.store.detailIfMissing(x, null, { body: "补充的详情正文" });
  await e.run(chat);
  assert.equal(chat.calls.length, 2, "补了正文，重判一次");
  assert.match(chat.asked()[1].subject, /补充的详情正文/);
  await e.run(chat);
  assert.equal(chat.calls.length, 2, "补完不再重复进");
});

test("覆盖：判出冲突后不再重判（fp 变了，relateInput 没变）", async () => {
  const e = env();
  e.put("甲", "user");
  const x = e.put("乙");
  const fpBefore = e.props().get(x)!.fp;
  const chat = relateChat(all("conflicts"));
  const r = await e.run(chat);
  assert.equal(r.relate.conflicts, 1);
  assert.notEqual(e.props().get(x)!.fp, fpBefore, "冲突标记进了 fp");
  assert.equal(relateInput(e.props().get(x)!), e.props().get(x)!.judged!.input);
  await e.run(chat);
  assert.equal(chat.calls.length, 1);
});

test("近邻每对只判一次：同一轮两条新条目互为近邻，只有 seq 大的那条以对方为目标判", async () => {
  const e = env();
  e.put("甲");
  e.put("乙");
  const chat = relateChat(all("unrelated"));
  await e.run(chat);
  const asked = chat.asked();
  assert.equal(asked.length, 1);
  assert.match(asked[0].subject, /乙$/);
  assert.equal(asked[0].neighbors.length, 1);
  assert.match(asked[0].neighbors[0], /甲$/);
  await e.run(chat);
  assert.equal(chat.calls.length, 1, "下一轮甲也不以乙为目标再判一次");
});

// ---------- 用户裁决的关系对 ----------

const row = (id: string, seq: number, kind: EventRow["kind"], target: string | null, body: object): EventRow => ({
  id, seq, ts: `2026-12-01T00:00:0${seq}.000Z`, kind, project_id: null, session_id: null, ephemeral: 0, target_id: target, body: JSON.stringify(body),
});
const rem = (id: string, seq: number) => row(id, seq, "remember", null, { kind: "rule", text: id, confirmed: true, source });
const rel = (id: string, other: string, seq: number, outcome: RelateBody["outcome"], model: string) =>
  row(`rel-${seq}`, seq, "relate", id, { outcome, target: other, reason: "r", model });

test("用户裁决保护：用户裁成 refines 后，模型再判 conflicts / supersedes，这对仍是 refines，没有冲突标记也没有替代", () => {
  for (const later of ["conflicts", "supersedes"] as const) {
    const p = fold([rem("A", 1), rem("B", 2), rel("B", "A", 3, "refines", "user"), rel("B", "A", 4, later, "fixture")]);
    assert.deepEqual(p.relations.map((x) => [x.outcome, x.source]), [["refines", "user"]]);
    assert.deepEqual([p.props.get("A")!.conflicts, p.props.get("B")!.conflicts, p.conflict_pairs], [[], [], []]);
    assert.deepEqual([p.props.get("B")!.supersedes, p.props.get("A")!.pending_corrections], [undefined, []]);
  }
});

test("用户裁决保护：模型先建议替代，用户后裁成共存，建议作废", () => {
  const p = fold([rem("A", 1), rem("B", 2), rel("B", "A", 3, "supersedes", "fixture"), rel("B", "A", 4, "unrelated", "user")]);
  assert.deepEqual([p.props.get("B")!.supersedes, p.props.get("A")!.pending_corrections], [undefined, []]);
  assert.equal(p.relations[0].source, "user");
});

test("用户裁决不动 judged：用户事件不算模型判过，不因缺 input 被当成内容变了", () => {
  const p = fold([rem("A", 1), rem("B", 2), rel("B", "A", 3, "refines", "user")]);
  assert.equal(p.props.get("B")!.judged, null);
  const q = fold([rem("A", 1), rem("B", 2), row("r1", 3, "relate", "B", { outcome: "unrelated", target: null, reason: "", model: "m", input: "0123456789abcdef" }), rel("B", "A", 4, "refines", "user")]);
  assert.deepEqual(q.props.get("B")!.judged, { input: "0123456789abcdef", seq: 3 });
});

test("用户裁决保护：近邻不含用户裁决过的对，模型不会白调也不会并入", async () => {
  const e = env();
  const a = e.put("甲");
  const b = e.put("乙");
  e.store.commit([{ kind: "relate", project_id: e.pid, session_id: null, target_id: b, body: { outcome: "refines", target: a, reason: "用户裁决", model: "user" } }], () => {});
  const chat = relateChat(all("duplicate"));
  await e.run(chat);
  assert.equal(chat.calls.length, 0);
  assert.deepEqual([e.props().get(a)!.state, e.props().get(b)!.state], ["active", "active"]);
});

// ---------- 模型建议的替代：按最新一次判定为准 ----------

test("模型建议的替代：之后重判成补充，建议随之作废", () => {
  const p = fold([rem("A", 1), rem("B", 2), rel("B", "A", 3, "supersedes", "fixture"), rel("B", "A", 4, "refines", "fixture")]);
  assert.deepEqual([p.props.get("B")!.supersedes, p.props.get("A")!.pending_corrections], [undefined, []]);
});

test("用户的 ab correct（remember 带 supersedes）不受影响：用户确认的纠正照旧替代已确认目标", () => {
  const p = fold([rem("A", 1), row("B", 2, "remember", null, { kind: "rule", text: "B", confirmed: true, source, supersedes: "A" })]);
  assert.deepEqual([p.props.get("A")!.state, p.props.get("A")!.superseded_by], ["superseded", "B"]);
});

// ---------- 收件箱与 ab get ----------

test("收件箱：疑似重复只列两端都 active、至少一端已确认的对", () => {
  const e = env();
  const a = e.put("甲");
  const b = e.put("乙");
  e.store.commit([{ kind: "relate", project_id: e.pid, session_id: null, target_id: b, body: { outcome: "duplicate", target: a, reason: "同一件事", model: "fixture" } }], () => {});
  assert.equal(inboxOf(e, "duplicate").length, 0, "两边都没确认不列");
  e.store.lifecycle("confirm", a, null, {});
  const items = inboxOf(e, "duplicate");
  assert.equal(items.length, 1);
  assert.match(items[0].action, /ab archive/);
  assert.equal(collectInbox(e.store, { all: true, limit: 50 }).counts.duplicate, 1);
  e.store.lifecycle("archive", b, null, { reason: "manual" });
  assert.equal(inboxOf(e, "duplicate").length, 0, "一端归档后不再列");
});

test("真实 CLI：ab get 带出疑似重复和模型建议的替代", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ab-relcov-cli-")));
  const home = join(dir, "store"), fakeHome = join(dir, "home"), repos = join(dir, "repos");
  for (const d of [home, fakeHome, repos]) mkdirSync(d);
  writeFileSync(join(repos, "relcov.md"), `- 路径：\`${dir}\`\n`);
  const s = new Store(join(home, "store.db"), join(home, "index.db"));
  const pid = s.ensureProject("relcov");
  const put = (text: string) => s.remember(pid, null, false, { kind: "rule", text, confirmed: true, source });
  const old = put("旧结论：发布前跑全量测试"), neu = put("新结论：发布前只跑冒烟"), twin = put("旧结论：发布前跑全量测试（换个说法）");
  const relateEv = (from: string, to: string, outcome: string) => ({ kind: "relate" as const, project_id: pid, session_id: null, target_id: from, body: { outcome, target: to, reason: "假模型", model: "fixture" } });
  s.commit([relateEv(neu, old, "supersedes"), relateEv(twin, old, "duplicate")], () => {});
  const cli = (args: string[]) => {
    const r = spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], { cwd: dir, env: { ...process.env, AB_HOME: home, AGENTBRAIN_HOME: home, AB_REGISTRY: repos, HOME: fakeHome, NODE_OPTIONS: "", PI_SESSION_ID: "", CLAUDE_SESSION_ID: "", CODEX_SESSION_ID: "" }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  try {
    const out = cli(["get", old]);
    assert.match(out, new RegExp(`疑似重复 \\[${twin.slice(0, 8)}\\]`));
    assert.match(out, new RegExp(`模型建议替代本条 \\[${neu.slice(0, 8)}\\]`));
    assert.match(out, new RegExp(`ab archive ${old.slice(0, 8)}`));
    const inbox = cli(["inbox", "--all"]);
    assert.match(inbox, /疑似重复/);
    assert.match(inbox, new RegExp(`\\[${neu.slice(0, 8)}\\] \\[纠正→${old.slice(0, 8)}\\]`));
  } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
});
