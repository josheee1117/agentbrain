/**
 * 修 B2 向内审查（pm 单 44，t-42）：核对事件绑定被核对的版本（撤销新版后不嫁接旧版）、批量构建和后台排空失租仍落报告并每次续租、
 * 覆盖校验、入口结构（零模型命令不查钥匙串）、ab revert 对知识运行报"涉及 N 主题"。
 * 假模型、可控时钟都是确定性的，不调真实模型、不真的 sleep。运行：node --test src/fix-review37-knowledge.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store, type Embedder } from "./store.ts";
import type { Chat, ChatMessage } from "./llm.ts";
import { relateInput, type DeriveBody, type KnowledgePoint, type MemberBody, type Proposition, type RememberBody } from "./l2.ts";
import * as intake from "./intake.ts";
import { checkCoverage, knowledgeTodo, publishKnowledge } from "./knowledge.ts";
import { planKnowledgeBuild, runKnowledgeBuild } from "./knowledge-build.ts";
import { describeRun, listRuns, revertRun } from "./runs.ts";
import { ensureRelateWatermark, runWorkDrain, type WorkDeps } from "./work.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-fix37k-")));
process.env.HOME = base;
process.env.AB_REGISTRY = join(base, "repos");
mkdirSync(process.env.AB_REGISTRY);
let n = 0;
const MIN = 60_000;

const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "单 44 B2 验收" };
const noEmbed: Embedder = Object.assign(async (texts: string[]) => texts.map(() => new Float32Array(3)), { model: "fake-embed" });
const noChat: Chat = async () => ({ message: { role: "assistant", content: JSON.stringify({ results: [] }) } as ChatMessage, tokens: 0 });

function env() {
  const dir = join(base, `e${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  const clock = { t: Date.parse("2026-12-03T00:00:00Z") };
  const put = (label: string, extra: Partial<RememberBody> = {}): string =>
    store.remember(pid, null, false, { kind: "note", text: `原句 ${label}`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source, ...extra });
  const member = (entry: string, theme: string, op: "join" | "leave", extra: Partial<MemberBody> = {}) => {
    const p = store.project().props.get(entry)!;
    const body: MemberBody = { theme, op, project_id: pid, reason: "夹具", model: "fixture", prompt_version: "v0", input: relateInput(p), ...extra };
    store.commit([{ kind: "member", project_id: pid, session_id: null, target_id: entry, body }], () => {});
  };
  const theme = (id: string, ...entries: string[]) => entries.forEach((e, i) => member(e, id, "join", i === 0 ? { title: `主题 ${id}` } : {}));
  const derives = (): { id: string; body: DeriveBody }[] =>
    (store.workDb.prepare("SELECT id, body FROM events WHERE kind='derive' ORDER BY seq").all() as { id: string; body: string }[]).map((r) => ({ id: r.id, body: JSON.parse(r.body) as DeriveBody }));
  const deps = (): WorkDeps => ({
    store, now: () => new Date(clock.t), chat: { chat: noChat, model: "fake-llm" }, embedder: noEmbed,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name),
  });
  /** 模拟租约被别的进程接管。 */
  const takeover = () => {
    clock.t += 11 * MIN;
    return intake.acquireLease(store.workDb, new Date(clock.t));
  };
  /** 第 k 次 commitFrom 返回后，租约被接管（模拟"第 k 个主题已提交，后面的主题提交前失租"）。 */
  const takeoverAfterCommit = (k: number) => {
    const orig = store.commitFrom.bind(store);
    let calls = 0;
    (store as any).commitFrom = (...args: Parameters<Store["commitFrom"]>) => {
      const ids = orig(...args);
      if (++calls === k) takeover();
      return ids;
    };
  };
  return { store, dir, pid, clock, put, member, theme, derives, deps, takeover, takeoverAfterCommit };
}

// ---------- 阻断：核对事件绑定被核对的版本 ----------

