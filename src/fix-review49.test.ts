/**
 * 单 49：修 B3 清除反查的向外审查（阻断 1–4、重要 1–6）。
 * 关系理由按"判定时展示给模型的候选"反查；临时标题固定；同题分组按写入顺序；旧版清除后补清；
 * 建题成员被清后回 M3；反向裁决一次解除；报告按命中判定清理；空主题 id；回填复核 413。
 * 假模型、假向量、确定时钟，不调真实模型、不真的 sleep。运行：node --test src/fix-review49.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store, type Embedder } from "./store.ts";
import { backup, purge, renderPurge, restore } from "./admin.ts";
import { relateInput, type MemberBody, type RelateBody, type RememberBody } from "./l2.ts";
import { WorkFailure, type Chat, type ChatMessage } from "./llm.ts";
import { PURGED_THEME_TITLE } from "./purge-scope.ts";
import { runRelateBackfill } from "./relate-backfill.ts";
import { RELATE_BATCH, RELATE_SIM, RELATE_TOP, type WorkDeps } from "./work.ts";
import { backgroundThemeTodo, themeTodo } from "./themes.ts";
import * as purgeScopeModule from "./purge-scope.ts";

const CLI = join(import.meta.dirname, "cli.ts");
const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-fix49-")));
process.env.HOME = base;
process.env.AB_REGISTRY = join(base, "repos");
mkdirSync(process.env.AB_REGISTRY);
let n = 0;

const embed: Embedder = Object.assign(async (texts: string[]) => texts.map((t) => {
  const v = new Float32Array(97);
  for (const ch of t) v[ch.codePointAt(0)! % 97] += 1;
  return v;
}), { model: "fake-embed" });

const source = (session: string | null): RememberBody["source"] => ({ host: "claude", session_id: session, transcript: null, anchor: null, summary: "单 49" });
const RUN = "relate-20261203000000-abcd";

function env() {
  const dir = join(base, `e${n++}`);
  mkdirSync(dir);
  mkdirSync(join(dir, "runs"));
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  const put = (session: string | null, text: string): string =>
    store.remember(pid, session, false, { kind: "note", text, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source: source(session) });
  const member = (entry: string, theme: string, extra: Partial<MemberBody> = {}) => {
    const p = store.project().props.get(entry)!;
    const body: MemberBody = { theme, op: "join", project_id: pid, reason: "判定理由", model: "fixture", prompt_version: "v0", input: relateInput(p), ...extra };
    store.commit([{ kind: "member", project_id: pid, session_id: null, target_id: entry, body }], () => {});
  };
  const relate = (from: string, to: string | null, extra: Partial<RelateBody> = {}) => {
    const p = store.project().props.get(from)!;
    store.commit([{ kind: "relate", project_id: pid, session_id: null, target_id: from, body: { outcome: to ? "refines" : "unrelated", target: to, reason: "判定理由", model: "fixture", input: relateInput(p), shown: [], ...extra } }], () => {});
  };
  const residue = (needle: string, kind = "%"): number => Number((store.workDb.prepare("SELECT count(*) AS n FROM events WHERE kind LIKE ? AND body LIKE ?").get(kind, `%${needle}%`) as { n: number }).n);
  const ab = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { env: { ...process.env, AB_HOME: dir, AB_REGISTRY: process.env.AB_REGISTRY, HOME: base }, encoding: "utf8" });
  const title = (theme: string): string => store.project().themes.get(theme)!.title;
  const deps = (chat: Chat): WorkDeps => ({
    store, now: () => new Date("2026-12-03T00:00:00Z"), chat: { chat, model: "fake-llm" }, embedder: embed,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name),
  });
  return { store, dir, pid, put, member, relate, residue, ab, title, deps };
}

// ---------- 阻断 1 ----------

test("阻断 1：关系理由按展示候选反查：判定写下展示给模型的候选 id，清除其中任一条的会话就抹掉理由和报告行", async () => {
  const e = env();
  const a = e.put("sess-A", "取邮箱字段要读 biz_mail 这个列 SENT_甲");
  const b = e.put("sess-B", "取邮箱字段要读 biz_mail 这个列 SENT_乙");
  const c = e.put("sess-C", "取邮箱字段要读 biz_mail 这个列 SENT_丙");
  await e.store.syncVectors(embed, "fake-embed");
  // 假模型：每题都答"全部无关"，理由复述展示的第一个候选（M2 实测的形状）
  const chat = (async (msgs: ChatMessage[]) => {
    const qs = msgs[1].content!.split("## ").slice(1);
    const results = qs.map((q, i) => ({ id: `q${i + 1}`, relations: [{ relation: "unrelated", target: null, reason: `和这些无关：${q.split("\n").filter((l) => l.startsWith("m")).join(" / ")}` }] }));
    return { message: { role: "assistant", content: JSON.stringify({ results }) } as ChatMessage, tokens: 5 };
  }) as Chat;
  const r = await runRelateBackfill(e.deps(chat), { dryRun: false, home: e.dir, concurrency: 1 });
  assert.ok(r.judged >= 2, r.problems.join("|"));
  const rows = e.store.workDb.prepare("SELECT target_id, body FROM events WHERE kind='relate' ORDER BY seq").all() as { target_id: string; body: string }[];
  assert.ok(rows.length >= 2);
  for (const row of rows) {
    const body = JSON.parse(row.body) as RelateBody;
    assert.ok(Array.isArray(body.shown) && body.shown.length > 0, `relate 事件记下展示给模型的候选: ${row.body}`);
    assert.ok(!body.shown.includes(row.target_id), "候选不含主语自己");
  }
  const cRow = JSON.parse(rows.find((x) => x.target_id === c)!.body) as RelateBody;
  assert.ok(cRow.shown!.includes(b), "c 的候选里有 b");
  assert.ok(cRow.reason.includes("SENT_"), "理由里复述了候选正文");
  assert.ok(e.residue("SENT_乙", "relate") > 0, "清除前理由里有乙的原句");

  purge(e.store, e.dir, "sess-B", { dropBackups: false });

  assert.equal(e.residue("SENT_乙"), 0, "c 一端理由复述了 b 的原句，b 被清后整条抹掉（target=null 也要抹）");
  const report = readFileSync(r.file!, "utf8");
  assert.ok(!report.includes("SENT_乙"), "运行报告里复述 b 的理由行也抹了");
  assert.ok(report.includes(c.slice(0, 8)) || JSON.parse(report).verdicts.length >= 2, "报告行的结构留着");
  assert.ok(a);
  e.store.close();
});

test("阻断 1：展示候选里没有被清条目的判定、理由原样（不按理由文字猜）", () => {
  const e = env();
  const a = e.put("sess-A", "甲 SENT_甲");
  const b = e.put("sess-B", "乙");
  const c = e.put("sess-C", "丙");
  e.relate(b, null, { reason: "KEEP_理由_乙丙", shown: [c] });
  e.relate(c, null, { reason: "GONE_理由 提到 SENT_甲", shown: [a, b] });
  purge(e.store, e.dir, "sess-A", { dropBackups: false });
  assert.equal(e.residue("KEEP_理由"), 1);
  assert.equal(e.residue("GONE_理由"), 0);
  assert.ok(e.store.project().props.get(c)!.judged !== null, "只抹理由：c 判过的结论（outcome、目标、指纹）留着，不退回待判");
  assert.equal(e.store.workDb.prepare("SELECT count(*) AS n FROM events WHERE kind='relate' AND body IS NOT NULL").get()!.n, 2, "relate 事件都还在，只是被命中的理由空了");
  e.store.close();
});

test("阻断 1：旧事件没有展示候选，按近邻保守清理：被清条目在主语的向量近邻前 N 内才抹，并在清除报告里报数量", async () => {
  assert.equal(purgeScopeModule.LEGACY_NEIGHBOR_SIM, RELATE_SIM, "推断规则和判定时选候选的规则同值");
  assert.equal(purgeScopeModule.LEGACY_NEIGHBOR_TOP, RELATE_TOP);
  const e = env();
  const s = e.put("sess-S", "取邮箱字段要读 biz_mail 这个列 主语");
  const c = e.put("sess-C", "取邮箱字段要读 biz_mail 这个列 被清");
  const far = e.put("sess-F", "qwerty zxcvb asdfg hjkl poiuy");
  const z = e.put("sess-Z", "poiuy lkjhg mnbvc qwerty asdfg");
  await e.store.syncVectors(embed, "fake-embed");
  e.relate(s, null, { reason: "LEGACY_近邻命中", shown: undefined }); // 旧事件：没有 shown
  e.relate(z, null, { reason: "LEGACY_远处不动", shown: undefined });
  assert.ok(far);

  const r = purge(e.store, e.dir, "sess-C", { dropBackups: false });

  assert.equal(e.residue("LEGACY_近邻命中"), 0, "被清条目是 s 的近邻，理由保守抹掉");
  assert.equal(e.residue("LEGACY_远处不动"), 1, "z 和被清条目不相近，不牵连");
  assert.equal(r.result.inferred, 1, "按近邻推断的数量进结果");
  assert.match(renderPurge(r), /按近邻推断 1 条/);
  e.store.close();
});

// ---------- 阻断 2：临时标题固定，连续清除 ----------

test("阻断 2：清除后主题临时标题固定；连续清除 A、再清标题来源 B，ab get 不含 B 原句；恢复备份后重复一次仍然", () => {
  const e = env();
  const s = e.put(null, "主语 取邮箱");
  const a = e.put("sess-A", "SENT_甲原句 取邮箱要读 biz_mail");
  const b = e.put("sess-B", "SENT_乙原句 取邮箱不要读 email");
  e.member(s, "th000001", { title: "SENT_标题_取邮箱" }); // 创建者活着，邻居 a、b 是被清会话的条目
  e.member(a, "th000001", { peer: true });
  e.member(b, "th000001", { peer: true });
  const before = backup(e.store, e.dir, new Date("2026-12-03T01:00:00Z")).path;

  purge(e.store, e.dir, "sess-A", { dropBackups: false });
  assert.equal(e.title("th000001"), PURGED_THEME_TITLE, "不再从剩余成员正文截标题");
  assert.equal(e.residue("SENT_乙原句"), 1, "b 自己的条目还在（只是标题不再借它的字）");
  const mid = backup(e.store, e.dir, new Date("2026-12-03T02:00:00Z")).path;

  purge(e.store, e.dir, "sess-B", { dropBackups: false });
  assert.equal(e.residue("SENT_乙原句"), 0);
  const got = e.ab("get", "th000001");
  assert.equal(got.status, 0, got.stderr);
  assert.ok(!got.stdout.includes("SENT_乙"), got.stdout);

  for (const [file, label] of [[before, "清除前的备份"], [mid, "第一次清除后的备份"]] as const) {
    restore(e.store, e.dir, file, new Date("2026-12-03T05:00:00Z"));
    purge(e.store, e.dir, "sess-A", { dropBackups: false });
    purge(e.store, e.dir, "sess-B", { dropBackups: false });
    assert.equal(e.residue("SENT_乙"), 0, `${label}恢复并重放后事件表里没有 SENT_乙`);
    assert.ok(!e.ab("get", "th000001").stdout.includes("SENT_乙"), label);
  }
  e.store.close();
});

test("阻断 2：已有 scrubbed 记录里旧版的 30 字临时标题，再次清除时一并规范化", () => {
  const e = env();
  const a = e.put("sess-A", "甲");
  const b = e.put("sess-B", "SENT_乙原句 取邮箱不要读 email 这是一句比较长的话");
  e.member(a, "th000001", { title: "SENT_乙原句 取邮箱不要读 email 这是一句", reason: "", scrubbed: true }); // 旧版清除留下的骨架
  e.member(b, "th000001", { peer: true });
  assert.ok(e.residue("SENT_乙原句", "member") > 0);

  purge(e.store, e.dir, "sess-B", { dropBackups: false });

  assert.equal(e.residue("SENT_乙原句"), 0);
  assert.equal(e.title("th000001"), PURGED_THEME_TITLE);
  e.store.close();
});

// ---------- 阻断 3：同题分组按写入顺序 ----------

test("阻断 3：模型省略可选理由时，同题的创建事件和邻居事件仍是同一次判定", () => {
  const e = env();
  const s1 = e.put(null, "主语一 取邮箱");
  const n1 = e.put("sess-N1", "邻居一 SENT_邻居一原句");
  e.member(s1, "th000001", { title: "SENT_标题引用邻居一原句", reason: "" });
  e.member(n1, "th000001", { peer: true, reason: "" });

  purge(e.store, e.dir, "sess-N1", { dropBackups: false });

  assert.equal(e.title("th000001"), PURGED_THEME_TITLE, "创建事件的标题是对着邻居写的，跟着改写");
  assert.equal(e.residue("SENT_标题"), 0);
  e.store.close();
});

test("阻断 3：相邻两题理由相同，两题不合并：只改被清邻居所在那一题", () => {
  const e = env();
  const s1 = e.put(null, "主语一");
  const n1 = e.put("sess-N1", "邻居一");
  const s2 = e.put(null, "主语二");
  const n2 = e.put(null, "邻居二");
  e.member(s1, "th000001", { title: "标题一", reason: "同一句理由" });
  e.member(n1, "th000001", { peer: true, reason: "同一句理由" });
  e.member(s2, "th000002", { title: "标题二", reason: "同一句理由" });
  e.member(n2, "th000002", { peer: true, reason: "同一句理由" });

  purge(e.store, e.dir, "sess-N1", { dropBackups: false });

  assert.equal(e.title("th000001"), PURGED_THEME_TITLE);
  assert.equal(e.title("th000002"), "标题二", "独立主题的标题不改");
  assert.equal(e.residue("同一句理由"), 2, "第二题的两条事件理由原样");
  e.store.close();
});

// ---------- 阻断 4：旧版清除后补清 ----------

/** 模拟旧版（eb6ea83）的清除：只置空作为起点的事件正文、写下声明，其余不动。 */
function legacyPurge(e: ReturnType<typeof env>, session: string): void {
  const db = e.store.workDb;
  const ids = (db.prepare("SELECT id FROM events WHERE session_id=? OR target_id IN (SELECT id FROM events WHERE session_id=? AND kind='remember')").all(session, session) as { id: string }[]).map((r) => r.id);
  db.prepare("UPDATE events SET body=NULL, body_hash=NULL, actor=NULL, machine=NULL WHERE id IN (SELECT value FROM json_each(?))").run(JSON.stringify(ids));
  db.prepare("INSERT INTO events(id,ts,kind,project_id,session_id,ephemeral,target_id,body) VALUES(?,?,?,?,?,0,NULL,?)").run("legacy-purge-1", "2026-12-02T00:00:00.000Z", "purge", null, null, JSON.stringify({ range: { session_id: session }, enumerated: ids }));
}

