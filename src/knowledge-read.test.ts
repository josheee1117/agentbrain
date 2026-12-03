/**
 * 知识层读路径（单 41，设计 §5.7"读路径"）：brief 逐要点资格、search 先列知识、inbox 知识更新、按主题回退。
 * 函数级用确定的内存库和可控时钟；CLI 级起真 ab 子进程读写临时库（不调模型：没配向量时 search 降级成全文）。
 * 运行：node --test src/knowledge-read.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store } from "./store.ts";
import { relateInput, type MemberBody, type PropKind, type RememberBody, type Scene } from "./l2.ts";
import { knowledgeTodo, pinPreviousKnowledge, publishKnowledge } from "./knowledge.ts";
import { knowledgeUpdates } from "./knowledge-read.ts";
import { brief } from "./brief.ts";
import { themesOfScenes } from "./knowledge-read.ts";
import { purge } from "./admin.ts";
import { logInjections, parseAbUsed, scanSession, setCite } from "./telemetry.ts";
import { runLifecyclePass } from "./lifecycle.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "ab-kread-")));
const repos = join(dir, "pm/repos");
const alpha = join(dir, "alpha");
for (const d of [repos, alpha]) mkdirSync(d, { recursive: true });
writeFileSync(join(repos, "alpha.md"), `- 路径：\`${alpha}\`\n`);
process.env.AB_REGISTRY = repos;
process.env.HOME = dir;

const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "单 41" };

interface PutOpts { kind?: PropKind; confirmed?: boolean; scenes?: Scene[]; onDemand?: boolean; trigger?: string; global?: boolean; forWorkers?: boolean }

function mk(store: Store) {
  const pid = store.ensureProject("alpha");
  const put = (text: string, o: PutOpts = {}): string => {
    const id = store.remember(o.global ? null : pid, null, false, {
      kind: o.kind ?? "pitfall", text, ...(o.trigger ? { trigger: o.trigger } : {}), ...(o.scenes ? { scenes: o.scenes } : {}),
      confirmed: o.confirmed ?? true, origin: "manual", basis: "user_directive", evidence: [], source, ...(o.forWorkers ? { for_workers: true } : {}),
    });
    if (o.onDemand) store.lifecycle("tag", id, null, { on_demand: true });
    return id;
  };
  const join_ = (entry: string, theme: string, title?: string) => {
    const p = store.project().props.get(entry)!;
    const body: MemberBody = { theme, op: "join", project_id: p.project_id, reason: "夹具", model: "fixture", prompt_version: "v0", input: relateInput(p), ...(title ? { title } : {}) };
    store.commit([{ kind: "member", project_id: p.project_id, session_id: null, target_id: entry, body }], () => {});
  };
  const theme = (id: string, title: string, ...entries: string[]) => entries.forEach((e, i) => join_(e, id, i === 0 ? title : undefined));
  const publishAll = () => { for (const t of knowledgeTodo(store.project())) publishKnowledge(store, t.id, { fence: () => {} }); };
  const duplicate = (from: string, to: string) => {
    const p = store.project().props.get(from)!;
    store.commit([{ kind: "relate", project_id: p.project_id, session_id: null, target_id: from, body: { outcome: "duplicate", target: to, reason: "夹具", model: "fixture", input: relateInput(p) } }], () => {});
  };
  return { pid, put, join_, theme, publishAll, duplicate };
}

const lineOf = (out: string, text: string) => out.split("\n").find((l) => l.includes(text));

// ---------- brief 逐要点资格 ----------

test("brief：合格要点以知识行出现，引用它的条目不再单独重复；普通会话和 --worker 各一次，按需条目经主题回流为 0", () => {
  const store = new Store(":memory:", ":memory:");
  const k = mk(store);
  const a = k.put("坑甲 重试要幂等", { trigger: "仅生产环境" });
  const b = k.put("坑乙 超时要写日志");
  const od = k.put("坑丙 按需的长尾坑", { onDemand: true });
  k.put("子代理规则 写完跑测试", { kind: "rule", global: true, forWorkers: true });
  k.theme("th000001", "重试与超时", a, b, od);
  k.publishAll();
  for (const worker of [false, true]) {
    const out = brief(store, alpha, undefined, worker);
    assert.match(out, /- \[[0-9a-f]{8}\] 坑甲 重试要幂等（条件：仅生产环境）/, `worker=${worker}`);
    assert.match(out, /- \[[0-9a-f]{8}\] 坑乙 超时要写日志/);
    assert.equal(out.split("坑甲 重试要幂等").length - 1, 1, "已经以要点出现的条目不再单独重复出现");
    assert.equal(out.split("坑乙 超时要写日志").length - 1, 1);
    assert.ok(out.includes(`- [${a.slice(0, 8)}] 坑甲`), "行头是条目短 ID，采纳记录对得上");
    assert.match(out, /（主题 th000001）/, "行尾保留主题下钻");
    assert.doesNotMatch(out, /坑丙|按需的长尾坑/, "按需条目经主题回流为 0");
  }
  assert.match(brief(store, alpha, undefined, true), /子代理规则 写完跑测试/);
  store.close();
});

test("brief：改按需标签立即再读，结果随之变化（要点退回合格条目的原文，主题标脏时照常用上一版）", () => {
  const store = new Store(":memory:", ":memory:");
  const k = mk(store);
  const a = k.put("坑甲 重试要幂等");
  const b = k.put("坑乙 超时要写日志");
  k.theme("th000001", "重试与超时", a, b);
  k.publishAll();
  const before = brief(store, alpha, undefined, false);
  assert.match(before, /- \[[0-9a-f]{8}\] 坑乙 超时要写日志/);
  store.lifecycle("tag", b, null, { on_demand: true }); // 主题这时是脏的，还没重算
  assert.equal(store.project().themes.get("th000001")!.dirty, true);
  const after = brief(store, alpha, undefined, false);
  assert.doesNotMatch(after, /坑乙/, "按需条目立刻退出，不用等主题重算");
  assert.match(after, /- \[[0-9a-f]{8}\] 坑甲 重试要幂等/, "合格要点照常用上一版");
  store.lifecycle("tag", b, null, { on_demand: false });
  assert.match(brief(store, alpha, undefined, false), /- \[[0-9a-f]{8}\] 坑乙 超时要写日志/, "改回来立刻恢复");
  store.close();
});

test("brief：要点混了合格与不合格依据（重复组里一条按需）时不进 brief，改交其中合格的 L2 原文", () => {
  const store = new Store(":memory:", ":memory:");
  const k = mk(store);
  const a = k.put("坑甲 同一件事说法一");
  const b = k.put("坑乙 同一件事说法二", { onDemand: true });
  const c = k.put("坑丙 另一件事");
  k.theme("th000001", "同一件事", a, b, c);
  k.duplicate(b, a);
  k.publishAll();
  const pts = store.project().themes.get("th000001")!.knowledge!.points;
  assert.ok(pts.some((p) => p.cites.includes(a) && p.cites.includes(b)), "夹具：a、b 在同一个要点里");
  const out = brief(store, alpha, undefined, false);
  assert.match(out, new RegExp(`- \\[${a.slice(0, 8)}\\] 坑甲`), "合格的 a 交原文");
  assert.doesNotMatch(out, /坑乙/, "不合格的 b 不出现");
  assert.match(out, /- \[[0-9a-f]{8}\] 坑丙 另一件事/, "全合格的要点仍是知识行");
  store.close();
});

test("brief --scene code：只出场景含 code 或全阶段的要点", () => {
  const store = new Store(":memory:", ":memory:");
  const k = mk(store);
  const code = k.put("坑甲 开发要点", { scenes: ["code"] });
  const design = k.put("坑乙 设计要点", { scenes: ["design"] });
  const all = k.put("坑丙 全阶段要点");
  k.theme("th000001", "开发", code);
  k.theme("th000002", "设计", design);
  k.theme("th000003", "通用", all);
  k.publishAll();
  const out = brief(store, alpha, undefined, false, [], ["code"]);
  assert.match(out, /- \[[0-9a-f]{8}\] 坑甲 开发要点/);
  assert.match(out, /- \[[0-9a-f]{8}\] 坑丙 全阶段要点/);
  assert.doesNotMatch(out, /坑乙|th000002/);
  const plain = brief(store, alpha, undefined, false);
  assert.doesNotMatch(plain, /th000001|th000002|坑甲|坑乙/, "不给场景时带场景的要点不出现");
  assert.match(plain, /th000003/);
  store.close();
});

test("brief：没有知识时输出不变；未确认依据的要点不进（资格不放宽）", () => {
  const store = new Store(":memory:", ":memory:");
  const k = mk(store);
  const a = k.put("坑甲 已确认");
  const u = k.put("坑乙 未确认草稿", { confirmed: false });
  const bare = brief(store, alpha, undefined, false);
  k.theme("th000001", "混合", a, u);
  k.duplicate(u, a); // 同一个要点：依据里有未确认的
  k.publishAll();
  const out = brief(store, alpha, undefined, false);
  assert.doesNotMatch(out, /坑乙 未确认草稿/);
  assert.match(out, new RegExp(`- \\[${a.slice(0, 8)}\\] 坑甲 已确认`), "要点依据里有未确认的不进，已确认的 a 交原文");
  assert.equal(out.includes("th000001"), false);
  assert.equal(bare.includes("th000001"), false);
  store.close();
});

// ---------- inbox：知识更新 ----------

test("知识更新：最近 N 天出了新版的主题，一行写增删了几个要点；老版本和核对事件不算", () => {
  const store = new Store(":memory:", ":memory:");
  const k = mk(store);
  const a = k.put("坑甲 一");
  const b = k.put("坑乙 二");
  k.theme("th000001", "重试", a, b);
  k.publishAll();
  const first = knowledgeUpdates(store.project(), new Date(), () => true);
  assert.deepEqual(first.map((u) => [u.theme, u.created, u.points, u.added, u.removed]), [["th000001", true, 2, 2, 0]]);
  const c = k.put("坑丙 三");
  k.join_(c, "th000001");
  k.publishAll();
  const second = knowledgeUpdates(store.project(), new Date(), () => true);
  assert.deepEqual(second.map((u) => [u.created, u.points, u.added, u.removed]), [[false, 3, 1, 0]]);
  store.lifecycle("tag", a, null, { on_demand: true }); // 只改标签：核对事件，不出新版
  k.publishAll();
  const afterTag = knowledgeUpdates(store.project(), new Date(), () => true);
  assert.deepEqual(afterTag.map((u) => [u.points, u.added, u.removed]), [[3, 1, 0]], "核对事件不改最近一版，增删仍是上一次新版的");
  assert.deepEqual(knowledgeUpdates(store.project(), new Date(Date.now() + 8 * 86_400_000), () => true), [], "8 天后不再通知");
  assert.deepEqual(knowledgeUpdates(store.project(), new Date(), () => false), [], "范围外不通知");
  store.close();
});

// ---------- 按主题回退 ----------

test("回退：钉回上一版，brief 用上一版；成员或内容变化后自动恢复重算，不是永久钉住", () => {
  const store = new Store(":memory:", ":memory:");
  const k = mk(store);
  const a = k.put("坑甲 一");
  const b = k.put("坑乙 二");
  k.theme("th000001", "重试", a, b);
  k.publishAll();
  const c = k.put("坑丙 三");
  k.join_(c, "th000001");
  k.publishAll();
  assert.equal(store.project().themes.get("th000001")!.knowledge!.points.length, 3);
  const pinned = pinPreviousKnowledge(store, "th000001");
  assert.equal(pinned.points, 2);
  assert.ok(pinned.missing.some((m) => m.includes(c.slice(0, 8))), "上一版没覆盖新成员，提示但不拦");
  let t = store.project().themes.get("th000001")!;
  assert.deepEqual([t.knowledge!.points.length, t.knowledge!.pinned, t.dirty], [2, true, false], "钉回后不脏，用上一版");
  const out = brief(store, alpha, undefined, false);
  assert.match(out, /- \[[0-9a-f]{8}\] 坑甲 一/);
  assert.match(out, new RegExp(`- \\[${c.slice(0, 8)}\\] 坑丙 三`), "没被上一版覆盖的新成员照常以原文出现");
  assert.equal(knowledgeTodo(store.project()).length, 0, "不会被后台马上重算掉");
  // 依据下次变化：成员 fp 变了，主题标脏，后台重算出包含新成员的新版
  store.lifecycle("tag", a, null, { on_demand: true });
  t = store.project().themes.get("th000001")!;
  assert.equal(t.dirty, true);
  k.publishAll();
  t = store.project().themes.get("th000001")!;
  assert.deepEqual([t.knowledge!.points.length, t.knowledge!.pinned, t.dirty], [3, false, false], "自动恢复重算");
  store.close();
});

test("回退：没有上一版、上一版引用了已退出的条目都拒绝，不写事件", () => {
  const store = new Store(":memory:", ":memory:");
  const k = mk(store);
  const a = k.put("坑甲 一");
  const b = k.put("坑乙 二");
  k.theme("th000001", "重试", a, b);
  k.publishAll();
  const derives = () => (store.workDb.prepare("SELECT count(*) AS n FROM events WHERE kind='derive'").get() as { n: number }).n;
  assert.throws(() => pinPreviousKnowledge(store, "th000001"), /没有可回退的上一版/);
  assert.throws(() => pinPreviousKnowledge(store, "th0nope"), /找不到主题/);
  const c = k.put("坑丙 三");
  k.join_(c, "th000001");
  k.publishAll();
  store.lifecycle("archive", b, null);
  const before = derives();
  assert.throws(() => pinPreviousKnowledge(store, "th000001"), /不能钉回/);
  assert.equal(derives(), before);
  store.close();
});

// ---------- CLI：search 先知识后条目、ab knowledge revert、ab inbox ----------

function cliEnv() {
  const root = join(dir, `cli${Math.random().toString(36).slice(2, 8)}`);
  const home = join(root, "ab");
  mkdirSync(home, { recursive: true });
  const env = { ...process.env, AB_HOME: home, AGENTBRAIN_HOME: home, AB_REGISTRY: repos, HOME: root };
  const ab = (args: string[]) => new Promise<{ out: string; err: string; code: number }>((resolve) => {
    const c = spawn(process.execPath, [join(import.meta.dirname, "cli.ts"), ...args], { cwd: alpha, env });
    let out = "", err = "";
    c.stdout.on("data", (d) => (out += d));
    c.stderr.on("data", (d) => (err += d));
    c.on("close", (code) => resolve({ out, err, code: code ?? -1 }));
    c.stdin.end("");
  });
  const open = () => new Store(join(home, "store.db"), join(home, "index.db"));
  return { ab, open };
}

test("ab search：先列主题（每条一行：id、标题、要点数，标脏时更新中），再按一行一条列条目；成员全失效的主题不出现", async () => {
  const c = cliEnv();
  const s = c.open();
  const k = mk(s);
  const a = k.put("邮箱字段要读 biz_mail 不读 email");
  const b = k.put("邮箱取数顺序先 biz_mail 再手机号兜底");
  const gone = k.put("邮箱旧口径已失效");
  const d = k.put("邮箱的另一个主题成员");
  k.theme("th000001", "取用户邮箱的字段", a, b);
  k.theme("th000002", "旧邮箱口径", gone);
  k.theme("th000003", "邮箱第三主题", d);
  k.publishAll();
  s.lifecycle("archive", gone, null);
  s.lifecycle("tag", d, null, { on_demand: true }); // th000003 标脏
  s.close();
  const r = await c.ab(["search", "邮箱"]);
  assert.equal(r.code, 0, r.err);
  const rows = r.out.split("\n");
  const themeHeader = rows.findIndex((l) => l.startsWith("知识（主题）"));
  const firstEntry = rows.findIndex((l) => /^\[[0-9a-f]{8}\]/.test(l));
  assert.ok(themeHeader >= 0 && firstEntry > themeHeader, `先知识后条目：\n${r.out}`);
  assert.match(lineOf(r.out, "[th000001]")!, /^ {2}\[th000001\] 取用户邮箱的字段（2 个要点）$/);
  assert.match(lineOf(r.out, "[th000003]")!, /（1 个要点，更新中）/);
  assert.equal(r.out.includes("th000002"), false, "成员全失效的主题不出现");
  for (const l of rows.filter((x) => /^\[[0-9a-f]{8}\]/.test(x))) assert.equal(l.includes("\n"), false);
  assert.match(r.out, /ab get <主题 id>/);
});

test("ab search --scene code：先列有匹配要点的主题（要点数是匹配的要点），再列该场景的条目", async () => {
  const c = cliEnv();
  const s = c.open();
  const k = mk(s);
  const a = k.put("开发坑甲", { scenes: ["code"] });
  const b = k.put("开发坑乙", { scenes: ["code", "test"] });
  const t = k.put("测试坑丙", { scenes: ["test"] });
  const n = k.put("无场景坑丁");
  k.theme("th000001", "开发主题", a, b);
  k.theme("th000002", "测试主题", t);
  k.theme("th000003", "无场景主题", n);
  k.publishAll();
  s.close();
  const r = await c.ab(["search", "--scene", "code"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /\[th000001\] 开发主题（2 个要点）/);
  assert.doesNotMatch(r.out, /th000002|th000003/);
  assert.ok(r.out.indexOf("th000001") < r.out.indexOf(`[${a.slice(0, 8)}]`), "先知识后条目");
  const test = await c.ab(["search", "--scene", "test"]);
  assert.match(test.out, /\[th000001\] 开发主题（1 个要点）/, "要点场景含 test 的才算，数的是匹配的要点");
  assert.match(test.out, /\[th000002\] 测试主题（1 个要点）/);
});

test("ab knowledge revert：钉回上一版，ab get 标明；ab inbox 的知识更新列出增删；非法参数一行报错", async () => {
  const c = cliEnv();
  const s = c.open();
  const k = mk(s);
  const a = k.put("坑甲 一");
  const b = k.put("坑乙 二");
  k.theme("th000001", "重试", a, b);
  k.publishAll();
  const x = k.put("坑丙 三");
  k.join_(x, "th000001");
  k.publishAll();
  s.close();
  const inbox = await c.ab(["inbox"]);
  assert.equal(inbox.code, 0, inbox.err);
  assert.match(inbox.out, /知识更新（最近 7 天/);
  assert.match(inbox.out, /\[th000001\] 重试：新增 1 个要点、去掉 0 个要点（共 3 个）/);
  const json = JSON.parse((await c.ab(["inbox", "--json"])).out);
  assert.deepEqual(json.knowledge_updates.map((u: { theme: string; added: number }) => [u.theme, u.added]), [["th000001", 1]]);

  const bad = await c.ab(["knowledge", "revert"]);
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /用法/);
  const none = await c.ab(["knowledge", "revert", "th9"]);
  assert.notEqual(none.code, 0);
  assert.match(none.err, /找不到主题/);

  const r = await c.ab(["knowledge", "revert", "th0000"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /已把主题 \[th000001\] 钉回上一版（2 个要点）/);
  assert.match(r.out, /不是永久钉住/);
  const got = await c.ab(["get", "th000001"]);
  assert.match(got.out, /知识（2 个要点，原句生成，已按 ab knowledge revert 钉回上一版/);
  const again = await c.ab(["inbox"]);
  assert.match(again.out, /\[th000001\] 重试：新增 0 个要点、去掉 1 个要点（共 2 个），已钉回上一版/);
  const st = c.open();
  assert.equal(st.project().themes.get("th000001")!.dirty, false);
  st.close();
});


// ---------- 单 52：审查 51（单 41 读路径）的复现 ----------

const asOf = (store: Store, id: string) => store.project().props.get(id)!;
const alphaLines = (out: string) => out.split("\n");

test("exp1 红线与单场景规则不被普通要点挤掉：9 个泛化要点 + 红线规则，--worker --scene review 首条仍是红线，放不下的只计一次", () => {
  const store = new Store(":memory:", ":memory:");
  const k = mk(store);
  const red = k.put("红线 不准删生产库", { kind: "rule", global: true, forWorkers: true, scenes: ["review"] });
  store.lifecycle("tag", red, null, { redline: true });
  const generic = Array.from({ length: 9 }, (_, i) => k.put(`泛化规则 ${i} 要写测试`, { kind: "rule", global: true, forWorkers: true, scenes: ["review"] }));
  k.theme("th000001", "泛化规则", ...generic);
  k.publishAll();
  const out = brief(store, alpha, "alpha", true, [], ["review"]);
  const rows = alphaLines(out).filter((l) => l.startsWith("- ["));
  assert.match(rows[0], /红线 不准删生产库/, "场景段首条是红线规则");
  assert.equal(rows.length, 8, "条数上限 8 不变");
  assert.match(out, /场景还有 2 条放不下/, "10 个候选放 8 个，只计一次 hidden");
  store.close();
});

test("exp1 带长条件的要点超预算放不下：只计一次 hidden，不退回原文二次出现", () => {
  const store = new Store(":memory:", ":memory:");
  const k = mk(store);
  const a = k.put("坑甲 短", { trigger: "x".repeat(2500) });
  const b = k.put("坑乙 短");
  k.theme("th000001", "两条", a, b);
  k.publishAll();
  const out = brief(store, alpha, undefined, false);
  assert.equal(out.split("坑甲 短").length - 1 <= 1, true, "同一条不重复出现");
  store.close();
});

test("exp2 采纳闭环：要点行头是条目短 ID，答复末尾按规范写短 ID 后 cited 增加，后台生命周期不再因 0 采纳把它降成按需", () => {
  const store = new Store(":memory:", ":memory:");
  const k = mk(store);
  const a = k.put("坑甲 重试要幂等", { confirmed: false });
  const b = k.put("坑乙 超时要写日志", { confirmed: false });
  for (const id of [a, b]) store.commit([{ kind: "confirm", project_id: asOf(store, id).project_id, session_id: null, target_id: id, body: { by: "corroboration", sessions: ["x", "y"] } }], () => {});
  k.theme("th000001", "重试与超时", a, b);
  k.publishAll();
  setCite(store.workDb, true);
  const used: string[] = [];
  const out = brief(store, alpha, undefined, false, used);
  assert.ok(out.includes(`- [${a.slice(0, 8)}] 坑甲`), "行头是条目短 ID");
  assert.deepEqual(new Set(used), new Set([a, b]), "写进 inject_log 的两条都在输出里能找到");
  for (const id of used) assert.ok(out.includes(`[${id.slice(0, 8)}]`));
  const ctx = { host: "claude" as const, session_id: "s0", transcript: null, project_id: asOf(store, a).project_id };
  const now = new Date();
  const t = (min: number) => new Date(now.getTime() - min * 60_000).toISOString();
  for (let i = 0; i < 30; i++) logInjections(store.workDb, { ...ctx, session_id: `s${i}` }, "brief", used, new Date(now.getTime() - 3_600_000));
  const turns = [
    { anchor: "u0", role: "user" as const, text: "开工", ts: t(90) },
    { anchor: "t0", role: "assistant" as const, final: true, text: `好\n记忆：重试要幂等 (${a.slice(0, 8)})`, ts: t(10) },
  ];
  const r = scanSession(store.workDb, "claude", "s0", turns, (id) => store.project().props.get(id)?.text ?? null, "m", now);
  assert.ok(r.cited >= 1, `答复里写的短 ID 能匹配回注入记录：${JSON.stringify(r)}`);
  assert.equal(parseAbUsed(`记忆：重试要幂等 (${a.slice(0, 8)})`)![0].id, a.slice(0, 8));
  runLifecyclePass(store, { now });
  assert.equal(asOf(store, a).on_demand, false, "被采纳的条目不降成按需");
  store.close();
});

test("exp3 清除留下的空骨架不是上一版：钉回取更早的有效版本，0 要点版不进 inbox 更新", () => {
  const store = new Store(":memory:", ":memory:");
  const k = mk(store);
  const a = k.put("坑甲 一");
  const b = k.put("坑乙 二");
  k.theme("th000001", "两条", a, b);
  k.publishAll();
  const v1 = store.project().themes.get("th000001")!.knowledge!;
  const c = k.put("坑丙 三");
  k.join_(c, "th000001");
  // 清除留下的空骨架（points 为 []、scrubbed）夹在两版之间
  store.commit([{ kind: "derive", project_id: asOf(store, a).project_id, session_id: null, target_id: null, body: { theme: "th000001", mode: "verbatim", points: [], basis: {}, groups: [], sessions: [], check: { ok: true, missing: [] }, scrubbed: true } }], () => {});
  const now = new Date();
  assert.equal(knowledgeUpdates(store.project(), now, () => true).length, 0, "0 要点的空骨架不当知识更新推送");
  k.publishAll();
  const theme = store.project().themes.get("th000001")!;
  assert.equal(theme.knowledge!.points.length, 3);
  assert.equal(theme.previous!.event_id, v1.event_id, "上一版跳过空骨架");
  assert.throws(() => { for (const id of [a, b]) store.lifecycle("archive", id, null); pinPreviousKnowledge(store, "th000001"); }, /不是成员|空版本|不能钉回/);
  store.close();
});

test("exp3 成员还在、上一版是 0 要点时拒绝钉回", () => {
  const store = new Store(":memory:", ":memory:");
  const k = mk(store);
  const a = k.put("坑甲 一");
  k.theme("th000001", "一条", a);
  k.publishAll();
  assert.equal(store.project().themes.get("th000001")!.previous, null, "只有一版，没有可回退的");
  assert.throws(() => pinPreviousKnowledge(store, "th000001"), /没有可回退/);
  store.close();
});

const derivesOf = (store: Store) =>
  (store.workDb.prepare("SELECT body FROM events WHERE kind='derive' ORDER BY seq").all() as { body: string }[]).map((r) => JSON.parse(r.body) as { points: { cites: string[] }[] | null; sessions: string[]; scrubbed?: true; pinned?: string });

/** 一条只来自会话 session 的关系判定（refines）：条目本身不依赖它，只有知识版本的依赖会话里会有它。 */
function refinesBy(store: Store, pid: string, from: string, to: string, session: string, outcome = "refines"): void {
  const p = store.project().props.get(from)!;
  store.commit([{ kind: "relate", project_id: pid, session_id: session, target_id: from, body: { outcome, target: to, reason: "夹具", model: "fixture", input: relateInput(p) } }], () => {});
}

