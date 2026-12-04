/**
 * ab knowledge --retitle 的真实端到端（单 63）：正式库只读复制一份到临时目录，写 knowledge.json（真标题模型，经 Magpie 网关），然后
 *   1 retitle --limit N → 2 search / brief / get 看新标题 → 3 ab revert <run> 后 N 个主题标题全部回到原来
 *   → 4 再跑 retitle 到同一批 → 5 归档 5 个主题的各一个成员，ab work --drain，量"提交到新版可读"的耗时（plan §3.5：P95 ≤ 10 分钟）
 *   → 6 清除（单 65）：清掉一个被改过标题的主题的成员会话（库函数 purge，CLI 要人在终端确认），ab get 和运行报告都不能留下它的新标题
 *   → 7 ab status 新行 → 8 全量 944 主题的调用数和 token 估算。
 * 单 65 的检查点：失败/丢弃时退出码非 0（1）；撤销后要点还在（2）；ab inbox 的知识更新不因纯改标题变化（3）；清除后 ab get 和运行报告无残留（4、5）。
 * 用法：node --experimental-strip-types .agents/skills/verify-agentbrain/retitle-live.ts --evidence <目录> [--source ~/.agentbrain] [--limit 20] [--drain-themes 5]
 * 退出码：0 通过；1 失败；75 blocked（网关不通或钥匙串没有密钥，不降级成假模型）。不碰 ~/.agentbrain（只读复制）。
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import assert from "node:assert/strict";

import { Store } from "../../../src/store.ts";
import { purge } from "../../../src/admin.ts";

const { values } = parseArgs({ options: { evidence: { type: "string" }, source: { type: "string" }, limit: { type: "string", default: "20" }, "drain-themes": { type: "string", default: "5" }, "drain-timeout-min": { type: "string", default: "30" } } });
const EV = resolve(values.evidence ?? join(tmpdir(), "retitle-live-evidence"));
const SOURCE = resolve(values.source ?? join(homedir(), ".agentbrain"));
const LIMIT = Number(values.limit);
const DRAIN_THEMES = Number(values["drain-themes"]);
const DRAIN_TIMEOUT_MS = Number(values["drain-timeout-min"]) * 60_000;
const CLI = join(import.meta.dirname, "../../../src/cli.ts");
const BASE_URL = "http://127.0.0.1:3425/v1";
const KEY_SERVICE = "agentbrain-extract-magpie";
mkdirSync(EV, { recursive: true });

function blocked(reason: string): never {
  writeFileSync(join(EV, "BLOCKED.txt"), reason + "\n");
  console.log(`BLOCKED: ${reason}`);
  process.exit(75);
}

// ---- 网关和钥匙串：不通就 blocked，不降级
const key = spawnSync("security", ["find-generic-password", "-s", KEY_SERVICE, "-w"], { encoding: "utf8" });
if (key.status !== 0 || !key.stdout.trim()) blocked(`钥匙串里没有 ${KEY_SERVICE}`);
try {
  const r = await fetch(`${BASE_URL}/models`, { headers: { Authorization: `Bearer ${key.stdout.trim()}` }, signal: AbortSignal.timeout(10_000) });
  if (r.status >= 500 || r.status === 401 || r.status === 403) blocked(`Magpie 网关 ${BASE_URL} 返回 HTTP ${r.status}`);
} catch (e) {
  blocked(`Magpie 网关 ${BASE_URL} 不通: ${(e as Error).message}`);
}
if (!existsSync(join(SOURCE, "store.db"))) blocked(`没有可复制的库 ${SOURCE}/store.db`);

// ---- 只读复制到临时目录
const HOME_COPY = realpathSync(mkdtempSync(join(tmpdir(), "ab-retitle-live-")));
for (const f of ["store.db", "store.db-wal", "store.db-shm", "index.db", "embedding.json", "extract.json"]) if (existsSync(join(SOURCE, f))) copyFileSync(join(SOURCE, f), join(HOME_COPY, f));
// 副本里的工作租约是正式库当时的行（持有者是正式库那边还活着的进程），不清掉副本里的 ab 会一直报 busy
{
  const db = new DatabaseSync(join(HOME_COPY, "store.db"));
  db.exec("DELETE FROM work_lease");
  db.close();
}
writeFileSync(join(HOME_COPY, "knowledge.json"), JSON.stringify({ baseUrl: BASE_URL, model: "workbuddy/deepseek-v4.1-flash", keyService: KEY_SERVICE, extraBody: { reasoning_effort: "max" }, timeoutMs: 300_000, concurrency: 8 }, null, 2));
const ENV = { ...process.env, AB_HOME: HOME_COPY, AGENTBRAIN_HOME: HOME_COPY };
console.log(`副本 ${HOME_COPY}（只读复制自 ${SOURCE}）`);

function ab(args: string[], log: string, timeout = 3_600_000): { out: string; err: string; code: number; ms: number } {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [CLI, ...args], { env: ENV, encoding: "utf8", timeout, cwd: process.cwd() });
  const res = { out: r.stdout ?? "", err: r.stderr ?? "", code: r.status ?? -1, ms: Date.now() - t0 };
  writeFileSync(join(EV, `${log}.txt`), `$ ab ${args.join(" ")}\n[exit ${res.code}, ${(res.ms / 1000).toFixed(1)}s]\n${res.out}\n${res.err ? `--- stderr ---\n${res.err}` : ""}`);
  return res;
}
const withStore = <T>(f: (s: Store) => T): T => {
  const s = new Store(join(HOME_COPY, "store.db"), join(HOME_COPY, "index.db"));
  try { return f(s); } finally { s.close(); }
};
const titlesOf = (ids: string[]): Record<string, string> => withStore((s) => Object.fromEntries(ids.map((id) => [id, s.project().themes.get(id)!.title])));
const notes: string[] = [];
const note = (s: string): void => { notes.push(s); console.log(s); };

// ---- 1 retitle --limit N
const themesBefore = withStore((s) => [...s.project().themes.values()].filter((t) => t.members.length && t.knowledge && t.knowledge.points.length).length);
note(`副本里有知识的主题 ${themesBefore} 个`);
/** ab inbox 的知识更新：不看标题（标题本来会变），看每个主题的新旧要点数；纯改标题不能让它变。 */
const inboxUpdates = (log: string): string => {
  const r = ab(["inbox", "--all", "--json"], log);
  assert.equal(r.code, 0, `ab inbox 退出码 ${r.code}: ${r.err}`);
  const updates = ((JSON.parse(r.out) as { knowledge_updates?: { theme: string; points: number; added: number; removed: number; created: boolean; pinned: boolean }[] }).knowledge_updates ?? []);
  return JSON.stringify(updates.map((u) => [u.theme, u.points, u.added, u.removed, u.created, u.pinned]));
};
const inboxBefore = inboxUpdates("1-inbox-before");
const first = ab(["knowledge", "--retitle", "--limit", String(LIMIT), "--json"], "1-retitle");
const report1 = JSON.parse(first.out) as { run: string; changed: number; same: number; failed: number; stale: number; calls: number; tokens: number; wallMs: number; selected: number; concurrency: number };
// 检查点 1：有模型失败或丢弃的主题时退出码非 0，全成功时为 0（真模型偶发失败不算验证失败，但退出码必须和报告对得上）
assert.equal(first.code, report1.failed > 0 || report1.stale > 0 ? 1 : 0, `retitle 退出码 ${first.code} 和报告（失败 ${report1.failed}、丢弃 ${report1.stale}）对不上: ${first.err}`);
// 检查点 3：纯改标题不让 ab inbox 的知识更新变化（不刷屏、不把已有知识报成新建）
assert.equal(inboxUpdates("1-inbox-after"), inboxBefore, "改标题之后 ab inbox 的知识更新变了");
note(`ab inbox 知识更新在改 ${report1.changed} 个标题前后一致（1-inbox-before/after.txt）`);
const readReport = (run: string): string => readFileSync(join(HOME_COPY, "runs", `${run}.json`), "utf8");
const logged1 = JSON.parse(readReport(report1.run)) as { themes: { theme: string; old: string; title: string | null; outcome: string }[] };
const changed1 = logged1.themes.filter((t) => t.outcome === "changed");
note(`运行 ${report1.run}：选 ${report1.selected}，新标题 ${report1.changed}，没变 ${report1.same}，失败 ${report1.failed}，调用 ${report1.calls} 次，token ${report1.tokens}，并发 ${report1.concurrency}，墙钟 ${(report1.wallMs / 1000).toFixed(0)}s`);
assert.ok(report1.changed > 0, "至少改了一个标题");
const batch = logged1.themes.map((t) => t.theme);
const originals = Object.fromEntries(logged1.themes.map((t) => [t.theme, t.old]));
const newTitles = titlesOf(batch);
const sample = changed1.slice(0, 5).map((t) => `  [${t.theme}] 旧：${t.old}\n           新：${newTitles[t.theme]}`);
note(`5 个主题的新旧标题:\n${sample.join("\n")}`);

