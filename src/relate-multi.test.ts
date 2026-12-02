/**
 * A2b：第 2 层关系判定一题多目标（设计 §9.4.5 2026-12-01 修订"多目标"）。
 * 假模型回复都是确定的，不调真实模型。运行：node --test src/relate-multi.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store, type Embedder } from "./store.ts";
import type { Chat, ChatMessage } from "./llm.ts";
import type { Proposition, RememberBody } from "./l2.ts";
import { applyVerdicts, parseRelate, RELATE_PROMPT_VERSION, type MergePolicy, type RelateItem } from "./relate.ts";
import { ensureRelateWatermark, runWork, type WorkDeps } from "./work.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-relmulti-")));
process.env.HOME = base;
process.env.AB_REGISTRY = join(base, "repos");
mkdirSync(process.env.AB_REGISTRY);
let n = 0;

const fakeEmbed: Embedder = Object.assign(async (texts: string[]) => texts.map((t) => {
  const v = new Float32Array(97);
  for (const ch of t) v[ch.codePointAt(0)! % 97] += 1;
  return v;
}), { model: "fake-embed" });

const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "A2b 验收" };
const BASE_TEXT = "hook 命令写 node 绝对路径，不依赖 PATH，路径要写全";

// ---------- parseRelate ----------

const prop = (id: string, text = id) => ({ id, text, kind: "rule", confirmed: false }) as unknown as Proposition;
const items: RelateItem[] = [
  { prop: prop("n1"), neighbors: [prop("o1"), prop("o2"), prop("o3")] },
  { prop: prop("n2"), neighbors: [prop("o4")] },
];
const shape = (vs: ReturnType<typeof parseRelate>) => vs.map((q) => q && q.map((v) => [v.outcome, v.target?.id ?? null]));

test("解析：一题多个目标各一条结论", () => {
  const v = parseRelate({ results: [{ id: "q1", relations: [
    { relation: "refines", target: "m1", reason: "更具体" },
    { relation: "conflicts", target: "m2", reason: "相反" },
  ] }] }, items);
  assert.deepEqual(shape(v), [[["refines", "o1"], ["conflicts", "o2"]], null]);
});

test("解析：同一 target 重复只留第一条", () => {
  const v = parseRelate({ results: [{ id: "q1", relations: [
    { relation: "refines", target: "m1" },
    { relation: "conflicts", target: "m1" },
    { relation: "duplicate", target: "m2" },
  ] }] }, items);
  assert.deepEqual(shape(v)[0], [["refines", "o1"], ["duplicate", "o2"]]);
});

test("解析：unrelated / unsure 和带 target 的结论同时出现时丢掉 unrelated / unsure；越界和缺 target 的丢掉；全都没有 target 时留 unsure（拿不准不被排在前面的 unrelated 盖掉）", () => {
  const v = parseRelate({ results: [
    { id: "q1", relations: [{ relation: "unrelated", target: null }, { relation: "refines", target: "m3" }, { relation: "unsure", target: null }, { relation: "duplicate", target: "m9" }, { relation: "conflicts", target: null }] },
    { id: "q2", relations: [{ relation: "unrelated", target: null }, { relation: "unsure", target: null }] },
  ] }, items);
  assert.deepEqual(shape(v), [[["refines", "o3"]], [["unsure", null]]]);
});

test("解析：整题没有任何合法结论按没判；空数组也是", () => {
  const v = parseRelate({ results: [{ id: "q1", relations: [{ relation: "maybe", target: "m1" }, { relation: "duplicate", target: "m7" }] }, { id: "q2", relations: [] }] }, items);
  assert.deepEqual(v, [null, null]);
});

test("解析：旧单值格式当一条结论读", () => {
  const v = parseRelate({ results: [
    { id: "q1", relation: "supersedes", target: "m2", reason: "新版" },
    { id: "q2", relation: "unrelated", target: "m1" },
  ] }, items);
  assert.deepEqual(shape(v), [[["supersedes", "o2"]], [["unrelated", null]]]);
});

test("提示词版本号随输出格式变化", () => {
  assert.match(RELATE_PROMPT_VERSION, /^[0-9a-f]+$/i);
  assert.notEqual(RELATE_PROMPT_VERSION, "d3b986c0e00e", "A2b 前的版本号");
});

// ---------- applyVerdicts ----------

const full = (id: string, extra: Record<string, unknown> = {}) =>
  ({ id, text: id, kind: "rule", project_id: "P", confirmed: false, confirmed_by: null, basis: "user_quote",
     source: { host: "codex", session_id: `s-${id}` }, evidence: [{ role: "user", quote_sha256: `q-${id}` }], ...extra }) as unknown as Proposition;
const absorb: MergePolicy = { mode: "absorb-new", corroborate: () => null };
const kinds = (a: { appends: { kind: string; target_id: string | null }[] }) => a.appends.map((x) => `${x.kind}:${x.target_id}`);

test("落地：两个可合并 duplicate 先写全部 relate 再合并，只并进第一个", () => {
  const p = full("new"), t1 = full("t1"), t2 = full("t2");
  const r = applyVerdicts(p, [
    { outcome: "duplicate", target: t1, reason: "a" },
    { outcome: "duplicate", target: t2, reason: "b" },
  ], "m", absorb);
  assert.deepEqual(kinds(r), ["relate:new", "relate:new", "evidence:t1", "archive:new"]);
  assert.deepEqual(r.applied.map((a) => [a.outcome, a.merge]), [["duplicate", "new-into-target"], ["duplicate", null]]);
  assert.deepEqual(r.appends.filter((x) => x.kind === "relate").map((x) => (x.body as any).target), ["t1", "t2"]);
  assert.ok(r.appends.every((x) => x.kind !== "relate" || (x.body as any).input));
});

test("落地：补充在前、duplicate 在后，relate 全在合并之前", () => {
  const p = full("new"), t1 = full("t1"), t2 = full("t2");
  const r = applyVerdicts(p, [
    { outcome: "duplicate", target: t2, reason: "a" },
    { outcome: "refines", target: t1, reason: "b" },
  ], "m", absorb);
  assert.deepEqual(kinds(r), ["relate:new", "relate:new", "evidence:t2", "archive:new"]);
});

test("落地：已确认目标的 duplicate 仍只记关系", () => {
  const p = full("new"), t1 = full("t1", { confirmed: true, confirmed_by: "user" }), t2 = full("t2");
  const r = applyVerdicts(p, [
    { outcome: "duplicate", target: t1, reason: "a" },
    { outcome: "refines", target: t2, reason: "b" },
  ], "m", absorb);
  assert.deepEqual(kinds(r), ["relate:new", "relate:new"]);
  assert.deepEqual(r.applied.map((a) => a.merge), [null, null]);
});

test("落地：已确认的第一个 duplicate 不占掉合并名额，第二个可合并的照并", () => {
  const p = full("new"), t1 = full("t1", { confirmed: true, confirmed_by: "user" }), t2 = full("t2");
  const r = applyVerdicts(p, [
    { outcome: "duplicate", target: t1, reason: "a" },
    { outcome: "duplicate", target: t2, reason: "b" },
  ], "m", absorb);
  assert.deepEqual(kinds(r), ["relate:new", "relate:new", "evidence:t2", "archive:new"]);
});

// ---------- work 端到端（假模型） ----------

interface Asked { subject: string; neighbors: string[] }
function parseQuestions(msgs: ChatMessage[]): Asked[] {
  return msgs[1].content!.split("## ").slice(1).map((blk) => {
    const lines = blk.split("\n");
    return { subject: lines.find((l) => l.startsWith("N: "))!, neighbors: lines.filter((l) => /^m\d+: /.test(l)) };
  });
}
/** 按近邻文本里的标签（甲、乙…）找 m 编号。 */
const mOf = (q: Asked, label: string) => `m${q.neighbors.findIndex((l) => l.includes(label)) + 1}`;

