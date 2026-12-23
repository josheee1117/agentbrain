/**
 * 主题总结（知识分层 C）：后台出新版时随版本写总结、读时逐句判断还能不能用、--summarize 补写存量、
 * 钉回取被钉版本的总结、清除后总结从库里消失。模型是确定性假模型，只放在 titlerFromChat 的 chat 边界；
 * 其余走真实生产函数。运行：node --test src/summary.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store, type Embedder } from "./store.ts";
import type { Chat, ChatMessage } from "./llm.ts";
import { promptVersion } from "./llm.ts";
import { relateInput, type DeriveBody, type MemberBody, type RememberBody, type SummaryLine } from "./l2.ts";
import { pinPreviousKnowledge, publishKnowledge, publishSummary } from "./knowledge.ts";
import * as build from "./knowledge-build.ts";
import { titlerFromChat, type Titler } from "./retitle.ts";
import { revertRun } from "./runs.ts";
import { purge } from "./admin.ts";
import { SUMMARY_SYSTEM, SUMMARY_MIN_MEMBERS, SUMMARY_MAX_CHARS, readSummary, summaryView, summaryOutdated, summarizableMembers, buildSummaryMessages } from "./summary.ts";
import * as intake from "./intake.ts";
import { RELATE_WATERMARK_KEY, ensureRelateWatermark, runWork, type WorkDeps } from "./work.ts";
import { runLifecyclePass } from "./lifecycle.ts";
import { setCite } from "./telemetry.ts";
import { runSummaryChecks } from "./summary-check.ts";
import { matterVector, modelReply } from "./theme-fixtures.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-summary-")));
process.env.HOME = base;
process.env.AB_REGISTRY = join(base, "repos");
mkdirSync(process.env.AB_REGISTRY);
let n = 0;

const DRAIN = { sweep: false, dryRun: false, drainOnly: true } as const;
const matterEmbed: Embedder = Object.assign(async (texts: string[]) => texts.map((t) => Float32Array.from(matterVector(t))), { model: "fake-embed" });
const reply = (content: string) => ({ message: { role: "assistant", content } as ChatMessage, tokens: 10 });
const lineChat: Chat = async (msgs) => reply(JSON.stringify({ results: modelReply(msgs).results }));

interface SummaryMemberView {
  label: string;
  kind: string;
  text: string;
  trigger: string;
}

interface SummaryCall {
  title: string;
  user: string;
  members: SummaryMemberView[];
}

interface ModelCall {
  kind: "title" | "summary";
  title: string;
  user: string;
}

/** 知识模型替身：按系统提示词分流标题和总结；默认标题加"新·"，总结概 1 条、其余进 more。 */
function fakeModel(opts: { model?: string; title?: (current: string) => unknown; summary?: (info: SummaryCall, attempt: number) => unknown } = {}) {
  const calls: ModelCall[] = [];
  const attempts = new Map<string, number>();
  const chat: Chat = async (msgs) => {
    const system = msgs[0].content ?? "";
    const user = msgs[1].content ?? "";
    if (system === SUMMARY_SYSTEM) {
      const title = /^标题：(.*)$/m.exec(user)?.[1] ?? "";
      const memberLines = [...user.matchAll(/^m(\d+) \[([^\]]+)\] (.*)$/gm)].map((m) => ({ label: `m${m[1]}`, kind: m[2], text: m[3] }));
      const triggers = [...user.matchAll(/^   触发：(.*)$/gm)].map((m) => m[1]);
      const members = memberLines.map((m, i) => ({ ...m, trigger: triggers[i] ?? "" }));
      calls.push({ kind: "summary", title, user });
      const key = user;
      const attempt = (attempts.get(key) ?? 0) + 1;
      attempts.set(key, attempt);
      const result = opts.summary
        ? opts.summary({ title, user, members }, attempt)
        : {
            rules: members.length ? [{ text: "先按原句做", cites: [members[0].label] }] : [],
            more: members.slice(1).map((m) => ({ hint: "其余一条", cites: [m.label] })),
          };
      return reply(typeof result === "string" ? result : JSON.stringify(result));
    }
    const current = /^现标题：(.*)$/m.exec(user)?.[1] ?? "";
    calls.push({ kind: "title", title: current, user });
    const title = opts.title ? opts.title(current) : `新·${current}`;
    return reply(JSON.stringify({ title, split: null }));
  };
  return { titler: titlerFromChat(chat, { model: opts.model ?? "fake-knowledge", concurrency: 4 }), calls, chat };
}