test("阻断：V0 → 加成员 → build 出 V1 → 改按需写核对 → revert build：主题标脏，不嫁接旧版，dry-run 待生成 1", () => {
  const e = env();
  const a = e.put("甲");
  const b = e.put("乙");
  e.theme("th000001", a, b);
  assert.equal(publishKnowledge(e.store, "th000001", { fence: () => {} }).outcome, "version");
  const v0 = e.store.project().themes.get("th000001")!.knowledge!;
  assert.equal(v0.points.length, 2);

  const c = e.put("丙");
  e.member(c, "th000001", "join");
  const run1 = "knowledge-20261203000000-aaaa";
  assert.equal(publishKnowledge(e.store, "th000001", { fence: () => {}, run: run1 }).outcome, "version");
  const v1 = e.store.project().themes.get("th000001")!.knowledge!;
  assert.equal(v1.points.length, 3);

  e.store.lifecycle("tag", a, null, { on_demand: true });
  assert.equal(publishKnowledge(e.store, "th000001", { fence: () => {} }).outcome, "check");
  const check = e.derives().at(-1)!.body;
  assert.equal(check.points, null);
  assert.equal(check.of, v1.event_id, "核对事件记着它核对的是哪一版");
  assert.equal(e.store.project().themes.get("th000001")!.dirty, false, "撤销前一切正常");

  revertRun(e.store, run1, "撤销 build");
  const t = e.store.project().themes.get("th000001")!;
  assert.equal(t.knowledge!.event_id, v0.event_id, "退回 V0");
  assert.deepEqual(Object.keys(t.knowledge!.basis).sort(), [a, b].sort(), "basis 是 V0 的，不是指向被撤版本的核对事件的（含丙）");
  assert.equal(t.dirty, true, "成员丙不在知识里，必须重算");
  assert.deepEqual(knowledgeTodo(e.store.project()).map((x) => x.id), ["th000001"]);
  const dry = planKnowledgeBuild(e.store, { dryRun: true, home: e.dir });
  assert.deepEqual([dry.pending, dry.selected], [1, 1]);

  assert.equal(publishKnowledge(e.store, "th000001", { fence: () => {} }).outcome, "version");
  assert.equal(e.store.project().themes.get("th000001")!.knowledge!.points.length, 3, "下一次排空写出含丙的新版");
  e.store.close();
});

test("核对事件指向当前版本时照旧生效：basis 取核对的，不重复写核对", () => {
  const e = env();
  const a = e.put("甲");
  e.theme("th000001", a);
  publishKnowledge(e.store, "th000001", { fence: () => {} });
  e.store.lifecycle("tag", a, null, { on_demand: true });
  publishKnowledge(e.store, "th000001", { fence: () => {} });
  const t = e.store.project().themes.get("th000001")!;
  assert.equal(t.dirty, false);
  assert.equal(t.knowledge!.basis[a], e.store.project().props.get(a)!.fp, "basis 已更新到核对时的指纹");
  assert.equal(publishKnowledge(e.store, "th000001", { fence: () => {} }).outcome, "clean");
  assert.equal(e.derives().length, 2);
  e.store.close();
});

// ---------- 重要 2：失租 ----------

test("重要 2：ab knowledge --build 第二个主题提交前失租：已提交的第一个主题仍汇总、落报告，报告和库一致", () => {
  const e = env();
  e.theme("th000001", e.put("甲"), e.put("乙"));
  e.theme("th000002", e.put("丙"));
  e.takeoverAfterCommit(1);
  const report = runKnowledgeBuild(e.deps(), { dryRun: false, home: e.dir });

  assert.deepEqual(e.derives().map((d) => d.body.theme), ["th000001"], "只写了第一个主题，第二个提交前就停手");
  assert.deepEqual([report.versions, report.points, report.avgPoints, report.errors], [1, 2, 2, 1]);
  assert.ok(report.problems.some((p) => p.includes("接管")), report.problems.join("|"));
  assert.ok(report.file && existsSync(report.file), "失租停下的运行也有报告文件");
  const saved = JSON.parse(readFileSync(report.file!, "utf8"));
  assert.deepEqual([saved.versions, saved.avgPoints, saved.themes.length], [1, 2, 1]);
  e.store.close();
});

test("重要 2：后台排空的知识版本每个主题提交前后续租：第一个提交后失租，第二个主题不再写", async () => {
  const e = env();
  e.theme("th000001", e.put("甲"), e.put("甲续"));
  e.theme("th000002", e.put("乙"), e.put("乙续"));
  ensureRelateWatermark(e.store);
  e.takeoverAfterCommit(1);
  const report = await runWorkDrain(e.deps(), { sweep: false, dryRun: false, drainOnly: true });
  assert.deepEqual(e.derives().map((d) => d.body.theme), ["th000001"]);
  assert.equal(report.knowledge.derived, 1);
  e.store.close();
});

