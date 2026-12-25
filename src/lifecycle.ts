/**
 * 四档注入档位之间的自动流转（红线 / 常驻 / 按需 / 草稿，§10.3；档位名 2026-12-01 从 L0–L3 改过来）：
 * - 只发标准 L1 事件（confirm / tag / archive），不新增事件种类，全部动作可逆；
 * - 红线（redline=true，上限 15 条）：永久豁免使用率衰减降级与超期归档；
 * - 草稿 → 常驻/按需 自动转正：无争议未确认条目满足跨会话印证（≥2 独立会话）或实盘采纳（≥1 个会话引用，且引用或打开过的会话 ≥2）自动 confirm；
 * - 单会话代码核验（confirmed_by="code" 且 0 采纳、<2 会话）：落入按需档（on_demand=true），不挤占被动 brief；
 * - 常驻 → 按需 衰减降级：cite 开启时，按零采纳窗口将机器确认的条目标为按需。
 * - 草稿超期归档：从未使用且无争议的草稿满 14 天归档，其他草稿按 30 天。用户确认、代码证据、用户原话和替代过别人的条目不归档。
 * - 规则不自动转正：够原来条件的规则由 ab inbox 列出，交用户确认。
 */
import type { DatabaseSync } from "node:sqlite";
import { ownClock } from "./expiry.ts";
import type { ArchiveBody, ConfirmBody, Proposition, TagBody } from "./l2.ts";
import { KIND_LABEL, short } from "./present.ts";
import type { PendingAppend, Store } from "./store.ts";
import { citeEnabled } from "./telemetry.ts";
import { modelDuplicatesOfConfirmed } from "./visibility.ts";

export const REDLINE_MAX = 15;
export const PROMOTE_MIN_SESSIONS = 2;
export const PROMOTE_MIN_ADOPTIONS = 2;
export const PROMOTE_MIN_CITED_SESSIONS = 1;
export const DEMOTE_WINDOW_DAYS = 30;
export const DEMOTE_MIN_BRIEF_INJECTIONS = 25;
export const DEMOTE_IDLE_DAYS = 60;
export const DEMOTE_IDLE_MIN_INJECTIONS = 5;
export const NEVER_USED_ARCHIVE_DAYS = 14;
export const USED_ARCHIVE_DAYS = 30;

export interface LifecycleActionItem {
  id: string;
  shortId: string;
  kind: Proposition["kind"];
  scope: string;
  text: string;
  detail: string;
}

export interface LifecycleReport {
  dryRun: boolean;
  at: string;
  redlineCount: number;
  promotedCorroboration: LifecycleActionItem[];
  promotedAdoption: LifecycleActionItem[];
  warmTieredCode: LifecycleActionItem[];
  demotedToOnDemand: LifecycleActionItem[];
  archivedDrafts: LifecycleActionItem[];
}

export interface PropTelemetry {
  adoptedSessions: number;
  citedSessions: number;
  adoptedEver: boolean;
  briefInj30d: number;
  adopted30d: number;
  inj60d: number;
  adopted60d: number;
}

function oneLine(text: string, maxChars = 72): string {
  const clean = text.split(/\n+/).map((s) => s.trim()).filter(Boolean).join(" / ");
  const chars = [...clean];
  return chars.length > maxChars ? chars.slice(0, maxChars - 1).join("") + "…" : clean;
}

/** 统计跨会话独立来源（排除同一句原话因 fork/resume 复制造成的伪多会话）。 */
export function distinctSessionKeys(p: Proposition): string[] {
  const entries: { key: string; quotes: string[] }[] = [];
  const push = (host: string | null, sid: string | null, quotes: string[]) => {
    if (!sid) return;
    entries.push({ key: `${host ?? "unknown"}:${sid}`, quotes });
  };
  push(p.source.host, p.source.session_id, p.evidence.map((e) => e.quote_sha256));
  for (const s of p.extra_sources) {
    push(s.host, s.session_id, s.evidence.map((e) => e.quote_sha256));
  }
  const bySession = new Map<string, Set<string>>();
  for (const e of entries) {
    const set = bySession.get(e.key) ?? new Set<string>();
    for (const q of e.quotes) set.add(q);
    bySession.set(e.key, set);
  }
  const seenQuotes = new Set<string>();
  const independent: string[] = [];
  for (const [key, quotes] of bySession) {
    if (quotes.size === 0 || ![...quotes].some((q) => seenQuotes.has(q))) {
      independent.push(key);
    }
    for (const q of quotes) seenQuotes.add(q);
  }
  return independent;
}