function env() {
  const dir = join(base, `e${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  ensureRelateWatermark(store);
  const run = (relations: (q: Asked) => unknown[]) => {
    const chat = (async (msgs: ChatMessage[]) => {
      const results = parseQuestions(msgs).map((q, i) => ({ id: `q${i + 1}`, relations: relations(q) }));
      return { message: { role: "assistant", content: JSON.stringify({ results }) } as ChatMessage, tokens: 10 };
    }) as Chat;
    const deps: WorkDeps = {
      store, now: () => new Date(), chat: { chat, model: "fake-llm" }, embedder: fakeEmbed,
      registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name),
    };
    return runWork(deps, { sweep: false, dryRun: false });
  };
  const put = (label: string, confirmed = false): string => {
    const text = `${BASE_TEXT} ${label}`;
    return confirmed
      ? store.remember(pid, null, false, { kind: "rule", text, confirmed: true, source })
      : store.remember(pid, null, false, { kind: "rule", text, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
  };
  const count = (kind: string) => Number(store.workDb.prepare("SELECT COUNT(*) AS n FROM events WHERE kind=?").get(kind)!.n);
  return { store, run, put, count, props: () => store.project().props };
}

test("work：一题 refines 甲 + conflicts 乙 → 两条 relate 事件带 input、两对关系、和乙互标冲突、计数按结论条数", async () => {
  const e = env();
  const a = e.put("甲", true);
  const b = e.put("乙", true);
  const x = e.put("丙");
  const r = await e.run((q) => q.subject.includes("丙")
    ? [{ relation: "refines", target: mOf(q, "甲"), reason: "更具体" }, { relation: "conflicts", target: mOf(q, "乙"), reason: "相反" }]
    : [{ relation: "unrelated", target: null }]);
  assert.equal(r.relate.refines, 1);
  assert.equal(r.relate.conflicts, 1);
  const rows = e.store.workDb.prepare("SELECT target_id, body FROM events WHERE kind='relate' AND target_id=?").all(x) as { target_id: string; body: string }[];
  const bodies = rows.map((row) => JSON.parse(row.body));
  assert.deepEqual(bodies.map((bd) => [bd.outcome, bd.target]).sort(), [["conflicts", b], ["refines", a]].sort());
  assert.ok(bodies.every((bd) => typeof bd.input === "string" && bd.input.length > 0));
  const P = e.props();
  assert.ok(P.get(x)!.conflicts.includes(b) && P.get(b)!.conflicts.includes(x), "和乙互相标冲突");
  const rel = e.store.project().relations.filter((q) => q.ids.includes(x)).map((q) => q.outcome).sort();
  assert.deepEqual(rel, ["conflicts", "refines"]);
});

test("work：两个未确认 duplicate 目标只并进第一个，其余只记关系", async () => {
  const e = env();
  const a = e.put("甲");
  const b = e.put("乙");
  const x = e.put("丙");
  const r = await e.run((q) => q.subject.includes("丙")
    ? [{ relation: "duplicate", target: mOf(q, "甲") }, { relation: "duplicate", target: mOf(q, "乙") }]
    : [{ relation: "unrelated", target: null }]);
  assert.equal(r.relate.duplicate, 2);
  assert.equal(e.count("archive"), 1, "只合并一次");
  const P = e.props();
  assert.equal(P.get(x)!.state, "archived");
  assert.deepEqual([P.get(a)!.state, P.get(b)!.state], ["active", "active"]);
});

test("work：已确认目标的 duplicate 仍只记关系（A2 保护不退化）", async () => {
  const e = env();
  const a = e.put("甲", true);
  const x = e.put("丙");
  const r = await e.run((q) => q.subject.includes("丙") ? [{ relation: "duplicate", target: mOf(q, "甲") }] : [{ relation: "unrelated", target: null }]);
  assert.equal(r.relate.duplicate, 1);
  assert.equal(e.count("archive"), 0);
  assert.equal(e.props().get(x)!.state, "active");
  assert.equal(e.props().get(a)!.state, "active");
});