test("重要 2：租约一直在时批量构建照常写完所有主题", () => {
  const e = env();
  e.theme("th000001", e.put("甲"), e.put("甲续"));
  e.theme("th000002", e.put("乙"), e.put("乙续"));
  const report = runKnowledgeBuild(e.deps(), { dryRun: false, home: e.dir });
  assert.deepEqual([report.versions, report.errors, existsSync(report.file!)], [2, 0, true]);
  e.store.close();
});

// ---------- 重要 3：覆盖校验 ----------

function propsOf(e: ReturnType<typeof env>, ...ids: string[]): Proposition[] {
  const proj = e.store.project();
  return ids.map((id) => proj.props.get(id)!);
}

const point = (cites: string[], extra: Partial<KnowledgePoint> = {}): KnowledgePoint => ({ text: "x", cites, conditions: [], scope: null, scenes: [], conflict: null, confirmed: false, ...extra });

test("重要 3：空要点对有成员的主题不通过；每个有效成员都得被某个要点引用", () => {
  const e = env();
  const a = e.put("红线规则");
  const b = e.put("已确认决定");
  const members = propsOf(e, a, b);
  assert.equal(checkCoverage([], members).ok, false);
  const dropped = checkCoverage([point([a])], members);
  assert.equal(dropped.ok, false);
  assert.ok(dropped.missing.some((m) => m.includes(b.slice(0, 8)) && m.includes("没被任何要点引用")), dropped.missing.join("|"));
  assert.equal(checkCoverage([point([a]), point([b])], members).ok, true);
  assert.equal(checkCoverage([], []).ok, true, "没有成员的主题仍然合法");
  e.store.close();
});

test("重要 3：成员之间的冲突要么同在一个要点的引用里，要么有引用该成员且 conflict 含对方的要点", () => {
  const e = env();
  const a = e.put("甲");
  const b = e.put("乙");
  e.theme("th000001", a, b);
  e.store.commit([{ kind: "relate", project_id: e.pid, session_id: null, target_id: a, body: { outcome: "conflicts", target: b, reason: "夹具", model: "fixture" } }], () => {});
  const members = propsOf(e, a, b);
  assert.deepEqual(members.map((m) => m.conflicts), [[b], [a]], "前提：两条互相冲突");
  const lost = checkCoverage([point([a]), point([b])], members);
  assert.equal(lost.ok, false, "两个要点都在，但冲突被丢了");
  assert.ok(lost.missing.some((m) => m.includes("冲突")), lost.missing.join("|"));
  assert.equal(checkCoverage([point([a], { conflict: [b] }), point([b], { conflict: [a] })], members).ok, true);
  assert.equal(checkCoverage([point([a, b])], members).ok, true, "同在一个要点的引用里也算保留");
  // 原句生成自己的输出必须过这道校验
  assert.equal(publishKnowledge(e.store, "th000001", { fence: () => {} }).outcome, "version");
  e.store.close();
});

// ---------- 重要 4：入口结构 ----------

test("重要 4：runKnowledgeBuild 是同步函数，只要 store、now、afterRelease", () => {
  const e = env();
  e.theme("th000001", e.put("甲"), e.put("甲续"));
  let released = 0;
  const report = runKnowledgeBuild({ store: e.store, now: () => new Date(e.clock.t), afterRelease: () => released++ }, { dryRun: false, home: e.dir });
  assert.ok(!(report instanceof Promise));
  assert.equal(report.versions, 1);
  assert.equal(released, 1, "放租约后调 afterRelease");
  e.store.close();
});

