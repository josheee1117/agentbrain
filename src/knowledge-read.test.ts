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
    assert.match(out, /- \[th000001\] 坑甲 重试要幂等（条件：仅生产环境）/, `worker=${worker}`);
    assert.match(out, /- \[th000001\] 坑乙 超时要写日志/);
    assert.equal(out.includes(`[${a.slice(0, 8)}]`), false, "已经以要点出现的条目不再单独出现");
    assert.equal(out.includes(`[${b.slice(0, 8)}]`), false);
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
  assert.match(before, /- \[th000001\] 坑乙 超时要写日志/);
  store.lifecycle("tag", b, null, { on_demand: true }); // 主题这时是脏的，还没重算
  assert.equal(store.project().themes.get("th000001")!.dirty, true);
  const after = brief(store, alpha, undefined, false);
  assert.doesNotMatch(after, /坑乙/, "按需条目立刻退出，不用等主题重算");
  assert.match(after, /- \[th000001\] 坑甲 重试要幂等/, "合格要点照常用上一版");
  store.lifecycle("tag", b, null, { on_demand: false });
  assert.match(brief(store, alpha, undefined, false), /- \[th000001\] 坑乙 超时要写日志/, "改回来立刻恢复");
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
  assert.match(out, /- \[th000001\] 坑丙 另一件事/, "全合格的要点仍是知识行");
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
  assert.match(out, /- \[th000001\] 坑甲 开发要点/);
  assert.match(out, /- \[th000003\] 坑丙 全阶段要点/);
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
  assert.match(out, /- \[th000001\] 坑甲 一/);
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
