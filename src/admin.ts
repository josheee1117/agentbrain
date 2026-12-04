/**
 * 数据安全的三个操作（设计 §12.6.3、§12.6.4）：清除一个会话、备份、恢复。
 * 只做编排和文件面；L1、统计表、索引的事务在 store.ts。数字都是代码常量，没有配置键。
 */
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { PURGED_THEME_TITLE, purgeScope, type RelateHit } from "./purge-scope.ts";
import { SCHEMA_VERSION, tighten, type PurgeResult, type Store } from "./store.ts";

/** 自己命名的备份留最近几份；手工复制的文件不动。 */
export const BACKUP_KEEP = 14;
/** ab work --sweep 发现距上次备份超过这么久就做一次。 */
export const BACKUP_EVERY_MS = 24 * 3_600_000;
const BACKUP_PREFIX = "ab-backup-";
/** 清除后找残留时，单个非数据库文件超过这个大小就不读（只报告没查）。 */
const SCAN_MAX_BYTES = 32 * 1024 * 1024;
const SCAN_DEPTH = 4;

/** 清除后要在运行报告里改的地方：按命中的判定定位，不按"对象里出现了哪个 id"。 */
export interface ReportTargets {
  /** 被清除的记忆 id：verdicts 行的主语或目标是它们，理由就是对着被清条目写的（L1 已空、重跑补清时靠这条），只抹该行。 */
  props: ReadonlySet<string>;
  /** 被抹的关系判定：报告的 run 等于它的运行号，且 verdicts 行的主语、目标、结论都对得上才抹理由。 */
  relateHits: readonly RelateHit[];
  /** 标题被动过的主题：id 对得上的标题行换成固定标题。 */
  titleThemes: ReadonlySet<string>;
  /** 问题清单里提到这些 id（取前 8 位）的整句换成固定说明。 */
  problemIds: ReadonlySet<string>;
  /**
   * 归属或知识版本被动过的主题（清除反查算出的 themes）：ab knowledge --retitle 的运行报告里这些主题的 old / title / reason 和问题行都是模型读着被清内容写的
   * （创建者没被清、建主题标题还在时 titleThemes 不含它们），整行抹掉。
   */
  retitleThemes: ReadonlySet<string>;
}

/**
 * 批量运行报告（runs/<run>.json）里抹掉清除涉及的内容，返回改掉的字段数：
 * - 关系判定行（subject、target、outcome、reason）：和被抹的 relate 事件按运行号、主语、目标、结论对上，或主语、目标本身是被清条目，理由置空；
 * - 主题标题行（id 或 theme 加 title）：主题是标题被动过的那些，换成固定标题；
 * - problems：提到被清条目或这些主题的整句换成固定说明；
 * - 改标题的运行报告（retitle-*）：受影响主题的 old、title、reason 抹掉，提到它们的问题行也抹。
 */
export function scrubRunReport(report: unknown, t: ReportTargets): number {
  const run = report !== null && typeof report === "object" && typeof (report as { run?: unknown }).run === "string" ? (report as { run: string }).run : null;
  const hits = new Set(run === null ? [] : t.relateHits.filter((h) => h.run === run).map((h) => `${h.subject}|${h.target}|${h.outcome}`));
  const retitleRun = run !== null && run.startsWith("retitle-");
  const walk = (node: unknown): number => {
    if (Array.isArray(node)) return node.reduce((n: number, x) => n + walk(x), 0);
    if (node === null || typeof node !== "object") return 0;
    const o = node as Record<string, unknown>;
    let n = 0;
    const aboutCleared = typeof o.subject === "string" && (t.props.has(o.subject) || (typeof o.target === "string" && t.props.has(o.target)));
    if (typeof o.reason === "string" && o.reason !== "" && typeof o.subject === "string" && (aboutCleared || hits.has(`${o.subject}|${o.target ?? null}|${o.outcome}`))) {
      o.reason = "";
      n++;
    }
    const themeId = typeof o.id === "string" ? o.id : typeof o.theme === "string" ? o.theme : null;
    if (typeof o.title === "string" && o.title !== PURGED_THEME_TITLE && themeId !== null && t.titleThemes.has(themeId)) {
      o.title = PURGED_THEME_TITLE;
      n++;
    }
    if (retitleRun && typeof o.theme === "string" && t.retitleThemes.has(o.theme)) {
      for (const key of ["old", "title"]) {
        if (typeof o[key] === "string" && o[key] !== PURGED_THEME_TITLE) {
          o[key] = PURGED_THEME_TITLE;
          n++;
        }
      }
      if (typeof o.reason === "string" && o.reason !== "" && typeof o.subject !== "string") {
        o.reason = "";
        n++;
      }
    }
    const problemIds = retitleRun ? new Set([...t.problemIds, ...t.retitleThemes]) : t.problemIds;
    for (const [k, v] of Object.entries(o)) {
      if (k === "problems" && Array.isArray(v)) {
        v.forEach((line, i) => {
          if (typeof line === "string" && line !== PROBLEM_PURGED && [...problemIds].some((id) => line.includes(id.slice(0, 8)))) {
            v[i] = PROBLEM_PURGED;
            n++;
          }
        });
      } else n += walk(v);
    }
    return n;
  };
  return walk(report);
}