function sessionStore() {
  const d = realpathSync(mkdtempSync(join(dir, "ps-")));
  const store = new Store(join(d, "store.db"), join(d, "index.db"));
  const pid = store.ensureProject("alpha");
  const put = (text: string, session: string): string => store.remember(pid, session, false, { kind: "pitfall", text, confirmed: true, origin: "manual", basis: "user_directive", evidence: [], source: { ...source, session_id: session } });
  const k = mk(store);
  return { d, store, put, k, pid };
}

test("exp4 钉回版带旧版的会话：清除旧会话后钉回版同样被抹，主题标脏重算，不残留旧会话的要点", () => {
  const { d, store, put, k, pid } = sessionStore();
  const e1 = put("坑甲 来自会话 B", "sess-B");
  const e2 = put("坑乙 来自会话 C", "sess-C");
  refinesBy(store, pid, e1, e2, "sess-A"); // 只有关系判定来自会话 A：清除 A 时条目留着，但依赖 A 的知识版本必须抹
  k.theme("th000001", "两条", e1, e2);
  k.publishAll();
  const v1 = store.project().themes.get("th000001")!.knowledge!;
  // V2：另一版要点（依赖会话里没有 A），之后钉回 V1
  const v1body = JSON.parse((store.workDb.prepare("SELECT body FROM events WHERE id=?").get(v1.event_id) as { body: string }).body);
  store.commit([{ kind: "derive", project_id: pid, session_id: null, target_id: null, body: { ...v1body, points: v1body.points.slice(0, 1), sessions: ["sess-B"] } }], () => {});
  refinesBy(store, pid, e1, e2, "sess-D", "conflicts"); // 另一会话改判：当前依赖里不再有 A
  const pin = pinPreviousKnowledge(store, "th000001");
  assert.equal(pin.points, 2);
  const v3 = store.project().themes.get("th000001")!.knowledge!;
  assert.equal(v3.pinned, true);
  const v3body = JSON.parse((store.workDb.prepare("SELECT body FROM events WHERE id=?").get(v3.event_id) as { body: string }).body);
  assert.ok(v3body.sessions.includes("sess-A"), "钉回事件的会话取当前与旧版并集");
  assert.ok(v3body.sessions.includes("sess-B") && v3body.sessions.includes("sess-C"));
  purge(store, d, "sess-A", { dropBackups: false });
  assert.deepEqual(derivesOf(store).filter((b) => b.scrubbed !== true && (b.points ?? []).length >= 2), [], "V1 和照搬它要点的钉回版 V3 都依赖会话 A，都要抹");
  assert.ok(derivesOf(store).some((b) => (b.points ?? []).length === 1), "V2 不依赖 A，保留");
  assert.ok(store.project().themes.get("th000001")!.dirty || store.project().themes.get("th000001")!.knowledge!.points.length === 1);
  store.close();
});

