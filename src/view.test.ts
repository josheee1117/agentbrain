import { test } from "node:test";
import assert from "node:assert/strict";
import { Store, type Embedder, SCHEMA_VERSION } from "./store.ts";
import { relateInput, type MemberBody, type RememberBody } from "./l2.ts";
import { createHash } from "node:crypto";
import { buildViewData, renderHtml } from "./view.ts";
import { logInjections } from "./telemetry.ts";

const src: RememberBody["source"] = { host: "pi", session_id: "s1", transcript: null, anchor: null, summary: "讨论端口" };
const fakeEmbed: Embedder = async (texts) => texts.map((t) => Float32Array.from([/猫/.test(t) ? 1 : 0, /狗/.test(t) ? 1 : 0, /雨/.test(t) ? 1 : 0.1]));

test("buildViewData：状态、关系、近邻、默认含归档条目", async () => {
  const s = new Store(":memory:", ":memory:");
  const pid = s.ensureProject("proj");
  const a = s.remember(pid, "s1", false, { kind: "rule", text: "猫用 3100 端口", why: "避免冲突", confirmed: true, source: src });
  const b = s.remember(null, "s1", false, { kind: "note", text: "猫猫偏好", confirmed: false, origin: "extract", source: src,
    evidence: [{ anchor: "a1", role: "user", quote_sha256: "f".repeat(64) }] });
  const c = s.remember(pid, "s1", false, { kind: "decision", text: "狗下雨", confirmed: true, source: src });
  const d = s.remember(pid, "s1", false, { kind: "rule", text: "猫用 3200 端口", confirmed: true, supersedes: a, source: src });
  s.lifecycle("archive", c, "s1");
  await s.syncVectors(fakeEmbed, "fake");
  const v = buildViewData(s, new Date("2026-10-13T00:00:00Z"));
  assert.equal(v.counts.total, 4);
  assert.equal(v.counts.active, 2);
  assert.equal(v.counts.vectors, 4);
  const get = (id: string) => v.entries.find((e) => e.id === id)!;
  assert.equal(get(a).status, "user");
  assert.equal(get(a).state, "superseded");
  assert.deepEqual(get(a).links, [{ type: "superseded_by", id: d }]);
  assert.deepEqual(get(d).links, [{ type: "supersedes", id: a }]);
  assert.equal(get(b).status, "unconfirmed");
  assert.equal(get(b).project, "全局");
  assert.equal(get(b).origin, "extract");
  assert.equal(get(b).evidence[0].anchor, "a1");
  assert.equal(get(a).why, "避免冲突");
  assert.deepEqual(get(a).sessions, ["pi:s1"]);
  assert.equal(get(d).neighbors[0].similarity, 1, "同向量的相似度为 1");
  assert.ok(get(d).neighbors.length <= 5 && !get(d).neighbors.some((n) => n.id === d));
});

