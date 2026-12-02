/**
 * 知识层 A3（设计 §5.7"批量运行与撤销"）：事件 body 带运行 id，revert 事件让 fold 整批跳过那次运行写的事件。
 * 运行：node --test src/run-revert.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store, type Embedder } from "./store.ts";
import type { Chat, ChatMessage } from "./llm.ts";
import type { RememberBody } from "./l2.ts";
import { listRuns, revertRun } from "./runs.ts";
import { runRelateBackfill } from "./relate-backfill.ts";
import type { WorkDeps } from "./work.ts";

const fakeEmbed: Embedder = Object.assign(async (texts: string[]) => texts.map((t) => {
  const v = new Float32Array(97);
  for (const ch of t) v[ch.codePointAt(0)! % 97] += 1;
  return v;
}), { model: "fake-embed" });

/** 假模型：每道题都按给定结论回答，目标恒为 m1；记下调用次数。 */
function fakeChat(relation: string): Chat & { calls: number } {
  const f = (async (msgs: ChatMessage[]) => {
    f.calls++;
    const qs = msgs[1].content!.split("## ").slice(1);
    const results = qs.map((_, i) => ({ id: `q${i + 1}`, relations: [{ relation, target: "m1", reason: "假模型" }] }));
    return { message: { role: "assistant", content: JSON.stringify({ results }) } as ChatMessage, tokens: 10 };
  }) as Chat & { calls: number };
  f.calls = 0;
  return f;
}

const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-runrev-")));
process.env.HOME = base;
process.env.AB_REGISTRY = join(base, "repos");
mkdirSync(process.env.AB_REGISTRY);
let n = 0;

const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "A3 验收" };