test("exp4 旧库里已有的钉回版（会话只有当前的）清除时按 pinned 链闭包一起抹", () => {
  const { d, store, put, k, pid } = sessionStore();
  const e1 = put("坑甲 来自会话 B", "sess-B");
  const e2 = put("坑乙 来自会话 C", "sess-C");
  refinesBy(store, pid, e1, e2, "sess-A");
  k.theme("th000001", "两条", e1, e2);
  k.publishAll();
  const v1 = store.project().themes.get("th000001")!.knowledge!;
  const v1body = JSON.parse((store.workDb.prepare("SELECT body FROM events WHERE id=?").get(v1.event_id) as { body: string }).body);
  assert.ok(v1body.sessions.includes("sess-A"), "夹具：V1 依赖会话 A");
  store.commit([{ kind: "derive", project_id: pid, session_id: null, target_id: null, body: { ...v1body, points: v1body.points.slice(0, 1), sessions: ["sess-B"] } }], () => {});
  // 单 41 写下的旧形态：钉回事件只带当前会话
  store.commit([{ kind: "derive", project_id: pid, session_id: null, target_id: null, body: { ...v1body, sessions: ["sess-B"], pinned: v1.event_id } }], () => {});
  purge(store, d, "sess-A", { dropBackups: false });
  const left = derivesOf(store);
  assert.equal(left.length, 3);
  assert.equal(left.filter((b) => b.scrubbed === true).length, 2, "V1 和只带当前会话的旧形态钉回版 V3 都被抹成空骨架");
  assert.ok(left.every((b) => b.pinned === undefined || b.scrubbed !== true), "被抹的版本不再带钉回标记");
  assert.equal(left.filter((b) => (b.points ?? []).length > 0).length, 1, "只剩不依赖 A 的 V2");
  store.close();
});