test("阻断 4：旧版清除（起点事件正文已空）后再执行 ab purge：邻居的归属理由和创建事件的标题补清", () => {
  const e = env();
  const s = e.put(null, "主语 取邮箱");
  const c = e.put("sess-C", "被清条目 SENT_被清原句");
  e.member(s, "th000001", { title: "SENT_标题引用被清原句", reason: "SENT_理由_主语一端" });
  e.member(c, "th000001", { peer: true, reason: "SENT_理由_主语一端" }); // 被清条目的 peer 事件：旧版置空它
  legacyPurge(e, "sess-C");
  assert.ok(e.residue("SENT_理由") === 1 && e.residue("SENT_标题") === 1, "旧版留下了另一端的理由和标题");

  const r = purge(e.store, e.dir, "sess-C", { dropBackups: false });

  assert.equal(e.residue("SENT_理由"), 0);
  assert.equal(e.residue("SENT_标题"), 0);
  assert.equal(e.title("th000001"), PURGED_THEME_TITLE);
  assert.equal(r.result.purge_event, null, "不重复写声明，只补做各面");
  assert.ok(r.complete, renderPurge(r));
  e.store.close();
});

test("阻断 4：被清条目是主语（自己的事件正文已空）时，跟在后面的邻居事件理由补清", () => {
  const e = env();
  const c = e.put("sess-C", "被清条目 SENT_被清原句");
  const nb = e.put(null, "邻居");
  e.member(c, "th000001", { title: "SENT_标题引用被清原句", reason: "SENT_理由_被清为主语" });
  e.member(nb, "th000001", { peer: true, reason: "SENT_理由_被清为主语" });
  legacyPurge(e, "sess-C");

  const r = purge(e.store, e.dir, "sess-C", { dropBackups: false });

  assert.equal(e.residue("SENT_理由"), 0);
  assert.equal(e.residue("SENT_标题"), 0);
  assert.ok(r.complete, renderPurge(r));
  e.store.close();
});