export function loadPropTelemetry(store: Store, now: Date): Map<string, PropTelemetry> {
  const out = new Map<string, PropTelemetry>();
  const since30 = new Date(now.getTime() - DEMOTE_WINDOW_DAYS * 86_400_000).toISOString();
  const since60 = new Date(now.getTime() - DEMOTE_IDLE_DAYS * 86_400_000).toISOString();

  const rows = store.workDb
    .prepare(
      `SELECT prop_id,
              COUNT(DISTINCT CASE WHEN (cited=1 OR path='get') AND host IS NOT NULL AND host != ''
                AND session_id IS NOT NULL AND session_id != '' THEN host || ':' || session_id END) AS adopted_sessions,
              COUNT(DISTINCT CASE WHEN cited=1 AND host IS NOT NULL AND host != ''
                AND session_id IS NOT NULL AND session_id != '' THEN host || ':' || session_id END) AS cited_sessions,
              MAX(cited=1 OR path='get') AS adopted_ever,
              SUM(CASE WHEN path='brief' AND ts >= ? THEN 1 ELSE 0 END) AS brief_30d,
              SUM(CASE WHEN (cited=1 OR path='get') AND ts >= ? THEN 1 ELSE 0 END) AS adopted_30d,
              SUM(CASE WHEN ts >= ? THEN 1 ELSE 0 END) AS inj_60d,
              SUM(CASE WHEN (cited=1 OR path='get') AND ts >= ? THEN 1 ELSE 0 END) AS adopted_60d
       FROM inject_log WHERE failed=0 AND path!='summary'
       GROUP BY prop_id`,
    )
    .all(since30, since30, since60, since60) as {
    prop_id: string;
    adopted_sessions: number;
    cited_sessions: number;
    adopted_ever: number;
    brief_30d: number;
    adopted_30d: number;
    inj_60d: number;
    adopted_60d: number;
  }[];

  for (const r of rows) {
    out.set(r.prop_id, {
      adoptedSessions: Number(r.adopted_sessions ?? 0),
      citedSessions: Number(r.cited_sessions ?? 0),
      adoptedEver: r.adopted_ever === 1,
      briefInj30d: Number(r.brief_30d ?? 0),
      adopted30d: Number(r.adopted_30d ?? 0),
      inj60d: Number(r.inj_60d ?? 0),
      adopted60d: Number(r.adopted_60d ?? 0),
    });
  }
  return out;
}

/** 自动转正的共同前提：未确认、无争议、没有退场标记（够不够条件另看 promotionPath）。 */
export function cleanForPromotion(p: Proposition, modelDuplicates: ReadonlySet<string>): boolean {
  if (p.state !== "active" || p.confirmed) return false;
  return (
    !p.demoted &&
    !p.stale &&
    !p.unreconciled &&
    p.conflicts.length === 0 &&
    !p.supersedes &&
    !p.superseded_draft &&
    !modelDuplicates.has(p.id) &&
    p.pending_corrections.length === 0
  );
}

/** 原来两种自动转正路径（跨会话印证优先，其次多会话实盘采纳）的条件；规则不自动转正，够条件的列进 ab inbox。 */
export function promotionPath(
  p: Proposition,
  independentSessions: number,
  tel: PropTelemetry | undefined,
  modelDuplicates: ReadonlySet<string>,
): "corroboration" | "adoption" | null {
  if (!cleanForPromotion(p, modelDuplicates)) return null;
  if (independentSessions >= PROMOTE_MIN_SESSIONS) return "corroboration";
  if (tel && tel.adoptedSessions >= PROMOTE_MIN_ADOPTIONS && tel.citedSessions >= PROMOTE_MIN_CITED_SESSIONS) return "adoption";
  return null;
}

export function countActiveRedlines(props: Iterable<Proposition>): number {
  let n = 0;
  for (const p of props) {
    if (p.state === "active" && p.redline) n++;
  }
  return n;
}

/**
 * hold：这一轮不动的条目（还在等关系判定的）。
 * fence：写事务里验租（同 publishKnowledge），被接管的旧进程抛错、整笔回滚，不写 archive / confirm / tag。
 */