test("exp5 search --scene：全局主题不把别的项目的要点带进来；成员归档后重算前也不列已失效要点", () => {
  const store = new Store(":memory:", ":memory:");
  const k = mk(store);
  const g1 = k.put("全局规则 一", { kind: "rule", global: true, scenes: ["review"] });
  const g2 = k.put("全局规则 二", { kind: "rule", global: true });
  const betaPid = store.ensureProject("beta");
  const other = store.remember(betaPid, null, false, { kind: "pitfall", text: "beta 的坑 review 用", scenes: ["review"], confirmed: true, origin: "manual", basis: "user_directive", evidence: [], source });
  k.theme("th000001", "混合主题", g1, g2, other);
  k.publishAll();
  const alphaOnly = (id: string | null) => id === null || id === k.pid;
  const hit = themesOfScenes(store.project(), ["review"], alphaOnly);
  assert.deepEqual(hit.map((x) => [x.theme.id, x.points]), [["th000001", 1]], "只数范围内的全局要点，beta 的要点不算");
  store.lifecycle("archive", g1, null);
  assert.equal(themesOfScenes(store.project(), ["review"], alphaOnly).length, 0, "引用的条目归档后，标脏未重算也不列");
  store.close();
});

test("exp5 撤销生成上一版的批量运行后，钉回它的版本跟着失效", () => {
  const store = new Store(":memory:", ":memory:");
  const k = mk(store);
  const a = k.put("坑甲 一");
  const b = k.put("坑乙 二");
  k.theme("th000001", "两条", a, b);
  const RUN = "knowledge-20261203120000-aa01";
  publishKnowledge(store, "th000001", { fence: () => {}, run: RUN });
  const v1 = store.project().themes.get("th000001")!.knowledge!;
  const v1body = JSON.parse((store.workDb.prepare("SELECT body FROM events WHERE id=?").get(v1.event_id) as { body: string }).body);
  const { run: _run, ...noRun } = v1body;
  store.commit([{ kind: "derive", project_id: k.pid, session_id: null, target_id: null, body: { ...noRun, points: noRun.points.slice(0, 1) } }], () => {});
  pinPreviousKnowledge(store, "th000001");
  assert.equal(store.project().themes.get("th000001")!.knowledge!.pinned, true);
  store.commit([{ kind: "revert", project_id: null, session_id: null, target_id: null, body: { run: RUN, reason: "夹具" } }], () => {});
  const t = store.project().themes.get("th000001")!;
  assert.equal(t.knowledge!.pinned, false, "指向被撤销版本的钉回事件不再生效");
  store.close();
});