test("renderHtml：数据里的 </script> 被转义，页面不引外部资源", () => {
  const s = new Store(":memory:", ":memory:");
  s.remember(null, null, false, { kind: "note", text: "</script><img src=x>", confirmed: true, source: src });
  const html = renderHtml(buildViewData(s));
  assert.equal(html.match(/<\/script>/g)!.length, 2);
  assert.ok(!/https?:\/\//.test(html));
});

test("buildViewData：没生效的替代单独标出；按会话计注入；排除项目连带去掉关联", () => {
  const s = new Store(":memory:", ":memory:");
  const pid = s.ensureProject("proj");
  const other = s.ensureProject("secret-proj");
  const old = s.remember(pid, "s1", false, { kind: "rule", text: "旧规则", confirmed: true, source: src });
  const pending = s.remember(pid, "s1", false, { kind: "rule", text: "未确认的纠正", confirmed: false, supersedes: old, source: src });
  const hidden = s.remember(other, "s1", false, { kind: "note", text: "客户项目的事", confirmed: true, supersedes: old, source: src });
  const ctx = { host: "pi" as const, session_id: "s1", transcript: null, project_id: pid };
  logInjections(s.workDb, ctx, "recall", [old], new Date("2026-10-20T01:00:00Z"));
  logInjections(s.workDb, ctx, "recall", [old], new Date("2026-10-20T02:00:00Z"));
  logInjections(s.workDb, { host: null, session_id: null, transcript: null, project_id: pid }, "brief", [old], new Date("2026-10-20T03:00:00Z"));
  logInjections(s.workDb, { ...ctx, session_id: "s2" }, "recall", [old], new Date("2026-10-20T04:00:00Z"));
  const v = buildViewData(s, new Date("2026-10-21T00:00:00Z"));
  const get = (id: string) => v.entries.find((e) => e.id === id)!;
  assert.deepEqual(get(pending).links.filter((l) => l.type.startsWith("supersedes")), [{ type: "supersedes_pending", id: old }]);
  assert.deepEqual(get(hidden).links, [{ type: "supersedes", id: old }], "用户确认的纠正才算已生效的替代");
  assert.equal(get(old).state, "superseded");
  assert.equal(get(old).usage.inject_sessions, 2, "认不出会话的 brief 不算一个会话");
  assert.equal(get(old).usage.inject_total, 4);
  assert.deepEqual(get(old).usage.by_path, { recall: 3, brief: 1 });
});

// ---------- §12.6.8 V1–V5 ----------

test("§12.6.8：看板数据带操作者、确认与写入两行、运行状况（代码、库、备份、没做成的窗口及原因）", async () => {
  const { mkdtempSync, realpathSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { backup } = await import("./admin.ts");
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ab-view-ops-")));
  const s = new Store(join(home, "store.db"), join(home, "index.db"), { actor: "alice", machine: "mac-a" });
  const pid = s.ensureProject("proj");
  const u = s.remember(pid, "s1", false, { kind: "rule", text: "用户确认的规则", confirmed: true, source: src });
  const c = s.remember(pid, "s2", false, { kind: "pitfall", text: "模型抽出来的坑", confirmed: false, origin: "extract", source: { ...src, host: "claude", session_id: "s2" } });
  s.commit([{ kind: "verify", project_id: pid, session_id: null, target_id: c, body: { outcome: "verified", head: "abc", refs: [], model: "m" } }], () => {});
  const now = new Date("2026-11-17T10:00:00Z");
  const db = s.workDb;
  db.prepare("INSERT INTO capture_windows(window_id,host,session_id,from_anchor,to_anchor,state,attempts,error_code,receipt,updated_at,error_detail) VALUES('w1','claude','abcdef12-x',NULL,'u9','failed',4,'http_error',?,?,?)")
    .run(JSON.stringify({ chars: 47999 }), "2026-11-16T06:21:00.000Z", "模型接口 HTTP 413: input too long");
  db.prepare("INSERT INTO capture_windows(window_id,host,session_id,from_anchor,to_anchor,state,attempts,error_code,updated_at) VALUES('w2','pi','s3',NULL,'z','failed',4,'split',?)").run("2026-11-16T07:00:00.000Z");
  db.prepare("INSERT INTO events(id,ts,kind,body,body_hash) VALUES('e-unknown',?,'rescope','{}','x')").run(now.toISOString());
  const b = backup(s, home, now);
  const v = buildViewData(s, now, { home, code: { commit: "abc1234", branch: "feature-x", dirty: 1, root: "/repo/ab" } });

  const get = (id: string) => v.entries.find((e) => e.id === id)!;
  assert.equal(get(u).actor, "alice");
  assert.match(get(u).confirmed_line, /^用户确认 · alice@mac-a · \d{4}-\d\d-\d\d · 在 agent 会话 s1 里执行$/);
  assert.match(get(u).written, /^alice@mac-a · 在 pi 会话 s1 里执行 · /);
  assert.equal(get(c).status, "code");
  assert.match(get(c).confirmed_line, /^代码核验转正 · \d{4}-\d\d-\d\d（模型按仓库代码核对后转正，没有人确认过）$/);
  assert.match(get(c).written, /^alice@mac-a · 后台抽取，来自 claude 会话 s2 · /);

  assert.deepEqual(v.ops.code, { commit: "abc1234", branch: "feature-x", dirty: 1 });
  assert.deepEqual(v.ops.schema, { version: SCHEMA_VERSION, supported: SCHEMA_VERSION, readOnly: false });
  assert.equal(v.ops.events, 4);
  assert.equal(v.ops.unknown, 1);
  assert.equal(v.ops.backup!.count, 1);
  assert.ok(b.path.endsWith(v.ops.backup!.file) && !v.ops.backup!.file.includes("/"), "备份只给文件名，不带本机目录");
  assert.deepEqual(v.ops.windows.recent.map((p) => [p.host, p.state, p.code, p.chars, p.detail]), [["claude", "failed", "http_error", 47999, "模型接口 HTTP 413: input too long"]], "拆开重试的不列");
  assert.equal(v.ops.windows.failed, 1);

  const html = renderHtml(v);
  for (const piece of ['id="fw"', "全部操作者", "运行状况", "知识地图", "全部记忆", "最近没做成的抽取窗口", "确认来源（有效条目）", "<b>确认：</b>", "<b>写入：</b>", "从有数据的第一天画起"]) assert.ok(html.includes(piece), piece);
  assert.ok(!html.includes("打开关联图 →"), "原来只有一个按钮的关系图卡片换掉了");
  assert.ok(!html.includes("向量地图") && !html.includes('data-tab="gr"') && !html.includes("graphLayout"), "关联图和向量地图已被知识地图取代");
  assert.ok(!/(?:src|href)="(?!#)[^"]+"/.test(html) && !/https?:\/\//.test(html), "仍是单文件、不引外部资源");
  assert.ok(!html.includes(home), "页面里没有本机数据目录");
  s.close();
});

test("§12.6.8：不给 home 和 code 时运行状况照样有（库版本、窗口），备份和代码为空", () => {
  const s = new Store(":memory:", ":memory:");
  s.remember(null, null, false, { kind: "note", text: "一条", confirmed: true, source: src });
  const v = buildViewData(s);
  assert.equal(v.ops.code, null);
  assert.equal(v.ops.backup, null);
  assert.deepEqual(v.ops.windows, { failed: 0, deferred: 0, recent: [] });
  assert.ok(renderHtml(v).includes("还没有备份，运行 ab backup"));
});

// ---------- 知识地图（view-layers 03） ----------

/** 内存库夹具：remember / 入主题 / 判关系。 */
function mapEnv() {
  const s = new Store(":memory:", ":memory:");
  const pid = s.ensureProject("proj");
  const put = (text: string, o: { kind?: "rule" | "pitfall" | "note" | "decision"; confirmed?: boolean; redline?: boolean; onDemand?: boolean; project?: string | null } = {}) => {
    const id = s.remember(o.project === undefined ? pid : o.project, "s1", false, {
      kind: o.kind ?? "pitfall", text, confirmed: o.confirmed ?? true, ...(o.redline ? { redline: true } : {}), source: src,
    });
    if (o.onDemand) s.lifecycle("tag", id, null, { on_demand: true });
    return id;
  };
  const join = (entry: string, theme: string, title?: string) => {
    const p = s.project().props.get(entry)!;
    const body: MemberBody = { theme, op: "join", project_id: p.project_id, reason: "夹具", model: "fixture", prompt_version: "v0", input: relateInput(p), ...(title ? { title } : {}) };
    s.commit([{ kind: "member", project_id: p.project_id, session_id: null, target_id: entry, body }], () => {});
  };
  const relate = (from: string, to: string, outcome: string) =>
    s.commit([{ kind: "relate", project_id: pid, session_id: null, target_id: from, body: { outcome, target: to, reason: "夹具", model: "fixture" } }], () => {});
  return { s, pid, put, join, relate };
}

test("知识地图收录范围：搜得到的有效记忆都收（含事实、按需、有争议），归档的不收；一条记忆属于几个主题就算几个主题的成员", () => {
  const { s, put, join } = mapEnv();
  const auto = put("甲坑 重试要幂等");
  const od = put("乙坑 按需长尾", { onDemand: true });
  const red = put("丙规则 红线不能删库", { kind: "rule", redline: true });
  const fact = put("丁事实 端口是 3100", { kind: "note" });
  const lone = put("戊坑 没归主题");
  const gone = put("己坑 已归档");
  s.lifecycle("archive", gone, "s1");
  join(auto, "th000001", "主题一");
  join(od, "th000001");
  join(od, "th000002", "主题二");
  join(fact, "th000002");
  const v = buildViewData(s);
  const node = (id: string) => v.map.nodes.find((n) => n.id === id)!;
  assert.deepEqual(v.map.nodes.map((n) => n.id).sort(), ["th000001", "th000002", red, lone].sort(), "2 个主题 + 2 条未归主题的记忆；成员不另成节点，归档的不在");
  assert.deepEqual(node("th000001").members.sort(), [auto, od].sort());
  assert.deepEqual(node("th000002").members.sort(), [od, fact].sort(), "od 同时是两个主题的成员");
  assert.deepEqual(v.entries.find((e) => e.id === od)!.themes.sort(), ["th000001", "th000002"]);
  assert.deepEqual(v.entries.find((e) => e.id === gone)!.themes, []);
  assert.equal(node(red).tier, "red");
  assert.equal(node(lone).tier, "auto");
  assert.equal(node("th000001").tier, "auto", "主题取成员里最高的一档（auto 高于按需）");
  assert.equal(node("th000002").tier, "auto_ondemand", "按需 + 只能搜到 → 按需");
  const only = put("庚事实", { kind: "note" });
  const v2 = buildViewData(s);
  const n2 = v2.map.nodes.find((n) => n.id === only)!;
  assert.deepEqual([n2.tier, n2.reason], ["search_only", "事实"]);
});

test("知识地图的边：refines 保留方向（互相补充是两条），同节点跳过，同一对节点的多条底层关系计数，conflicts 不分方向", () => {
  const { s, put, join, relate } = mapEnv();
  const [x1, x2, y1, y2, z1, z2] = ["x1", "x2", "y1", "y2", "z1", "z2"].map((t) => put(`${t} 条目`));
  join(x1, "th00000a", "甲"); join(x2, "th00000a");
  join(y1, "th00000b", "乙"); join(y2, "th00000b");
  join(z1, "th00000c", "丙"); join(z2, "th00000c");
  relate(x1, y1, "refines"); // 甲 → 乙
  relate(x2, y2, "refines"); // 甲 → 乙（另一条底层关系）
  relate(y2, x1, "refines"); // 乙 → 甲（方向相反，不能并成一条）
  relate(x1, x2, "refines"); // 同一个主题内，跳过
  relate(z1, x2, "conflicts");
  relate(y1, z2, "conflicts");
  relate(z2, y2, "conflicts"); // 同一对节点 乙/丙 的第二条 conflicts（方向与上一条相反）
  const v = buildViewData(s);
  const edge = (a: string, b: string, t: string) => v.map.edges.find((e) => e.from === a && e.to === b && e.type === t);
  assert.equal(edge("th00000a", "th00000b", "refines")!.n, 2);
  assert.equal(edge("th00000b", "th00000a", "refines")!.n, 1, "反方向是另一条边");
  assert.equal(v.map.edges.filter((e) => e.type === "refines").length, 2);
  const cf = v.map.edges.filter((e) => e.type === "conflicts");
  assert.equal(cf.length, 2, "冲突按无序对合并：甲丙一条、乙丙一条");
  assert.equal(cf.find((e) => e.from === "th00000b" && e.to === "th00000c")!.n, 2);
  assert.ok(cf.every((e) => e.from < e.to));
  assert.ok(v.map.edges.every((e) => e.from !== e.to));
});

test("知识地图的会话数：自动给只算 brief / prefs / recall，交付含 search / get；主题取成员会话的并集；没有会话 id 的不算一个会话", () => {
  const { s, pid, put, join } = mapEnv();
  const a = put("a 条目");
  const b = put("b 条目");
  const lone = put("lone 条目");
  join(a, "th000001", "主题"); join(b, "th000001");
  const ctx = (sid: string | null) => ({ host: "pi" as const, session_id: sid, transcript: null, project_id: pid });
  const at = (h: number) => new Date(Date.UTC(2026, 10, 20, h));
  logInjections(s.workDb, ctx("s1"), "brief", [a], at(1));
  logInjections(s.workDb, ctx("s1"), "recall", [a, lone], at(2));
  logInjections(s.workDb, ctx("s2"), "search", [a, lone], at(3));
  logInjections(s.workDb, ctx("s2"), "recall", [b], at(4));
  logInjections(s.workDb, ctx(null), "brief", [b], at(5));
  s.workDb.prepare("UPDATE inject_log SET cited=1, cited_at=? WHERE prop_id=? AND session_id='s2' AND path='search'").run("2026-11-21T08:00:00.000Z", a);
  s.workDb.prepare("UPDATE inject_log SET cited=1 WHERE prop_id=? AND path='recall'").run(b);
  const v = buildViewData(s, new Date("2026-11-22T00:00:00Z"));
  const node = (id: string) => v.map.nodes.find((n) => n.id === id)!;
  assert.deepEqual(node(lone).usage, { auto: 1, delivered: 2, cited: 0, last_cited: null }, "s1 recall 自动给，s2 search 只算交付");
  assert.deepEqual(node("th000001").usage, { auto: 2, delivered: 2, cited: 1, last_cited: "2026-11-21T08:00:00.000Z" }, "a、b 都在 s2 被引用：并集算一个会话，不是相加；认不出会话的 brief 不算");
});

test("记忆详情数据带来源原话（含追加后的引文），旧记录只有哈希时不带 quote；页面有三个页签和所属主题", () => {
  const { s, pid, join } = mapEnv();
  const quote = "端口一律用 3100";
  const sha = (t: string) => createHash("sha256").update(t).digest("hex");
  const withQuote = s.remember(pid, "s1", false, { kind: "rule", text: "端口规则", confirmed: false, origin: "extract", basis: "user_directive",
    evidence: [{ anchor: "u3", role: "user", quote_sha256: sha(quote), quote, said_at: "2026-11-01T01:02:03.000Z" }], source: src });
  const hashOnly = s.remember(pid, "s1", false, { kind: "note", text: "旧记录", confirmed: false, origin: "extract", evidence: [{ anchor: "a9", role: "assistant", quote_sha256: "e".repeat(64) }], source: src });
  join(withQuote, "th000001", "端口");
  join(hashOnly, "th000001");
  const v = buildViewData(s);
  const get = (id: string) => v.entries.find((e) => e.id === id)!;
  assert.equal(get(withQuote).evidence[0].quote, quote);
  assert.equal(get(withQuote).evidence[0].said_at, "2026-11-01T01:02:03.000Z");
  assert.equal("quote" in get(hashOnly).evidence[0], false);
  assert.deepEqual(get(withQuote).themes, ["th000001"]);
  const html = renderHtml(v);
  for (const piece of ['data-tab="km"', 'data-tab="ls"', 'data-tab="ov"', "所属主题", "来源原话"]) assert.ok(html.includes(piece), piece);
});

test("Agent 视角：原文 = 项目目录里 brief() 的输出，16 种场景子集各一份，生成不写库；偏好单独一块；线索和会话按近 30 天算", async () => {
  const { mkdirSync, mkdtempSync, realpathSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { brief } = await import("./brief.ts");
  const { guidanceBlock } = await import("./recall.ts");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ab-view-agent-")));
  const repos = join(dir, "pm/repos");
  const alpha = join(dir, "alpha");
  for (const d of [repos, alpha]) mkdirSync(d, { recursive: true });
  writeFileSync(join(repos, "alpha.md"), `- 路径：\`${alpha}\`\n`);
  writeFileSync(join(repos, "pm.md"), `- 路径：\`${join(dir, "pm")}\`\n`);
  writeFileSync(join(repos, "beta.md"), `- 路径：\`${join(dir, "beta")}\`\n`);
  const old = process.env.AB_REGISTRY;
  process.env.AB_REGISTRY = repos;
  try {
    const s = new Store(":memory:", ":memory:");
    const pid = s.ensureProject("alpha");
    const g = s.remember(null, "s1", false, { kind: "rule", text: "全局规则", confirmed: true, confirmed_by: "user", source: src } as RememberBody);
    const pref = s.remember(null, "s1", false, { kind: "rule", text: "说人话", confirmed: true, confirmed_by: "user", guidance: true, source: src } as RememberBody);
    const a = s.remember(pid, "s1", false, { kind: "pitfall", text: "alpha 坑", confirmed: true, source: src });
    const d1 = s.remember(pid, "s1", false, { kind: "rule", text: "设计场景规则", confirmed: true, scenes: ["design"], source: src });
    const d2 = s.remember(pid, "s1", false, { kind: "rule", text: "review 场景规则", confirmed: true, scenes: ["review"], source: src });
    s.remember(pid, "s1", false, { kind: "note", text: "alpha 事实", confirmed: true, source: src });
    s.ensureProject("pm");
    const now = new Date("2026-12-07T00:00:00Z");
    const ctx = { host: "pi" as const, session_id: "sa", transcript: null, project_id: pid };
    logInjections(s.workDb, ctx, "brief", [a], new Date("2026-12-06T01:00:00Z"));
    logInjections(s.workDb, ctx, "recall", [a, g], new Date("2026-12-06T02:00:00Z"));
    logInjections(s.workDb, ctx, "recall", [a], new Date("2026-10-01T02:00:00Z")); // 30 天外
    s.workDb.prepare("UPDATE inject_log SET cited=1 WHERE prop_id=? AND path='recall' AND ts>'2026-12'").run(a);
    const count = () => [(s.workDb.prepare("SELECT COUNT(*) AS n FROM inject_log").get() as { n: number }).n, s.eventCount(), s.usage().get(a)?.uses ?? 0];
    const before = count();
    const v = buildViewData(s, now);
    assert.deepEqual(count(), before, "生成看板不写注入日志、不记最近被注入");
    const ag = v.agent;
    assert.deepEqual(ag.projects, ["alpha", "beta", "pm"]);
    const pmText = ag.packs["pm|main|"].text;
    assert.match(pmText, /^<agentbrain scope="pm">/, "pm 目录里不带项目名跑 brief 是 pm 范围，不是 brief pm");
    assert.equal(pmText, brief(s, join(dir, "pm"), undefined, false, [], []));
    assert.equal(Object.keys(ag.packs).filter((k) => k.startsWith("alpha|")).length, 32, "2 身份 × 16 个场景子集");
    for (const worker of [false, true]) {
      const role = worker ? "worker" : "main";
      assert.equal(ag.packs[`alpha|${role}|`].text, brief(s, alpha, undefined, worker, [], []));
      assert.equal(ag.packs[`alpha|${role}|design,review`].text, brief(s, alpha, undefined, worker, [], ["design", "review"]));
    }
    assert.ok(ag.packs["alpha|main|design"].text.includes("设计场景规则") && ag.packs["alpha|main|design"].ids.includes(d1));
    assert.ok(ag.packs["alpha|main|design,review"].ids.includes(d2) && ag.packs["alpha|main|design,review"].ids.includes(d1));
    assert.equal(ag.packs["beta|main|"].error, true, "库里没有的项目写原因，不替它建项目");
    assert.equal(s.listProjects().some((p) => p.name === "beta"), false);
    const shown: string[] = [];
    assert.equal(ag.prefs.main.text, guidanceBlock(s.project().props.values(), false, new Set(), shown));
    assert.deepEqual(ag.prefs.main.ids, shown);
    assert.ok(ag.prefs.main.ids.includes(pref) && !ag.prefs.main.ids.includes(g));
    assert.ok(ag.items[a].auto === 1 && ag.items[a].cited === 1 && ag.items[a].last_cited);
    assert.deepEqual(ag.recall.recent.alpha.map((x) => [x.id, x.sessions, x.cited]), [[a, 1, 1], [g, 1, 0]], "只算近 30 天的 recall 线索");
    assert.deepEqual(ag.sessions.alpha.map((x) => [x.day, x.by_path, x.cited]), [["2026-12-06", { brief: 1, recall: 2 }, 1]]);
    assert.equal(ag.recall.pool["alpha|main"], 6, "钩子候选 = 已确认或有召回资格：全局 2 条 + 本项目 4 条（含不可召回的已确认事实）");
    assert.equal(ag.search.alpha, 6);
  } finally {
    if (old === undefined) delete process.env.AB_REGISTRY;
    else process.env.AB_REGISTRY = old;
  }
});

test("Agent 视角：线索的「被引用」按会话里任意一行 cited 算；会话以 recall_runs 为底，零交付的会话也有全零行", async () => {
  const { mkdirSync, mkdtempSync, realpathSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { logRecallRun } = await import("./telemetry.ts");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ab-view-agent2-")));
  const repos = join(dir, "pm/repos");
  const alpha = join(dir, "alpha");
  for (const d of [repos, alpha]) mkdirSync(d, { recursive: true });
  writeFileSync(join(repos, "alpha.md"), `- 路径：\`${alpha}\`\n`);
  const old = process.env.AB_REGISTRY;
  process.env.AB_REGISTRY = repos;
  try {
    const s = new Store(":memory:", ":memory:");
    const pid = s.ensureProject("alpha");
    const a = s.remember(pid, "s1", false, { kind: "pitfall", text: "alpha 坑", confirmed: true, source: src });
    const now = new Date("2026-12-07T00:00:00Z");
    const ctx = (session_id: string) => ({ host: "codex" as const, session_id, transcript: null, project_id: pid });
    // 会话 x：先给线索、后 get、再引用——cited 只落在 get 行上；会话 y：线索没人引用；会话 z：只有钩子运行记录，什么也没交付
    logInjections(s.workDb, ctx("x"), "recall", [a], new Date("2026-12-06T01:00:00Z"));
    logInjections(s.workDb, ctx("x"), "get", [a], new Date("2026-12-06T01:05:00Z"));
    s.workDb.prepare("UPDATE inject_log SET cited=1 WHERE path='get' AND session_id='x'").run();
    logInjections(s.workDb, ctx("y"), "recall", [a], new Date("2026-12-06T02:00:00Z"));
    logRecallRun(s.workDb, ctx("z"), "nohit", 0, 5, false, new Date("2026-12-06T03:00:00Z"));
    logRecallRun(s.workDb, ctx("old"), "nohit", 0, 5, false, new Date("2026-10-01T03:00:00Z")); // 30 天外
    const ag = buildViewData(s, now).agent;
    assert.deepEqual(ag.recall.recent.alpha.map((x) => [x.id, x.sessions, x.cited]), [[a, 2, 1]], "x 的 recall 行没有标记，但同会话 get 行被引用，算引用");
    assert.deepEqual(ag.sessions.alpha.map((x) => [x.host, x.by_path, x.cited]), [
      ["codex", {}, 0],
      ["codex", { recall: 1 }, 0],
      ["codex", { recall: 1, get: 1 }, 1],
    ], "最近在前：z 零交付也在，30 天外的 old 不在");
  } finally {
    if (old === undefined) delete process.env.AB_REGISTRY;
    else process.env.AB_REGISTRY = old;
  }
});

test("Agent 视角：已登记但库里没有项目行的项目也出全局内容，生成后库里一行不多", async () => {
  const { mkdirSync, mkdtempSync, realpathSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ab-view-agent3-")));
  const repos = join(dir, "pm/repos");
  const fresh = join(dir, "fresh");
  for (const d of [repos, fresh]) mkdirSync(d, { recursive: true });
  writeFileSync(join(repos, "fresh.md"), `- 路径：\`${fresh}\`\n`);
  const old = process.env.AB_REGISTRY;
  process.env.AB_REGISTRY = repos;
  try {
    const s = new Store(":memory:", ":memory:");
    const other = s.ensureProject("other");
    s.remember(null, "s1", false, { kind: "rule", text: "全局红线内容", confirmed: true, for_workers: true, source: src });
    s.remember(other, "s1", false, { kind: "rule", text: "别的项目的规则", confirmed: true, source: src });
    const n = () => [
      (s.workDb.prepare("SELECT COUNT(*) AS n FROM projects").get() as { n: number }).n,
      (s.workDb.prepare("SELECT COUNT(*) AS n FROM inject_log").get() as { n: number }).n,
      s.eventCount(),
    ];
    const before = n();
    const ag = buildViewData(s, new Date("2026-12-07T00:00:00Z")).agent;
    assert.deepEqual(n(), before, "SAVEPOINT 回滚：projects / inject_log / events 都不变");
    assert.equal(s.listProjects().some((p) => p.name === "fresh"), false);
    for (const role of ["main", "worker"]) {
      const p = ag.packs[`fresh|${role}|`];
      assert.ok(!p.error && p.text.includes("全局红线内容") && !p.text.includes("别的项目的规则"), `${role}: ${p.text}`);
    }
    assert.equal(ag.search.fresh, 1, "本项目 0 条 + 全局 1 条");
    assert.equal(ag.recall.pool["fresh|main"], 1);
  } finally {
    if (old === undefined) delete process.env.AB_REGISTRY;
    else process.env.AB_REGISTRY = old;
  }
});

test("fix review 3/4：看板候选计数排除有更新条目，旧条目详情带更新指向", async () => {
  const { mkdirSync, mkdtempSync, realpathSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ab-view-fix-review-")));
  const repos = join(dir, "pm/repos");
  const alpha = join(dir, "alpha");
  for (const d of [repos, alpha]) mkdirSync(d, { recursive: true });
  writeFileSync(join(repos, "alpha.md"), `- 路径：\`${alpha}\`\n`);
  const oldRegistry = process.env.AB_REGISTRY;
  process.env.AB_REGISTRY = repos;
  try {
    const s = new Store(":memory:", ":memory:");
    const pid = s.ensureProject("alpha");
    const old = s.remember(pid, "s1", false, { kind: "rule", text: "旧规则", origin: "extract", confirmed: false, source: src });
    const newer = s.remember(pid, "s1", false, { kind: "rule", text: "新规则", origin: "extract", confirmed: false, relation: { type: "supersedes", target: old }, source: src });
    s.lifecycle("confirm", old, null, { by: "code" });
    const v = buildViewData(s, new Date("2026-12-07T00:00:00Z"));
    const oldEntry = v.entries.find((e) => e.id === old)!;
    assert.ok(oldEntry.links.some((l) => l.type === "updated_by" && l.id === newer), JSON.stringify(oldEntry.links));
    assert.equal(v.agent.recall.pool["alpha|main"], 0, "标了有更新的已确认条目不进候选计数");
    s.close();
  } finally {
    if (oldRegistry === undefined) delete process.env.AB_REGISTRY;
    else process.env.AB_REGISTRY = oldRegistry;
  }
});