// ---- 2 search / brief / get
const proofTheme = changed1[0].theme;
const proofProject = withStore((s) => {
  const th = s.project().themes.get(proofTheme)!;
  return th.project_id ? s.listProjects().find((p) => p.id === th.project_id)?.name ?? null : null;
});
let searchHit = false;
for (const t of changed1) {
  const th = withStore((s) => s.project().themes.get(t.theme)!);
  const word = th.knowledge!.points[0].text.replace(/\s+/g, " ").slice(0, 10);
  const r = ab(["search", word], `2-search-${t.theme}`);
  if (r.out.includes(newTitles[t.theme])) {
    searchHit = true;
    note(`ab search "${word}" 出现新标题「${newTitles[t.theme]}」（证据 2-search-${t.theme}.txt）`);
    break;
  }
}
assert.ok(searchHit, "ab search 里至少一个改过标题的主题带新标题");
const getR = ab(["get", proofTheme], "2-get");
assert.ok(getR.out.includes(newTitles[proofTheme]), "ab get 主题显示新标题");
if (proofProject) {
  const brief = ab(["brief", proofProject], "2-brief");
  note(`ab brief ${proofProject}：知识要点行只带「（主题 id）」下钻入口，不显示标题（既有合同，没改）；含主题 ${proofTheme}: ${brief.out.includes(proofTheme)}`);
}

