/**
 * 清除反查（知识层 B3，设计 §5.7"清除反查"）：清除一个会话时，从它来的内容都要抹掉——
 * 它记下的条目、它作出的关系判定与主题归属判定（含另一端事件里同一段理由）、依赖它们的知识版本原句、主题标题、运行报告。
 * 假的确定时钟和夹具事件，不调真实模型、不真的 sleep。运行：node --test src/purge-knowledge.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store } from "./store.ts";
import { backup, purge, restore } from "./admin.ts";
import { relateInput, type DeriveBody, type MemberBody, type RelateBody, type RememberBody } from "./l2.ts";
import { backgroundKnowledgeTodo, publishKnowledge, titleWork } from "./knowledge.ts";
import { PURGED_THEME_TITLE } from "./purge-scope.ts";
import { revertRun } from "./runs.ts";

const CLI = join(import.meta.dirname, "cli.ts");
const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-purge-knowledge-")));
let n = 0;

const REASON = "SENT_理由_判定把甲乙放进同一主题";
const TITLE = "SENT_标题_取邮箱字段";
const A_TEXT = "SENT_甲原句 取邮箱要读 biz_mail";
const B_TEXT = "乙原句 取邮箱不要读 email";

const source = (session: string): RememberBody["source"] => ({ host: "claude", session_id: session, transcript: null, anchor: null, summary: "B3 清除" });

function env() {
  const dir = join(base, `e${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  const put = (session: string, text: string, trigger?: string): string =>
    store.remember(pid, session, false, { kind: "note", text, ...(trigger ? { trigger } : {}), confirmed: true, origin: "manual", basis: "user_directive", evidence: [], source: source(session) });
  const member = (entry: string, theme: string, session: string | null, extra: Partial<MemberBody> = {}) => {
    const p = store.project().props.get(entry)!;
    const body: MemberBody = { theme, op: "join", project_id: pid, reason: REASON, model: "fixture", prompt_version: "v0", input: relateInput(p), ...extra };
    store.commit([{ kind: "member", project_id: pid, session_id: session, target_id: entry, body }], () => {});
  };
  const relate = (from: string, to: string, session: string | null, reason = REASON, extra: Partial<RelateBody> = {}) => {
    const p = store.project().props.get(from)!;
    store.commit([{ kind: "relate", project_id: pid, session_id: session, target_id: from, body: { outcome: "refines", target: to, reason, model: "fixture", input: relateInput(p), ...extra } }], () => {});
  };
  const publish = (theme: string, run?: string) => publishKnowledge(store, theme, { fence: () => {}, ...(run ? { run } : {}) });
  /** 事件表里某个字节串还出现在几条事件里；kind 限定事件种类（没清的会话自己记下的条目当然还在，查知识层要限定）。 */
  const residue = (needle: string, kind = "%"): number => Number((store.workDb.prepare("SELECT count(*) AS n FROM events WHERE kind LIKE ? AND body LIKE ?").get(kind, `%${needle}%`) as { n: number }).n);
  const ab = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { env: { ...process.env, AB_HOME: dir, AB_REGISTRY: join(base, "repos"), HOME: base }, encoding: "utf8" });
  const derives = (): DeriveBody[] =>
    (store.workDb.prepare("SELECT body FROM events WHERE kind='derive' AND body IS NOT NULL ORDER BY seq").all() as { body: string }[]).map((r) => JSON.parse(r.body) as DeriveBody);
  return { store, dir, pid, put, member, relate, publish, residue, ab, derives };
}

/** 库文件（含空闲页）里一个字节串出现几次。 */
function fileHits(file: string, needle: string): number {
  const buf = readFileSync(file);
  const k = Buffer.from(needle);
  let c = 0;
  for (let i = buf.indexOf(k); i !== -1; i = buf.indexOf(k, i + 1)) c++;
  return c;
}