const PROBLEM_PURGED = "（涉及已清除的内容，原文已抹）";

export function backupDir(home: string): string {
  return join(home, "backups");
}

function stamp(now: Date): string {
  return now.toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
}

export interface DbInfo {
  ok: boolean;
  reason?: string;
  events: number;
  maxSeq: number;
  version: number;
}

/** 只读打开一个库文件，查完整性、版本和事件数。打不开或不是 agentbrain 的库时 ok=false。 */
export function inspectDb(path: string): DbInfo {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    const check = (db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check;
    const version = Number((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version);
    const row = db.prepare("SELECT count(*) AS n, coalesce(max(seq),0) AS m FROM events").get() as { n: number; m: number };
    return { ok: check === "ok", ...(check === "ok" ? {} : { reason: `完整性检查没过：${check}` }), events: Number(row.n), maxSeq: Number(row.m), version };
  } catch (e) {
    return { ok: false, reason: e instanceof Error ? e.message : String(e), events: 0, maxSeq: 0, version: 0 };
  } finally {
    try {
      db?.close();
    } catch {
      // 已经打不开的库
    }
  }
}

/** 自己命名的备份，新的在前。 */
export function listBackups(home: string): { path: string; at: Date; bytes: number }[] {
  let names: string[];
  try {
    names = readdirSync(backupDir(home));
  } catch {
    return [];
  }
  return names
    .filter((n) => n.startsWith(BACKUP_PREFIX) && n.endsWith(".db"))
    .sort()
    .reverse()
    .flatMap((n) => {
      const path = join(backupDir(home), n);
      try {
        const st = statSync(path);
        return [{ path, at: st.mtime, bytes: st.size }];
      } catch {
        return [];
      }
    });
}

export function backupDue(home: string, now: Date): boolean {
  const last = listBackups(home)[0];
  return !last || now.getTime() - last.at.getTime() >= BACKUP_EVERY_MS;
}

/** 写一份备份并核对；只留最近 BACKUP_KEEP 份自己命名的。核对不过就删掉这份并抛错。 */
export function backup(store: Store, home: string, now: Date, prefix = BACKUP_PREFIX): { path: string; events: number; removed: string[] } {
  const dir = backupDir(home);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  tighten(dir, 0o700);
  let path = join(dir, `${prefix}${stamp(now)}.db`);
  for (let i = 2; existsSync(path); i++) path = join(dir, `${prefix}${stamp(now)}-${i}.db`);
  const before = store.eventCount();
  store.backupTo(path);
  tighten(path, 0o600);
  const info = inspectDb(path);
  if (!info.ok || info.events < before) {
    rmSync(path, { force: true });
    throw new Error(`备份没通过核对（${info.reason ?? `事件 ${info.events} 条，少于备份前的 ${before} 条`}），已删除这份`);
  }
  const removed: string[] = [];
  if (prefix === BACKUP_PREFIX) {
    for (const old of listBackups(home).slice(BACKUP_KEEP)) {
      rmSync(old.path, { force: true });
      removed.push(old.path);
    }
  }
  return { path, events: info.events, removed };
}

export interface RestoreReport {
  from: string;
  saved: string;
  events: number;
  emptied: string[];
  /** 现库里声明过清除、恢复后重做了一遍的会话。 */
  repurged: string[];
  /** 没做完的面（库文件空闲页等）。 */
  partial: string[];
}

/**
 * 用备份文件换掉现库的内容。先核对备份，把现库另存一份，再在一个事务里换；
 * 现库里已有的清除声明对恢复出来的内容重做一遍，清除过的东西不会跟着备份回来。
 */
export function restore(store: Store, home: string, file: string, now: Date): RestoreReport {
  const info = inspectDb(file);
  if (!info.ok) throw new Error(`备份文件不能用：${info.reason}`);
  if (info.version > SCHEMA_VERSION) throw new Error(`备份的库版本 ${info.version} 比代码支持的 ${SCHEMA_VERSION} 新，先更新 ab 的代码`);
  const declarations = store.purgedDeclarations(); // 备份会覆盖现库的声明：先取出，重放时带着
  const saved = backup(store, home, now, "pre-restore-").path;
  const r = store.restoreFrom(file);
  const repurged: string[] = [];
  const partial: string[] = [];
  for (const d of declarations) {
    if (!store.sessionHasBodies(d.sessionId) && store.sessionPurged(d.sessionId)) continue;
    const res = store.purgeSession(d.sessionId, d);
    repurged.push(d.sessionId);
    partial.push(...res.surfaces.filter((x) => !x.ok).map((x) => `${x.name}: ${x.detail}`));
  }
  if (!repurged.length) partial.push(...store.compact());
  return { from: file, saved, events: r.events, emptied: r.emptied, repurged, partial };
}

// ---------- 清除 ----------

export type FaceStatus = "成功" | "部分" | "失败" | "不在范围";

export interface PurgeFace {
  name: string;
  status: FaceStatus;
  detail: string;
  paths?: string[];
}

export interface PurgeReport {
  session: string;
  result: PurgeResult;
  faces: PurgeFace[];
  /** 所有受控面都清干净了。 */
  complete: boolean;
}

function isSqlite(path: string): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(path, "r");
    const head = Buffer.alloc(16);
    readSync(fd, head, 0, 16, 0);
    return head.toString("latin1").startsWith("SQLite format 3");
  } catch {
    return false;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function walk(dir: string, depth: number, out: string[]): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    const path = join(dir, n);
    let st;
    try {
      st = lstatSync(path);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      if (depth > 0) walk(path, depth - 1, out);
    } else if (st.isFile()) out.push(path);
  }
}

