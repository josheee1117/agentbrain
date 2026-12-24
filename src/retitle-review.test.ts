/**
 * 单 65：单 64 异家审查在真实副本上复现的问题，改写成行为测试（改前红、改后绿）。
 * 标题只改标题（核对事件，points: null、of 指向知识版本）；清除后标题和运行报告无残留；撤销和钉回不丢要点；
 * 收件箱不刷屏；批量失败有据可查、退出码非 0；标题调用记当日用量。模型是确定性假模型，其余走真实生产函数。
 * 运行：node --test src/retitle-review.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store, type Embedder } from "./store.ts";
import type { Chat, ChatMessage } from "./llm.ts";
import { relateInput, type DeriveBody, type MemberBody, type RememberBody } from "./l2.ts";
import { pinPreviousKnowledge, publishKnowledge } from "./knowledge.ts";
import * as build from "./knowledge-build.ts";
import { knowledgeUpdates } from "./knowledge-read.ts";
import { purge } from "./admin.ts";
import * as intake from "./intake.ts";
import { titlerFromChat, type Titler } from "./retitle.ts";
import { revertRun } from "./runs.ts";
import { titleStats } from "./status.ts";
import { matterVector, modelReply } from "./theme-fixtures.ts";
import { RELATE_WATERMARK_KEY, ensureRelateWatermark, runWorkDrain, type WorkDeps } from "./work.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-retitle-review-")));
process.env.HOME = base;
process.env.AB_REGISTRY = join(base, "repos");
mkdirSync(process.env.AB_REGISTRY);
let n = 0;

const DRAIN = { sweep: false, dryRun: false, drainOnly: true } as const;
const matterEmbed: Embedder = Object.assign(async (texts: string[]) => texts.map((t) => Float32Array.from(matterVector(t))), { model: "fake-embed" });
const reply = (content: string) => ({ message: { role: "assistant", content } as ChatMessage, tokens: 10 });
const lineChat: Chat = async (msgs) => reply(JSON.stringify({ results: modelReply(msgs).results }));

/** 标题假模型：新标题 = name(现标题)，默认 "新·" + 现标题（所以新标题会带着现标题里的措辞）；name 里抛错 = 这个主题失败。 */
function fakeTitler(name: (current: string) => string = (c) => `新·${c}`): { titler: Titler; calls: string[] } {
  const calls: string[] = [];
  const chat: Chat = async (msgs) => {
    const current = /^现标题：(.*)$/m.exec(msgs[1].content ?? "")![1];
    calls.push(current);
    return reply(JSON.stringify({ title: name(current), split: null }));
  };
  return { titler: titlerFromChat(chat, { model: "fake-title", concurrency: 4 }), calls };
}