/** 会话 A 记 a、会话 B 记 b，会话 C 判 a–b 补充（两端事件带同一段理由）并把两者建成主题 T，知识版本 K 引用 a、b。 */
function seedCase() {
  const e = env();
  const a = e.put("sess-A", A_TEXT);
  const b = e.put("sess-B", B_TEXT);
  mkdirSync(join(e.dir, "runs"));
  e.relate(a, b, "sess-C");
  e.relate(b, a, null); // 另一端：模型的回写事件没有会话，理由是同一段
  e.member(a, "th000001", "sess-C", { title: TITLE });
  e.member(b, "th000001", null, { peer: true });
  e.publish("th000001", "knowledge-20261202000000-abcd");
  return { ...e, a, b };
}

test("清除 C：relate 理由两端都空，主题标题被抹，知识正文被抹，主题标脏后用剩余依据重算", () => {
  const e = seedCase();
  assert.ok(e.residue(TITLE) > 0 && e.residue("SENT_甲原句", "derive") > 0 && e.residue(REASON) > 0, "夹具先有这些内容");
  assert.equal(e.store.project().themes.get("th000001")!.knowledge!.points.length, 2);

  purge(e.store, e.dir, "sess-C", { dropBackups: false });

  assert.equal(e.residue(REASON), 0, "两端 relate 和 member 里的理由都抹了");
  assert.equal(e.residue(TITLE), 0, "创建主题那条 join 的标题抹了");
  assert.equal(e.residue("SENT_甲原句", "derive"), 0, "知识版本里的原句抹了");
  assert.equal(e.residue("乙原句", "derive"), 0, "引用 b 的要点也在这个知识版本里，整版抹掉");
  const p = e.store.project();
  const t = p.themes.get("th000001")!;
  assert.equal(t.title, PURGED_THEME_TITLE, "标题换成固定的临时标题，不借剩余成员的原句");
  assert.deepEqual(t.members.sort(), [e.a, e.b].sort(), "归属骨架留着，不破坏回放");
  assert.equal(t.knowledge!.points.length, 0, "被抹的版本留空骨架，不能再被读出原句");
  assert.equal(t.dirty, true);
  assert.deepEqual(backgroundKnowledgeTodo(p).map((x) => x.id), ["th000001"], "后台下一次排空就会重算");

  e.publish("th000001");
  const fresh = e.store.project().themes.get("th000001")!;
  assert.equal(fresh.dirty, false);
  assert.deepEqual(fresh.knowledge!.points.map((x) => x.text).sort(), [A_TEXT, B_TEXT].sort(), "重算用剩余的两条原句（a、b 不是 C 记下的）");
  assert.equal(e.derives().at(-1)!.sessions.includes("sess-C"), false, "新版本的依赖会话里没有被清会话");
  e.store.close();
});

