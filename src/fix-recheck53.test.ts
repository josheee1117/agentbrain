/**
 * 单 54：修单 49 复审（t-53）的阻断 1–3、重要 1–2 与次要。
 * 旧事件近邻推断不截断；重跑和补清不失明；恢复备份带上清除声明；重跑幂等；骨架置空顺序。
 * 假模型、假向量、确定时钟，不调真实模型、不真的 sleep。运行：node --test src/fix-recheck53.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store, type Embedder } from "./store.ts";
import { backup, purge, renderPurge, restore, scrubRunReport } from "./admin.ts";
import { relateInput, type MemberBody, type RelateBody, type RememberBody } from "./l2.ts";
import { PURGED_THEME_TITLE } from "./purge-scope.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-fix53-")));
process.env.HOME = base;
process.env.AB_REGISTRY = join(base, "repos");
mkdirSync(process.env.AB_REGISTRY);
let n = 0;

const embed: Embedder = Object.assign(async (texts: string[]) => texts.map((t) => {
  const v = new Float32Array(97);
  for (const ch of t) v[ch.codePointAt(0)! % 97] += 1;
  return v;
}), { model: "fake-embed" });

const source = (session: string | null): RememberBody["source"] => ({ host: "claude", session_id: session, transcript: null, anchor: null, summary: "单 54" });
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
  const reasons = (): Map<string, string> => new Map((store.workDb.prepare("SELECT id, body FROM events WHERE kind='relate' AND body IS NOT NULL").all() as { id: string; body: string }[]).map((r) => [r.id, (JSON.parse(r.body) as RelateBody).reason]));
  return { store, dir, pid, put, member, relate, residue, reasons };
}

/** 旧版（eb6ea83）的清除：只置空起点事件、写没有 scope 的声明。 */
function legacyPurge(e: ReturnType<typeof env>, session: string): void {
  const db = e.store.workDb;
  const ids = (db.prepare("SELECT id FROM events WHERE session_id=? OR target_id IN (SELECT id FROM events WHERE session_id=? AND kind='remember')").all(session, session) as { id: string }[]).map((r) => r.id);
  db.prepare("UPDATE events SET body=NULL, body_hash=NULL, actor=NULL, machine=NULL WHERE id IN (SELECT value FROM json_each(?))").run(JSON.stringify(ids));
  db.prepare("INSERT INTO events(id,ts,kind,project_id,session_id,ephemeral,target_id,body) VALUES(?,?,?,?,?,0,NULL,?)").run("legacy-purge-1", "2026-12-02T00:00:00.000Z", "purge", null, null, JSON.stringify({ range: { session_id: session }, enumerated: ids }));
}

// ---------- 阻断 1：旧事件近邻推断不截断 ----------

test("阻断 1：被清条目在主语近邻里排第 5 也算展示过（不截前 3）；用户裁决不按近邻推断", async () => {
  const e = env();
  const s = e.put(null, "取邮箱字段要读 biz_mail 这个列 主语");
  for (const x of ["甲", "乙", "丙", "丁"]) e.put(null, `取邮箱字段要读 biz_mail 这个列 主语${x}`); // 4 条比被清条目更近
  e.put("sess-C", "取邮箱字段要读 biz_mail 这个列 被清条目 另外还有许多不相干的字 zxcvb qwert");
  await e.store.syncVectors(embed, "fake-embed");
  e.relate(s, null, { reason: "LEGACY_第五近邻", shown: undefined });
  e.relate(s, null, { reason: "USER_用户裁决不推断", shown: undefined, model: "user" });

  const r = purge(e.store, e.dir, "sess-C", { dropBackups: false });

  assert.equal(e.residue("LEGACY_第五近邻"), 0, "近邻排名不截断：同范围余弦够就算展示过");
  assert.equal(e.residue("USER_用户裁决不推断"), 1, "用户手工裁决不看向量近邻");
  assert.equal(r.result.inferred, 1);
  e.store.close();
});