test("重要 4：真实 CLI ab knowledge --build 不查钥匙串、不读模型配置", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ab-fix37k-cli-")));
  const abHome = join(dir, "store");
  const bin = join(dir, "bin");
  const logFile = join(dir, "security.log");
  for (const d of [abHome, bin, join(dir, "repos"), join(dir, "home")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "security"), `#!/bin/sh\necho "$@" >> ${logFile}\necho fixture-key\n`);
  chmodSync(join(bin, "security"), 0o755);
  // 配了模型和向量：要是命令走 workDeps，就会为它们去查钥匙串
  writeFileSync(join(abHome, "embedding.json"), JSON.stringify({ baseUrl: "http://127.0.0.1:9/v1", model: "fake-embed" }));
  writeFileSync(join(abHome, "extract.json"), JSON.stringify({ model: "fake-llm" }));
  const s = new Store(join(abHome, "store.db"), join(abHome, "index.db"));
  const pid = s.ensureProject("alpha");
  const mk = (t: string) => s.remember(pid, null, false, { kind: "note", text: t, confirmed: false, origin: "extract", basis: "agent_inference", evidence: [], source });
  const [x, y] = [mk("原句 一"), mk("原句 二")];
  const join_ = (entry: string, extra: Partial<MemberBody>) => s.commit([{ kind: "member", project_id: pid, session_id: null, target_id: entry, body: { theme: "th000001", op: "join", project_id: pid, reason: "r", model: "m", prompt_version: "v", input: relateInput(s.project().props.get(entry)!), ...extra } as MemberBody }], () => {});
  join_(x, { title: "主题一" });
  join_(y, {});
  s.close();

  const out = await new Promise<{ out: string; err: string; code: number }>((resolve) => {
    const child = spawn(process.execPath, [join(import.meta.dirname, "cli.ts"), "knowledge", "--build", "--json"], {
      cwd: dir, env: { ...process.env, AB_HOME: abHome, AB_REGISTRY: join(dir, "repos"), HOME: join(dir, "home"), PATH: `${bin}:${process.env.PATH}` },
    });
    let o = "";
    let er = "";
    child.stdout.on("data", (d) => (o += d));
    child.stderr.on("data", (d) => (er += d));
    child.on("close", (code) => resolve({ out: o, err: er, code: code ?? -1 }));
    child.stdin.end("");
  });
  assert.equal(out.code, 0, out.err);
  assert.equal(JSON.parse(out.out).versions, 1);
  assert.ok(!existsSync(logFile), `不该查钥匙串: ${existsSync(logFile) ? readFileSync(logFile, "utf8") : ""}`);
});

// ---------- 次要 ----------

test("次要：ab revert --list 对知识（derive）运行报涉及多少主题，不是 0 条目；别的运行仍报条目", () => {
  const e = env();
  e.theme("th000001", e.put("甲"), e.put("甲续"));
  e.theme("th000002", e.put("乙"), e.put("乙续"));
  e.theme("th000003", e.put("丙"), e.put("丙续"));
  const report = runKnowledgeBuild(e.deps(), { dryRun: false, home: e.dir });
  const summary = listRuns(e.store).find((r) => r.run === report.run)!;
  assert.equal(summary.entries, 3);
  assert.match(describeRun(summary), /涉及 3 主题/);
  assert.ok(!describeRun(summary).includes("0 条目"));
  e.store.close();
});

test("次要：主题很多时标脏不对每个主题扫全部关系——重复关系变化仍然标脏（邻接表口径和原来一致）", () => {
  const e = env();
  const a = e.put("甲");
  const b = e.put("乙");
  const c = e.put("丙");
  e.theme("th000001", a, b);
  e.theme("th000002", c);
  e.store.commit([{ kind: "relate", project_id: e.pid, session_id: null, target_id: a, body: { outcome: "duplicate", target: c, reason: "跨主题的重复，不算 th000001 的组", model: "fixture" } }], () => {});
  publishKnowledge(e.store, "th000001", { fence: () => {} });
  publishKnowledge(e.store, "th000002", { fence: () => {} });
  assert.equal(e.store.project().themes.get("th000001")!.dirty, false, "只有一端在本主题的 duplicate 不算本主题的组");
  e.store.commit([{ kind: "relate", project_id: e.pid, session_id: null, target_id: b, body: { outcome: "duplicate", target: a, reason: "组内重复", model: "fixture" } }], () => {});
  assert.equal(e.store.project().themes.get("th000001")!.dirty, true, "组内多了一对 duplicate，要重算");
  assert.equal(e.store.project().themes.get("th000002")!.dirty, false);
  e.store.close();
});