test("清除 A：a 的正文、知识里 a 的原句、runs 报告里 a 的内容都没了；主题只剩 b，用 b 重算", () => {
  const e = env();
  const a = e.put("sess-A", A_TEXT);
  const b = e.put("sess-B", B_TEXT);
  mkdirSync(join(e.dir, "runs"));
  e.relate(a, b, null, REASON, { run: "relate-20261202000000-abcd" });
  e.relate(b, a, null, REASON, { run: "relate-20261202000000-abcd" });
  e.member(b, "th000001", null, { title: TITLE }); // 主题由 b 创建，a 是后来的邻居
  e.member(a, "th000001", null, { peer: true });
  e.publish("th000001", "knowledge-20261202000000-abcd");
  const report = join(e.dir, "runs", "relate-20261202000000-abcd.json");
  const other = join(e.dir, "runs", "relate-20261202000001-abcd.json");
  writeFileSync(report, JSON.stringify({ verdicts: [{ subject: a, target: b, outcome: "refines", reason: REASON }, { subject: b, target: a, outcome: "refines", reason: REASON }], created: [{ id: "th000001", title: TITLE }], run: "relate-20261202000000-abcd" }));
  writeFileSync(other, JSON.stringify({ verdicts: [{ subject: "ffffffff-0000-0000-0000-000000000000", target: null, outcome: "unrelated", reason: "和甲乙无关的理由" }] }));

  const r = purge(e.store, e.dir, "sess-A", { dropBackups: false });

  assert.equal(e.residue("SENT_甲原句"), 0);
  assert.equal(e.residue(REASON), 0, "b 一端的 relate 和 member 里同一段理由也抹了");
  assert.equal(e.residue(TITLE), 0, "b 创建主题的那条 join 理由同源，标题一并抹");
  const t = e.store.project().themes.get("th000001")!;
  assert.deepEqual(t.members, [b], "主题还在，成员只剩 b");
  assert.equal(t.title, PURGED_THEME_TITLE);
  assert.equal(t.dirty, true);
  assert.equal(e.store.project().relations.length, 0);
  e.publish("th000001");
  assert.deepEqual(e.store.project().themes.get("th000001")!.knowledge!.points.map((x) => x.text), [B_TEXT], "用 b 重算");

  const text = readFileSync(report, "utf8");
  assert.ok(!text.includes(REASON) && !text.includes(TITLE), "报告里的理由和标题字段抹了");
  assert.ok(JSON.parse(text).verdicts.length === 2, "条目结构留着，只抹内容字段");
  assert.ok(readFileSync(other, "utf8").includes("和甲乙无关的理由"), "无关报告原样不动");
  assert.equal(r.faces.find((f) => f.name === "报告与调试文件")!.status, "成功");
  assert.deepEqual(readdirSync(join(e.dir, "runs")).filter((f) => f.includes(".tmp")), [], "原子写不留临时文件");
  e.store.close();
});

test("清除后 ab get、search、回退都查不到残留；库文件里也没有明文", () => {
  const e = env();
  const a = e.put("sess-A", A_TEXT);
  const b = e.put("sess-B", B_TEXT);
  e.member(b, "th000001", null, { title: TITLE });
  e.member(a, "th000001", null, { peer: true });
  e.publish("th000001", "knowledge-20261202000000-aaaa");
  // 第二版：又来一个成员 c，新旧两版都引用 a
  const c = e.put("sess-B", "丙原句 补充");
  e.member(c, "th000001", null, { peer: true, reason: "丙自己那次判定的理由" });
  e.publish("th000001", "knowledge-20261202000001-bbbb");
  assert.equal(e.derives().filter((d) => d.points !== null).length >= 2, true, "有两个带要点的版本");

  purge(e.store, e.dir, "sess-A", { dropBackups: false });
  const t = e.store.project().themes.get("th000001")!;

  for (const needle of ["SENT_甲原句", REASON, TITLE]) {
    assert.equal(e.residue(needle), 0, `事件表里没有 ${needle}`);
    assert.equal(e.store.search(needle, { projects: [], includeGlobal: true }).length, 0, `search 找不到 ${needle}`);
  }
  const got = e.ab("get", "th000001");
  assert.equal(got.status, 0, got.stderr);
  assert.ok(!got.stdout.includes("SENT_"), `ab get 不再打印被清内容：\n${got.stdout}`);
  assert.equal(e.ab("search", "SENT_甲原句").stdout.includes("SENT_甲原句"), false);

  // 回退：撤销最新一版的运行，退回上一版，上一版也引用 a，已经被抹，读不出原句
  revertRun(e.store, "knowledge-20261202000001-bbbb", "回退验证");
  assert.ok(!(e.store.project().themes.get("th000001")!.knowledge?.points ?? []).some((x) => x.text.includes("SENT_")), "回退到上一版也读不出 a 的原句");
  assert.equal(t.members.includes(a), false);
  e.store.close();
  for (const f of ["store.db", "index.db"]) assert.equal(fileHits(join(e.dir, f), "SENT_"), 0, `${f} 里没有明文`);
});