// ---------- 阻断 2：重跑和补清不失明 ----------

test("阻断 2：scrubRunReport 对 verdicts 行主语或目标是被清条目的也抹理由，只该行", () => {
  const report = { run: RUN, verdicts: [
    { subject: "cleared1", target: "other1", outcome: "refines", reason: "R_主语被清" },
    { subject: "other1", target: "cleared1", outcome: "refines", reason: "R_目标被清" },
    { subject: "other1", target: "other2", outcome: "refines", reason: "R_无关" },
  ] };
  const k = scrubRunReport(report, { relateHits: [], props: new Set(["cleared1"]), titleThemes: new Set(), problemIds: new Set(), retitleThemes: new Set() });
  assert.equal(k, 2);
  assert.deepEqual(report.verdicts.map((v) => v.reason), ["", "", "R_无关"]);
});

test("阻断 2：runs/ 首次读不了，修好后重跑：L1 理由已空的命中仍补清报告（新事件带 shown）", () => {
  const e = env();
  const a = e.put("sess-A", "甲 SENT_甲");
  const s = e.put(null, "主语");
  e.relate(s, null, { reason: "SECRET_A 复述了甲", shown: [a], run: RUN });
  const file = join(e.dir, "runs", `${RUN}.json`);
  writeFileSync(file, "{"); // 读不了的报告
  const first = purge(e.store, e.dir, "sess-A", { dropBackups: false });
  assert.equal(first.complete, false);
  assert.equal(e.residue("SECRET_A"), 0, "L1 已先提交");
  writeFileSync(file, JSON.stringify({ run: RUN, verdicts: [{ subject: s, target: null, outcome: "unrelated", reason: "SECRET_A 复述了甲" }] }));

  const again = purge(e.store, e.dir, "sess-A", { dropBackups: false });

  assert.ok(again.complete, renderPurge(again));
  assert.ok(!readFileSync(file, "utf8").includes("SECRET_A"), "重跑把报告里的理由抹了");
  e.store.close();
});

test("阻断 2：旧版（无 scope 声明）清除后库里仍有未抹的无 shown 模型关系：关系面报部分；新版声明不报", () => {
  const legacy = env();
  const c = legacy.put("sess-C", "被清条目");
  const x = legacy.put(null, "无关条目");
  legacy.relate(x, null, { reason: "OLD_无法确认", shown: undefined });
  legacyPurge(legacy, "sess-C");
  const r = purge(legacy.store, legacy.dir, "sess-C", { dropBackups: false });
  const face = r.faces.find((f) => f.name === "关系与归属判定")!;
  assert.equal(face.status, "部分", renderPurge(r));
  assert.match(face.detail, /旧版清除/);
  assert.equal(legacy.residue("OLD_无法确认"), 1, "划不清的不乱抹");
  assert.ok(c);
  legacy.store.close();

  const fresh = env();
  fresh.put("sess-C", "被清条目");
  const y = fresh.put(null, "无关条目");
  fresh.relate(y, null, { reason: "OLD_新版无需确认", shown: undefined });
  purge(fresh.store, fresh.dir, "sess-C", { dropBackups: false }); // 新版声明
  const again = purge(fresh.store, fresh.dir, "sess-C", { dropBackups: false });
  assert.equal(again.faces.find((f) => f.name === "关系与归属判定")!.status, "成功", renderPurge(again));
  fresh.store.close();
});

// ---------- 阻断 3：恢复备份带上声明 ----------