function env() {
  const dir = join(base, `e${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  const clock = { t: Date.parse("2026-12-23T00:00:00Z") };
  ensureRelateWatermark(store);
  const source = (session: string | null = null): RememberBody["source"] => ({ host: "claude", session_id: session, transcript: null, anchor: null, summary: "总结夹具" });
  const put = (label: string, o: { confirmed?: boolean; session?: string; text?: string; kind?: RememberBody["kind"] } = {}): string =>
    store.remember(pid, o.session ?? null, false, {
      kind: o.kind ?? "note",
      text: o.text ?? `原句 ${label}`,
      confirmed: o.confirmed ?? false,
      origin: o.confirmed ? "manual" : "extract",
      basis: "user_directive",
      evidence: [],
      source: source(o.session ?? null),
    });
  const member = (entry: string, theme: string, op: "join" | "leave", extra: Partial<MemberBody> = {}) => {
    const p = store.project().props.get(entry)!;
    const body: MemberBody = { theme, op, project_id: pid, reason: "夹具", model: "fixture", prompt_version: "v0", input: relateInput(p), ...extra };
    store.commit([{ kind: "member", project_id: pid, session_id: null, target_id: entry, body }], () => {});
  };
  const theme = (id: string, ...entries: string[]) => entries.forEach((e, i) => member(e, id, "join", i === 0 ? { title: `主题 ${id}` } : {}));
  const derives = (): { id: string; body: DeriveBody }[] =>
    (store.workDb.prepare("SELECT id, body FROM events WHERE kind='derive' AND body IS NOT NULL ORDER BY seq").all() as { id: string; body: string }[]).map((r) => ({ id: r.id, body: JSON.parse(r.body) as DeriveBody }));
  const publish = (id: string, opts: Parameters<typeof publishKnowledge>[2] = { fence: () => {} }) => publishKnowledge(store, id, opts);
  const summarizeNow = (id: string, lines: SummaryLine[], by = { model: "fixture", prompt_version: "p0" }) => {
    const k = store.project().themes.get(id)!.knowledge!;
    return publishSummary(store, id, { lines, by }, { fence: () => {}, run: "summarize-20261223000000-aaaa", basis: k.basis });
  };
  const deps = (titler: Titler): WorkDeps => ({
    store, now: () => new Date(clock.t), chat: { chat: lineChat, model: "fake-llm" }, embedder: matterEmbed,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name), titler,
  });
  /** 后面写的条目不让关系判定和主题归属再来判（水位挪到现在）。 */
  const settle = () => intake.setMeta(store.workDb, RELATE_WATERMARK_KEY, String((store.workDb.prepare("SELECT COALESCE(MAX(seq),0) AS m FROM events").get() as { m: number }).m));
  const seeds = (count: number): string[] => {
    const ids: string[] = [];
    for (let i = 0; i < count; i++) {
      const id = `th00000${i + 1}`;
      const a = put(`a${i}`), b = put(`b${i}`), c = put(`c${i}`);
      theme(id, a, b, c);
      publish(id);
      ids.push(id);
    }
    return ids;
  };
  return { store, dir, pid, clock, put, member, theme, derives, publish, summarizeNow, deps, settle, seeds };
}

const summarizeOpts = (e: ReturnType<typeof env>, extra: Partial<build.SummarizeOptions> = {}): build.SummarizeOptions => ({ dryRun: false, home: join(e.dir, "home"), ...extra });

// ---------- 解析校验 ----------

test("解析校验：编号映射到成员 id，more 标 hint，超长/空/无引用/未知编号/正文带内部编号都拒收", () => {
  const members = [{ id: "id-a" }, { id: "id-b" }];
  const ok = readSummary({ rules: [{ text: "先做这个", cites: ["m1", "M1"] }], more: [{ hint: "其余", cites: ["m2"] }] }, members);
  assert.deepEqual(ok, { ok: true, value: [{ text: "先做这个", cites: ["id-a"] }, { text: "其余", cites: ["id-b"], hint: true }] });
  assert.equal(SUMMARY_MAX_CHARS, 200);
  assert.equal(SUMMARY_MIN_MEMBERS, 3);
  for (const bad of [
    "不是 JSON",
    {},
    { rules: [], more: [] },
    { rules: [{ text: "", cites: ["m1"] }], more: [] },
    { rules: [{ text: "x".repeat(201), cites: ["m1"] }], more: [] },
    { rules: [{ text: "看 m1 做", cites: ["m1"] }], more: [] },
    { rules: [{ text: "做法", cites: [] }], more: [] },
    { rules: [{ text: "做法", cites: ["m9"] }], more: [] },
    { rules: [{ text: "做法", cites: ["m1"] }], more: [{ hint: "", cites: ["m2"] }] },
  ]) assert.equal(readSummary(bad, members).ok, false, JSON.stringify(bad));
});

test("解析校验：vm2、M1 芯片、m9 超出成员数这类正常词不算内部编号；单独写的 m2 才算", () => {
  const members = [{ id: "a" }, { id: "b" }];
  const ok = (text: string): boolean => readSummary({ rules: [{ text, cites: ["m1"] }], more: [] }, members).ok;
  for (const text of ["用 vm2 跑沙箱脚本", "M1 芯片上要加 arch 前缀", "机型 m9 不支持", "用 gemini-m3x 前先探测"]) assert.equal(ok(text), true, text);
  for (const text of ["m2 主张先隔离", "分歧：m1/m2 认为不够", "见（m1）"]) assert.equal(ok(text), false, text);
});

test("总结第一次就等掉一半以上超时时间时不再重试：后台两次等满会顶到租约时限", async () => {
  let calls = 0;
  const slow: Chat = async () => { calls++; await new Promise((r) => setTimeout(r, 60)); return reply("不是 JSON"); };
  const members = ["甲", "乙", "丙"].map((text, i) => ({ id: `id${i}`, text, trigger: null, kind: "note", project: null, confirmed: false, conflicts: [], body: null }));
  assert.equal((await titlerFromChat(slow, { model: "fake", timeoutMs: 100 }).summarize("标题", members)).ok, false);
  assert.equal(calls, 1);
  calls = 0;
  await titlerFromChat(slow, { model: "fake", timeoutMs: 10_000 }).summarize("标题", members);
  assert.equal(calls, 2, "很快就失败的照常重试一次");
});

test("用户消息格式：第一行标题，每个成员两行（编号、种类、原句、触发）", () => {
  const msgs = buildSummaryMessages("取邮箱字段", [
    { id: "a", kind: "note", text: "取 biz_mail", trigger: "当发邮件时" },
    { id: "b", kind: "rule", text: "不要用 email", trigger: null },
  ]);
  assert.equal(msgs[0].content, SUMMARY_SYSTEM);
  assert.equal(msgs[1].content, "标题：取邮箱字段\nm1 [note] 取 biz_mail\n   触发：当发邮件时\nm2 [rule] 不要用 email\n   触发：");
});

// ---------- 后台：随新版写总结 ----------

test("后台跑真实 runWork：主题出新版时同时调标题和总结，写进版本；用户确认成员不交给总结模型；两次调用记用量", async () => {
  const e = env();
  const user = e.put("用户确认的规则", { confirmed: true });
  const a = e.put("甲"), b = e.put("乙"), c = e.put("丙"), d = e.put("丁");
  e.theme("th000001", user, a, b, c, d);
  e.settle();
  const model = fakeModel({
    summary: (info) => ({
      rules: [{ text: "先做主线", cites: [info.members[0].label, info.members[1].label] }],
      more: [{ hint: "其余补充", cites: [info.members[2].label] }],
    }),
  });
  const report = await runWork(e.deps(model.titler), DRAIN);
  assert.equal(report.knowledge.derived, 1);
  const P = e.store.project();
  const theme = P.themes.get("th000001")!;
  const members = theme.members;
  const eligible = members.filter((id) => id !== user);
  assert.equal(theme.title, "新·主题 th000001");
  assert.ok(theme.knowledge!.summary);
  assert.deepEqual(theme.knowledge!.summary, {
    lines: [
      { text: "先做主线", cites: [eligible[0], eligible[1]] },
      { text: "其余补充", cites: [eligible[2]], hint: true },
    ],
    by: { model: "fake-knowledge", prompt_version: promptVersion(SUMMARY_SYSTEM) },
    basis: theme.knowledge!.basis,
  });
  const version = e.derives().at(-1)!;
  assert.ok(version.body.points !== null && version.body.title === "新·主题 th000001");
  assert.deepEqual(version.body.summary, {
    lines: [
      { text: "先做主线", cites: [eligible[0], eligible[1]] },
      { text: "其余补充", cites: [eligible[2]], hint: true },
    ],
    by: { model: "fake-knowledge", prompt_version: promptVersion(SUMMARY_SYSTEM) },
  });
  assert.deepEqual(model.calls.map((x) => x.kind).sort(), ["summary", "title"]);
  const summaryCall = model.calls.find((x) => x.kind === "summary")!;
  assert.equal(summaryCall.user.split("\n").filter((line) => line.startsWith("m")).length, 4, "用户确认成员不交给总结模型");
  assert.ok(!summaryCall.user.includes("用户确认的规则"));
  const titleCall = model.calls.find((x) => x.kind === "title")!;
  assert.ok(titleCall.user.includes("用户确认的规则"), "标题照旧看全部成员");
  assert.deepEqual({ ...intake.budget(e.store.workDb, new Date(e.clock.t)) }, { calls: 2, tokens: 20 });
  e.store.close();
});

test("后台：总结返回坏 JSON 两次时重试一次后放弃，新版照常写、没有总结、标题照换", async () => {
  const e = env();
  e.theme("th000001", e.put("甲"), e.put("乙"), e.put("丙"));
  e.settle();
  const model = fakeModel({ summary: () => "这不是 JSON" });
  await runWork(e.deps(model.titler), DRAIN);
  const P = e.store.project();
  const theme = P.themes.get("th000001")!;
  assert.equal(theme.title, "新·主题 th000001");
  assert.equal(theme.knowledge!.summary, null);
  assert.equal(theme.dirty, false);
  const version = e.derives().at(-1)!;
  assert.ok(version.body.points !== null && version.body.title === "新·主题 th000001");
  assert.equal("summary" in version.body, false);
  assert.equal(model.calls.filter((x) => x.kind === "title").length, 1);
  assert.equal(model.calls.filter((x) => x.kind === "summary").length, 2, "坏输出重试一次");
  assert.deepEqual({ ...intake.budget(e.store.workDb, new Date(e.clock.t)) }, { calls: 3, tokens: 30 });
  e.store.close();
});

test("后台：标题模型失败不影响总结，版本照常写、带 title_failed 和总结", async () => {
  const e = env();
  e.theme("th000001", e.put("甲"), e.put("乙"), e.put("丙"));
  e.settle();
  const model = fakeModel({ title: () => { throw new Error("标题挂了"); } });
  await runWork(e.deps(model.titler), DRAIN);
  const P = e.store.project();
  const theme = P.themes.get("th000001")!;
  assert.equal(theme.title, "主题 th000001");
  assert.ok(theme.knowledge!.summary);
  const version = e.derives().at(-1)!;
  assert.ok(version.body.points !== null && version.body.title_failed === true && !("title" in version.body));
  assert.ok(version.body.summary);
  e.store.close();
});

test("后台：非用户确认成员不到 3 条不调总结模型，版本照常出", async () => {
  const e = env();
  e.theme("th000001", e.put("甲", { confirmed: true }), e.put("乙", { confirmed: true }), e.put("丙"), e.put("丁"));
  e.settle();
  const model = fakeModel();
  await runWork(e.deps(model.titler), DRAIN);
  const P = e.store.project();
  const theme = P.themes.get("th000001")!;
  assert.equal(theme.title, "新·主题 th000001");
  assert.equal(theme.knowledge!.summary, null);
  assert.equal(model.calls.filter((x) => x.kind === "summary").length, 0);
  assert.equal(model.calls.filter((x) => x.kind === "title").length, 1);
  const eligible = theme.members.map((id) => P.props.get(id)!).filter((p) => p.confirmed_by !== "user");
  assert.equal(eligible.length, 2);
  e.store.close();
});

// ---------- 读时判断 ----------

test("读时判断：全部有效（用户确认原句在前，总结与提示带依据，没总结的成员按原句补）", () => {
  const e = env();
  const user = e.put("用户确认的成员", { confirmed: true });
  const a = e.put("甲"), b = e.put("乙"), c = e.put("丙");
  e.theme("th000001", user, a, b, c);
  e.publish("th000001");
  e.summarizeNow("th000001", [
    { text: "规则一二", cites: [a, b] },
    { text: "提示丙", cites: [c], hint: true },
  ]);
  const out = summaryView(e.store.project().themes.get("th000001")!, e.store.project());
  assert.deepEqual(out, [
    { source: "原句", text: "原句 用户确认的成员", cites: [user] },
    { source: "总结", text: "规则一二", cites: [a, b] },
    { source: "提示", text: "提示丙", cites: [c] },
  ]);
  e.store.close();
});

test("读时判断：一个依据被归档，失效句子换成其它还在依据的原句；有效提示照常在前", () => {
  const e = env();
  const a = e.put("甲"), b = e.put("乙"), c = e.put("丙");
  e.theme("th000001", a, b, c);
  e.publish("th000001");
  e.summarizeNow("th000001", [
    { text: "规则甲乙", cites: [a, b] },
    { text: "提示丙", cites: [c], hint: true },
  ]);
  e.store.lifecycle("archive", a, null, {});
  const P = e.store.project();
  assert.deepEqual(P.themes.get("th000001")!.members.includes(a), false);
  assert.deepEqual(summaryView(P.themes.get("th000001")!, P), [
    { source: "提示", text: "提示丙", cites: [c] },
    { source: "原句", text: "原句 乙", cites: [b] },
  ]);
  e.store.close();
});

test("读时判断：一个依据被改写（指纹变了），整句失效并换成依据的原句", () => {
  const e = env();
  const a = e.put("甲"), b = e.put("乙"), c = e.put("丙");
  e.theme("th000001", a, b, c);
  e.publish("th000001");
  e.summarizeNow("th000001", [
    { text: "规则甲乙", cites: [a, b] },
    { text: "提示丙", cites: [c], hint: true },
  ]);
  e.store.commit([{ kind: "detail", project_id: e.pid, session_id: null, target_id: b, body: { body: "补充改写后的详情" } }], () => {});
  const P = e.store.project();
  assert.ok(P.props.get(b)!.fp !== P.themes.get("th000001")!.knowledge!.summary!.basis[b]);
  assert.deepEqual(summaryView(P.themes.get("th000001")!, P), [
    { source: "提示", text: "提示丙", cites: [c] },
    { source: "原句", text: "原句 甲", cites: [a] },
    { source: "原句", text: "原句 乙", cites: [b] },
  ]);
  e.store.close();
});

test("读时判断：一个依据变成与代码不符，整句失效并换成依据的原句", () => {
  const e = env();
  const a = e.put("甲"), b = e.put("乙"), c = e.put("丙");
  e.theme("th000001", a, b, c);
  e.publish("th000001");
  e.summarizeNow("th000001", [
    { text: "规则甲乙", cites: [a, b] },
    { text: "提示丙", cites: [c], hint: true },
  ]);
  e.store.commit([{ kind: "verify", project_id: e.pid, session_id: null, target_id: b, body: { outcome: "contradicted", head: "abcdef1", refs: [], model: "fake-verify" } }], () => {});
  const P = e.store.project();
  assert.ok(P.props.get(b)!.stale);
  assert.deepEqual(summaryView(P.themes.get("th000001")!, P), [
    { source: "提示", text: "提示丙", cites: [c] },
    { source: "原句", text: "原句 甲", cites: [a] },
    { source: "原句", text: "原句 乙", cites: [b] },
  ]);
  e.store.close();
});

test("读时判断：有成员没被任何一句覆盖，按原句补在最后且同一条目原句只出一次", () => {
  const e = env();
  const a = e.put("甲"), b = e.put("乙"), c = e.put("丙");
  e.theme("th000001", a, b, c);
  e.publish("th000001");
  e.summarizeNow("th000001", [{ text: "规则甲乙", cites: [a, b] }]);
  const out = summaryView(e.store.project().themes.get("th000001")!, e.store.project());
  assert.deepEqual(out, [
    { source: "总结", text: "规则甲乙", cites: [a, b] },
    { source: "原句", text: "原句 丙", cites: [c] },
  ]);
  e.store.close();
});

test("读时判断：没有总结时等于全部成员原句，用户确认的排最前", () => {
  const e = env();
  const a = e.put("甲"), b = e.put("乙"), c = e.put("丙", { confirmed: true });
  e.theme("th000001", a, b, c);
  e.publish("th000001");
  const P = e.store.project();
  const theme = P.themes.get("th000001")!;
  assert.equal(theme.knowledge!.summary, null);
  assert.deepEqual(summaryView(theme, P), [c, ...theme.members.filter((id) => id !== c)].map((id) => ({ source: "原句", text: P.props.get(id)!.text, cites: [id] })));
  e.store.close();
});

test("读时判断：失效句子的依据全被归档时不产出原句；用户确认原句与替换原句不重复", () => {
  const e = env();
  const user = e.put("用户确认的成员", { confirmed: true });
  const a = e.put("甲"), b = e.put("乙"), c = e.put("丙");
  e.theme("th000001", user, a, b, c);
  e.publish("th000001");
  e.summarizeNow("th000001", [
    { text: "规则含用户与甲", cites: [user, a] },
    { text: "规则甲乙", cites: [a, b] },
  ]);
  e.store.lifecycle("archive", a, null, {});
  e.store.lifecycle("archive", b, null, {});
  const P = e.store.project();
  assert.deepEqual(summaryView(P.themes.get("th000001")!, P), [
    { source: "原句", text: "原句 用户确认的成员", cites: [user] },
    { source: "原句", text: "原句 丙", cites: [c] },
  ]);
  e.store.close();
});

// ---------- --summarize 批量补写 ----------

test("--summarize：预演不写库不调模型；真跑写带运行编号的总结事件；重跑跳过；ab revert 后总结消失、标题和要点不变", async () => {
  const e = env();
  const ids = e.seeds(3);
  const titles = ids.map((id) => e.store.project().themes.get(id)!.title);
  const points = ids.map((id) => e.store.project().themes.get(id)!.knowledge!.points);
  const beforeEvents = e.derives().length;
  const model = fakeModel();

  const dry = await build.runKnowledgeSummarize({ store: e.store, now: () => new Date(e.clock.t), titler: model.titler }, summarizeOpts(e, { dryRun: true }));
  assert.deepEqual([dry.pending, dry.skipped, dry.selected, dry.written, dry.run], [3, 0, 3, 0, null]);
  assert.equal(e.derives().length, beforeEvents, "预演不写库");
  assert.equal(model.calls.length, 0, "预演不调模型");

  const r = await build.runKnowledgeSummarize({ store: e.store, now: () => new Date(e.clock.t), titler: model.titler }, summarizeOpts(e, { limit: 5, concurrency: 2 }));
  assert.match(r.run!, /^summarize-\d{14}-[0-9a-f]{4}$/);
  assert.deepEqual([r.pending, r.selected, r.written, r.failed, r.stale, r.errors, r.calls, r.concurrency], [3, 3, 3, 0, 0, 0, 3, 2]);
  assert.ok(r.file);
  assert.equal(readFileSync(r.file!, "utf8").includes("先按原句做"), false, "运行报告里不放总结正文");
  assert.equal(JSON.stringify(JSON.parse(readFileSync(r.file!, "utf8"))).includes("先按原句做"), false);
  assert.ok(r.themes.every((x) => x.outcome === "written" && x.lines === 3 && typeof x.ms === "number" && !JSON.stringify(x).includes("先按原句做")));
  for (const id of ids) {
    const theme = e.store.project().themes.get(id)!;
    assert.ok(theme.knowledge!.summary);
    assert.equal(theme.knowledge!.summary!.by.model, "fake-knowledge");
    assert.equal(theme.knowledge!.summary!.lines.length, 3);
    const last = e.derives().at(-1)!;
    assert.equal(last.body.points, null);
    assert.ok(last.body.of);
    assert.ok(last.body.summary);
    assert.equal(last.body.run, r.run);
  }
  assert.deepEqual(ids.map((id) => e.store.project().themes.get(id)!.knowledge!.points), points, "要点不变");
  assert.deepEqual(ids.map((id) => e.store.project().themes.get(id)!.title), titles, "标题不变");

  const callsAfter = model.calls.length;
  const again = await build.runKnowledgeSummarize({ store: e.store, now: () => new Date(e.clock.t), titler: model.titler }, summarizeOpts(e));
  assert.deepEqual([again.pending, again.selected, again.skipped, again.written, again.run], [0, 0, 3, 0, null]);
  assert.equal(model.calls.length, callsAfter, "重跑跳过已写好的，不再调模型");

  revertRun(e.store, r.run!, "测试撤销总结");
  for (const id of ids) {
    const theme = e.store.project().themes.get(id)!;
    assert.equal(theme.knowledge!.summary, null, "撤销后总结消失");
    assert.deepEqual(theme.knowledge!.points, points[ids.indexOf(id)], "要点不变");
    assert.equal(theme.title, titles[ids.indexOf(id)], "标题不变");
  }
  e.store.close();
});

test("--summarize：只换标题的事件不顶掉总结，反过来总结事件也不改标题", async () => {
  const e = env();
  const [t1, t2] = e.seeds(2);
  const titleA = fakeModel({ model: "title-a" });
  const retitleA = await build.runKnowledgeRetitle({ store: e.store, now: () => new Date(e.clock.t), titler: titleA.titler }, { dryRun: false, home: join(e.dir, "home") });
  assert.deepEqual([retitleA.changed], [2]);
  const summaryModel = fakeModel();
  const summ = await build.runKnowledgeSummarize({ store: e.store, now: () => new Date(e.clock.t), titler: summaryModel.titler }, summarizeOpts(e));
  assert.deepEqual([summ.written, summ.failed], [2, 0]);
  for (const id of [t1, t2]) {
    const theme = e.store.project().themes.get(id)!;
    assert.equal(theme.title, `新·主题 ${id}`);
    assert.ok(theme.knowledge!.summary);
  }
  const summaryBefore = new Map([t1, t2].map((id) => [id, structuredClone(e.store.project().themes.get(id)!.knowledge!.summary)]));
  const titleB = fakeModel({ model: "title-b" });
  const retitleB = await build.runKnowledgeRetitle({ store: e.store, now: () => new Date(e.clock.t), titler: titleB.titler }, { dryRun: false, home: join(e.dir, "home") });
  assert.deepEqual([retitleB.changed], [2]);
  for (const id of [t1, t2]) {
    const theme = e.store.project().themes.get(id)!;
    assert.equal(theme.title, `新·新·主题 ${id}`);
    assert.deepEqual(theme.knowledge!.summary, summaryBefore.get(id), "只换标题不顶掉总结");
  }
  e.store.close();
});

test("--summarize：脏主题跳过留给后台；模型或提示词版本不同会重写；没被引用的成员不算校验失败", async () => {
  const e = env();
  const clean = e.seeds(1)[0];
  const d = e.put("脏主题甲"), d2 = e.put("脏主题乙"), d3 = e.put("脏主题丙");
  e.theme("th000002", d, d2, d3);
  e.publish("th000002");
  const dirtyMember = d2;
  e.store.lifecycle("archive", dirtyMember, null, {});
  const model = fakeModel();
  const r = await build.runKnowledgeSummarize({ store: e.store, now: () => new Date(e.clock.t), titler: model.titler }, summarizeOpts(e));
  assert.deepEqual([r.pending, r.selected, r.skipped, r.written], [1, 1, 1, 1]);
  assert.equal(model.calls.length, 1);
  assert.ok(e.store.project().themes.get(clean)!.knowledge!.summary);
  assert.equal(e.store.project().themes.get("th000002")!.knowledge!.summary, null, "脏主题留给后台");
  const other = fakeModel({ model: "other-model" });
  const r2 = await build.runKnowledgeSummarize({ store: e.store, now: () => new Date(e.clock.t), titler: other.titler }, summarizeOpts(e));
  assert.deepEqual([r2.selected, r2.written], [1, 1]);
  assert.equal(e.store.project().themes.get(clean)!.knowledge!.summary!.by.model, "other-model");
  e.store.close();
});

// ---------- 钉回与清除 ----------

test("钉回上一版：拿到上一版的总结；上一版没有总结就是没有（不往更早版本找）", async () => {
  const e = env();
  const a = e.put("甲"), b = e.put("乙"), c = e.put("丙");
  e.theme("th000001", a, b, c);
  e.publish("th000001");
  const model = fakeModel({ summary: (info) => ({ rules: [{ text: "第一版总结", cites: [info.members[0].label] }], more: [] }) });
  await build.runKnowledgeSummarize({ store: e.store, now: () => new Date(e.clock.t), titler: model.titler }, summarizeOpts(e));
  const v1 = e.store.project().themes.get("th000001")!.knowledge!;
  assert.ok(v1.summary);
  const d = e.put("丁");
  e.member(d, "th000001", "join");
  e.publish("th000001");
  assert.equal(e.store.project().themes.get("th000001")!.knowledge!.summary, null, "新版没写总结就是没有，不沿用旧版");
  pinPreviousKnowledge(e.store, "th000001");
  const pinned = e.store.project().themes.get("th000001")!;
  assert.equal(pinned.knowledge!.pinned, true);
  assert.deepEqual(pinned.knowledge!.summary, v1.summary, "钉回版取被钉那一版的总结");

  // 另一个主题：上一版没有总结
  const f = env();
  const x = f.put("甲"), y = f.put("乙"), z = f.put("丙");
  f.theme("th000001", x, y, z);
  f.publish("th000001");
  const w = f.put("丁");
  f.member(w, "th000001", "join");
  f.publish("th000001");
  const m2 = fakeModel({ summary: (info) => ({ rules: [{ text: "第二版总结", cites: [info.members[0].label] }], more: [] }) });
  await build.runKnowledgeSummarize({ store: f.store, now: () => new Date(f.clock.t), titler: m2.titler }, summarizeOpts(f));
  assert.ok(f.store.project().themes.get("th000001")!.knowledge!.summary);
  pinPreviousKnowledge(f.store, "th000001");
  assert.equal(f.store.project().themes.get("th000001")!.knowledge!.summary, null, "上一版没有总结就是没有");
  f.store.close();
  e.store.close();
});

test("读时判断与补写：钉回旧版后旧总结依据已变，--summarize 视为有句子已失效并重写", async () => {
  const e = env();
  const a = e.put("甲"), b = e.put("乙"), c = e.put("丙");
  e.theme("th000001", a, b, c);
  e.publish("th000001");
  const ordered = e.store.project().themes.get("th000001")!.members;
  const aLabel = `m${ordered.indexOf(a) + 1}`;
  const first = fakeModel({ summary: () => ({ rules: [{ text: "旧总结", cites: [aLabel] }], more: [] }) });
  await build.runKnowledgeSummarize({ store: e.store, now: () => new Date(e.clock.t), titler: first.titler }, summarizeOpts(e));
  e.store.lifecycle("tag", a, null, { on_demand: true });
  const d = e.put("丁");
  e.member(d, "th000001", "join");
  e.publish("th000001");
  pinPreviousKnowledge(e.store, "th000001");
  const P = e.store.project();
  const pinned = P.themes.get("th000001")!;
  assert.ok(pinned.knowledge!.summary);
  assert.equal(summaryOutdated(pinned, P, first.titler.summaryBy), true, "钉回的旧总结有句子已失效");
  const second = fakeModel({ summary: (info) => ({ rules: [{ text: "新总结", cites: [info.members[0].label] }], more: [] }) });
  const r = await build.runKnowledgeSummarize({ store: e.store, now: () => new Date(e.clock.t), titler: second.titler }, summarizeOpts(e));
  assert.deepEqual([r.pending, r.selected, r.written], [1, 1, 1]);
  assert.equal(e.store.project().themes.get("th000001")!.knowledge!.summary!.lines[0].text, "新总结");
  e.store.close();
});

test("清除一个来源会话后，相关总结从库里和 store.db 正文里消失", async () => {
  const e = env();
  const needle = "SENT_总结句子不能留下";
  const a = e.put("甲", { session: "sess-A" });
  const b = e.put("乙", { session: "sess-B" });
  const c = e.put("丙", { session: "sess-C" });
  e.theme("th000001", b, a, c);
  e.publish("th000001");
  const model = fakeModel({ summary: (info) => ({ rules: [{ text: needle, cites: [info.members[0].label, info.members[1].label] }], more: [] }) });
  await build.runKnowledgeSummarize({ store: e.store, now: () => new Date(e.clock.t), titler: model.titler }, summarizeOpts(e));
  const residue = () => Number((e.store.workDb.prepare("SELECT count(*) AS n FROM events WHERE kind LIKE '%' AND body LIKE ?").get(`%${needle}%`) as { n: number }).n);
  assert.ok(residue() > 0, "夹具先有总结正文");
  assert.ok(e.store.project().themes.get("th000001")!.knowledge!.summary);
  purge(e.store, e.dir, "sess-A", { dropBackups: true });
  assert.equal(residue(), 0, "事件表没有总结正文");
  assert.equal(e.store.project().themes.get("th000001")!.knowledge!.summary, null, "相关总结从投影里消失");
  e.store.close();
  const buf = readFileSync(join(e.dir, "store.db"));
  assert.equal(buf.includes(Buffer.from(needle)), false, "store.db 正文里搜不到那句话");
});

test("读时判断：被任一评判模型判 wrong 的依据，引用它的句子失效并换成依据原句", () => {
  const e = env();
  const a = e.put("甲"), b = e.put("乙"), c = e.put("丙");
  e.theme("th000001", a, b, c);
  e.publish("th000001");
  e.summarizeNow("th000001", [
    { text: "规则甲乙", cites: [a, b] },
    { text: "提示丙", cites: [c], hint: true },
  ]);
  const P = e.store.project();
  assert.deepEqual(summaryView(P.themes.get("th000001")!, P, new Set([b])), [
    { source: "提示", text: "提示丙", cites: [c] },
    { source: "原句", text: "原句 甲", cites: [a] },
    { source: "原句", text: "原句 乙", cites: [b] },
  ]);
  e.store.close();
});

test("记账：path='summary' 只算送到过，不算实盘采纳，也不算注入次数降级依据", () => {
  const e = env();
  const draft = e.put("只有总结送到的草稿");
  const now = new Date(e.clock.t);
  const db = e.store.workDb;
  const ins = db.prepare("INSERT INTO inject_log(ts,host,session_id,prop_id,path,cited,failed) VALUES(?,?,?,?,?,?,0)");
  for (const sid of ["s1", "s2"]) ins.run(now.toISOString(), "pi", sid, draft, "summary", 1);
  const promoted = runLifecyclePass(e.store, { now });
  assert.equal(promoted.promotedAdoption.some((x) => x.id === draft), false, "summary 引用不算实盘采纳");
  assert.equal(e.store.project().props.get(draft)!.confirmed, false);

  setCite(db, true);
  const machine = e.put("机器确认的老条目");
  e.store.commit([{ kind: "confirm", project_id: e.pid, session_id: null, target_id: machine, body: { by: "corroboration", sessions: ["x", "y"] } }], () => {});
  db.prepare("UPDATE events SET ts=? WHERE id=?").run(new Date(now.getTime() - 61 * 86_400_000).toISOString(), machine);
  for (let i = 0; i < 5; i++) ins.run(new Date(now.getTime() - i * 86_400_000).toISOString(), "pi", `m${i}`, machine, "summary", 0);
  const demoted = runLifecyclePass(e.store, { now });
  assert.equal(demoted.demotedToOnDemand.some((x) => x.id === machine), false, "summary 行不算注入次数");
  e.store.close();
});

test("清除会话按 prop_id 删掉 summary_checks 相关行，其他条目的留存", () => {
  const e = env();
  const a = e.put("甲", { session: "sess-A" });
  const b = e.put("乙", { session: "sess-B" });
  const c = e.put("丙", { session: "sess-C" });
  e.theme("th000001", b, a, c);
  e.publish("th000001");
  const ins = e.store.workDb.prepare("INSERT INTO summary_checks(event_id,prop_id,judge,verdict,ts) VALUES(?,?,?,?,?)");
  ins.run("evt-1", a, "judge-a", "wrong", new Date(e.clock.t).toISOString());
  ins.run("evt-1", b, "judge-a", "enough", new Date(e.clock.t).toISOString());
  purge(e.store, e.dir, "sess-A", { dropBackups: true });
  const left = e.store.workDb.prepare("SELECT prop_id FROM summary_checks").all() as { prop_id: string }[];
  assert.deepEqual(left.map((r) => r.prop_id), [b]);
  e.store.close();
});

test("summarizableMembers 只保留有效成员里非用户确认的；模型消息和判断共用这个口径", () => {
  const e = env();
  const u = e.put("用户确认", { confirmed: true });
  const a = e.put("甲"), b = e.put("乙");
  e.theme("th000001", u, a, b);
  const P = e.store.project();
  const theme = P.themes.get("th000001")!;
  const eligible = summarizableMembers(theme.members.map((id) => P.props.get(id)!));
  assert.deepEqual(eligible.map((p) => p.id).sort(), [a, b].sort());
  e.store.close();
});

test("fix review 7：当前总结版本有被判 wrong 的依据时补写候选包含该主题并重写", async () => {
  const e = env();
  const id = e.seeds(1)[0];
  const model = fakeModel();
  const theme0 = e.store.project().themes.get(id)!;
  e.summarizeNow(id, [{ text: "按旧总结做", cites: [theme0.members[0]] }], model.titler.summaryBy);
  const event0 = e.store.project().themes.get(id)!.knowledge!.summary_event_id!;
  e.store.workDb.prepare("INSERT INTO summary_checks(event_id,prop_id,judge,verdict,ts) VALUES(?,?,?,?,?)").run(event0, theme0.members[0], "judge-x", "wrong", new Date(e.clock.t).toISOString());
  const derivesBefore = e.derives().length;
  const r = await build.runKnowledgeSummarize({ store: e.store, now: () => new Date(e.clock.t), titler: model.titler }, summarizeOpts(e));
  assert.deepEqual([r.pending, r.selected, r.written], [1, 1, 1]);
  assert.ok(e.derives().length > derivesBefore, "写了新的总结事件");
  assert.notEqual(e.store.project().themes.get(id)!.knowledge!.summary_event_id, event0);
  e.store.close();
});

test("fix review 8：summaryCheckCandidates 跳过 theme.dirty 的主题", async () => {
  const e = env();
  const [clean, dirty] = e.seeds(2);
  for (const id of [clean, dirty]) {
    const t = e.store.project().themes.get(id)!;
    e.summarizeNow(id, [{ text: `总结-${id}`, cites: [t.members[0]] }]);
  }
  // 给脏主题加一个新成员：知识还是旧版（只有 3 条依据），主题已标脏
  const added = e.put("后来加入的成员");
  e.member(added, dirty, "join");
  const dirtyTheme = e.store.project().themes.get(dirty)!;
  assert.equal(dirtyTheme.dirty, true);
  assert.equal(dirtyTheme.members.includes(added), true);
  const deliveredProp = dirtyTheme.knowledge!.summary!.lines[0].cites[0];
  e.store.workDb.prepare("INSERT INTO inject_log(ts,host,session_id,prop_id,path,cited,failed) VALUES(?,?,?,?,?,?,0)").run(new Date(e.clock.t).toISOString(), "pi", "probe", deliveredProp, "summary", 0);
  const sent: string[] = [];
  const chat: Chat = async (msgs) => {
    const user = msgs[1].content ?? "";
    sent.push(user);
    const labels = [...user.matchAll(/^m(\d+) \[/gm)].map((m) => `m${m[1]}`);
    return reply(JSON.stringify({ items: labels.map((label) => ({ id: label, v: "enough" })) }));
  };
  const report = await runSummaryChecks({ store: e.store, now: () => new Date(e.clock.t), chat, concurrency: 1, judge: "judge-x" }, { sample: 1 });
  assert.equal(report.selected, 1);
  assert.equal(sent.length, 1);
  assert.match(sent[0], /主题 th|总结/);
  assert.ok(!sent[0].includes(dirty) && !sent[0].includes("后来加入的成员"), "脏主题不送评判");
  const rows = e.store.workDb.prepare("SELECT DISTINCT event_id FROM summary_checks WHERE judge='judge-x'").all() as { event_id: string }[];
  assert.deepEqual(rows.map((r) => r.event_id), [e.store.project().themes.get(clean)!.knowledge!.summary_event_id]);
  e.store.close();
});