// ---- 3 revert
const rev = ab(["revert", report1.run], "3-revert");
assert.equal(rev.code, 0, rev.err);
const afterRevert = titlesOf(batch);
const mismatched = batch.filter((id) => afterRevert[id] !== originals[id]);
// 检查点 2：撤销只改标题的运行，要点还在（标题事件不复制也不带走要点）
const pointsAfterRevert = withStore((s) => batch.filter((id) => (s.project().themes.get(id)!.knowledge?.points.length ?? 0) === 0));
assert.deepEqual(pointsAfterRevert, [], `撤销改标题的运行后 ${pointsAfterRevert.length} 个主题没有了知识要点`);
writeFileSync(join(EV, "3-revert-compare.json"), JSON.stringify(batch.map((id) => ({ theme: id, original: originals[id], afterRevert: afterRevert[id], same: afterRevert[id] === originals[id] })), null, 2));
assert.deepEqual(mismatched, [], `撤销后 ${mismatched.length} 个主题标题没回到原来`);
note(`ab revert ${report1.run} 后 ${batch.length} 个主题标题全部回到原来（3-revert-compare.json）`);

// ---- 4 再跑到同一批
const second = ab(["knowledge", "--retitle", "--limit", String(LIMIT), "--json"], "4-retitle-again");
const report2 = JSON.parse(second.out) as { run: string; changed: number; failed: number; stale: number; wallMs: number; calls: number; tokens: number };
assert.equal(second.code, report2.failed > 0 || report2.stale > 0 ? 1 : 0, `再跑的退出码 ${second.code} 和报告对不上: ${second.err}`);
const logged2 = JSON.parse(readReport(report2.run)) as { themes: { theme: string; old: string; outcome: string }[] };
const sameBatch = logged2.themes.map((t) => t.theme).filter((id) => batch.includes(id)).length;
note(`再跑 ${report2.run}：新标题 ${report2.changed}，失败 ${report2.failed}，其中 ${sameBatch}/${logged2.themes.length} 个在上一批里，调用 ${report2.calls}，token ${report2.tokens}，墙钟 ${(report2.wallMs / 1000).toFixed(0)}s`);