test("阻断 3：备份 → 清除 → 恢复：无关关系理由（含用户裁决）一条不少，被清相关的仍抹掉", async () => {
  const e = env();
  const s = e.put(null, "取邮箱字段要读 biz_mail 这个列 主语");
  e.put("sess-C", "取邮箱字段要读 biz_mail 这个列 被清条目");
  const far = e.put(null, "qwerty zxcvb asdfg hjkl poiuy");
  await e.store.syncVectors(embed, "fake-embed");
  e.relate(s, null, { reason: "GONE_近邻推断", shown: undefined });
  e.relate(far, null, { reason: "KEEP_旧事件无关", shown: undefined });
  e.relate(far, s, { reason: "KEEP_用户裁决", shown: undefined, model: "user" });
  const bk = backup(e.store, e.dir, new Date("2026-12-03T01:00:00Z")).path;
  const nonEmptyBefore = [...e.reasons().values()].filter((x) => x !== "").length;

  purge(e.store, e.dir, "sess-C", { dropBackups: false });
  assert.equal(e.residue("GONE_近邻推断"), 0);
  restore(e.store, e.dir, bk, new Date("2026-12-03T02:00:00Z"));

  const after = [...e.reasons().values()];
  assert.equal(e.residue("GONE_近邻推断"), 0, "被清相关的理由恢复后仍抹掉");
  assert.equal(e.residue("KEEP_旧事件无关"), 1);
  assert.equal(e.residue("KEEP_用户裁决"), 1, "用户裁决一条不少");
  assert.equal(after.filter((x) => x !== "").length, nonEmptyBefore - 1, "只少被清相关的那一条");
  e.store.close();
});

test("阻断 3：Store.purgedDeclarations 读出声明的会话、枚举和版本；新声明带 scope=b3", () => {
  const e = env();
  e.put("sess-C", "被清条目");
  purge(e.store, e.dir, "sess-C", { dropBackups: false });
  const d = e.store.purgedDeclarations();
  assert.equal(d.length, 1);
  assert.equal(d[0].sessionId, "sess-C");
  assert.equal(d[0].b3, true);
  assert.ok(d[0].enumerated.length >= 1);
  e.store.close();
});

// ---------- 重要 1：重跑幂等 ----------

test("重要 1：新版连续清两次都完整：前一个已建完的判定不被列为未确认", () => {
  const e = env();
  const y = e.put(null, "前题创建者");
  const w = e.put(null, "前题邻居");
  const c = e.put("sess-C", "被清条目一");
  const nb = e.put("sess-C", "被清条目二");
  e.member(y, "th000002", { title: "前题", reason: "R_前题" });
  e.member(w, "th000002", { peer: true, reason: "R_前题" });
  e.member(c, "th000001", { title: "SENT_本题标题", reason: "R_本题" });
  e.member(nb, "th000001", { peer: true, reason: "R_本题" });

  const first = purge(e.store, e.dir, "sess-C", { dropBackups: false });
  assert.ok(first.complete, renderPurge(first));
  const second = purge(e.store, e.dir, "sess-C", { dropBackups: false });

  assert.ok(second.complete, renderPurge(second));
  assert.deepEqual(second.result.unconfirmed, []);
  assert.equal(e.residue("R_前题"), 2, "前题不动");
  e.store.close();
});

test("重要 1：孤立的空主题 leave 在前、被清会话在后，重跑不报未确认", () => {
  const e = env();
  const z = e.put(null, "孤立条目");
  const c = e.put("sess-C", "被清条目");
  e.member(z, "", { op: "leave", reason: "R_孤立" });
  e.member(c, "", { op: "leave", reason: "R_被清孤立" });

  assert.ok(purge(e.store, e.dir, "sess-C", { dropBackups: false }).complete);
  const second = purge(e.store, e.dir, "sess-C", { dropBackups: false });

  assert.ok(second.complete, renderPurge(second));
  assert.equal(e.residue("R_孤立"), 1);
  e.store.close();
});

