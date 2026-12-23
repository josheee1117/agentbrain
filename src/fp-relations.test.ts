/**
 * 知识层 A1（设计 §5.7）：条目指纹 fp、关系判定输入指纹 relateInput、投影输出全部关系对、judged。
 * 运行：node --test src/fp-relations.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store } from "./store.ts";
import { fold, relateInput, type EventRow, type Relation, type RelateBody, type RememberBody } from "./l2.ts";
import { linkIndex } from "./links.ts";
import { recallable } from "./visibility.ts";

const isolated = realpathSync(mkdtempSync(join(tmpdir(), "ab-fp-env-")));
process.env.HOME = isolated;
process.env.AB_HOME = join(isolated, "store");
process.env.AB_REGISTRY = join(isolated, "repos");
mkdirSync(process.env.AB_REGISTRY);

const source: RememberBody["source"] = { host: null, session_id: null, transcript: null, anchor: null, summary: "指纹验收" };

const remember = (id: string, seq: number, extra: Partial<RememberBody> = {}): EventRow => ({
  id, seq, ts: "2026-11-01T00:00:00.000Z", kind: "remember", project_id: null, session_id: null, ephemeral: 0, target_id: null,
  body: JSON.stringify({ kind: "rule", text: id, confirmed: true, source, ...extra }),
});

const relate = (id: string, other: string | null, seq: number, outcome: RelateBody["outcome"] = "refines", extra: Partial<RelateBody> = {}): EventRow => ({
  id: `relate-${seq}`, seq, ts: "2026-11-02T00:00:00.000Z", kind: "relate", project_id: null, session_id: `sess-${seq}`, ephemeral: 0, target_id: id,
  body: JSON.stringify({ outcome, target: other, reason: "验收", model: "fixture", ...extra }),
});

const meta = (kind: EventRow["kind"], id: string, seq: number, body: object = {}): EventRow => ({
  id: `${kind}-${seq}`, seq, ts: "2026-11-03T00:00:00.000Z", kind, project_id: null, session_id: null, ephemeral: 0, target_id: id,
  body: JSON.stringify(body),
});

const fpOf = (rows: EventRow[], id: string): string => fold(rows).props.get(id)!.fp;
const pair = (r: Relation) => [r.ids, r.from, r.to, r.outcome, r.source, r.event_id, r.session_id, r.seq];

// ---------- fp 确定 ----------

test("fp 确定：同一组事件折叠两次全同，形状是 sha256 前 16 位十六进制", () => {
  const rows = [remember("A", 1), remember("B", 2, { text: "另一条" })];
  const one = fold(rows).props, two = fold(rows).props;
  for (const id of ["A", "B"]) {
    assert.match(one.get(id)!.fp, /^[0-9a-f]{16}$/, id);
    assert.equal(one.get(id)!.fp, two.get(id)!.fp, `${id} 两次折叠要相同`);
  }
  assert.notEqual(one.get("A")!.fp, one.get("B")!.fp, "内容不同的两条指纹必须不同");
});

test("fp 不变：追加 evidence 事件、追加 verify verified 的代码证据、模型产出记录都不进指纹", () => {
  const rows = [remember("A", 1)];
  const base = fpOf(rows, "A");
  const evidence = meta("evidence", "A", 2, { source, basis: "agent_inference", evidence: [], window_id: "w1", model: "m", prompt_version: "v" });
  assert.equal(fpOf([...rows, evidence], "A"), base, "追加来源不改指纹");
  const verified = meta("verify", "A", 3, { outcome: "verified", head: "abc1234", refs: [], model: "m" });
  assert.equal(fpOf([...rows, evidence, verified], "A"), base, "代码证据不进指纹");
});

test("fp 不变：使用统计写在 prop_usage / inject_log，不进事件流，重开库指纹不变", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ab-fp-usage-")));
  try {
    const paths = [join(dir, "store.db"), join(dir, "index.db")] as const;
    const first = new Store(paths[0], paths[1]);
    let id: string;
    let before: string;
    try {
      id = first.remember(null, null, false, { kind: "rule", text: "使用统计不进指纹", confirmed: true, source });
      before = first.project().props.get(id)!.fp;
      first.markUsed([id], new Date("2026-11-05T00:00:00.000Z"));
      first.workDb.prepare("INSERT INTO inject_log(ts,prop_id,path) VALUES(?,?,'brief')").run("2026-11-05T00:00:00.000Z", id);
    } finally { first.close(); }
    const second = new Store(paths[0], paths[1]);
    try {
      assert.equal(second.project().props.get(id)!.fp, before, "只改使用统计，指纹不变");
      assert.equal(second.usage().get(id)!.uses, 1, "使用统计确实写进去了");
    } finally { second.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

// ---------- fp 会变 ----------

test("fp 会变：标记、确认、状态、纠正、冲突、补正文都换指纹；archive 再 reactivate 回到原值", () => {
  const draft = [remember("A", 1, { confirmed: false })];
  const base = fpOf(draft, "A");
  const changes: [string, EventRow[]][] = [
    ["tag --on-demand", [meta("tag", "A", 2, { on_demand: true })]],
    ["tag --scene", [meta("tag", "A", 2, { scenes: ["code"] })]],
    ["tag --redline", [meta("tag", "A", 2, { redline: true })]],
    ["confirm", [meta("confirm", "A", 2, {})]],
    ["archive", [meta("archive", "A", 2, {})]],
    ["correct（未确认纠正 → pending_corrections）", [remember("C", 2, { confirmed: false, supersedes: "A" })]],
    ["correct（已确认纠正 → superseded_by）", [remember("C", 2, { confirmed: true, supersedes: "A" })]],
    ["新出现冲突", [remember("B", 2), relate("A", "B", 3, "conflicts")]],
    ["verify contradicted（与代码不符）", [meta("verify", "A", 2, { outcome: "contradicted", head: "abc1234", refs: [], model: "m" })]],
  ];
  for (const [name, extra] of changes) {
    assert.notEqual(fpOf([...draft, ...extra], "A"), base, `${name} 必须换指纹`);
  }
  const archived = [...draft, meta("archive", "A", 2, {})];
  assert.equal(fpOf([...archived, meta("reactivate", "A", 3, {})], "A"), base, "归档再恢复回到原指纹");
});

test("fp 会变：unreconciled 被 relate 清掉（修 A1 向内审查重要 1）——注入资格变了，fp 必须跟着变", () => {
  const rows = [
    remember("U", 1, { kind: "pitfall", text: "关系未判定的未确认坑", confirmed: false, unreconciled: true }),
    remember("B", 2, { text: "另一条" }),
  ];
  const before = fold(rows).props.get("U")!;
  assert.equal(before.unreconciled, true);
  assert.equal(recallable(before, false, new Set()), false, "关系未判定的未确认条目本来不进召回");

  const judged = fold([...rows, relate("U", "B", 3, "refines")]).props.get("U")!;
  assert.equal(judged.unreconciled, false, "第 2 层判出确定关系就解除关系未判定");
  assert.equal(recallable(judged, false, new Set()), true, "解除之后可以召回了");
  assert.notEqual(judged.fp, before.fp, "注入资格变了，知识层要能从 fp 看出来");
  assert.equal(relateInput(judged), relateInput(before), "unreconciled 是判定结果，不能进 relateInput");
});

test("fp 会变：detail 补正文", () => {
  const rows = [remember("D", 1, { kind: "decision", text: "详情验收" })];
  const base = fpOf(rows, "D");
  const detailed = [...rows, meta("detail", "D", 2, { body: "补上的正文" })];
  assert.notEqual(fpOf(detailed, "D"), base, "补正文必须换指纹");
  assert.equal(fold(detailed).props.get("D")!.body, "补上的正文");
});

// ---------- relateInput 只看关系判定读到的内容 ----------

test("relateInput：conflicts 判定换掉主语的 fp，但不换 relateInput（否则重判会无限循环）", () => {
  const rows = [remember("A", 1), remember("B", 2, { text: "另一条" })];
  const before = fold(rows).props.get("A")!;
  const after = fold([...rows, relate("A", "B", 3, "conflicts")]).props.get("A")!;
  assert.notEqual(after.fp, before.fp, "冲突进了 fp");
  assert.equal(relateInput(after), relateInput(before), "关系判定输入不含冲突，判完不该立刻显示为脏");
  assert.match(relateInput(before), /^[0-9a-f]{16}$/);
});

test("relateInput：补正文会换；确认、标记、归档都不换", () => {
  const rows = [remember("D", 1, { kind: "decision", text: "详情验收", confirmed: false })];
  const base = relateInput(fold(rows).props.get("D")!);
  const detailed = relateInput(fold([...rows, meta("detail", "D", 2, { body: "补上的正文" })]).props.get("D")!);
  assert.notEqual(detailed, base, "正文进关系判定输入");
  for (const [name, ev] of [
    ["confirm", meta("confirm", "D", 2, {})],
    ["tag", meta("tag", "D", 2, { on_demand: true })],
    ["archive", meta("archive", "D", 2, {})],
  ] as const) {
    assert.equal(relateInput(fold([...rows, ev]).props.get("D")!), base, `${name} 不该换关系判定输入`);
  }
});

// ---------- 全部关系对 ----------

test("relations：同一主语的多个目标都在，带方向、来源、事件与会话；按 ids 排序且删掉 related 字段", () => {
  const rows = [remember("A", 1), remember("B", 2, { text: "B" }), remember("C", 3, { text: "C" }), relate("A", "B", 4), relate("A", "C", 5)];
  const projection = fold(rows);
  assert.deepEqual(projection.relations.map(pair), [
    [["A", "B"], "A", "B", "refines", "relate", "relate-4", "sess-4", 4],
    [["A", "C"], "A", "C", "refines", "relate", "relate-5", "sess-5", 5],
  ]);
  assert.ok(!("related" in projection.props.get("A")!), "related 字段已删掉");
});

test("relations：第 1 层 remember.relation 记成 extract，事件 id 是那条 remember", () => {
  const rows = [remember("A", 1), remember("B", 2, { text: "B", relation: { type: "refines", target: "A" } })];
  assert.deepEqual(fold(rows).relations.map(pair), [[["A", "B"], "B", "A", "refines", "extract", "B", null, 2]]);
});

test("relations：unrelated 与 unsure 留在投影里，读方自己筛；指向不存在的条目不进", () => {
  const rows = [remember("A", 1), remember("B", 2, { text: "B" })];
  const kept = fold([...rows, relate("A", "B", 3, "unrelated"), relate("A", null, 4, "unsure")]);
  assert.deepEqual(kept.relations.map((r) => [r.from, r.to, r.outcome]), [["A", "B", "unrelated"]], "unrelated 留着；unsure 没有目标就没有这一对");
  const withTarget = fold([...rows, relate("A", "B", 3, "unsure")]);
  assert.deepEqual(withTarget.relations.map((r) => r.outcome), ["unsure"], "unsure 带目标时也留着");
  assert.deepEqual(linkIndex(kept.props, kept.relations).get("A"), undefined, "unrelated 不显示成关联");
  assert.deepEqual(fold([remember("A", 1), relate("A", "missing", 2)]).relations, [], "目标不在库里不进 relations");
});

test("relations：同一对只留 seq 最新的那次判定，改判后冲突标记跟着消失", () => {
  const rows = [remember("A", 1), remember("B", 2, { text: "B" }), relate("A", "B", 3, "conflicts")];
  assert.deepEqual(fold(rows).props.get("A")!.conflicts, ["B"]);
  const reassessed = fold([...rows, relate("B", "A", 4, "refines")]);
  assert.deepEqual(reassessed.relations.map((r) => [r.from, r.to, r.outcome, r.seq]), [["B", "A", "refines", 4]], "只留最新一次");
  assert.deepEqual(reassessed.props.get("A")!.conflicts, [], "冲突标记消失");
  assert.deepEqual(reassessed.conflict_pairs, []);
});

test("linkIndex：一条可以补充多个目标，两端都列全", () => {
  const rows = [remember("A", 1), remember("B", 2, { text: "B" }), remember("C", 3, { text: "C" }), relate("A", "B", 4), relate("A", "C", 5)];
  const { props, relations } = fold(rows);
  const links = linkIndex(props, relations);
  assert.deepEqual(links.get("A"), [{ type: "refines", id: "B" }, { type: "refines", id: "C" }]);
  assert.deepEqual(links.get("B"), [{ type: "refined_by", id: "A" }]);
  assert.deepEqual(links.get("C"), [{ type: "refined_by", id: "A" }]);
});

// ---------- judged ----------

test("judged：带 input 的 relate 事件记下该值，旧事件记 null，没判过整个字段为 null，多次判定留最新", () => {
  const rows = [remember("A", 1), remember("B", 2, { text: "B" })];
  assert.equal(fold(rows).props.get("A")!.judged, null, "没判过");
  assert.deepEqual(fold([...rows, relate("A", "B", 3, "refines", { input: "0123456789abcdef" })]).props.get("A")!.judged, { input: "0123456789abcdef", seq: 3 });
  assert.deepEqual(fold([...rows, relate("A", "B", 3)]).props.get("A")!.judged, { input: null, seq: 3 }, "本单之前的 relate 事件没有 input");
  assert.deepEqual(
    fold([...rows, relate("A", "B", 3, "refines", { input: "aaaaaaaaaaaaaaaa" }), relate("A", "B", 4, "conflicts", { input: "bbbbbbbbbbbbbbbb" })]).props.get("A")!.judged,
    { input: "bbbbbbbbbbbbbbbb", seq: 4 },
    "留最后一次以本条为主语的判定",
  );
  assert.equal(fold([...rows, relate("A", "B", 3)]).props.get("B")!.judged, null, "只记以本条为主语的判定，不记被别人判到");
  assert.equal(fold([...rows, remember("E", 3, { text: "E", relation: { type: "refines", target: "A" } })]).props.get("E")!.judged, null, "第 1 层不算判过");
});

// ---------- 真实 CLI ----------

test("真实 CLI：ab get 把多个补充目标列全，两端互相可见", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ab-fp-cli-")));
  const home = join(dir, "store"), fakeHome = join(dir, "home"), repos = join(dir, "repos");
  for (const d of [home, fakeHome, repos]) mkdirSync(d);
  writeFileSync(join(repos, "fprel.md"), `- 路径：\`${dir}\`\n`);
  const s = new Store(join(home, "store.db"), join(home, "index.db"));
  const pid = s.ensureProject("fprel");
  const put = (text: string) => s.remember(pid, null, false, { kind: "rule", text, confirmed: true, source });
  const a = put("多目标验收规则 A"), b = put("多目标验收规则 B"), c = put("多目标验收规则 C");
  s.commit([b, c].map((target) => ({ kind: "relate" as const, project_id: pid, session_id: null, target_id: a, body: { outcome: "refines", target, reason: "验收", model: "fixture" } })), () => {});
  const cli = (args: string[]) => {
    const r = spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], { cwd: dir, env: { ...process.env, AB_HOME: home, AGENTBRAIN_HOME: home, AB_REGISTRY: repos, HOME: fakeHome, NODE_OPTIONS: "", PI_SESSION_ID: "", CLAUDE_SESSION_ID: "", CODEX_SESSION_ID: "" }, encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  try {
    const outA = cli(["get", a, "--expand"]);
    for (const other of [b, c]) assert.ok(outA.includes(`补充了 [${other.slice(0, 8)}]`), `A 要列出补充 ${other.slice(0, 8)}：\n${outA}`);
    for (const other of [b, c]) assert.ok(cli(["get", other, "--expand"]).includes(`被它补充 [${a.slice(0, 8)}]`), `${other.slice(0, 8)} 要列出被 A 补充`);
  } finally { s.close(); rmSync(dir, { recursive: true, force: true }); }
});