function env() {
  const dir = join(base, `e${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  const clock = { t: Date.parse("2026-12-02T00:00:00Z") };
  ensureRelateWatermark(store);
  const put = (label: string, session: string | null = null): string =>
    store.remember(pid, session, false, { kind: "note", text: `原句 ${label}`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source: { host: "claude", session_id: session, transcript: null, anchor: null, summary: "单 65" } });
  const member = (entry: string, theme: string, session: string | null, extra: Partial<MemberBody> = {}) => {
    const p = store.project().props.get(entry)!;
    store.commit([{ kind: "member", project_id: pid, session_id: session, target_id: entry, body: { theme, op: "join", project_id: pid, reason: "夹具", model: "fixture", prompt_version: "v0", input: relateInput(p), ...extra } }], () => {});
  };
  /** 一个主题：第一个条目带建主题标题（创建者会话 creator），其余是成员。 */
  const theme = (id: string, creator: string | null, ...entries: string[]) => entries.forEach((e, i) => member(e, id, i === 0 ? creator : null, i === 0 ? { title: `主题 ${id}` } : {}));
  const derives = (): DeriveBody[] => (store.workDb.prepare("SELECT body FROM events WHERE kind='derive' AND body IS NOT NULL ORDER BY seq").all() as { body: string }[]).map((r) => JSON.parse(r.body) as DeriveBody);
  const publish = (id: string, run?: string) => publishKnowledge(store, id, { fence: () => {}, ...(run ? { run } : {}) });
  const title = (id: string): string => store.project().themes.get(id)!.title;
  const deps = (titler: Titler): WorkDeps => ({
    store, now: () => new Date(clock.t), chat: { chat: lineChat, model: "fake-llm" }, embedder: matterEmbed,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name), titler,
  });
  /** 后面写的条目不让关系判定和主题归属再来判（水位挪到现在）。 */
  const settle = () => intake.setMeta(store.workDb, RELATE_WATERMARK_KEY, String((store.workDb.prepare("SELECT COALESCE(MAX(seq),0) AS m FROM events").get() as { m: number }).m));
  const retitle = (titler: Titler, extra: Partial<build.RetitleOptions> = {}) =>
    build.runKnowledgeRetitle({ store, now: () => new Date(clock.t), titler }, { dryRun: false, home: dir, ...extra });
  const residue = (needle: string, kind = "%"): number => Number((store.workDb.prepare("SELECT count(*) AS n FROM events WHERE kind LIKE ? AND body LIKE ?").get(kind, `%${needle}%`) as { n: number }).n);
  return { store, dir, pid, clock, put, member, theme, derives, publish, title, deps, settle, retitle, residue };
}

// ---------- 数据形状：只改标题写核对事件，不复制要点 ----------

test("只改标题写核对事件（points 为 null、of 指向当前知识版本），要点、时间、钉回都来自版本本身", async () => {
  const e = env();
  const a = e.put("a"), b = e.put("b");
  e.theme("th000001", null, a, b);
  e.publish("th000001");
  const v = e.store.project().themes.get("th000001")!.knowledge!;
  const r = await e.retitle(fakeTitler().titler);
  assert.equal(r.changed, 1);
  const last = e.derives().at(-1)!;
  assert.equal(last.points, null, "标题事件不复制要点");
  assert.equal(last.of, v.event_id);
  assert.equal(last.title, "新·主题 th000001");
  assert.deepEqual(last.title_by?.model, "fake-title");
  const k = e.store.project().themes.get("th000001")!.knowledge!;
  assert.deepEqual([k.event_id, k.ts, k.points], [v.event_id, v.ts, v.points], "知识版本本身没变");
  assert.equal(e.title("th000001"), "新·主题 th000001");
  e.store.close();
});

test("重要 1：撤销知识生成的运行后，只改过标题的主题不再有知识（不留已撤销的要点）", async () => {
  const e = env();
  const a = e.put("a"), b = e.put("b");
  e.theme("th000001", null, a, b);
  const buildRun = "knowledge-20261204000000-aaaa";
  e.publish("th000001", buildRun);
  await e.retitle(fakeTitler().titler);
  assert.equal(e.store.project().themes.get("th000001")!.knowledge!.points.length, 2);
  revertRun(e.store, buildRun, "测试撤销");
  const t = e.store.project().themes.get("th000001")!;
  assert.equal(t.knowledge, null, "要点随版本一起撤销，标题事件不能把它留下");
  assert.equal(t.title, "主题 th000001", "标题回到建主题时的");
  assert.equal(t.dirty, true);
  e.store.close();
});

test("重要 1：钉回上一版之后再改标题，仍显示已钉回", async () => {
  const e = env();
  const a = e.put("a"), b = e.put("b");
  e.theme("th000001", null, a, b);
  e.publish("th000001");
  const c = e.put("c");
  e.member(c, "th000001", null);
  e.publish("th000001"); // 第二版：多一个要点
  const before = e.store.project().themes.get("th000001")!;
  assert.ok(before.previous, "有上一版");
  const pin = pinPreviousKnowledge(e.store, "th000001");
  assert.equal(e.store.project().themes.get("th000001")!.knowledge!.pinned, true);
  const r = await e.retitle(fakeTitler().titler);
  assert.equal(r.changed, 1);
  const t = e.store.project().themes.get("th000001")!;
  assert.equal(t.knowledge!.pinned, true, "钉回标记还在");
  assert.equal(t.knowledge!.points.length, pin.points, "要点没被标题事件复制成别的版本");
  assert.equal(t.title, "新·主题 th000001");
  e.store.close();
});

test("重要 2：只改标题不出现在收件箱的知识更新里；要点有变化的照旧显示当前标题", async () => {
  const e = env();
  const ids = [0, 1, 2].map((i) => [e.put(`a${i}`), e.put(`b${i}`)]);
  ids.forEach(([a, b], i) => { e.theme(`th00000${i + 1}`, null, a, b); e.publish(`th00000${i + 1}`); });
  // 三个版本都是 10 天前的
  const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
  e.store.workDb.prepare("UPDATE events SET ts=? WHERE kind='derive'").run(old);
  await e.retitle(fakeTitler().titler);
  assert.deepEqual(knowledgeUpdates(e.store.project(), new Date(), () => true), [], "纯改标题不通知");
  // 第一个主题新增成员：出新版，通知「新增 1 个要点」，标题是当前投影标题
  const c = e.put("c");
  e.member(c, "th000001", null);
  e.publish("th000001");
  const updates = knowledgeUpdates(e.store.project(), new Date(), () => true);
  assert.equal(updates.length, 1);
  assert.deepEqual([updates[0].theme, updates[0].title, updates[0].created, updates[0].added], ["th000001", "新·主题 th000001", false, 1]);
  e.store.close();
});

// ---------- 阻断 2：模型读了现标题，后代标题要能被清除 ----------

test("阻断 2：新标题是读着旧标题写的，清除旧标题来源会话后，新标题一起被抹、回落到建主题标题", async () => {
  const e = env();
  const a = e.put("a", "sess-A"), b = e.put("b", "sess-B"), c = e.put("c", "sess-C");
  e.theme("th000001", null, a, b, c, e.put("d", "sess-D"));
  e.settle();
  e.publish("th000001");
  await e.retitle(fakeTitler().titler); // E1：新·主题 th000001，依赖 A、B、C
  assert.equal(e.title("th000001"), "新·主题 th000001");
  e.store.lifecycle("archive", b, null, {}); // 成员 b 退出：要点变了，排空出新版并读着现标题重写
  const { titler } = fakeTitler();
  await runWorkDrain(e.deps(titler), DRAIN);
  assert.equal(e.title("th000001"), "新·新·主题 th000001", "新版标题是读着旧标题写的");
  assert.ok(e.residue("新·", "derive") >= 2);

  purge(e.store, e.dir, "sess-B", { dropBackups: true });
  assert.equal(e.residue("新·", "derive"), 0, "旧标题事件和读着它写的新标题都抹了");
  assert.equal(e.title("th000001"), "主题 th000001", "回落到建主题标题");
  e.store.close();
});

// ---------- 阻断 1：运行报告里不留已清除内容生成的标题 ----------

test("阻断 1：清除后 retitle 运行报告里受影响主题的 old/title/reason 和问题行都抹掉，别的主题不动", async () => {
  const e = env();
  const a = e.put("a", "sess-A"), b = e.put("b", "sess-B");
  e.theme("th000001", null, a, b); // 创建者未被清：建主题标题还在
  const c = e.put("c", "sess-B"), d = e.put("d", "sess-B");
  e.theme("th000002", null, c, d); // 这个主题模型会失败
  const f = e.put("f", "sess-F"), g = e.put("g", "sess-F");
  e.theme("th000003", null, f, g); // 和 sess-B 无关
  for (const id of ["th000001", "th000002", "th000003"]) e.publish(id);
  const t = fakeTitler((cur) => { if (cur === "主题 th000002") throw new Error("SENT_失败原因"); return `新·${cur}`; });
  const r = await e.retitle(t.titler);
  assert.deepEqual([r.changed, r.failed], [2, 1]);
  const text0 = readFileSync(r.file!, "utf8");
  assert.ok(text0.includes("新·主题 th000001") && text0.includes("SENT_失败原因"), "夹具：报告里先有这些");

  purge(e.store, e.dir, "sess-B", { dropBackups: true });
  const report = JSON.parse(readFileSync(r.file!, "utf8")) as { themes: { theme: string; old: string; title: string | null; reason?: string }[]; problems: string[] };
  const text = JSON.stringify(report);
  assert.ok(!text.includes("新·主题 th000001") && !text.includes("SENT_失败原因") && !text.includes("主题 th000001"), `受影响主题的标题、原因都没了: ${text}`);
  assert.ok(!report.problems.some((p) => p.includes("th000002")), "问题行也抹了");
  const other = report.themes.find((x) => x.theme === "th000003")!;
  assert.deepEqual([other.old, other.title], ["主题 th000003", "新·主题 th000003"], "无关主题不动");
  e.store.close();
});

// ---------- 重要 3：批量失败有据可查 ----------

test("重要 3：模型失败的主题写 title_failed 事件（不带标题），ab status 的失败数算进去，重跑会重试", async () => {
  const e = env();
  const ids = ["th000001", "th000002"];
  ids.forEach((id, i) => { e.theme(id, null, e.put(`a${i}`), e.put(`b${i}`)); e.publish(id); });
  const bad = fakeTitler(() => { throw new Error("网关挂了"); });
  const r = await e.retitle(bad.titler);
  assert.deepEqual([r.failed, r.changed, r.errors], [2, 0, 0]);
  assert.ok(r.file, "写了事件，有运行报告");
  const last = e.derives().slice(-2);
  assert.ok(last.every((d) => d.points === null && d.title_failed === true && !("title" in d) && d.run === r.run));
  const P = e.store.project();
  assert.deepEqual(titleStats(P.titling, new Date()).failed, 2);
  assert.deepEqual(ids.map((id) => P.themes.get(id)!.title), ["主题 th000001", "主题 th000002"], "标题不变");
  assert.equal(P.themes.get("th000001")!.dirty, false);
  // 重跑：失败的会被重试，这次成功
  const good = fakeTitler();
  const again = await e.retitle(good.titler);
  assert.deepEqual([again.skipped, again.changed], [0, 2]);
  e.store.close();
});

test("重要 3：模型成功但标题和现标题相同，也写带 title_by 的事件，重跑跳过，不再调模型", async () => {
  const e = env();
  e.theme("th000001", null, e.put("a"), e.put("b"));
  e.publish("th000001");
  const same = fakeTitler((c) => c);
  const r = await e.retitle(same.titler);
  assert.deepEqual([r.same, r.changed], [1, 0]);
  const last = e.derives().at(-1)!;
  assert.ok(last.points === null && last.title_by?.model === "fake-title" && last.of !== undefined);
  assert.equal(e.title("th000001"), "主题 th000001");
  const again = await e.retitle(same.titler);
  assert.deepEqual([again.skipped, again.selected, same.calls.length], [1, 0, 1]);
  assert.equal(titleStats(e.store.project().titling, new Date()).changed, 1);
  e.store.close();
});

// ---------- 记账 ----------

test("记账：--retitle 和排空的标题调用都记进当日用量（只记录）", async () => {
  const e = env();
  e.theme("th000001", null, e.put("a"), e.put("b"));
  const confirmed = e.put("e");
  e.store.lifecycle("confirm", confirmed, null);
  e.theme("th000002", null, e.put("c"), e.put("d"), confirmed);
  e.settle();
  e.publish("th000001");
  const t = fakeTitler();
  const r = await e.retitle(t.titler);
  assert.equal(r.calls, 1);
  assert.deepEqual({ ...intake.budget(e.store.workDb, new Date(e.clock.t)) }, { calls: 1, tokens: 10 });
  // th000002 还没有知识：排空出新版时调一次标题模型
  const before = { ...intake.budget(e.store.workDb, new Date(e.clock.t)) };
  await runWorkDrain(e.deps(t.titler), DRAIN);
  assert.deepEqual({ ...intake.budget(e.store.workDb, new Date(e.clock.t)) }, { calls: before.calls + 1, tokens: before.tokens + 10 });
  e.store.close();
});

// ---------- 命令行：批量失败退出码非 0，status 看得见 ----------

const CLI = join(import.meta.dirname, "cli.ts");
function cliEnv() {
  const dir = realpathSync(mkdtempSync(join(base, "cli-")));
  const abHome = join(dir, "store"), fakeHome = join(dir, "home"), bin = join(dir, "bin");
  for (const d of [abHome, fakeHome, bin]) mkdirSync(d, { recursive: true });
  writeFileSync(join(bin, "security"), "#!/bin/sh\necho fixture-key\n");
  chmodSync(join(bin, "security"), 0o755);
  const repo = join(dir, "alpha");
  mkdirSync(repo);
  const repos = join(dir, "pm/repos");
  mkdirSync(repos, { recursive: true });
  writeFileSync(join(repos, "alpha.md"), `- 路径：\`${repo}\`\n`);
  const environ = { ...process.env, AB_HOME: abHome, AB_REGISTRY: repos, HOME: fakeHome, PATH: `${bin}:${process.env.PATH}` };
  const ab = (args: string[]): Promise<{ out: string; err: string; code: number }> =>
    new Promise((resolve) => {
      const child = spawn(process.execPath, [CLI, ...args], { cwd: repo, env: environ });
      let out = "", err = "";
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
      child.on("close", (code) => resolve({ out, err, code: code ?? -1 }));
      child.stdin.end("");
    });
  return { abHome, ab };
}