test("阻断 4：旧版清除后划不清同题范围：列出未确认的事件，状态“部分”，不误抹别的判定", () => {
  const e = env();
  const c = e.put("sess-C", "被清条目");
  const x = e.put(null, "另一条甲");
  const y = e.put(null, "另一条乙");
  const w = e.put(null, "另一条丙");
  e.member(y, "th000002", { title: "标题二", reason: "OTHER_远处" });
  e.member(w, "th000002", { peer: true, reason: "OTHER_远处" });
  e.member(x, "th000002", { reason: "UNK_理由甲" }); // 加入已有主题，没有标题
  e.member(c, "th000002", { reason: "UNK_理由被清" }); // 旧版置空它之后，历史信息划不清它和前面那条是不是同一次判定
  const db = e.store.workDb;
  const cRow = (db.prepare("SELECT id FROM events WHERE kind='member' AND target_id=?").get(c) as { id: string }).id;
  db.prepare("UPDATE events SET body=NULL, body_hash=NULL WHERE id=?").run(cRow);
  db.prepare("UPDATE events SET body=NULL WHERE kind='remember' AND session_id='sess-C'").run();
  db.prepare("INSERT INTO events(id,ts,kind,project_id,session_id,ephemeral,target_id,body) VALUES(?,?,?,?,?,0,NULL,?)").run("legacy-purge-2", "2026-12-02T00:00:00.000Z", "purge", null, null, JSON.stringify({ range: { session_id: "sess-C" }, enumerated: [cRow] }));

  const r = purge(e.store, e.dir, "sess-C", { dropBackups: false });

  assert.equal(r.complete, false, "有划不清的范围就不能说都清干净了");
  const face = r.faces.find((f) => f.status === "部分" && /未确认/.test(f.detail));
  assert.ok(face, renderPurge(r));
  assert.equal((face!.paths ?? []).length, 1, "列出划不清的那条归属事件");
  assert.equal(e.residue("UNK_理由甲"), 1, "划不清的不动，留给人判断");
  assert.equal(e.residue("OTHER_远处"), 2, "远处另一题不受牵连");
  e.store.close();
});