// ---- 5 改 5 个主题的成员 → ab work --drain → 量耗时
const retitled2 = logged2.themes.filter((t) => t.outcome === "changed").map((t) => t.theme);
const picked: { theme: string; member: string; titleBefore: string; archivedAt?: string }[] = [];
const usedMembers = new Set<string>();
withStore((s) => {
  const P = s.project();
  for (const id of retitled2) {
    const th = P.themes.get(id)!;
    if (th.members.length < 3 || th.dirty) continue;
    const member = th.members.find((m) => !usedMembers.has(m) && P.props.get(m)!.themes.length === 1 && P.props.get(m)!.state === "active");
    if (!member) continue;
    usedMembers.add(member);
    picked.push({ theme: id, member, titleBefore: th.title });
    if (picked.length === DRAIN_THEMES) break;
  }
});
assert.equal(picked.length, DRAIN_THEMES, `找不到 ${DRAIN_THEMES} 个成员 ≥3 的可改主题`);
const commitStart = Date.now();
for (const p of picked) {
  const r = ab(["archive", p.member.slice(0, 8)], `5-archive-${p.theme}`);
  assert.equal(r.code, 0, r.err);
}
// 归档会自己拉起分离的后台排空；再手动跑一次 ab work --drain 保证有人在排空（租约被占时是 busy，也无妨）
const drainLog: string[] = [];
const deadline = Date.now() + DRAIN_TIMEOUT_MS;
/** 归档之后出了新版、主题不脏了才算可读；titled = 这一版带模型给的标题（标题模型失败照常出原句版，titled 为 false）。 */
const ready = (p: (typeof picked)[number]): { at: string; title: string; titled: boolean } | null => withStore((s) => {
  const th = s.project().themes.get(p.theme)!;
  const k = th.knowledge;
  if (!k || th.dirty || k.ts <= archivedAt(p)) return null;
  const version = s.workDb.prepare("SELECT body FROM events WHERE id=?").get(k.event_id) as { body: string };
  return { at: k.ts, title: th.title, titled: JSON.parse(version.body).title_by !== undefined };
});
function archivedAt(p: (typeof picked)[number]): string {
  return withStore((s) => {
    const row = s.workDb.prepare("SELECT ts FROM events WHERE kind='archive' AND target_id=? ORDER BY seq DESC LIMIT 1").get(p.member) as { ts: string };
    return row.ts;
  });
}
const drain = ab(["work", "--drain"], "5-drain");
drainLog.push(`ab work --drain 退出 ${drain.code}，${(drain.ms / 1000).toFixed(0)}s`);
while (picked.some((p) => !ready(p)) && Date.now() < deadline) {
  const again = ab(["work", "--drain"], "5-drain-again");
  drainLog.push(`再排空 退出 ${again.code}，${(again.ms / 1000).toFixed(0)}s`);
  if (picked.some((p) => !ready(p))) await new Promise((r) => setTimeout(r, 5000));
}
const latencies = picked.map((p) => {
  const r = ready(p);
  return { theme: p.theme, before: p.titleBefore, after: r?.title ?? null, titled: r?.titled ?? false, seconds: r ? Math.round((Date.parse(r.at) - Date.parse(archivedAt(p))) / 1000) : null };
});
writeFileSync(join(EV, "5-latency.json"), JSON.stringify({ commitStart: new Date(commitStart).toISOString(), drainLog, latencies }, null, 2));
const done = latencies.filter((l) => l.seconds !== null);
const sorted = done.map((l) => l.seconds!).sort((a, b) => a - b);
const p95 = sorted.length ? sorted[Math.min(sorted.length - 1, Math.ceil(0.95 * sorted.length) - 1)] : null;
note(`改成员 ${picked.length} 个主题：${done.length} 个出了带新标题的新版；从归档提交到新版可读 ${sorted.map((x) => `${x}s`).join(" / ")}（P95≈${p95}s，门槛 600s）`);
assert.equal(done.length, picked.length, "5 个主题都应出新版");
const titledCount = latencies.filter((l) => l.titled).length;
note(`其中带模型标题的新版 ${titledCount}/${picked.length}（其余是标题模型失败、照常出了原句版）`);
assert.ok(titledCount >= 1, "至少一个主题带新标题");