test("重要 1：旧版声明后真有歧义的范围仍列未确认（前题建了主题且见过 peer，后接已空的起点）", () => {
  const e = env();
  const y = e.put(null, "前题创建者");
  const w = e.put(null, "前题邻居");
  const c = e.put("sess-C", "被清条目");
  e.member(y, "th000002", { title: "前题", reason: "UNK_前题" });
  e.member(w, "th000002", { peer: true, reason: "UNK_前题" });
  e.member(c, "th000002", { reason: "UNK_被清" });
  legacyPurge(e, "sess-C");

  const r = purge(e.store, e.dir, "sess-C", { dropBackups: false });

  assert.equal(r.complete, false);
  assert.equal(r.result.unconfirmed.length, 2);
  assert.equal(e.residue("UNK_前题"), 2, "划不清的不动");
  e.store.close();
});

// ---------- 次要 1：骨架置空顺序 ----------

test("次要 1：先清 A 再清 B：B 自己已被 A 的清除改成骨架的归属事件要置空", () => {
  const e = env();
  const s = e.put(null, "主语");
  const a = e.put("sess-A", "甲");
  const b = e.put("sess-B", "乙");
  e.member(s, "th000001", { title: "SENT_标题", reason: "R" });
  e.member(a, "th000001", { peer: true, reason: "R" });
  e.member(b, "th000001", { peer: true, reason: "R" });

  purge(e.store, e.dir, "sess-A", { dropBackups: false });
  const mid = e.store.workDb.prepare("SELECT body FROM events WHERE kind='member' AND target_id=?").get(b) as { body: string | null };
  assert.ok(mid.body !== null && (JSON.parse(mid.body) as MemberBody).scrubbed === true, "A 的清除把 B 的归属事件改成骨架");
  purge(e.store, e.dir, "sess-B", { dropBackups: false });

  const row = e.store.workDb.prepare("SELECT body FROM events WHERE kind='member' AND target_id=?").get(b) as { body: string | null };
  assert.equal(row.body, null, "指向本次被清条目的骨架置空，结果不随先清谁而变");
  assert.equal(e.store.project().themes.get("th000001")?.title ?? PURGED_THEME_TITLE, PURGED_THEME_TITLE);
  e.store.close();
});

// ---------- 复审 55 I3：已清过的会话补清，已清的源版本也是追链起点 ----------

test("I3：已清过一次的会话补清：声明里已清的 derive 版本当追链起点，钉回它的后代版本被抹成骨架", () => {
  const e = env();
  e.put("sess-A", "甲");
  const derive = (extra: Record<string, unknown>): void => {
    e.store.commit([{ kind: "derive", project_id: e.pid, session_id: null, target_id: null, body: { theme: "th000001", mode: "verbatim", points: [{ text: "SECRET_V 要点原句", cites: [], conditions: [], scenes: [], confirmed: false }], basis: {}, groups: [], sessions: ["sess-A"], check: { ok: true, missing: [] }, ...extra } as never }] as never, () => {});
  };
  const idOf = (n: number): string => (e.store.workDb.prepare("SELECT id FROM events WHERE kind='derive' ORDER BY seq LIMIT 1 OFFSET ?").get(n) as { id: string }).id;
  derive({}); // V1 依赖会话 A
  purge(e.store, e.dir, "sess-A", { dropBackups: false });
  assert.equal(e.residue("SECRET_V", "derive"), 0, "V1 清掉了");
  derive({ sessions: [], pinned: idOf(0) }); // 清除之后写的钉回版：只带当前会话（空），钉的是已清的 V1
  assert.equal(e.residue("SECRET_V", "derive"), 1);

  const again = purge(e.store, e.dir, "sess-A", { dropBackups: false });

  assert.equal(e.residue("SECRET_V", "derive"), 0, "钉回版是已清版本的后代，补清时抹成骨架");
  const body = JSON.parse((e.store.workDb.prepare("SELECT body FROM events WHERE id=?").get(idOf(1)) as { body: string }).body) as { scrubbed?: boolean; points: unknown[] };
  assert.equal(body.scrubbed, true);
  assert.deepEqual(body.points, []);
  assert.equal(again.result.purge_event, null);
  e.store.close();
});