test("次要 1 跨段的要点归到更窄的段：全局规则与项目坑合成的要点不出现在“全局规则（子代理也要看）”下", () => {
  const store = new Store(":memory:", ":memory:");
  const k = mk(store);
  const g = k.put("本地测试别用 pkill", { kind: "rule", global: true, forWorkers: true });
  const p = k.put("项目坑 本地测试别用 pkill（仅本项目）");
  k.theme("th000001", "pkill", g, p);
  k.duplicate(p, g);
  k.publishAll();
  const out = brief(store, alpha, "alpha", true);
  const lines = out.split("\n");
  const proj = lines.findIndex((l) => l.startsWith("alpha 的坑与规则"));
  const glob = lines.findIndex((l) => l.startsWith("全局规则（子代理也要看）"));
  const at = lines.findIndex((l) => l.includes("（主题 th000001）"));
  if (at >= 0) assert.ok(proj >= 0 && at > proj, "要点在项目段里");
  assert.ok(glob < 0 || at < 0 || at > glob);
  store.close();
});

test("S1 search --scene：要点引用里有一条没有场景，整个要点就是全阶段，不算进任何具体场景（和 knowledge.ts 的 scenesOf 同一规则）", () => {
  const store = new Store(":memory:", ":memory:");
  const k = mk(store);
  const a = k.put("坑甲 同一件事说法一", { scenes: ["review"] });
  const b = k.put("坑乙 同一件事说法二"); // 无场景 = 全阶段
  k.theme("th000001", "同一件事", a, b);
  k.duplicate(b, a);
  k.publishAll();
  const pts = store.project().themes.get("th000001")!.knowledge!.points;
  assert.ok(pts.some((p) => p.cites.includes(a) && p.cites.includes(b)), "夹具：a、b 在同一个要点里");
  assert.deepEqual(themesOfScenes(store.project(), ["review"], () => true), [], "混合要点不算 review");
  store.close();
});