test("备份、清除、恢复：清除前的备份恢复回来后重放清除声明仍抹干净；清除后的备份恢复不复活", () => {
  const e = seedCase();
  const before = backup(e.store, e.dir, new Date("2026-12-02T01:00:00Z")).path;
  purge(e.store, e.dir, "sess-C", { dropBackups: false });
  const after = backup(e.store, e.dir, new Date("2026-12-02T02:00:00Z")).path;
  assert.equal(e.residue(REASON), 0);

  const r1 = restore(e.store, e.dir, before, new Date("2026-12-02T03:00:00Z"));
  assert.deepEqual(r1.repurged, ["sess-C"], "备份里带着正文，恢复后重放了清除");
  for (const needle of ["SENT_甲原句", REASON, TITLE]) assert.equal(e.residue(needle, needle === "SENT_甲原句" ? "derive" : "%"), 0, `恢复旧备份后事件表里没有 ${needle}`);
  assert.equal(e.store.project().themes.get("th000001")!.title, PURGED_THEME_TITLE);
  assert.equal(e.store.project().themes.get("th000001")!.knowledge!.points.length, 0);

  const r2 = restore(e.store, e.dir, after, new Date("2026-12-02T04:00:00Z"));
  assert.ok(r2.repurged.length <= 1);
  for (const needle of ["SENT_甲原句", REASON, TITLE]) assert.equal(e.residue(needle, needle === "SENT_甲原句" ? "derive" : "%"), 0, `恢复清除后的备份仍然没有 ${needle}`);
  e.store.close();
  assert.equal(fileHits(join(e.dir, "store.db"), REASON), 0);
  assert.equal(fileHits(join(e.dir, "store.db"), TITLE), 0);
  assert.equal(existsSync(before), true, "备份文件本身不归这一步管，由 --drop-backups 处理");
});

test("清除 A 后 b 一端另有的无关判定、别的会话的主题与知识不受牵连", () => {
  const e = env();
  const a = e.put("sess-A", A_TEXT);
  const b = e.put("sess-B", B_TEXT);
  const c = e.put("sess-B", "丙原句 与甲无关");
  e.relate(b, c, null, "UNRELATED_理由_乙丙", { shown: [c] }); // 新格式事件：展示候选里没有被清条目
  e.member(b, "th000002", null, { title: "无关主题", reason: "UNRELATED_理由_归属" });
  e.member(c, "th000002", null, { peer: true, reason: "UNRELATED_理由_归属" });
  e.member(c, "th000003", null, { title: "同理由的另一个主题", reason: REASON }); // 理由字符串相同，但不是同一次判定写的（中间隔着别的事件），不牵连
  e.publish("th000002");
  e.member(b, "th000001", null, { title: TITLE });
  e.member(a, "th000001", null, { peer: true });
  e.publish("th000001");

  purge(e.store, e.dir, "sess-A", { dropBackups: false });

  assert.ok(e.residue("UNRELATED_理由_乙丙") === 1 && e.residue("UNRELATED_理由_归属") === 2, "无关理由原样");
  const other = e.store.project().themes.get("th000002")!;
  assert.equal(other.title, "无关主题");
  assert.equal(other.dirty, false, "没有牵连的主题不标脏");
  assert.equal(e.residue(REASON), 1, "理由字符串相同但不是同一次判定的归属事件原样");
  assert.equal(e.store.project().themes.get("th000003")!.title, "同理由的另一个主题");
  assert.ok(other.knowledge!.points.some((x) => x.text === "丙原句 与甲无关"));
  e.store.close();
});