export function runLifecyclePass(
  store: Store,
  opts: { now?: Date; dryRun?: boolean; hold?: ReadonlySet<string>; fence?: (tx: DatabaseSync) => void } = {},
): LifecycleReport {
  const now = opts.now ?? new Date();
  const dryRun = opts.dryRun === true;
  const proj = store.project();
  const props = proj.props;
  const modelDuplicates = modelDuplicatesOfConfirmed(proj);
  const names = new Map(store.listProjects().map((p) => [p.id, p.name]));
  const scopeOf = (p: Proposition) => (p.project_id === null ? "全局" : (names.get(p.project_id) ?? "未知项目"));
  const telemetry = loadPropTelemetry(store, now);
  const used = store.used();
  const cite = citeEnabled(store.workDb);

  const report: LifecycleReport = {
    dryRun,
    at: now.toISOString(),
    redlineCount: countActiveRedlines(props.values()),
    promotedCorroboration: [],
    promotedAdoption: [],
    warmTieredCode: [],
    demotedToOnDemand: [],
    archivedDrafts: [],
  };

  const appends: PendingAppend[] = [];
  const activeList = [...props.values()].filter((p) => p.state === "active").sort((a, b) => a.seq - b.seq);

  for (const p of activeList) {
    if (p.redline) continue; // 红线档永久豁免自动降级与归档
    if (opts.hold?.has(p.id)) continue;

    const tel = telemetry.get(p.id);
    const sessions = distinctSessionKeys(p);
    const refMs = Date.parse(ownClock(p)) || Date.parse(p.ts) || 0;
    const ageDays = refMs > 0 ? Math.floor((now.getTime() - refMs) / 86_400_000) : 0;

    if (!p.confirmed) {
      // 1. 草稿 -> 常驻/按需 隐式自动转正（跨会话印证优先，其次多会话实盘采纳）；规则不自动转正（设计 2026-12-23 第 7 条）
      const path = promotionPath(p, sessions.length, tel, modelDuplicates);
      if (path === "corroboration") {
        if (p.kind === "rule") continue; // 够原条件的规则列进 ab inbox，交用户确认
        const body: ConfirmBody = { by: "corroboration", sessions };
        appends.push({ kind: "confirm", project_id: p.project_id, session_id: null, target_id: p.id, body });
        report.promotedCorroboration.push({
          id: p.id,
          shortId: short(p.id),
          kind: p.kind,
          scope: scopeOf(p),
          text: oneLine(p.text),
          detail: `${sessions.length} 个独立会话印证`,
        });
        continue;
      }
      if (path === "adoption") {
        if (p.kind === "rule") continue;
        const body: ConfirmBody = { by: "adoption" };
        appends.push({ kind: "confirm", project_id: p.project_id, session_id: null, target_id: p.id, body });
        report.promotedAdoption.push({
          id: p.id,
          shortId: short(p.id),
          kind: p.kind,
          scope: scopeOf(p),
          text: oneLine(p.text),
          detail: `${tel!.citedSessions} 个会话引用，${tel!.adoptedSessions} 个会话引用或查看`,
        });
        continue;
      }

      const lastUsed = used.get(p.id)?.last_used;
      const needsReview = p.conflicts.length > 0 || p.pending_corrections.length > 0 || p.superseded_draft !== null;
      const archiveDays = lastUsed || needsReview ? USED_ARCHIVE_DAYS : NEVER_USED_ARCHIVE_DAYS;
      const sinceMs = Math.max(refMs, lastUsed ? Date.parse(lastUsed) : 0);
      const unusedDays = sinceMs > 0 ? Math.floor((now.getTime() - sinceMs) / 86_400_000) : 0;
      const userQuote = p.basis === "user_directive" || p.basis === "user_confirmed" ||
        p.evidence.some((e) => e.role === "user") || p.extra_sources.some((s) => s.evidence.some((e) => e.role === "user"));
      if (
        p.origin === "extract" &&
        unusedDays >= archiveDays &&
        !p.code_evidence &&
        !p.supersedes &&
        !userQuote
      ) {
        const body: ArchiveBody = { reason: "expired", note: `连续满 ${archiveDays} 天未使用的自动抽取草稿归档` };
        appends.push({ kind: "archive", project_id: p.project_id, session_id: null, target_id: p.id, body });
        report.archivedDrafts.push({
          id: p.id,
          shortId: short(p.id),
          kind: p.kind,
          scope: scopeOf(p),
          text: oneLine(p.text),
          detail: `静置 ${unusedDays} 天，达到 ${archiveDays} 天归档门槛`,
        });
      }
      continue;
    }

    if (p.on_demand) continue;

    // 3. 单会话代码核验转正条目：未获实盘采纳前留在按需档（on_demand=true），避免直接挤占被动 brief
    if (p.confirmed_by === "code" && !tel?.adoptedEver && sessions.length < PROMOTE_MIN_SESSIONS) {
      const body: TagBody = { on_demand: true };
      appends.push({ kind: "tag", project_id: p.project_id, session_id: null, target_id: p.id, body });
      report.warmTieredCode.push({
        id: p.id,
        shortId: short(p.id),
        kind: p.kind,
        scope: scopeOf(p),
        text: oneLine(p.text),
        detail: "单会话代码核验且尚无采纳，放入按需温层",
      });
      continue;
    }

    // 4. 常驻 -> 按需 使用率衰减降级：高频注入零采纳，或满 60 天有注入仍零采纳
    if (!cite || p.confirmed_by === "user" || !tel) continue;
    const highInjectZeroCite = tel.briefInj30d >= DEMOTE_MIN_BRIEF_INJECTIONS && tel.adopted30d === 0;
    const idleLongZeroCite =
      ageDays >= DEMOTE_IDLE_DAYS && tel.inj60d >= DEMOTE_IDLE_MIN_INJECTIONS && tel.adopted60d === 0 && !tel.adoptedEver;
    if (highInjectZeroCite || idleLongZeroCite) {
      const body: TagBody = { on_demand: true };
      appends.push({ kind: "tag", project_id: p.project_id, session_id: null, target_id: p.id, body });
      report.demotedToOnDemand.push({
        id: p.id,
        shortId: short(p.id),
        kind: p.kind,
        scope: scopeOf(p),
        text: oneLine(p.text),
        detail: highInjectZeroCite
          ? `近 ${DEMOTE_WINDOW_DAYS} 天 brief 注入 ${tel.briefInj30d} 次且 0 采纳`
          : `满 ${ageDays} 天（近 ${DEMOTE_IDLE_DAYS} 天注入 ${tel.inj60d} 次）且 0 采纳`,
      });
    }
  }

  if (!dryRun && appends.length > 0) {
    store.commit(appends, (tx) => opts.fence?.(tx));
  }
  return report;
}