/** 一个库副本里这个会话还有没有带正文的事件。读不了返回 null。 */
function sessionBodiesIn(path: string, sessionId: string): number | null {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(path, { readOnly: true });
    if (!db.prepare("SELECT 1 AS x FROM sqlite_master WHERE type='table' AND name='events'").get()) return 0;
    return purgeScope(db, sessionId).pending;
  } catch {
    return null;
  } finally {
    try {
      db?.close();
    } catch {
      // 打不开的文件
    }
  }
}

/** 清除前给人看的范围：多少事件、哪些记忆、之前是否已清除过。只读。 */
export function purgePlan(store: Store, sessionId: string): { events: number; props: { id: string; kind: string; text: string }[]; already: boolean; transcripts: string[] } {
  const members = store.purgeMembers(sessionId);
  const live = store.project().props;
  return {
    events: members.events,
    props: members.props.flatMap((id) => {
      const p = live.get(id);
      return p ? [{ id, kind: p.kind, text: p.text.split("\n")[0].slice(0, 60) }] : [];
    }),
    already: store.sessionPurged(sessionId),
    transcripts: store.sessionTranscripts(sessionId),
  };
}

/** runs/themes-*.json 里主语是被清条目的判定：它们新建的主题标题是对着被清内容写的，主题 id 并入要抹标题和查调试文件的集合（主题还没有 derive、成员正文已空时靠这条）。 */
function themesCreatedForCleared(files: string[], home: string, props: ReadonlySet<string>): Set<string> {
  const ids = new Set<string>();
  for (const f of files) {
    if (!f.startsWith(join(home, "runs") + "/") || !/\/themes-[^/]*\.json$/.test(f)) continue;
    try {
      const report = JSON.parse(readFileSync(f, "utf8")) as { verdicts?: { subject?: unknown; created?: { id?: unknown }[] }[] };
      for (const v of report.verdicts ?? []) {
        if (typeof v.subject !== "string" || !props.has(v.subject)) continue;
        for (const c of v.created ?? []) if (typeof c.id === "string") ids.add(c.id);
      }
    } catch { /* 读不了的报告由 scrubRunReports 报“部分” */ }
  }
  return ids;
}

/** 报告文件原子写回：同目录写临时文件再改名，读的人要么看到旧的要么看到新的。 */
function writeJsonAtomic(path: string, value: unknown): void {
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(value, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, path);
}