// ---------- 重要 1：建题成员被清后双主题成员回 M3 ----------

test("重要 1：建题成员被清后，引用消失主题的整次判定标过期；带 M2 运行号的回 M3 待判，不进后台待判", () => {
  const e = env();
  const x = e.put("sess-X", "建题成员 SENT_x");
  const y = e.put(null, "另一主题创建者");
  const f1 = e.put(null, "双主题成员一");
  const f2 = e.put(null, "双主题成员二");
  for (const id of [x, y, f1, f2]) e.relate(id, null, { run: RUN }); // M2 判过关系
  e.member(y, "th0000aa", { title: "其他主题甲" });
  e.member(y, "th0000ff", { title: "其他主题乙" });
  e.member(x, "th0000bb", { title: "建题主题" }); // 创建者 x 将被清
  e.member(f1, "th0000aa"); // f1 的判定：先进别的主题，后进 bb（被清的创建者建的）
  e.member(f1, "th0000bb");
  e.member(f2, "th0000bb"); // f2：先进 bb，后进别的主题（失效事件在前，同一次判定还有后续事件）
  e.member(f2, "th0000ff");
  assert.ok(e.store.project().props.get(f1)!.themed !== null);

  purge(e.store, e.dir, "sess-X", { dropBackups: false });

  const p = e.store.project();
  assert.equal(p.themes.has("th0000bb"), false, "建题成员被清，主题消失");
  for (const f of [f1, f2]) {
    assert.equal(p.props.get(f)!.themed, null, "引用消失主题的整次判定作废");
    assert.ok(themeTodo(p).some((t) => t.id === f), "回到待判");
    assert.ok(!backgroundThemeTodo(p).some((t) => t.id === f), "带 M2 运行号：留给 M3，后台不碰");
  }
  assert.deepEqual(p.props.get(f1)!.themes, ["th0000aa"], "仍有效的归属保留");
  e.store.close();
});