export function formatLifecycleReport(r: LifecycleReport): string {
  const totalChanged =
    r.promotedCorroboration.length +
    r.promotedAdoption.length +
    r.warmTieredCode.length +
    r.demotedToOnDemand.length +
    r.archivedDrafts.length;

  const lines: string[] = [
    `${r.dryRun ? "预演，未写入。" : "已执行四档注入档位流转。"}当前红线 ${r.redlineCount}/${REDLINE_MAX} 条；本次变更 ${totalChanged} 条：`,
    `  自动转正（跨会话印证）: ${r.promotedCorroboration.length} 条`,
    `  自动转正（实盘采纳）: ${r.promotedAdoption.length} 条`,
    `  代码核验归入按需档: ${r.warmTieredCode.length} 条`,
    `  常驻衰减降级为按需档: ${r.demotedToOnDemand.length} 条`,
    `  草稿到期归档（从未用过 ${NEVER_USED_ARCHIVE_DAYS} 天，用过或有争议 ${USED_ARCHIVE_DAYS} 天）: ${r.archivedDrafts.length} 条`,
  ];

  const section = (title: string, items: LifecycleActionItem[]) => {
    if (!items.length) return;
    lines.push(`${title}:`);
    for (const it of items.slice(0, 15)) {
      lines.push(`  [${it.shortId}] ${it.scope} ${KIND_LABEL[it.kind]}（${it.detail}）: ${it.text}`);
    }
    if (items.length > 15) lines.push(`  …另有 ${items.length - 15} 条`);
  };

  section("跨会话印证转正", r.promotedCorroboration);
  section("实盘采纳转正", r.promotedAdoption);
  section("代码核验归入按需档", r.warmTieredCode);
  section("常驻衰减降级为按需档", r.demotedToOnDemand);
  section("草稿自动归档", r.archivedDrafts);
  return lines.join("\n");
}