// ---- 6 清除（单 65）：清掉一个改过标题的主题里某个成员的会话，ab get 和运行报告都不能留下新标题
{
  const pool = logged2.themes.filter((t) => t.outcome === "changed" && !picked.some((p) => p.theme === t.theme)).map((t) => t.theme);
  const found = withStore((s) => {
    const P = s.project();
    for (const id of pool) {
      const th = P.themes.get(id)!;
      const session = th.members.map((m) => P.props.get(m)!.session_id ?? P.props.get(m)!.source.session_id).find((x): x is string => typeof x === "string");
      if (session) return { id, newTitle: th.title, session };
    }
    return null;
  });
  assert.ok(found, "再跑那批里要有一个没被第 5 步动过、成员带会话的改过标题的主题");
  const candidate = { theme: found.id };
  const info = { newTitle: found.newTitle, session: found.session as string | null };
  assert.ok(info.session, "这个主题的成员里要有带会话的");
  const runFile2 = join(HOME_COPY, "runs", `${report2.run}.json`);
  assert.ok(readFileSync(runFile2, "utf8").includes(info.newTitle), "清除前运行报告里有这个新标题（夹具）");
  withStore((s) => purge(s, HOME_COPY, info.session!, { dropBackups: true }));
  const afterGet = ab(["get", candidate.theme], "6-get-after-purge");
  // 检查点 4：清除后 ab get 不再显示读着被清内容写出来的新标题
  assert.ok(!afterGet.out.includes(info.newTitle), `清除后 ab get 还显示新标题「${info.newTitle}」`);
  // 检查点 5：清除后改标题的运行报告里也没有它（old、title、reason 和问题行）
  const reportAfter = readFileSync(runFile2, "utf8");
  assert.ok(!reportAfter.includes(info.newTitle), `清除后运行报告 ${report2.run} 里还留着新标题「${info.newTitle}」`);
  note(`清除会话 ${info.session!.slice(0, 8)} 后：ab get ${candidate.theme} 和运行报告 ${report2.run} 都没有新标题「${info.newTitle}」（6-get-after-purge.txt）`);
}

// ---- 7 status
const st = ab(["status"], "6-status");
const line = st.out.split("\n").find((l) => l.startsWith("知识标题:"));
assert.ok(line, "ab status 有知识标题行");
note(`ab status: ${line}`);

// ---- 8 全量估算
const perCall = report1.calls ? report1.tokens / report1.calls : 0;
const perThemeS = report1.wallMs / 1000 / Math.max(1, report1.selected);
const total = themesBefore;
note(`全量估算：${total} 个主题，约 ${Math.round(total * (report1.calls / Math.max(1, report1.selected)))} 次调用，约 ${Math.round(total * perCall * (report1.calls / Math.max(1, report1.selected)) / 1000)}k token（实测每次调用 ${Math.round(perCall)} token）；按本次 ${report1.selected} 个主题墙钟 ${(report1.wallMs / 1000).toFixed(0)}s（并发 ${report1.concurrency}）推算约 ${Math.round((perThemeS * total) / 60)} 分钟`);

writeFileSync(join(EV, "summary.md"), `# retitle-live\n\n${notes.map((n) => `- ${n.replace(/\n/g, "\n  ")}`).join("\n")}\n\n副本：${HOME_COPY}\n`);
console.log(`证据目录 ${EV}`);