// ---------- 重要 2：反向裁决一次解除 ----------

test("重要 2：一次反向裁决解除原主语最后一条未解关系；原主语还有别的未解关系时不动", () => {
  const e = env();
  const mk = (label: string): string =>
    e.store.remember(e.pid, null, false, { kind: "note", text: `条目 ${label}`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source: source(null), unreconciled: true });
  const a = mk("A");
  const b = mk("B");
  const c = mk("C");
  const d = mk("D");
  const rel = (from: string, to: string, outcome: "unsure" | "unrelated", model: string) =>
    e.store.commit([{ kind: "relate", project_id: e.pid, session_id: null, target_id: from, body: { outcome, target: to, reason: "r", model } }], () => {});
  rel(a, b, "unsure", "m"); // A 只剩对 B 一条未解
  rel(c, b, "unsure", "m");
  rel(c, d, "unsure", "m"); // C 有两条未解
  assert.equal(e.store.project().props.get(a)!.unreconciled, true);

  rel(b, a, "unrelated", "user"); // ab relate B A --coexist，只发这一次
  assert.equal(e.store.project().props.get(a)!.unreconciled, false, "A 的最后一条未解关系被另一端解开");
  rel(b, c, "unrelated", "user");
  assert.equal(e.store.project().props.get(c)!.unreconciled, true, "C 还有对 D 的未解关系，保留");
  rel(d, c, "unrelated", "user");
  assert.equal(e.store.project().props.get(c)!.unreconciled, false);
  e.store.close();
});