test("命令行：--retitle 有模型失败的主题时退出码非 0（JSON 照常），ab status 的标题失败数大于 0", async () => {
  const { abHome, ab } = cliEnv();
  const seed = new Store(join(abHome, "store.db"), join(abHome, "index.db"));
  const pid = seed.ensureProject("alpha");
  const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "单 65" };
  const put = (text: string) => seed.remember(pid, null, false, { kind: "rule", text, confirmed: true, origin: "manual", basis: "user_directive", evidence: [], source });
  [["甲一", "甲二"], ["乙一", "乙二"]].forEach(([x, y], i) => {
    for (const [j, text] of [x, y].entries()) {
      const id = put(text);
      const p = seed.project().props.get(id)!;
      seed.commit([{ kind: "member", project_id: pid, session_id: null, target_id: id, body: { theme: `th0000c${i}`, op: "join", project_id: pid, reason: "夹具", model: "fixture", prompt_version: "v0", input: relateInput(p), ...(j === 0 ? { title: `旧标题${i}` } : {}) } }], () => {});
    }
    publishKnowledge(seed, `th0000c${i}`, { fence: () => {} });
  });
  seed.close();
  // 网关地址指向一个没人监听的端口：每次调用都失败
  writeFileSync(join(abHome, "knowledge.json"), JSON.stringify({ baseUrl: "http://127.0.0.1:9/v1", model: "fake-title", keyService: "agentbrain-knowledge-test", timeoutMs: 2000, concurrency: 2 }));
  const run = await ab(["knowledge", "--retitle", "--json"]);
  assert.notEqual(run.code, 0, "有失败：退出码非 0");
  const report = JSON.parse(run.out);
  assert.deepEqual([report.failed, report.changed], [2, 0]);
  const status = await ab(["status"]);
  assert.match(status.out, /^知识标题: 近 7 天改标题 0 次，标题失败 2 次$/m, status.out);
});