function env() {
  const dir = join(base, `e${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  const put = (label: string): string =>
    store.remember(pid, null, false, { kind: "rule", text: `hook 命令写绝对路径 ${label}`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
  const relate = (from: string, to: string, outcome: string, extra: Record<string, unknown> = {}) =>
    store.commit([{ kind: "relate", project_id: pid, session_id: null, target_id: from, body: { outcome, target: to, reason: "假模型", model: "fixture", ...extra } }], () => {});
  const deps = (chat: Chat): WorkDeps => ({
    store, now: () => new Date(), chat: { chat, model: "fake-llm" }, embedder: fakeEmbed,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name),
  });
  const count = (kind: string) => Number((store.workDb.prepare("SELECT COUNT(*) AS n FROM events WHERE kind=?").get(kind) as { n: number }).n);
  const revert = (run: string) =>
    store.commit([{ kind: "revert", project_id: null, session_id: null, target_id: null, body: { run, reason: "测试" } }], () => {});
  return { store, pid, dir, put, relate, revert, deps, count };
}

test("撤销一次关系运行：每一对恢复为运行前的最新结论，没判过的对消失，judged 与冲突标记恢复；另一次运行不受影响", () => {
  const e = env();
  const [a, b, c, d, f] = ["甲", "乙", "丙", "丁", "戊"].map(e.put);
  e.relate(a, b, "unrelated", { input: "old-a" }); // 运行前的判定
  e.relate(a, b, "conflicts", { input: "new-a", run: "relate-20261201153000-aaaa" });
  e.relate(c, d, "duplicate", { input: "new-c", run: "relate-20261201153000-aaaa" }); // 运行前没判过
  e.relate(f, d, "conflicts", { input: "new-f", run: "relate-20261201160000-bbbb" });
  let P = e.store.project();
  assert.deepEqual(P.props.get(a)!.conflicts, [b]);
  assert.equal(P.props.get(c)!.judged!.input, "new-c");
  assert.equal(P.reverted, 0);

  e.revert("relate-20261201153000-aaaa");
  P = e.store.project();
  const pair = (x: string, y: string) => P.relations.find((r) => r.ids.includes(x) && r.ids.includes(y));
  assert.equal(pair(a, b)!.outcome, "unrelated", "恢复为运行前的最新结论");
  assert.equal(pair(c, d), undefined, "运行前没判过的对消失");
  assert.deepEqual(P.props.get(a)!.conflicts, [], "冲突标记随之恢复");
  assert.equal(P.props.get(a)!.judged!.input, "old-a", "judged 恢复为运行前那次");
  assert.equal(P.props.get(c)!.judged, null);
  assert.equal(pair(f, d)!.outcome, "conflicts", "另一次运行不受影响");
  assert.deepEqual(P.props.get(f)!.conflicts, [d]);
  assert.equal(P.reverted, 2);
  assert.equal(P.unknown, 0, "revert 是本版本认识的种类");
  e.store.close();
});

test("撤销对 tag 事件同样生效：带 run 的 tag 撤销后场景恢复", () => {
  const e = env();
  const a = e.put("甲");
  e.store.lifecycle("tag", a, null, { scenes: ["design"] });
  e.store.lifecycle("tag", a, null, { scenes: ["code", "test"], run: "tag-20261201153000-cccc" });
  assert.deepEqual(e.store.project().props.get(a)!.scenes, ["code", "test"]);
  e.revert("tag-20261201153000-cccc");
  assert.deepEqual(e.store.project().props.get(a)!.scenes, ["design"]);
  e.store.close();
});

/** 全库关系与每条 fp 的快照，撤销前后逐字比较。 */
const snapshot = (store: Store) => {
  const P = store.project();
  return JSON.stringify({ relations: P.relations, fps: [...P.props.values()].map((p) => [p.id, p.fp]).sort() });
};

test("revert：运行不存在、重复撤销都报错；列表给出种类计数和是否已撤销", () => {
  const e = env();
  const [a, b] = [e.put("甲"), e.put("乙")];
  e.relate(a, b, "refines", { run: "relate-20261201153000-aaaa", input: "x" });
  e.store.lifecycle("tag", a, null, { scenes: ["code"], run: "relate-20261201153000-aaaa" });
  assert.throws(() => revertRun(e.store, "relate-19990101000000-ffff", "测试"), /没有运行/);
  const [run] = listRuns(e.store);
  assert.deepEqual([run.run, run.kinds, run.events, run.entries, run.reverted], ["relate-20261201153000-aaaa", { relate: 1, tag: 1 }, 2, 1, false]);
  revertRun(e.store, run.run, "测试");
  assert.equal(listRuns(e.store)[0].reverted, true);
  assert.throws(() => revertRun(e.store, run.run, "再来一次"), /已经撤销/);
  assert.equal(e.count("revert"), 1);
  e.store.close();
});

async function twoDuplicates() {
  const e = env();
  const a = e.put("甲");
  const b = e.put("乙");
  const chat = fakeChat("duplicate");
  const report = await runRelateBackfill(e.deps(chat), { dryRun: false, home: e.dir });
  return { e, a, b, chat, report };
}

test("回填：两条未确认重复草稿也只写 relate（带 run 和 input），不写 archive / evidence / confirm，两条都留着", async () => {
  const { e, a, b, report } = await twoDuplicates();
  assert.match(report.run!, /^relate-\d{14}-[0-9a-f]{4}$/);
  assert.deepEqual([e.count("archive"), e.count("evidence"), e.count("confirm")], [0, 0, 0]);
  const P = e.store.project();
  assert.deepEqual([P.props.get(a)!.state, P.props.get(b)!.state], ["active", "active"]);
  const rows = e.store.workDb.prepare("SELECT target_id, body FROM events WHERE kind='relate'").all() as { target_id: string; body: string }[];
  assert.equal(rows.length, 1);
  const body = JSON.parse(rows[0].body);
  assert.deepEqual([rows[0].target_id, body.target, body.outcome, body.run], [b, a, "duplicate", report.run]);
  assert.equal(typeof body.input, "string");
  assert.deepEqual(P.relations.map((r) => r.outcome), ["duplicate"]);
  const file = JSON.parse(readFileSync(join(e.dir, "runs", `${report.run}.json`), "utf8"));
  assert.deepEqual([file.calls, file.tokens, file.verdicts], [2, 20, [{ subject: b, target: a, outcome: "duplicate", reason: "假模型" }]], "一次批量 + duplicate 的一次复核，额度都算");
  assert.deepEqual([file.recheck.asked, file.recheck.kept, file.recheck.changed], [1, 1, 0]);
  assert.equal(body.confirmed_by_recheck, true);
  e.store.close();
});

test("回填后 ab revert：关系与每条 fp 回到回填前，之后可以重跑得到新运行 id", async () => {
  const e = env();
  e.put("甲"); e.put("乙"); e.put("丙");
  const before = snapshot(e.store);
  const first = await runRelateBackfill(e.deps(fakeChat("conflicts")), { dryRun: false, home: e.dir });
  assert.notEqual(snapshot(e.store), before, "回填确实改了投影（冲突标记）");
  revertRun(e.store, first.run!, "测试");
  assert.equal(snapshot(e.store), before);
  const again = await runRelateBackfill(e.deps(fakeChat("conflicts")), { dryRun: false, home: e.dir });
  assert.notEqual(again.run, first.run);
  assert.equal(again.judged, first.judged, "撤销后 judged 恢复，所以能重判");
  e.store.close();
});

test("回填：--limit 分两次跑完与一次跑完结果相同", async () => {
  const label = (e: ReturnType<typeof env>) => {
    const text = new Map([...e.store.project().props.values()].map((p) => [p.id, p.text.slice(-1)]));
    return e.store.project().relations.map((r) => `${text.get(r.from)}>${text.get(r.to)}:${r.outcome}`).sort();
  };
  const all = env();
  ["甲", "乙", "丙", "丁"].forEach(all.put);
  await runRelateBackfill(all.deps(fakeChat("refines")), { dryRun: false, home: all.dir });
  const split = env();
  ["甲", "乙", "丙", "丁"].forEach(split.put);
  const chat = fakeChat("refines");
  const first = await runRelateBackfill(split.deps(chat), { dryRun: false, limit: 1, home: split.dir });
  assert.equal(first.selected, 1);
  assert.ok(first.pending > 1);
  for (let i = 0; i < 5; i++) await runRelateBackfill(split.deps(chat), { dryRun: false, limit: 1, home: split.dir });
  assert.deepEqual(label(split), label(all));
  assert.ok(label(all).length >= 3);
  assert.equal((await runRelateBackfill(split.deps(chat), { dryRun: true, home: split.dir })).pending, 0);
  all.store.close();
  split.store.close();
});

test("回填 --dry-run：报待判数、批数、预计调用次数，零写库、零模型调用、不建 runs 目录", async () => {
  const e = env();
  ["甲", "乙", "丙", "丁"].forEach(e.put);
  await e.store.syncVectors(fakeEmbed, "fake-embed");
  const events = e.count("remember") + e.count("relate");
  const maxSeq = e.store.workDb.prepare("SELECT MAX(seq) AS m FROM events").get();
  const chat = fakeChat("duplicate");
  const r = await runRelateBackfill(e.deps(chat), { dryRun: true, home: e.dir });
  assert.deepEqual([r.pending, r.selected, r.batches, r.calls, r.run], [3, 3, 1, 1, null]);
  assert.equal(chat.calls, 0);
  assert.equal(e.count("remember") + e.count("relate"), events);
  assert.deepEqual(e.store.workDb.prepare("SELECT MAX(seq) AS m FROM events").get(), maxSeq);
  assert.equal(existsSync(join(e.dir, "runs")), false);
  e.store.close();
});

test("ab revert CLI：--list 列运行，--dry-run 只列不写，真撤销后条目关系消失", () => {
  const e = env();
  const [a, b] = [e.put("甲"), e.put("乙")];
  e.relate(a, b, "conflicts", { run: "relate-20261201153000-aaaa", input: "x" });
  e.store.close();
  const home = e.dir;
  const cli = (args: string[], status = 0) => {
    const r = spawnSync(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], { cwd: home, env: { ...process.env, AB_HOME: home, AGENTBRAIN_HOME: home, AB_REGISTRY: process.env.AB_REGISTRY, HOME: base, NODE_OPTIONS: "" }, encoding: "utf8" });
    assert.equal(r.status, status, r.stderr);
    return r.status === 0 ? r.stdout : r.stderr;
  };
  assert.match(cli(["revert", "--list"]), /relate-20261201153000-aaaa：1 条事件（relate 1），涉及 1 条目/);
  assert.deepEqual(JSON.parse(cli(["revert", "--list", "--json"])).map((r: { run: string; reverted: boolean }) => [r.run, r.reverted]), [["relate-20261201153000-aaaa", false]]);
  assert.match(cli(["revert", "relate-20261201153000-aaaa", "--dry-run"]), /dry-run：没写库/);
  assert.match(cli(["revert", "relate-20261201153000-aaaa", "--reason", "测试"]), /已撤销/);
  assert.match(cli(["revert", "relate-20261201153000-aaaa"], 1), /已经撤销过/);
  assert.match(cli(["revert", "nope-19990101000000-ffff"], 1), /没有运行/);
  const s = new Store(join(home, "store.db"), join(home, "index.db"));
  assert.equal(s.project().relations.length, 0);
  assert.equal(s.project().reverted, 1);
  s.close();
});

test("回填待判：判过但没记内容指纹的旧结论也重判；已带指纹的不重判；--project 只限主语所在项目", async () => {
  const e = env();
  const other = e.store.ensureProject("beta");
  const a = e.put("甲");
  const b = e.put("乙");
  e.relate(b, a, "unrelated"); // 旧版本写的判定，没有 input
  const c = e.store.remember(other, null, false, { kind: "rule", text: "hook 命令写绝对路径 丙", confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
  e.store.remember(other, null, false, { kind: "rule", text: "hook 命令写绝对路径 丁", confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
  await e.store.syncVectors(fakeEmbed, "fake-embed");
  const dry = (project?: string) => runRelateBackfill(e.deps(fakeChat("refines")), { dryRun: true, project, home: e.dir });
  assert.equal((await dry("alpha")).pending, 1, "alpha 里只有 b 待判（旧结论没有 input）");
  assert.equal((await dry("beta")).pending, 1);
  assert.equal((await dry()).pending, 2);
  await assert.rejects(dry("nope"), /没有项目/);
  await runRelateBackfill(e.deps(fakeChat("refines")), { dryRun: false, project: "alpha", home: e.dir });
  assert.equal((await dry()).pending, 1, "b 判完带了 input，只剩 beta");
  assert.ok(c);
  e.store.close();
});