// ---------- 重要 3：报告按命中判定清理 ----------

test("重要 3：报告按运行号、主语、目标、结论定位命中的行；同一主语的别的判定、别的运行、别的主题标题不动", () => {
  const e = env();
  const a = e.put("sess-A", "甲 SENT_甲");
  const s = e.put(null, "主语");
  const t = e.put(null, "目标");
  e.relate(s, null, { reason: "HIT_展示了甲", shown: [a], run: RUN });
  e.relate(s, t, { reason: "KEEP_同主语另一对", shown: [t], run: RUN });
  e.member(s, "th000001", { title: "SENT_标题_改写", reason: "x", run: RUN });
  e.member(a, "th000001", { peer: true, reason: "x", run: RUN });
  e.member(t, "th000002", { title: "KEEP_标题_别的主题", reason: "y", run: RUN });
  e.member(s, "th000002", { peer: true, reason: "y", run: RUN });
  const file = join(e.dir, "runs", `${RUN}.json`);
  writeFileSync(file, JSON.stringify({
    run: RUN,
    verdicts: [
      { subject: s, target: null, outcome: "unrelated", reason: "HIT_展示了甲" },
      { subject: s, target: t, outcome: "refines", reason: "KEEP_同主语另一对" },
    ],
    created: [{ id: "th000001", title: "SENT_标题_改写" }, { id: "th000002", title: "KEEP_标题_别的主题" }],
    themes: [{ theme: "th000001", title: "SENT_标题_改写", outcome: "version" }, { theme: "th000002", title: "KEEP_标题_别的主题", outcome: "version" }],
  }));
  const other = join(e.dir, "runs", "relate-20261203000001-ffff.json");
  writeFileSync(other, JSON.stringify({ run: "relate-20261203000001-ffff", verdicts: [{ subject: s, target: null, outcome: "unrelated", reason: "HIT_展示了甲" }] }));

  purge(e.store, e.dir, "sess-A", { dropBackups: false });

  const got = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(got.verdicts[0].reason, "", "命中的判定行抹掉");
  assert.equal(got.verdicts[1].reason, "KEEP_同主语另一对", "同一主语的另一对判定不牵连");
  assert.equal(got.created[0].title, PURGED_THEME_TITLE, "实际被改写的创建记录对应的标题换成固定标题");
  assert.equal(got.themes[0].title, PURGED_THEME_TITLE);
  assert.equal(got.created[1].title, "KEEP_标题_别的主题");
  assert.equal(got.themes[1].title, "KEEP_标题_别的主题");
  assert.ok(readFileSync(other, "utf8").includes("HIT_展示了甲"), "别的运行的报告不动（运行号不同）");
  assert.equal(e.residue("KEEP_标题_别的主题"), 1);
  e.store.close();
});

// ---------- 重要 4：空主题 id ----------