/** 批量运行报告是回填、知识生成时的逐条结论：理由、主题标题是模型对着被清内容写的，按命中的判定抹，条目结构留着供抽查。 */
function scrubRunReports(files: string[], home: string, targets: ReportTargets): Omit<PurgeFace, "name"> {
  const runsDir = join(home, "runs") + "/";
  const unreadable: string[] = [];
  let scrubbed = 0;
  for (const f of files) {
    if (!f.startsWith(runsDir) || !f.endsWith(".json")) continue;
    try {
      const report = JSON.parse(readFileSync(f, "utf8")) as unknown;
      if (scrubRunReport(report, targets) === 0) continue;
      writeJsonAtomic(f, report);
      scrubbed++;
    } catch {
      unreadable.push(f);
    }
  }
  if (!unreadable.length) return { status: "成功", detail: scrubbed ? `抹了 ${scrubbed} 份报告里的理由和主题标题` : "没有报告涉及被清除的内容" };
  return { status: "部分", detail: `${unreadable.length} 份报告读不了或写不回，没法确认`, paths: unreadable };
}

/** 关系理由和归属判定的反查结果：旧事件按近邻推断的条数；旧版清除后划不清的范围、没法确认的旧关系理由列出来，不当成都清干净了。 */
function relateFace(result: PurgeResult): Omit<PurgeFace, "name"> {
  const inferred = result.inferred ? `旧的关系事件没有记展示候选，其中按近邻推断 ${result.inferred} 条抹掉（宁可多抹）` : "关系理由都按展示候选反查，没有按近邻推断的";
  const notes: string[] = [];
  if (result.unverifiedRelates.length) notes.push(`旧版清除声明之后被清向量已经没了，${result.unverifiedRelates.length} 条没有展示候选的关系理由没法按近邻确认是否展示过被清条目，没有处理，请人工核对这些事件`);
  if (result.unconfirmed.length) notes.push(`${result.unconfirmed.length} 条归属事件在旧版清除之后划不清是不是同一次判定，范围未确认、没有处理，请人工核对这些事件`);
  if (!notes.length) return { status: "成功", detail: inferred };
  return { status: "部分", detail: `${inferred}；${notes.join("；")}`, paths: [...result.unverifiedRelates, ...result.unconfirmed] };
}

/** 看板文件：清除后删掉，下次 ab view 重新生成。 */
function removeViewFile(home: string): Omit<PurgeFace, "name"> {
  const view = join(home, "view.html");
  if (!existsSync(view)) return { status: "成功", detail: "没有生成过" };
  rmSync(view, { force: true });
  return { status: "成功", detail: "已删除，要看板重跑 ab view" };
}

/** 备份和库副本：查哪些还含这个会话的正文；dropBackups 时删掉含正文的，读不了的只能报告。 */
function scanBackupDbs(dbs: string[], sessionId: string, dropBackups: boolean): Omit<PurgeFace, "name"> {
  const hit: string[] = [];
  const unread: string[] = [];
  for (const f of dbs) {
    const n = sessionBodiesIn(f, sessionId);
    if (n === null) unread.push(f);
    else if (n > 0) hit.push(f);
  }
  if (dropBackups) {
    for (const f of hit) for (const suffix of ["", "-wal", "-shm"]) rmSync(f + suffix, { force: true });
  }
  const left = dropBackups ? unread : [...hit, ...unread];
  if (!left.length) return { status: "成功", detail: hit.length ? `删除了 ${hit.length} 个含这个会话的库副本` : `查了 ${dbs.length} 个库副本，都不含这个会话的正文` };
  return {
    status: "部分",
    detail: `${dropBackups ? "" : `${hit.length} 个库副本仍含这个会话的正文，加 --drop-backups 删除；`}${unread.length ? `${unread.length} 个文件读不了，没法确认` : ""}`.replace(/；$/, ""),
    paths: left,
  };
}

/** 清除后找残留时不用再查的文件：库文件、库副本、work.log，以及 runs/ 里按判定抹过的报告。 */
const handledElsewhere = (f: string, home: string, skip: ReadonlySet<string>): boolean =>
  skip.has(f) || /\.db-(wal|shm)$/.test(f) || f === join(home, "work.log") || (f.startsWith(join(home, "runs") + "/") && f.endsWith(".json"));