test("真实 ab purge（伪终端里输入会话 id 确认）：事件、ab get、search 都没有残留，报告里的理由抹了", async () => {
  const e = seedCase();
  const report = join(e.dir, "runs", "themes-20261202000000-abcd.json");
  writeFileSync(report, JSON.stringify({ verdicts: [{ subject: e.a, themes: ["th000001"], created: [{ id: "th000001", title: TITLE }] }] }));
  e.store.close();

  const env = { ...process.env, AB_HOME: e.dir, AB_REGISTRY: join(base, "repos"), HOME: base };
  // 伪终端里跑：看到确认提示再写入会话 id（stdin 必须是终端，purge 才肯执行）
  const driver = [
    "import os, pty, select, sys",
    "pid, fd = pty.fork()",
    "if pid == 0: os.execvp(sys.argv[1], sys.argv[1:])",
    "out, sent = b'', False",
    "while True:",
    "    r, _, _ = select.select([fd], [], [], 30)",
    "    if not r: break",
    "    try: d = os.read(fd, 4096)",
    "    except OSError: break",
    "    if not d: break",
    "    out += d",
    "    if not sent and '取消：'.encode() in out: os.write(fd, b'sess-C\\n'); sent = True",
    "os.waitpid(pid, 0)",
    "sys.stdout.write(out.decode('utf8', 'replace'))",
  ].join("\n");
  const out = spawnSync("python3", ["-c", driver, process.execPath, CLI, "purge", "--session", "claude:sess-C"], { env, encoding: "utf8" }).stdout;
  assert.match(out, /批量运行报告 runs\/: 成功（抹了 1 份报告/, out);
  assert.match(out, /L1 正文: 成功/);

  const after = new Store(join(e.dir, "store.db"), join(e.dir, "index.db"));
  for (const needle of [REASON, TITLE]) assert.equal(Number((after.workDb.prepare("SELECT count(*) AS n FROM events WHERE body LIKE ?").get(`%${needle}%`) as { n: number }).n), 0, needle);
  assert.equal(Number((after.workDb.prepare("SELECT count(*) AS n FROM events WHERE kind='derive' AND body LIKE '%SENT_甲原句%'").get() as { n: number }).n), 0);
  after.close();
  const get = spawnSync(process.execPath, [CLI, "get", "th000001"], { env, encoding: "utf8" });
  assert.ok(get.stdout.includes("主题") && !get.stdout.includes("SENT_标题") && !get.stdout.includes("原句 甲"), get.stdout);
  assert.ok(!readFileSync(report, "utf8").includes(TITLE));
});

test("清除会话后，由它的成员生成的标题消失，标题回落到更早的未清除版本；清除后的投影和事件里没有残留", () => {
  const e = env();
  const by = { model: "m", prompt_version: "p" };
  const b = e.put("sess-B", B_TEXT);
  e.member(b, "th000001", null, { title: "建主题时的标题" });
  const retitle = (value: string) => {
    const w = titleWork(e.store.project(), "th000001")!;
    publishKnowledge(e.store, "th000001", { fence: () => {}, title: { change: { value, by }, snapshot: w.snapshot } });
  };
  retitle("早标题_只依赖乙"); // v1：成员只有 b，依赖会话只有 B
  const a = e.put("sess-A", A_TEXT);
  e.member(a, "th000001", null, { peer: true });
  retitle("SENT_新标题_含甲的内容"); // v2：成员有 a，依赖会话含 A
  assert.equal(e.store.project().themes.get("th000001")!.title, "SENT_新标题_含甲的内容");
  assert.equal(e.residue("SENT_新标题", "derive"), 1);

  purge(e.store, e.dir, "sess-A", { dropBackups: false });

  assert.equal(e.residue("SENT_新标题"), 0, "标题字段随版本一起抹了");
  const P = e.store.project();
  const t = P.themes.get("th000001")!;
  assert.equal(t.title, "早标题_只依赖乙", "回落到更早的未清除版本");
  assert.deepEqual(P.titling.length, 1, "被抹版本不再算改标题");
  assert.ok(e.derives().some((d) => d.scrubbed === true && !("title" in d) && !("title_by" in d)));
  e.store.close();
});