test("重要 4：含孤立判定（theme 为空）的会话：不把 embedding.json 列为含被清内容、不删 debug 文件，清除完整", () => {
  const e = env();
  const c = e.put("sess-C", "孤立条目");
  e.member(c, "", { op: "leave", reason: "孤立，不属于任何主题" });
  writeFileSync(join(e.dir, "embedding.json"), JSON.stringify({ model: "x" }));
  mkdirSync(join(e.dir, "debug"));
  writeFileSync(join(e.dir, "debug", "keep.log"), "和被清会话无关的调试输出");
  writeFileSync(join(e.dir, "runs", "relate-20261203000009-aaaa.json"), JSON.stringify({ verdicts: [{ subject: "ffffffff", target: null, outcome: "unrelated", reason: "别的判定的理由" }], problems: ["别的问题"] }));

  const r = purge(e.store, e.dir, "sess-C", { dropBackups: false });

  assert.ok(r.complete, renderPurge(r));
  assert.ok(existsSync(join(e.dir, "debug", "keep.log")), "debug 里与被清内容无关的文件不删");
  assert.ok(readFileSync(join(e.dir, "runs", "relate-20261203000009-aaaa.json"), "utf8").includes("别的判定的理由"));
  assert.deepEqual(r.result.themes, [], "空主题 id 不进主题集合");
  e.store.close();
});

// ---------- 重要 5：回填复核 413 ----------

test("重要 5：回填复核遇 413：本批未提交的结论丢弃、记本批错误、后批照常；后台普通单对失败处理不变", async () => {
  const e = env();
  for (let i = 0; i < RELATE_BATCH * 2; i++) e.put(null, `取邮箱字段要读 biz_mail 这个列 [${i}]`);
  await e.store.syncVectors(embed, "fake-embed");
  let rechecks = 0;
  let mainCalls = 0;
  const chat = (async (msgs: ChatMessage[]) => {
    if (msgs[0].content!.includes("复核")) {
      if (rechecks++ === 0) {
        const err = new WorkFailure("http_error", "模型接口 HTTP 413");
        err.status = 413;
        throw err;
      }
      return { message: { role: "assistant", content: JSON.stringify({ results: [{ id: "q1", relations: [{ relation: "refines", target: "m1", reason: "复核改判补充" }] }] }) } as ChatMessage, tokens: 4 };
    }
    mainCalls++;
    const count = msgs[1].content!.split("## ").length - 1;
    const results = Array.from({ length: count }, (_, i) => ({ id: `q${i + 1}`, relations: [{ relation: "duplicate", target: "m1", reason: "批量判重复" }] }));
    return { message: { role: "assistant", content: JSON.stringify({ results }) } as ChatMessage, tokens: 11 };
  }) as Chat;

  const r = await runRelateBackfill(e.deps(chat), { dryRun: false, home: e.dir, concurrency: 1 });

  assert.equal(mainCalls, 2, "413 之后后一批照常发出");
  assert.ok(r.errors >= 1, "记本批错误");
  assert.ok(r.problems.some((p) => /413/.test(p)), r.problems.join("|"));
  const subjects = (e.store.workDb.prepare("SELECT DISTINCT target_id FROM events WHERE kind='relate'").all() as { target_id: string }[]).map((x) => x.target_id);
  const unsure = Number((e.store.workDb.prepare("SELECT count(*) AS n FROM events WHERE kind='relate' AND body LIKE '%unsure%'").get() as { n: number }).n);
  assert.equal(unsure, 0, "413 不能降成可提交的 unsure");
  assert.ok(subjects.length > 0 && subjects.length < RELATE_BATCH * 2, `只有后批的主语写了结论: ${subjects.length}`);
  const again = await runRelateBackfill(e.deps(chat), { dryRun: true, home: e.dir });
  assert.ok(again.pending > 0, "被丢弃的那批仍待判");
  e.store.close();
});

test("重要 6：recheckCostly 的三个决定：继续本批、放弃本批、停止后批", async () => {
  const work = await import("./work.ts");
  assert.equal(typeof work.recheckCostly, "function");
  assert.ok(!/\bnull\b/.test(String(work.RECHECK_DECISIONS ?? "")), "决定是具名值，不用 null 表示放弃整批");
  assert.deepEqual([...work.RECHECK_DECISIONS].sort(), ["abandon-batch", "continue", "stop"]);
});