/** 报告与调试文件：被清除的记忆 id、会话 id 和受影响的主题 id 是找残留的唯一线索（正文已经不在库里了）；debug 下命中的删掉，其余列出来。skip：已由别的面处理的文件。 */
function scanDebugFiles(files: string[], home: string, sessionId: string, result: PurgeResult, skip: ReadonlySet<string>): Omit<PurgeFace, "name"> {
  const needles = [sessionId, ...result.props, ...result.themes].map((s) => Buffer.from(s));
  const hit: string[] = [];
  const skipped: string[] = [];
  let removed = 0;
  for (const f of files) {
    if (handledElsewhere(f, home, skip)) continue;
    let buf: Buffer;
    try {
      if (statSync(f).size > SCAN_MAX_BYTES) {
        skipped.push(f);
        continue;
      }
      buf = readFileSync(f);
    } catch {
      continue; // 刚被删掉
    }
    if (!needles.some((n) => buf.includes(n))) continue;
    if (f.startsWith(join(home, "debug") + "/")) {
      rmSync(f, { force: true });
      removed++;
    } else hit.push(f);
  }
  const left = [...hit, ...skipped];
  if (!left.length) return { status: "成功", detail: removed ? `删除了 ${removed} 个调试文件` : "没有文件提到这个会话或被清除的记忆" };
  return {
    status: "部分",
    detail: `${hit.length ? `${hit.length} 个文件提到这个会话或被清除的记忆，看过后手动删除` : ""}${hit.length && skipped.length ? "；" : ""}${skipped.length ? `${skipped.length} 个文件太大没查` : ""}${removed ? `；另删除了 ${removed} 个调试文件` : ""}`,
    paths: left,
  };
}

/** 执行清除并逐面报告（§10.2.3 第 4 条）。调用方负责确认是人在终端里发起的。 */
export function purge(store: Store, home: string, sessionId: string, opts: { dropBackups: boolean }): PurgeReport {
  const transcripts = store.sessionTranscripts(sessionId);
  const result = store.purgeSession(sessionId);
  const faces: PurgeFace[] = result.surfaces.map((s) => ({ name: s.name, status: s.ok ? "成功" : "失败", detail: s.detail }));
  const add = (name: string, fn: () => Omit<PurgeFace, "name">) => {
    try {
      faces.push({ name, ...fn() });
    } catch (e) {
      faces.push({ name, status: "失败", detail: e instanceof Error ? e.message : String(e) });
    }
  };
  const files: string[] = [];
  walk(home, SCAN_DEPTH, files);
  const own = new Set([join(home, "store.db"), join(home, "index.db")]);
  const dbs = files.filter((f) => !own.has(f) && !/-(wal|shm)$/.test(f) && isSqlite(f));
  const created = themesCreatedForCleared(files, home, new Set(result.props));
  const titleThemes = new Set([...result.titleThemes, ...created]);
  const scanned: PurgeResult = { ...result, themes: [...new Set([...result.themes, ...created])] };
  const targets: ReportTargets = { relateHits: result.relateHits, props: new Set(result.props), titleThemes, problemIds: new Set([...result.props, ...titleThemes]), retitleThemes: new Set(scanned.themes) };

  add("看板 view.html", () => removeViewFile(home));
  add("备份与库副本", () => scanBackupDbs(dbs, sessionId, opts.dropBackups));
  add("批量运行报告 runs/", () => scrubRunReports(files, home, targets));
  add("关系与归属判定", () => relateFace(result));
  add("报告与调试文件", () => scanDebugFiles(files, home, sessionId, scanned, new Set([...own, ...dbs])));
  faces.push({
    name: "宿主会话文件",
    status: "不在范围",
    detail: transcripts.length ? "原对话不归 agentbrain 管，还在宿主的会话目录里，要删请自己删" : "库里没有记这个会话的文件路径",
    ...(transcripts.length ? { paths: transcripts } : {}),
  });
  return { session: sessionId, result, faces, complete: faces.every((f) => f.status === "成功" || f.status === "不在范围") };
}

export function renderPurge(r: PurgeReport): string {
  const lines = [`清除会话 ${r.session}${r.result.purge_event ? "" : "（之前已声明过清除，这次只补做各面）"}：`];
  for (const f of r.faces) {
    lines.push(`  ${f.name}: ${f.status}（${f.detail}）`);
    for (const p of f.paths ?? []) lines.push(`    ${p}`);
  }
  lines.push(r.complete ? "结果: 受控的面都清干净了。" : "结果: 部分完成。上面标「部分」「失败」的面处理后重跑同一条命令。");
  return lines.join("\n");
}
