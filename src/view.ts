/**
 * ab view：把 L2 投影 + 已存向量导出成一个自包含的 HTML 页面（§21 2026-10-13 ab view）。
 * 本文件只读 store（ab view 生成前的引用扫描在 cli.ts，会写统计表）；不发网络请求。
 * 页面三块：知识地图（map：搜得到的知识及关联、被引用次数）、全部记忆（entries）、运行状况；来源原话取已存的 evidence.quote，旧记录只有哈希的只显示定位点。
 */
import type { DatabaseSync } from "node:sqlite";
import type { Store } from "./store.ts";
import type { Projection, Proposition } from "./l2.ts";
import { visibleThemes } from "./knowledge.ts";
import { cosine } from "./embed.ts";
import { reviewList, sourceClock, validDays } from "./expiry.ts";
import { modelDuplicatesOfConfirmed, recallable, searchable, staleBlocked, trustOf } from "./visibility.ts";
import { basename } from "node:path";
import * as intake from "./intake.ts";
import { listBackups } from "./admin.ts";
import { confirmedLine, writtenLine } from "./present.ts";
import type { CodeVersion } from "./status.ts";
import { brief } from "./brief.ts";
import { BriefError } from "./inbox.ts";
import { loadRegistry } from "./registry.ts";
import { guidanceBlock } from "./recall.ts";
import { SCENES, type Scene } from "./l2.ts";
import { existsSync } from "node:fs";

/** "运行状况"里最多列几个没做成的窗口（§12.6.8 V5）。 */
const OPS_PROBLEM_ROWS = 10;

export type ViewStatus = "user" | "code" | "corroboration" | "adoption" | "unconfirmed" | "stale";

export interface ViewEntry {
  id: string;
  kind: Proposition["kind"];
  text: string;
  why: string | null;
  summary: string;
  trigger: string | null;
  project: string; // "全局" 或项目名
  state: Proposition["state"];
  status: ViewStatus;
  origin: Proposition["origin"];
  host: string | null;
  /** 写入这条的操作者；旧事件没有记（§12.6.8 V3）。 */
  actor: string | null;
  /** 写入、确认两行，内容同 ab get（去掉行首标签）。 */
  written: string;
  confirmed_line: string;
  sessions: string[];
  created: string;
  for_workers: boolean;
  expired: boolean;
  /** 到期待复审（未确认、过期、期间没被注入）。 */
  review_due: boolean;
  valid_days: number;
  last_used: string | null;
  unreconciled: boolean;
  /** 来源原话：quote 缺省 = 旧记录只存了哈希，页面只显示定位点（口径同 present.ts quoteLines）。 */
  evidence: { role: string; anchor: string; quote_sha256: string; quote?: string; said_at?: string }[];
  /** 追加来源的原话，from 是 宿主:会话前 8 位。 */
  extra_evidence: { role: string; anchor: string; quote?: string; said_at?: string; from: string }[];
  /** 这条记忆所属的全部主题 id（给"所属主题"一行和地图用）。 */
  themes: string[];
  code: { head: string; refs: string[]; stale: boolean } | null;
  links: { type: LinkType; id: string }[];
  /** 注入与引用统计（§11.8）；legacy_uses 是 prop_usage 的老累计数（含常驻偏好、brief，2026-10-14 起）。 */
  usage: EntryUsage;
  neighbors: { id: string; similarity: number }[];
}

export type LinkType = "merged_into" | "merged_from" | "refines" | "refined_by" | "conflicts" | "supersedes" | "supersedes_pending" | "superseded_by" | "updated_by" | "pending_correction";

export interface MemoryMetrics {
  total: number;
  reported: number;
  adopted: number;
  queried: number;
  unverifiable: number;
  last_scanned: string | null;
}

export interface EntryUsage {
  inject_sessions: number;
  inject_total: number;
  by_path: Record<string, number>;
  cited_sessions: number;
  cited_total: number;
  mismatched: number;
  legacy_uses: number;
  last_injected: string | null;
  daily: { day: string; recall: number; brief: number; cited: number }[];
}

export interface HostStat {
  host: string;
  model: string;
  sessions: number;
  recall_turns: number;
  marked_turns: number;
}

export interface Telemetry {
  since: string | null;
  recall_runs: { total: number; hit: number; nohit: number; error: number; p50_ms: number | null; p95_ms: number | null; model_failed: number };
  recall_daily: { day: string; hit: number; nohit: number; error: number }[];
  hosts: HostStat[];
  capture: { failed_sessions: number; failed_by_host: Record<string, number>; deferred_windows: number };
  review_due: number;
  memory: MemoryMetrics;
}

/** 首页"运行状况"（§12.6.8 V1、V5）：代码和库版本、最近备份、没做成的抽取窗口及原因。 */
export interface Ops {
  code: { commit: string; branch: string | null; dirty: number } | null;
  schema: { version: number; supported: number; readOnly: boolean };
  events: number;
  /** 这份代码不认识的事件条数。 */
  unknown: number;
  backup: { at: string; count: number; file: string } | null;
  windows: { failed: number; deferred: number; recent: intake.WindowProblem[] };
}

export type MapTier = "red" | "auto" | "auto_ondemand" | "search_only";

export interface MapNode {
  /** 主题 id 或记忆 id。 */
  id: string;
  kind: "theme" | Proposition["kind"];
  project: string;
  title: string;
  /** 主题取成员里最高的一档。 */
  tier: MapTier;
  /** search_only 的原因（事实 / 有争议 / 与代码不符 / 模型重复）；其它档为 null。 */
  reason: string | null;
  members: string[];
  points: { text: string; conditions: string[]; cites: string[] }[];
  /** 会话数；主题取真实成员会话的并集。auto 只算 brief / prefs / recall，delivered 含 search / get。 */
  usage: { auto: number; delivered: number; cited: number; last_cited: string | null };
}

export interface MapEdge {
  from: string;
  to: string;
  type: "refines" | "conflicts" | "supersedes";
  n: number;
}

export interface KnowledgeMap {
  nodes: MapNode[];
  edges: MapEdge[];
}

/** 一段 agent 开工时读到的原文：text 是 brief() / guidanceBlock() 的输出，ids 是其中真出现的记忆；出错时 text 是错误原文、ids 为空。 */
export interface AgentText {
  text: string;
  ids: string[];
  error?: boolean;
}

/**
 * Agent 视角（只读）：从 agent 自己的角度看记忆怎么到手里（2026-12-07 第 4 轮）。
 * packs 键 `${项目}|${main|worker}|${场景}`：场景是 SCENES 顺序、逗号连接的子集（无场景为空串），共 16 种；
 * 多场景的 brief 不是单场景的拼接（场景段共用条数预算），所以每个子集各算一次。
 * 用量口径同知识地图（usageOf：auto / delivered / cited 都按会话数）。
 */
export interface AgentView {
  projects: string[];
  scenes: string[];
  packs: Record<string, AgentText>;
  /** 首轮常驻偏好（guidanceBlock）；和 brief 是两个独立的块，互不过滤。 */
  prefs: { main: AgentText; worker: AgentText };
  recall: {
    /** `${项目}|${main|worker}` → 每轮钩子（conditionalTriggerHint）候选池：范围内、已确认或有召回资格的有效记忆条数。 */
    pool: Record<string, number>;
    /** 项目 → 近 30 天 inject_log path='recall'（每轮钩子线索）的条目前 20（出现会话数、其中被引用的会话数）。 */
    recent: Record<string, { id: string; sessions: number; cited: number }[]>;
  };
  /** 项目 → 近 30 天的会话（最近 20 个）：开始日、宿主、按渠道收到几条、引用了几条不同的记忆。 */
  sessions: Record<string, { day: string; host: string; by_path: Record<string, number>; cited: number }[]>;
  /** 项目 → ab search（在该项目目录里不带参数）搜得到的有效记忆条数：pm 是整库，其它是本项目加全局。 */
  search: Record<string, number>;
  /** 页面列出的每条记忆（brief 的 used、偏好的 shown、召回线索）的用量。 */
  items: Record<string, MapNode["usage"]>;
}

export interface ViewData {
  generated: string;
  telemetry: Telemetry;
  ops: Ops;
  embed_model: string | null;
  entries: ViewEntry[];
  map: KnowledgeMap;
  agent: AgentView;
  counts: { total: number; active: number; vectors: number };
}

const NEIGHBORS = 5;
const DAY = 86_400_000;

function rowsOf<T>(db: DatabaseSync, sql: string, ...args: (string | number | null)[]): T[] {
  try {
    return db.prepare(sql).all(...args) as T[];
  } catch {
    return [];
  }
}

function pct(sorted: number[], q: number): number | null {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
}

function telemetryOf(db: DatabaseSync, now: Date, reviewDue: number): Telemetry {
  const all = rowsOf<{ ts: string; outcome: string; ms: number; failed: number }>(db, "SELECT ts,outcome,ms,failed FROM recall_runs ORDER BY ts");
  // 模型调用失败的回合不算命中（§11.8，2026-10-21 用户定），单独计数
  const runs = all.filter((r) => !r.failed);
  const modelFailed = all.length - runs.length;
  const ms = runs.map((r) => r.ms).sort((a, b) => a - b);
  const daily = new Map<string, { day: string; hit: number; nohit: number; error: number }>();
  for (let i = 89; i >= 0; i--) {
    const day = new Date(now.getTime() - i * DAY).toISOString().slice(0, 10);
    daily.set(day, { day, hit: 0, nohit: 0, error: 0 });
  }
  for (const r of runs) {
    const d = daily.get(r.ts.slice(0, 10));
    if (d && (r.outcome === "hit" || r.outcome === "nohit" || r.outcome === "error")) d[r.outcome]++;
  }
  const hosts = rowsOf<HostStat>(db, `SELECT r.host AS host, COALESCE(c.model,'未知') AS model, COUNT(DISTINCT r.session_id) AS sessions,
      SUM(CASE WHEN r.outcome='hit' AND r.cite=1 AND r.failed=0 THEN 1 ELSE 0 END) AS recall_turns,
      SUM(CASE WHEN r.outcome='hit' AND r.cite=1 AND r.failed=0 AND r.marked=1 THEN 1 ELSE 0 END) AS marked_turns
    FROM recall_runs r LEFT JOIN cite_scan c ON c.host=r.host AND c.session_id=r.session_id
    WHERE r.host IS NOT NULL GROUP BY r.host, COALESCE(c.model,'未知') ORDER BY sessions DESC`);
  const failed = rowsOf<{ host: string; n: number }>(db, "SELECT host, COUNT(*) AS n FROM capture_sessions WHERE error_code IS NOT NULL GROUP BY host");
  const deferred = rowsOf<{ n: number }>(db, "SELECT COUNT(*) AS n FROM capture_windows WHERE state='deferred'")[0]?.n ?? 0;
  const since = rowsOf<{ t: string | null }>(db, "SELECT MIN(ts) AS t FROM (SELECT ts FROM recall_runs UNION ALL SELECT ts FROM inject_log)")[0]?.t ?? null;
  const rep = rowsOf<{ cite: number; status: string; queried: number }>(db, "SELECT cite,status,queried FROM memory_reports");
  const citeReps = rep.filter((r) => r.cite === 1);
  const unverifiable = (rowsOf<{ n: number }>(db, "SELECT COUNT(*) AS n FROM memory_report_ids WHERE verified=0")[0]?.n) ?? 0;
  const lastScanned = (rowsOf<{ t: string | null }>(db, "SELECT MAX(scanned_at) AS t FROM cite_scan")[0]?.t) ?? null;
  const memory: MemoryMetrics = {
    total: citeReps.length,
    reported: citeReps.filter((r) => r.status === "used" || r.status === "unused").length,
    adopted: citeReps.filter((r) => r.status === "used").length,
    queried: citeReps.filter((r) => r.queried === 1).length,
    unverifiable,
    last_scanned: lastScanned,
  };
  return {
    since,
    recall_runs: {
      total: runs.length,
      hit: runs.filter((r) => r.outcome === "hit").length,
      nohit: runs.filter((r) => r.outcome === "nohit").length,
      error: runs.filter((r) => r.outcome === "error").length,
      p50_ms: pct(ms, 0.5),
      p95_ms: pct(ms, 0.95),
      model_failed: modelFailed,
    },
    recall_daily: [...daily.values()],
    hosts: hosts.map((h) => ({ ...h, sessions: Number(h.sessions), recall_turns: Number(h.recall_turns), marked_turns: Number(h.marked_turns) })),
    capture: { failed_sessions: failed.reduce((n, r) => n + r.n, 0), failed_by_host: Object.fromEntries(failed.map((r) => [r.host, r.n])), deferred_windows: deferred },
    review_due: reviewDue,
    memory,
  };
}

/** 一条记忆在哪些会话里被交付 / 自动给 / 引用（键同 EntryUsage 的会话数：宿主+会话 id，没有会话 id 的不算一个会话）。 */
export interface UsageSessions {
  auto: Set<string>;
  delivered: Set<string>;
  cited: Set<string>;
  last_cited: string | null;
}

/** 自动给模型的交付路径（src/telemetry.ts InjectPath）；search / get 是模型自己查的，不算。 */
const AUTO_PATHS: ReadonlySet<string> = new Set(["brief", "prefs", "recall"]);

function usageOf(db: DatabaseSync, now: Date): { usage: Map<string, Omit<EntryUsage, "legacy_uses">>; sessions: Map<string, UsageSessions> } {
  const out = new Map<string, Omit<EntryUsage, "legacy_uses">>();
  const sessions = new Map<string, UsageSessions>();
  const rows = rowsOf<{ prop_id: string; ts: string; host: string | null; session_id: string | null; path: string; cited: number; title_mismatch: number; cited_at: string | null }>(
    db, "SELECT prop_id,ts,host,session_id,path,cited,title_mismatch,cited_at FROM inject_log WHERE failed=0 ORDER BY ts");
  const start = new Date(now.getTime() - 29 * DAY).toISOString().slice(0, 10);
  for (const r of rows) {
    let u = out.get(r.prop_id);
    let ss = sessions.get(r.prop_id);
    if (!u || !ss) {
      u = { inject_sessions: 0, inject_total: 0, by_path: {}, cited_sessions: 0, cited_total: 0, mismatched: 0, last_injected: null, daily: [] };
      ss = { auto: new Set(), delivered: new Set(), cited: new Set(), last_cited: null };
      out.set(r.prop_id, u);
      sessions.set(r.prop_id, ss);
    }
    const key = `${r.host ?? "?"}:${r.session_id}`;
    u.inject_total++;
    u.by_path[r.path] = (u.by_path[r.path] ?? 0) + 1;
    u.last_injected = r.ts;
    if (r.session_id) {
      ss.delivered.add(key);
      if (AUTO_PATHS.has(r.path)) ss.auto.add(key);
    }
    if (r.cited) {
      u.cited_total++;
      if (r.title_mismatch) u.mismatched++;
      if (r.session_id) ss.cited.add(key);
      const at = r.cited_at ?? r.ts;
      if (!ss.last_cited || ss.last_cited < at) ss.last_cited = at;
    }
    const day = r.ts.slice(0, 10);
    if (day >= start) {
      let d = u.daily.find((x) => x.day === day);
      if (!d) u.daily.push((d = { day, recall: 0, brief: 0, cited: 0 }));
      if (r.path === "recall" || r.path === "brief") d[r.path]++;
      if (r.cited) d.cited++;
    }
  }
  for (const [id, u] of out) {
    u.inject_sessions = sessions.get(id)!.delivered.size;
    u.cited_sessions = sessions.get(id)!.cited.size;
  }
  return { usage: out, sessions };
}

function statusOf(p: Proposition): ViewStatus {
  if (p.stale) return "stale";
  return trustOf(p);
}

const refText = (r: { path: string; line_start: number; line_end: number; quote: string } | { commit: string; quote: string }) =>
  "path" in r ? `${r.path}:${r.line_start}-${r.line_end} ${r.quote}` : `${r.commit.slice(0, 10)} ${r.quote}`;

/** 一条搜得到的记忆给模型的档位：不能自动给的是 search_only，并说明原因。 */
export function tierOf(p: Proposition, dups: ReadonlySet<string>): { tier: MapTier; reason: string | null } {
  if (!recallable(p, false, dups)) {
    const reason = staleBlocked(p) ? "与代码不符" : dups.has(p.id) ? "模型重复" : p.kind === "note" ? "事实" : "有争议";
    return { tier: "search_only", reason };
  }
  if (p.redline) return { tier: "red", reason: null };
  return { tier: p.on_demand ? "auto_ondemand" : "auto", reason: null };
}

const TIER_RANK: Record<MapTier, number> = { red: 3, auto: 2, auto_ondemand: 1, search_only: 0 };

/**
 * 知识地图（只读投影）：节点 = 有收录成员的主题 + 不在任何主题里的记忆；收录范围同 ab search（searchable）。
 * 边 = refines / conflicts / supersedes 关系折算到节点：两端按各自全部所属节点展开，跳过同节点；
 * refines / supersedes 按有序 (from, to, type) 合并，conflicts 不分方向；同一条底层关系对同一节点对只算一次。
 */
export function buildMap(projection: Projection, names: Map<string, string>, sessions: Map<string, UsageSessions>): KnowledgeMap {
  const props = projection.props;
  const dups = modelDuplicatesOfConfirmed(projection);
  const tiers = new Map<string, { tier: MapTier; reason: string | null }>();
  for (const p of props.values()) if (searchable(p)) tiers.set(p.id, tierOf(p, dups));
  const projName = (id: string | null) => (id === null ? "全局" : (names.get(id) ?? "未知项目"));
  const nodeIdsOf = new Map<string, string[]>();
  const nodes: MapNode[] = [];
  const usageOfIds = (ids: string[]): MapNode["usage"] => {
    const auto = new Set<string>();
    const delivered = new Set<string>();
    const cited = new Set<string>();
    let last: string | null = null;
    for (const id of ids) {
      const s = sessions.get(id);
      if (!s) continue;
      s.auto.forEach((k) => auto.add(k));
      s.delivered.forEach((k) => delivered.add(k));
      s.cited.forEach((k) => cited.add(k));
      if (s.last_cited && (!last || last < s.last_cited)) last = s.last_cited;
    }
    return { auto: auto.size, delivered: delivered.size, cited: cited.size, last_cited: last };
  };
  for (const t of visibleThemes(projection)) {
    const members = t.members.filter((m) => tiers.has(m));
    if (!members.length) continue;
    for (const m of members) nodeIdsOf.set(m, [...(nodeIdsOf.get(m) ?? []), t.id]);
    const best = members.map((m) => tiers.get(m)!).sort((a, b) => TIER_RANK[b.tier] - TIER_RANK[a.tier])[0];
    const reasons = best.tier === "search_only" ? [...new Set(members.map((m) => tiers.get(m)!.reason!))] : [];
    nodes.push({
      id: t.id,
      kind: "theme",
      project: projName(t.project_id),
      title: t.knowledge?.title ?? t.title,
      tier: best.tier,
      reason: reasons.length ? reasons.join("、") : null,
      members,
      points: (t.knowledge?.points ?? []).map((q) => ({ text: q.text, conditions: q.conditions, cites: q.cites })),
      usage: usageOfIds(members),
    });
  }
  for (const p of props.values()) {
    if (!tiers.has(p.id) || nodeIdsOf.has(p.id)) continue;
    nodeIdsOf.set(p.id, [p.id]);
    const t = tiers.get(p.id)!;
    nodes.push({ id: p.id, kind: p.kind, project: projName(p.project_id), title: p.text.split("\n")[0], tier: t.tier, reason: t.reason, members: [p.id], points: [], usage: usageOfIds([p.id]) });
  }
  const edges = new Map<string, MapEdge>();
  for (const r of projection.relations) {
    if (r.outcome !== "refines" && r.outcome !== "conflicts" && r.outcome !== "supersedes") continue;
    const A = nodeIdsOf.get(r.from);
    const B = nodeIdsOf.get(r.to);
    if (!A || !B) continue;
    const seen = new Set<string>();
    for (const a of A) {
      for (const b of B) {
        if (a === b) continue;
        const [x, y] = r.outcome === "conflicts" && a > b ? [b, a] : [a, b];
        const key = `${x}|${y}|${r.outcome}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const e = edges.get(key) ?? { from: x, to: y, type: r.outcome, n: 0 };
        e.n++;
        edges.set(key, e);
      }
    }
  }
  return { nodes, edges: [...edges.values()] };
}

const AGENT_DAYS = 30;
const AGENT_ROWS = 20;

/**
 * 只读生成：brief() 是纯函数（写 markUsed / inject_log 在 cli.ts），这里照 agent 的真实调用方式
 * （在项目目录里、不带项目名）对每个 项目×身份×场景子集 调一次，用一次性的 used 数组取 id，绝不调 markUsed / logInjections。
 * 库里没有项目行的已登记项目：brief() 会替它建项目（写库），所以包在 SAVEPOINT 里调、调完回滚，页面照样给全局内容，库一行不多。
 */
export function buildAgent(store: Store, projection: Projection, sessions: Map<string, UsageSessions>, now: Date): AgentView {
  const reg = loadRegistry();
  const registry = reg.map((e) => e.name);
  const inStore = new Map(store.listProjects().map((p) => [p.name, p.id]));
  const nameOf = new Map(store.listProjects().map((p) => [p.id, p.name]));
  const props = projection.props;
  const subsets: Scene[][] = [];
  for (let m = 0; m < 1 << SCENES.length; m++) subsets.push(SCENES.filter((_, i) => m & (1 << i)));
  const packs: Record<string, AgentText> = {};
  for (const e of reg) {
    for (const role of ["main", "worker"] as const) {
      for (const sc of subsets) {
        const key = `${e.name}|${role}|${sc.join(",")}`;
        const fail = (text: string) => (packs[key] = { text, ids: [], error: true });
        if (!e.path || !existsSync(e.path)) { fail(`${e.name} 的清单没有可用的项目路径，没法在项目目录里跑 brief。`); continue; }
        const used: string[] = [];
        const temp = !inStore.has(e.name);
        if (temp) store.workDb.exec("SAVEPOINT ab_view_agent");
        try {
          packs[key] = { text: brief(store, e.path, undefined, role === "worker", used, sc), ids: [...new Set(used)] };
        } catch (err) {
          if (!(err instanceof BriefError)) throw err;
          fail(err.message);
        } finally {
          if (temp) store.workDb.exec("ROLLBACK TO ab_view_agent; RELEASE ab_view_agent");
        }
      }
    }
  }
  const prefOf = (worker: boolean): AgentText => {
    const ids: string[] = [];
    const text = guidanceBlock(props.values(), worker, new Set(), ids);
    return { text, ids };
  };
  const dups = modelDuplicatesOfConfirmed(projection);
  const pool: Record<string, number> = {};
  const search: Record<string, number> = {};
  for (const name of registry) {
    const pid = inStore.get(name); // 库里还没这个项目：本项目 0 条，全局照常
    for (const worker of [false, true]) {
      // 同 conditionalTriggerHint：全局条目子代理只看 for_workers；已确认或有召回资格
      pool[`${name}|${worker ? "worker" : "main"}`] = [...props.values()].filter(
        (p) => p.state === "active" && !p.superseded_draft && (p.project_id === null ? !worker || p.for_workers : p.project_id === pid) && (p.confirmed || recallable(p, worker, dups)),
      ).length;
    }
    search[name] = [...props.values()].filter((p) => searchable(p) && (name === "pm" || p.project_id === null || p.project_id === pid)).length;
  }
  const cutoff = new Date(now.getTime() - AGENT_DAYS * DAY).toISOString();
  const rows = rowsOf<{ ts: string; host: string | null; session_id: string; project_id: string; prop_id: string; path: string; cited: number }>(
    store.workDb,
    "SELECT ts,host,session_id,project_id,prop_id,path,cited FROM inject_log WHERE failed=0 AND session_id IS NOT NULL AND project_id IS NOT NULL AND ts>=? ORDER BY ts",
    cutoff,
  );
  const runs = rowsOf<{ ts: string; host: string | null; session_id: string; project_id: string }>(
    store.workDb,
    "SELECT ts,host,session_id,project_id FROM recall_runs WHERE session_id IS NOT NULL AND project_id IS NOT NULL AND ts>=? ORDER BY ts",
    cutoff,
  );
  const recent = new Map<string, Map<string, Set<string>>>();
  /** 记忆 × 会话 里任意一行（brief / get / recall…）cited=1：先收线索、后 get、再引用的会话，recall 行本身没有标记。 */
  const citedIn = new Set<string>();
  const sess = new Map<string, { project: string; day: string; first: string; host: string; by_path: Record<string, number>; cited: Set<string> }>();
  const touch = (project: string, host: string | null, session_id: string, ts: string) => {
    const k = `${project}|${host ?? "?"}:${session_id}`;
    const s = sess.get(k) ?? { project, day: ts.slice(0, 10), first: ts, host: host ?? "?", by_path: {}, cited: new Set<string>() };
    sess.set(k, s);
    if (ts < s.first) { s.first = ts; s.day = ts.slice(0, 10); }
    return s;
  };
  // 会话以 recall_runs（每个会话每轮钩子都记）为底，没收到任何交付的也在，各渠道计数缺的当 0
  for (const r of runs) {
    const project = nameOf.get(r.project_id);
    if (project) touch(project, r.host, r.session_id, r.ts);
  }
  for (const r of rows) {
    const sk = `${r.host ?? "?"}:${r.session_id}`;
    if (r.cited) citedIn.add(`${r.prop_id}|${sk}`);
    const project = nameOf.get(r.project_id);
    if (!project) continue;
    if (r.path === "recall") {
      const byProp = recent.get(project) ?? new Map();
      recent.set(project, byProp);
      const set = byProp.get(r.prop_id) ?? new Set<string>();
      byProp.set(r.prop_id, set);
      set.add(sk);
    }
    const s = touch(project, r.host, r.session_id, r.ts);
    s.by_path[r.path] = (s.by_path[r.path] ?? 0) + 1;
    if (r.cited) s.cited.add(r.prop_id);
  }
  const recentOut: AgentView["recall"]["recent"] = {};
  for (const [project, byProp] of recent) {
    recentOut[project] = [...byProp.entries()]
      .map(([id, set]) => ({ id, sessions: set.size, cited: [...set].filter((sk) => citedIn.has(`${id}|${sk}`)).length }))
      .sort((a, b) => b.sessions - a.sessions || b.cited - a.cited || (a.id < b.id ? -1 : 1))
      .slice(0, AGENT_ROWS);
  }
  const sessOut: AgentView["sessions"] = {};
  for (const s of [...sess.values()].sort((a, b) => (a.first < b.first ? 1 : a.first > b.first ? -1 : 0))) {
    const list = (sessOut[s.project] ??= []);
    if (list.length < AGENT_ROWS) list.push({ day: s.day, host: s.host, by_path: s.by_path, cited: s.cited.size });
  }
  const prefs = { main: prefOf(false), worker: prefOf(true) };
  const items: AgentView["items"] = {};
  const want = new Set<string>([...prefs.main.ids, ...prefs.worker.ids, ...Object.values(packs).flatMap((p) => p.ids), ...Object.values(recentOut).flatMap((l) => l.map((x) => x.id))]);
  for (const id of want) {
    const u = sessions.get(id);
    items[id] = u ? { auto: u.auto.size, delivered: u.delivered.size, cited: u.cited.size, last_cited: u.last_cited } : { auto: 0, delivered: 0, cited: 0, last_cited: null };
  }
  return { projects: registry, scenes: [...SCENES], packs, prefs, recall: { pool, recent: recentOut }, sessions: sessOut, search, items };
}

export function buildViewData(store: Store, now: Date = new Date(), env: { home?: string; code?: CodeVersion | null } = {}): ViewData {
  const projection = store.project();
  const props = projection.props;
  const names = new Map(store.listProjects().map((p) => [p.id, p.name]));
  const usage = store.usage();
  const due = new Set(reviewList(props.values(), store.used(), now, sourceClock()).map((d) => d.prop.id));
  const vecs = store.currentVectors();
  const ids = [...props.keys()].filter((id) => vecs.has(id));
  const reverse = new Map<string, ViewEntry["links"]>();
  const addRev = (target: string | null | undefined, link: ViewEntry["links"][number]) => {
    if (!target || !props.has(target)) return;
    reverse.set(target, [...(reverse.get(target) ?? []), link]);
  };
  for (const p of props.values()) addRev(p.merged_into, { type: "merged_from", id: p.id });
  // 一条可以补充多个目标（§5.7）：正反两个方向都列全
  const refines = new Map<string, string[]>();
  for (const rel of projection.relations) {
    if (rel.outcome !== "refines") continue;
    refines.set(rel.from, [...(refines.get(rel.from) ?? []), rel.to]);
    addRev(rel.to, { type: "refined_by", id: rel.from });
  }
  const { usage: inj, sessions: injSessions } = usageOf(store.workDb, now);
  const themesOf = new Map<string, string[]>();
  for (const t of visibleThemes(projection)) for (const m of t.members) themesOf.set(m, [...(themesOf.get(m) ?? []), t.id]);
  let entries: ViewEntry[] = [...props.values()].sort((a, b) => b.seq - a.seq).map((p) => {
    const links: ViewEntry["links"] = [];
    const add = (type: ViewEntry["links"][number]["type"], id: string | null | undefined) => {
      if (id && props.has(id) && !links.some((l) => l.type === type && l.id === id)) links.push({ type, id });
    };
    add("merged_into", p.merged_into);
    for (const id of refines.get(p.id) ?? []) add("refines", id);
    for (const id of p.conflicts) add("conflicts", id);
    // 替代只有"有效且用户确认"的纠正才生效（l2.ts 投影）；没生效的另标，免得看起来像已替代
    if (p.supersedes && props.get(p.supersedes)?.superseded_by === p.id) add("supersedes", p.supersedes);
    else add("supersedes_pending", p.supersedes);
    add("superseded_by", p.superseded_by);
    add("updated_by", p.superseded_draft);
    for (const c of p.pending_corrections) add("pending_correction", c);
    for (const l of reverse.get(p.id) ?? []) add(l.type, l.id);
    const own = vecs.get(p.id);
    const neighbors = own
      ? ids.flatMap((id) => {
          const n = props.get(id)!;
          if (id === p.id || (n.project_id !== null && p.project_id !== null && n.project_id !== p.project_id)) return [];
          return [{ id, similarity: Math.round(cosine(own, vecs.get(id)!) * 1000) / 1000 }];
        }).sort((a, b) => b.similarity - a.similarity).slice(0, NEIGHBORS)
      : [];
    const sessions = [p.source.session_id ? `${p.source.host ?? "?"}:${p.source.session_id}` : null,
      ...p.extra_sources.map((x) => (x.session_id ? `${x.host ?? "?"}:${x.session_id}` : null))].filter((s): s is string => !!s);
    const code = p.code_evidence ?? p.stale;
    return {
      id: p.id,
      kind: p.kind,
      text: p.text,
      why: p.why ?? null,
      summary: p.source.summary,
      trigger: p.trigger ?? null,
      project: p.project_id === null ? "全局" : (names.get(p.project_id) ?? "未知项目"),
      state: p.state,
      status: statusOf(p),
      origin: p.origin,
      host: p.source.host,
      actor: p.written_by.actor,
      written: writtenLine(p).replace(/^写入: /, ""),
      confirmed_line: confirmedLine(p).replace(/^确认: /, ""),
      sessions: [...new Set(sessions)],
      created: p.ts,
      for_workers: p.for_workers,
      expired: p.expired,
      review_due: due.has(p.id),
      valid_days: validDays(p),
      last_used: usage.get(p.id)?.last_used ?? null,
      unreconciled: p.unreconciled,
      evidence: p.evidence.map((e) => ({ role: e.role, anchor: e.anchor, quote_sha256: e.quote_sha256, ...(e.quote !== undefined ? { quote: e.quote } : {}), ...(e.said_at ? { said_at: e.said_at } : {}) })),
      extra_evidence: p.extra_sources.flatMap((x) => {
        const from = `${x.host ?? "未知宿主"}:${(x.session_id ?? "?").slice(0, 8)}`;
        return x.evidence.map((e) => ({ role: e.role, anchor: e.anchor, ...(e.quote !== undefined ? { quote: e.quote } : {}), ...(e.said_at ? { said_at: e.said_at } : {}), from }));
      }),
      themes: themesOf.get(p.id) ?? [],
      code: code ? { head: code.head, refs: code.refs.map(refText), stale: !!p.stale } : null,
      links,
      neighbors,
      usage: { ...(inj.get(p.id) ?? { inject_sessions: 0, inject_total: 0, by_path: {}, cited_sessions: 0, cited_total: 0, mismatched: 0, last_injected: null, daily: [] }), legacy_uses: usage.get(p.id)?.uses ?? 0 },
    };
  });
  const backups = env.home ? listBackups(env.home) : [];
  const wins = intake.stats(store.workDb, now).windows;
  const ops: Ops = {
    code: env.code ? { commit: env.code.commit, branch: env.code.branch, dirty: env.code.dirty } : null,
    schema: store.schema,
    events: store.eventCount(),
    unknown: projection.unknown,
    // 只给文件名：页面可能在内部分享，不带本机目录
    backup: backups[0] ? { at: backups[0].at.toISOString(), count: backups.length, file: basename(backups[0].path) } : null,
    windows: { failed: wins.failed, deferred: wins.deferred, recent: intake.windowProblems(store.workDb, OPS_PROBLEM_ROWS) },
  };
  return {
    generated: now.toISOString(),
    ops,
    telemetry: telemetryOf(store.workDb, now, entries.filter((e) => e.review_due).length),
    embed_model: store.vectorStatus().model,
    entries,
    map: buildMap(projection, names, injSessions),
    agent: buildAgent(store, projection, injSessions, now),
    counts: { total: entries.length, active: entries.filter((e) => e.state === "active").length, vectors: ids.length },
  };
}

/** JSON 嵌进 <script> 时转义，防止内容里的 </script> 截断脚本。 */
function embedJson(v: unknown): string {
  return JSON.stringify(v).replace(/</g, "\\u003c").replace(/>/g, "\\u003e").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}

export function renderHtml(data: ViewData): string {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>agentbrain 记忆看板</title>
<meta name="viewport" content="width=device-width,initial-scale=1">
<style>
*{box-sizing:border-box}body{margin:0;font:14px/1.5 -apple-system,"PingFang SC","Noto Sans CJK SC",sans-serif;background:#000;color:#e6e9f2}
header{display:flex;align-items:center;gap:16px;padding:14px 28px;border-bottom:1px solid rgba(255,255,255,.08);background:rgba(255,255,255,.03);backdrop-filter:blur(20px);position:sticky;top:0;z-index:5}
.logo{width:32px;height:32px;border-radius:9px;background:conic-gradient(#7c5cff,#2dd4bf,#7c5cff);display:grid;place-items:center;font-weight:800}
h1{font-size:17px;margin:0}.sub{color:#8a93b2;font-size:12px}
nav{margin-left:24px;display:flex;gap:4px}nav a{padding:6px 13px;border-radius:8px;color:#9aa3c2;cursor:pointer;font-size:13px}nav a.on{background:rgba(255,255,255,.1);color:#fff}
.meta{margin-left:auto;text-align:right;font-size:12px;color:#8a93b2}.badge{display:inline-block;padding:1px 8px;border-radius:99px;font-size:11px;margin-left:6px}
.b-old{background:#4a1d2a;color:#fda4af}
main{padding:20px 28px;display:none;gap:16px}main.on{display:grid}
.grid{display:grid;gap:16px}.card{background:rgba(255,255,255,.04);border:1px solid rgba(255,255,255,.08);border-radius:14px;padding:16px;backdrop-filter:blur(10px)}
.card h3{margin:0 0 10px;font-size:13px;color:#aab3d4;font-weight:600}
.kpi .v{font-size:28px;font-weight:700}.kpi .l{color:#8a93b2;font-size:12px}.kpi .d{font-size:12px;margin-top:6px;color:#5eead4}
.row{display:grid;grid-template-columns:90px 1fr 48px;align-items:center;gap:10px;font-size:12px;color:#aab3d4;margin:7px 0}
.bar{display:flex;height:12px;border-radius:6px;overflow:hidden;background:rgba(255,255,255,.06)}
.lg{display:flex;flex-wrap:wrap;gap:12px;font-size:11px;color:#8a93b2;margin-top:8px}.lg i{display:inline-block;width:9px;height:9px;border-radius:2px;margin-right:4px}
table{width:100%;border-collapse:collapse;font-size:12px}td,th{padding:6px;border-bottom:1px solid rgba(255,255,255,.06);text-align:left}th{color:#7f88a8;font-weight:500}
.num{text-align:right;font-variant-numeric:tabular-nums}.dim{color:#5b6488}
.pill{padding:1px 8px;border-radius:99px;font-size:11px;margin-right:4px;display:inline-block}
.k-decision{background:#2a1f5c;color:#c4b5fd}.k-pitfall{background:#4a1d2a;color:#fda4af}.k-rule{background:#0f3b3a;color:#5eead4}.k-note{background:#3b3416;color:#fde68a}
.s-user{color:#22c55e}.s-code{color:#38bdf8}.s-corroboration{color:#a78bfa}.s-adoption{color:#34d399}.s-unconfirmed{color:#94a3b8}.s-stale{color:#ef4444}
.filters{display:flex;flex-wrap:wrap;gap:8px;align-items:center}.filters input,.filters select{background:rgba(255,255,255,.05);color:#e6e9f2;border:1px solid rgba(255,255,255,.1);border-radius:8px;padding:5px 8px}
.item{padding:10px 12px;border-bottom:1px solid rgba(255,255,255,.06);cursor:pointer}.item:hover,.item.sel{background:rgba(255,255,255,.06)}
.item .t{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
a{color:#93c5fd;cursor:pointer}
.lk{padding:5px 4px;cursor:pointer;border-radius:5px}.lk:hover{background:#f4f4f2}
#ag.on{display:block;padding:0;background:#f6f6f4;color:#1f1f1f;font-size:13px;min-height:calc(100vh - 65px)}
#ag .sub{color:#888}#ag a{color:#185FA5}#ag td,#ag th{border-bottom:1px solid #eee;color:#1f1f1f}#ag th{color:#888}
.ag-bar{padding:9px 20px;background:#fff;border-bottom:1px solid #e5e5e5;display:flex;gap:10px;align-items:center;flex-wrap:wrap}
.ag-bar select{padding:5px 9px;border:1px solid #ddd;border-radius:7px;background:#fff;color:#1f1f1f}.ag-bar b{font-size:17px;font-weight:500}
.ag-cols{display:flex;gap:16px;padding:16px 20px 4px;align-items:flex-start}.ag-l{flex:1.35;min-width:0}.ag-r{flex:1;min-width:380px}
.ag-box{background:#fff;border:1px solid #e5e5e5;border-radius:10px;padding:12px 14px;margin-bottom:14px}.ag-box h3{margin:0 0 6px;font-size:14px;font-weight:500;color:#1f1f1f}
.ag-wide{margin:0 20px 14px}
pre.ag-pre{white-space:pre-wrap;word-break:break-all;font:12px/1.55 ui-monospace,Menlo,monospace;background:#fafaf8;border:1px solid #eee;border-radius:7px;padding:10px;margin:6px 0 0;max-height:60vh;overflow:auto;color:#1f1f1f}
#ag .aid{cursor:pointer;text-decoration:underline dotted}#ag tr[data-aid]{cursor:pointer}#ag tr[data-aid]:hover,#ag tr.sel{background:#f4f4f2}
#ag .waste{font-size:11px;padding:1px 6px;border-radius:6px;background:#FFF3E6;color:#B85C00;margin-left:4px;white-space:nowrap}
#ag .ag-st{display:grid;grid-template-columns:repeat(4,1fr);gap:6px;margin:8px 0}#ag .ag-st div{background:#f6f6f4;border-radius:7px;padding:6px 8px}#ag .ag-st b{display:block;font-size:16px;font-weight:500}#ag .ag-st span{font-size:11px;color:#888}
#km.on{display:flex;padding:0;gap:0;height:calc(100vh - 65px);background:#f6f6f4;color:#1f1f1f;font-size:13px}
#kcol{flex:1;display:flex;flex-direction:column;min-width:0}
#ktop{padding:9px 16px;background:#fff;border-bottom:1px solid #e5e5e5;display:flex;gap:10px;align-items:center;flex-wrap:wrap}
#ktop .sub,#kside .sub{color:#888}#ktop b{font-size:17px;font-weight:500}
#ktop .pill{padding:3px 9px;border-radius:7px;border:1px solid #ddd;background:#fff;color:#1f1f1f;cursor:pointer;font-size:12px;user-select:none;margin:0}#ktop .pill.off{opacity:.35}#ktop .pill.on{background:#FFF3E6;border-color:#E67E22}
#ktop input,#ktop select{padding:5px 9px;border:1px solid #ddd;border-radius:7px;background:#fff;color:#1f1f1f}#ktop input{width:200px}
#krow{flex:1;display:flex;min-height:0}#kwrap{flex:1;position:relative;min-width:0}#kcv{width:100%;height:100%;display:block;cursor:grab}
#ktip{position:absolute;pointer-events:none;background:#1f1f1f;color:#fff;padding:6px 9px;border-radius:7px;max-width:380px;font-size:12px;display:none;white-space:pre-wrap}
#khint{position:absolute;left:12px;bottom:10px;background:rgba(255,255,255,.92);border:1px solid #e5e5e5;border-radius:8px;padding:6px 10px;font-size:12px;color:#555}
#kside{width:390px;background:#fff;border-left:1px solid #e5e5e5;overflow:auto;padding:14px 16px;color:#1f1f1f}
#kside .id{font-family:ui-monospace,Menlo,monospace;color:#185FA5;font-size:12px;margin-right:6px;cursor:pointer}
#kside .pt{padding:7px 0;border-top:1px solid #f0f0f0}#kside .tag{font-size:11px;padding:1px 6px;border-radius:6px;margin-right:4px;display:inline-block}
#kside .st{display:grid;grid-template-columns:repeat(3,1fr);gap:6px;margin-top:10px}#kside .st div{background:#f6f6f4;border-radius:7px;padding:6px 8px}#kside .st b{display:block;font-size:16px;font-weight:500}#kside .st span{font-size:11px;color:#888}
#kside .tabs span{cursor:pointer;margin-right:10px;color:#888}#kside .tabs span.on{color:#1f1f1f;font-weight:500;border-bottom:2px solid #E67E22}#kside .cnt{font-size:11px;color:#B85C00;margin-left:2px}
#kside .h{margin-top:14px;font-weight:500}details.q{margin-top:6px}details.q summary{cursor:pointer;color:#93c5fd;font-size:12px}details.q .qt{white-space:pre-wrap;font-size:12px;color:#aab3d4;border-left:2px solid #334155;padding-left:8px;margin:4px 0}
</style></head><body>
<header><div class="logo">ab</div><div><h1>agentbrain 记忆看板</h1><div class="sub" id="sub"></div></div>
<nav><a data-tab="ag" class="on">Agent 视角</a><a data-tab="km">知识地图</a><a data-tab="ls">全部记忆</a><a data-tab="ov">运行状况</a></nav>
<div class="meta" id="meta"></div></header>
<main id="ag" class="on"><div class="ag-bar"><b>Agent 视角</b><span class="sub">我开工时读到什么、用没用上</span>
<select id="ag-p"></select><select id="ag-r"><option value="main">主会话</option><option value="worker">子代理</option></select><span id="ag-s"></span><span class="sub" id="ag-sum"></span></div>
<div class="ag-cols"><div class="ag-l"><div class="ag-box"><h3>开工时我读到的原文</h3><div class="sub" id="ag-stat"></div>
<div class="sub" style="margin-top:8px"><b>首轮常驻偏好</b>（每个会话首轮给一次）</div><pre class="ag-pre" id="ag-prefs" style="max-height:18vh"></pre>
<div class="sub" style="margin-top:8px"><b>开工 brief</b>（在项目目录里跑 ab brief，不带项目名）</div><pre class="ag-pre" id="ag-brief"></pre></div></div>
<div class="ag-r"><div class="ag-box" id="ag-detail" style="display:none"></div><div class="ag-box"><h3>这些条目我用得怎么样</h3><div class="sub" id="ag-use-h"></div><div id="ag-use"></div></div></div></div>
<div class="ag-box ag-wide"><h3>对话中还可能冒出来的</h3><div id="ag-recall"></div></div>
<div class="ag-box ag-wide"><h3>最近的会话</h3><div id="ag-sess"></div></div>
<div class="ag-box ag-wide"><h3>需要时能查到的</h3><div id="ag-search"></div></div></main>
<main id="km"><div id="kcol"><div id="ktop"><div><span class="sub">模型能看到的知识</span> <b id="kv"></b> <span class="sub" id="kv2"></span></div><span class="pill" data-t="red" title="红线：必须常驻的安全红线"><span style="color:#C0392B">●</span> 红线 <span id="kc-red"></span></span><span class="pill" data-t="auto" title="自动给模型：有资格被每轮召回挑中（按和当前问题的相关度取前几条）；开工 brief 只可能带上没设场景的规则和坑，不是每次都推"><span style="color:#185FA5">●</span> 自动给 <span id="kc-auto"></span></span><span class="pill" data-t="auto_ondemand" title="自动给但设了按需：只走每轮召回和搜索"><span style="color:#185FA5">○</span> 按需 <span id="kc-auto_ondemand"></span></span><span class="pill" data-t="search_only" title="只能搜到：事实、有争议、与代码不符等不自动给的记忆"><span style="color:#8A8A85">◌</span> 只能搜到 <span id="kc-search_only"></span></span><span class="pill" id="klinked">只看有关联的</span><select id="kproj"><option value="">全部项目</option></select><input id="kq" placeholder="搜知识（标题和要点原文）"></div><div id="krow"><div id="kwrap"><canvas id="kcv"></canvas><div id="ktip"></div><div id="khint" onclick="this.style.display='none'" title="点击关闭">红 = 红线　实心 = 自动给模型　空心 = 自动给但设了按需　灰色虚线 = 只能搜到<br>◆ 大点 = 主题（多条记忆归纳）　小点 = 单条记忆　点越大 = 被越多会话引用，标题后的数字是被引用的会话数<br>灰线 = 补充（点中后带箭头，从补充的一方指向被补充的）　红线 = 冲突　紫线 = 替代　粗线带数字 = 两个项目之间跨项目关联的条数（悬停或点中一个点，它的跨项目线才逐条画出来）　滚轮放大显示更多标题</div></div><aside id="kside"></aside></div></div></main>
<main id="ov"></main>
<main id="ls"><div class="grid" style="grid-template-columns:minmax(360px,1fr) 1.4fr;align-items:start">
<div class="card" style="padding:0"><div class="filters" style="padding:12px"><input type="search" id="q" placeholder="搜索正文 / id" style="flex:1">
<select id="fp"></select><select id="fk"></select><select id="fs"></select><select id="fu"><option value="">全部</option><option value="never">从未注入</option><option value="cited">被引用过</option><option value="mismatch">标题不符</option></select><select id="fw"></select>
<label class="sub"><input type="checkbox" id="fa"> 含归档/已替代</label></div><div class="sub" id="shown" style="padding:0 12px 8px"></div><div id="list" style="max-height:72vh;overflow:auto"></div></div>
<div id="detail"></div></div></main>
<script id="data" type="application/json">${embedJson(data)}</script>
<script>
const D=JSON.parse(document.getElementById('data').textContent),T=D.telemetry;
const E=D.entries,byId=new Map(E.map(e=>[e.id,e])),A=E.filter(e=>e.state==='active');
const KIND={rule:'规则',decision:'决定',pitfall:'坑',note:'事实'},KC={decision:'#7c5cff',pitfall:'#f472b6',rule:'#2dd4bf',note:'#fbbf24'};
const ST={user:'用户确认',code:'代码核验',corroboration:'跨会话印证',adoption:'实盘采纳',unconfirmed:'未确认',stale:'与代码不符'},SC={user:'#22c55e',code:'#38bdf8',corroboration:'#a78bfa',adoption:'#34d399',unconfirmed:'#475569',stale:'#ef4444'};
const STATE={active:'有效',archived:'已归档',superseded:'已被替代'};
const LINK={merged_into:'已并入',merged_from:'合并自',refines:'补充了',refined_by:'被补充',conflicts:'冲突',supersedes:'替代了',supersedes_pending:'替代（未生效）',superseded_by:'被替代',updated_by:'有更新，以它为准',pending_correction:'待确认纠正'};
const EC={refines:'#64748b',refined_by:'#64748b',merged_into:'#60a5fa',merged_from:'#60a5fa',conflicts:'#ef4444',supersedes:'#e2e8f0',superseded_by:'#e2e8f0',updated_by:'#f59e0b',supersedes_pending:'#f59e0b',pending_correction:'#f59e0b'};
const PATH={recall:'相似度召回',brief:'brief',search:'主动搜索',get:'主动查看',prefs:'首轮偏好',summary:'主题总结'};
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]);
const $=id=>document.getElementById(id),short=id=>id.slice(0,8),n=x=>Number(x||0).toLocaleString();
const gen=new Date(D.generated),age=Math.floor((Date.now()-gen.getTime())/864e5);
$('sub').textContent='本地记忆 · '+D.counts.total+' 条（有效 '+D.counts.active+'）· 向量 '+(D.embed_model||'无');
$('meta').innerHTML='生成于 '+esc(gen.toLocaleString())+' · <b>'+(age<=0?'今天':'距今 '+age+' 天')+'</b>'+(age>=7?'<span class="badge b-old">数据较旧，重跑 ab view</span>':'');
document.querySelectorAll('nav a').forEach(a=>a.onclick=()=>tab(a.dataset.tab));
function tab(t){document.querySelectorAll('nav a').forEach(x=>x.classList.toggle('on',x.dataset.tab===t));document.querySelectorAll('main').forEach(m=>m.classList.toggle('on',m.id===t));if(t==='km')requestAnimationFrame(kresize)}
function cnt(list,key){const m={};list.forEach(e=>{const k=key(e);m[k]=(m[k]||0)+1});return m}
function kpi(t,v,l,d,dc){return '<div class="card kpi"><h3>'+t+'</h3><div class="v">'+v+'</div><div class="l">'+l+'</div>'+(d?'<div class="d"'+(dc?' style="color:'+dc+'"':'')+'>'+d+'</div>':'')+'</div>'}
function overview(){
const st=cnt(A,e=>e.status),kd=cnt(A,e=>e.kind),linked=A.filter(e=>e.links.length).length;
const legacy=A.filter(e=>e.usage.legacy_uses>0).length,inj=A.filter(e=>e.usage.inject_total>0).length,never=A.length-inj,cited=A.filter(e=>e.usage.cited_total>0).length;
const lt=cnt(E.flatMap(e=>e.links),l=>l.type);
const hostRows=T.hosts.map(h=>'<tr><td>'+esc(h.host)+'</td><td>'+esc(h.model)+'</td><td class="num">'+h.sessions+'</td><td class="num">'+h.recall_turns+'</td><td class="num">'+h.marked_turns+'</td><td class="num">'+(h.recall_turns?Math.round(100*h.marked_turns/h.recall_turns)+'%':'<span class="dim">—</span>')+'</td></tr>').join('');
const maxK=Math.max(1,...Object.values(kd));
const newByDay={};A.forEach(e=>{const d=e.created.slice(0,10);newByDay[d]=(newByDay[d]||0)+1});
// 时间轴从有数据的第一天画起，最少 14 天（§12.6.8 V4：库才用几周时，90 天的轴大半是空的）
const allDays=T.recall_daily,firstIdx=allDays.findIndex(d=>d.hit+d.nohit+d.error>0||newByDay[d.day]);
const days=allDays.slice(Math.max(0,Math.min(firstIdx<0?allDays.length-14:firstIdx,allDays.length-14))),mx=Math.max(1,...days.map(d=>d.hit+d.nohit+d.error));
const step=900/days.length,bw=Math.max(2,step-2).toFixed(1);
// 90 天时间轴：召回轮数按 recall_runs 算，新增记忆按条目 created 算
const maxNew=Math.max(1,...days.map(d=>newByDay[d.day]||0));
const timeline='<svg viewBox="0 0 900 140" width="100%" style="display:block">'+days.map((d,i)=>{
const x=(i*step+1).toFixed(1),total=d.hit+d.nohit+d.error,h1=total?Math.max(2,60*d.hit/mx):0,h2=total?Math.max(2,60*d.nohit/mx):0,h3=total?Math.max(2,60*d.error/mx):0;
const nw=newByDay[d.day]||0,h4=nw?Math.max(2,60*nw/maxNew):0;
return '<rect x="'+x+'" y="'+(110-h1)+'" width="'+bw+'" height="'+h1+'" fill="#7c5cff" rx="1"><title>'+d.day+' 命中 '+d.hit+'</title></rect>'+
'<rect x="'+x+'" y="'+(110-h1-h2)+'" width="'+bw+'" height="'+h2+'" fill="#334155" rx="1"><title>'+d.day+' 没命中 '+d.nohit+'</title></rect>'+
'<rect x="'+x+'" y="'+(110-h1-h2-h3)+'" width="'+bw+'" height="'+h3+'" fill="#ef4444" rx="1"><title>'+d.day+' 出错 '+d.error+'</title></rect>'+
'<rect x="'+x+'" y="'+115+'" width="'+bw+'" height="'+h4+'" fill="#2dd4bf" rx="1"><title>'+d.day+' 新增 '+nw+'</title></rect>';
}).join('')+'<line x1="0" y1="112" x2="900" y2="112" stroke="#1e2742" stroke-width="1"/></svg>';
// 类型×项目矩阵
const matrixProjects=[...new Set(A.map(e=>e.project))].sort();
const matrix=matrixProjects.map(p=>{
const mine=A.filter(e=>e.project===p);
const cells=Object.keys(KIND).map(k=>{
const items=mine.filter(e=>e.kind===k),delivered=items.filter(e=>e.usage.inject_total>0).length,total=items.length;
const rate=total?Math.round(100*delivered/total):0;
const bg=total?('rgba(124,92,255,'+(0.08+0.5*rate/100)+')'):'transparent';
return '<td style="background:'+bg+';text-align:center;padding:8px 4px;cursor:'+(total?'pointer':'default')+'" '+(total?'data-go-project="'+esc(p)+'" data-go-kind="'+k+'"':'')+'>'+(total?('<div style="font-weight:600">'+delivered+'<span class="dim"> / '+total+'</span></div><div class="dim" style="font-size:11px">'+rate+'%</div>'):'<span class="dim">—</span>')+'</td>';
}).join('');
return '<tr><td style="padding:8px 6px;font-size:12px">'+esc(p)+'</td>'+cells+'</tr>';
}).join('');
const matrixTable='<table style="width:100%;border-collapse:collapse;font-size:12px"><tr><th style="text-align:left;padding:8px 6px">项目</th>'+Object.keys(KIND).map(k=>'<th style="text-align:center;padding:8px 4px"><span class="pill k-'+k+'">'+KIND[k]+'</span></th>').join('')+'</tr>'+matrix+'</table>';
// 首页第一屏：一句话 + 时间轴 + 矩阵 + 关系图入口
// 确认来源放在第一屏（§12.6.8 V2）：一眼看出多少是人确认过的、多少是模型转正的
const trustBar='<div style="max-width:760px;margin:16px auto 0"><div class="sub" style="margin-bottom:5px">确认来源（有效条目）</div><div class="bar" style="height:14px">'+Object.keys(ST).map(k=>'<div title="'+ST[k]+' '+(st[k]||0)+'" style="width:'+(100*(st[k]||0)/Math.max(1,A.length))+'%;background:'+SC[k]+'"></div>').join('')+'</div><div class="lg" style="justify-content:center">'+Object.keys(ST).map(k=>'<span><i style="background:'+SC[k]+'"></i>'+ST[k]+' '+n(st[k]||0)+'</span>').join('')+'</div></div>';
// 运行状况（§12.6.8 V1、V5）：代码和库版本、最近备份、没做成的抽取窗口和原因
const O=D.ops,warn=t=>'<span style="color:#fda4af">'+t+'</span>';
const hrs=t=>{const h=Math.max(0,Math.floor((gen.getTime()-new Date(t).getTime())/36e5));return h<1?'不到 1 小时前':h<48?h+' 小时前':Math.floor(h/24)+' 天前'};
const opsRows=[
['代码',O.code?esc(O.code.commit)+(O.code.branch?'（'+esc(O.code.branch)+'）':'')+' · '+(O.code.dirty?warn('有 '+O.code.dirty+' 个文件没提交'):'没有未提交改动'):'版本未知'],
['库','版本 '+O.schema.version+'（代码支持 '+O.schema.supported+'）'+(O.schema.readOnly?' · '+warn('库比代码新，只读'):'')+' · 事件 '+n(O.events)+' 条 · '+(O.unknown?warn('不认识的事件 '+O.unknown+' 条'):'不认识的事件 0 条')],
['最近备份',O.backup?esc(O.backup.at.slice(0,16).replace('T',' '))+' UTC（'+hrs(O.backup.at)+'）· 共 '+O.backup.count+' 份 · '+esc(O.backup.file):warn('还没有备份，运行 ab backup')],
['抽取窗口',(O.windows.failed?warn('失败 '+O.windows.failed):'失败 0')+' · 延后 '+O.windows.deferred],
].map(r=>'<tr><td style="white-space:nowrap;color:#8a93b2">'+r[0]+'</td><td>'+r[1]+'</td></tr>').join('');
const probRows=O.windows.recent.map(p=>'<tr><td style="white-space:nowrap">'+esc(p.at.slice(5,16).replace('T',' '))+'</td><td style="white-space:nowrap">'+esc(p.host)+':'+esc(p.session_id.slice(0,8))+'</td><td style="white-space:nowrap">'+(p.state==='failed'?warn('失败'):'延后 第 '+p.attempts+' 次')+'</td><td style="white-space:nowrap">'+esc(p.code||'?')+(p.chars?' · '+n(p.chars)+' 字':'')+'</td><td>'+esc(p.detail||'原因没有记录（旧版本留下的）')+'</td></tr>').join('');
const opsCard='<div class="card" id="ops"><h3>运行状况</h3><table>'+opsRows+'</table><h3 style="margin-top:14px">最近没做成的抽取窗口（最多 10 个）</h3>'+(probRows?'<table><tr><th>时间</th><th>会话</th><th>状态</th><th>错误</th><th>原因</th></tr>'+probRows+'</table>':'<div class="sub">没有失败或延后的窗口</div>')+'</div>';
const hero='<div class="card" style="text-align:center;padding:28px 16px"><div style="font-size:20px;font-weight:700;margin-bottom:8px">'+n(A.length)+' 条有效记忆 · '+matrixProjects.length+' 个项目 · 过去 90 天召回 '+n(T.recall_runs.total)+' 轮</div><div class="sub">命中 '+n(T.recall_runs.hit)+' · 没命中 '+n(T.recall_runs.nohit)+' · 出错 '+n(T.recall_runs.error)+(T.recall_runs.model_failed?' · 模型没回答 '+n(T.recall_runs.model_failed):'')+'</div>'+trustBar+'</div>';
const timelineCard='<div class="card"><h3>'+days.length+' 天时间轴（召回轮数 + 新增记忆，从有数据的第一天画起）</h3>'+timeline+'<div class="lg"><span><i style="background:#7c5cff"></i>命中</span><span><i style="background:#334155"></i>没命中</span><span><i style="background:#ef4444"></i>出错</span><span><i style="background:#2dd4bf"></i>新增记忆（下方）</span></div></div>';
const matrixCard='<div class="card"><h3>类型 × 项目矩阵（被交付数 / 总数，颜色深浅 = 交付率）</h3>'+matrixTable+'<div class="sub" style="margin-top:6px">「被交付」= 该条目出现在 inject_log 的次数（含 brief/search/get/recall/summary），不等于「被召回」。点击单元格看该组合下的记忆。</div></div>';
const top=A.filter(e=>e.usage.inject_total>0).sort((a,b)=>b.usage.inject_sessions-a.usage.inject_sessions).slice(0,8);
const conflicts=A.filter(e=>e.links.some(l=>l.type==='conflicts'||l.type==='pending_correction')).length;
const pendingSup=E.filter(e=>e.links.some(l=>l.type==='supersedes_pending')).length;
const supStillInj=E.filter(e=>e.state==='superseded'&&e.usage.inject_total>0).length;
const mism=A.reduce((s,e)=>s+e.usage.mismatched,0);
$('ov').innerHTML=hero+
'<div class="grid" style="grid-template-columns:1fr">'+timelineCard+'</div>'+
'<div class="grid" style="grid-template-columns:1.2fr 1fr">'+matrixCard+opsCard+'</div>'+
'<div class="grid" style="grid-template-columns:repeat(5,1fr)">'+
kpi('有效记忆',n(A.length),'共 '+n(D.counts.total)+' 条 · 用户确认 '+(st.user||0),'未确认 '+(st.unconfirmed||0)+' · 代码核验 '+(st.code||0))+
kpi('有关联的记忆',n(linked),'补充 '+((lt.refines||0))+' · 合并 '+(lt.merged_into||0)+' · 冲突 '+(lt.conflicts||0),'替代未生效 '+pendingSup,pendingSup?'#fbbf24':'')+
kpi('被注入过',n(inj)+'<span class="dim" style="font-size:15px"> / '+n(A.length)+'</span>',(T.since?'明细统计自 '+esc(T.since.slice(0,10)):'还没有注入明细')+' · 老累计有记录 '+legacy+' 条',never+' 条从未被注入',never?'#fbbf24':'')+
kpi('被引用（模型自报）',n(cited),'标了 ab-used 的有效条目','标题不符 '+mism+' 次',mism?'#fbbf24':'')+
kpi('抽取失败',n(T.capture.failed_sessions),'会话 · 延后窗口 '+T.capture.deferred_windows,'待复审 '+T.review_due,T.capture.failed_sessions?'#fda4af':'')+'</div>'+
'<div class="grid" style="grid-template-columns:1.2fr 1fr"><div class="card"><h3>构成（有效条目）</h3>'+
Object.keys(KIND).map(k=>'<div class="row"><span>'+KIND[k]+'</span><div class="bar"><div style="width:'+(100*(kd[k]||0)/maxK)+'%;background:'+KC[k]+'"></div></div><span class="num">'+(kd[k]||0)+'</span></div>').join('')+
'</div>'+
'<div class="card"><h3>召回统计 · 共 '+n(T.recall_runs.total)+' 次，命中 '+n(T.recall_runs.hit)+'，出错 '+n(T.recall_runs.error)+(T.recall_runs.model_failed?'，模型没回答（不计）'+n(T.recall_runs.model_failed):'')+(T.recall_runs.p50_ms!==null?' · 耗时 p50 '+T.recall_runs.p50_ms+'ms / p95 '+T.recall_runs.p95_ms+'ms':'')+'</h3>'+
'<div class="sub" style="margin-top:6px">宿主侧超时不经过 ab，不在这里</div></div></div>'+
'<div class="grid" style="grid-template-columns:1.2fr 1fr"><div class="card"><h3>标注率（按宿主 / 模型）</h3><table><tr><th>宿主</th><th>模型</th><th class="num">会话</th><th class="num">开关打开时有召回的回合</th><th class="num">标了 ab-used 的回合</th><th class="num">标注率</th></tr>'+(hostRows||'<tr><td colspan="6" class="dim">还没有记录</td></tr>')+'</table>'+
'<div class="sub" style="margin-top:6px">"用上"= 模型在回复末尾自报的 ab-used，未经人工核对；标错请纠正。</div></div>'+
'<div class="card"><h3>记忆可见性（§11.9）</h3>'+
'<div style="margin:4px 0 10px 0;font-size:12px;color:#8a93b2">上次扫描：'+esc(T.memory.last_scanned ? T.memory.last_scanned.slice(0, 19).replace('T', ' ') : '未扫描')+'</div>'+
'<table><tr><th>指标</th><th class="num">数值</th></tr>'+
'<tr><td>报告率</td><td class="num">'+(T.memory.total ? Math.round(100 * T.memory.reported / T.memory.total) + '%' : '—')+' ('+T.memory.reported+'/'+T.memory.total+')</td></tr>'+
'<tr><td>采用率</td><td class="num">'+(T.memory.total ? Math.round(100 * T.memory.adopted / T.memory.total) + '%' : '—')+' ('+T.memory.adopted+'/'+T.memory.total+')</td></tr>'+
'<tr><td>主动查询率</td><td class="num">'+(T.memory.total ? Math.round(100 * T.memory.queried / T.memory.total) + '%' : '—')+' ('+T.memory.queried+'/'+T.memory.total+')</td></tr>'+
'<tr><td>无法核对数</td><td class="num">'+T.memory.unverifiable+'</td></tr>'+
'</table></div></div>'+
'<div class="card"><h3>调优清单（只是建议，不会自动改任何条目）</h3><table>'+
[['从未被注入的有效条目',never,'fu=never'],['冲突 / 待确认纠正未解决',conflicts,''],['替代未生效（纠正未确认或已归档）',pendingSup,''],['已被替代却仍被注入',supStillInj,''],['标题不符的引用',mism,'fu=mismatch'],['抽取失败会话 / 延后窗口',T.capture.failed_sessions+' / '+T.capture.deferred_windows,''],['到期待复审',T.review_due,'']].map(r=>'<tr><td>'+(r[2]?'<a data-filter="'+r[2]+'">'+r[0]+'</a>':r[0])+'</td><td class="num">'+r[1]+'</td></tr>').join('')+'</table></div></div>'+
'<div class="card"><h3>注入最多的记忆（按会话数）</h3><table><tr><th>记忆</th><th class="num">注入会话</th><th class="num">注入次数</th><th class="num">被引用会话</th></tr>'+
(top.map(e=>'<tr><td><a data-go="'+e.id+'"><span class="pill k-'+e.kind+'">'+KIND[e.kind]+'</span>'+esc(e.text.split('\\n')[0].slice(0,70))+'</a>'+(e.status==='unconfirmed'?' <span class="pill" style="background:#3b2a0a;color:#fbbf24">未确认</span>':'')+'</td><td class="num">'+e.usage.inject_sessions+'</td><td class="num">'+e.usage.inject_total+'</td><td class="num">'+e.usage.cited_sessions+'</td></tr>').join('')||'<tr><td colspan="4" class="dim">还没有注入记录</td></tr>')+'</table></div>';
}
const projects=[...new Set(E.map(e=>e.project))].sort();
const opt=(el,lab,vals,names)=>{el.innerHTML='<option value="">'+lab+'</option>'+vals.map(v=>'<option value="'+esc(v)+'">'+esc(names?names[v]:v)+'</option>').join('')};
opt($('fp'),'全部项目',projects);opt($('fk'),'全部类型',Object.keys(KIND),KIND);opt($('fs'),'全部状态',Object.keys(ST),ST);
const NOACTOR='未记录（旧事件）',actorOf=e=>e.actor||NOACTOR;opt($('fw'),'全部操作者',[...new Set(E.map(actorOf))].sort());
let sel=null;
function visible(){const q=$('q').value.trim().toLowerCase(),u=$('fu').value;return E.filter(e=>($('fa').checked||e.state==='active')&&(!$('fp').value||e.project===$('fp').value)&&(!$('fk').value||e.kind===$('fk').value)&&(!$('fs').value||e.status===$('fs').value)&&(!$('fw').value||actorOf(e)===$('fw').value)&&(!u||(u==='never'?e.usage.inject_total===0:u==='cited'?e.usage.cited_total>0:e.usage.mismatched>0))&&(!q||(e.id+' '+e.text+' '+(e.why||'')).toLowerCase().includes(q)))}
function list(){const v=visible();$('shown').textContent='显示 '+v.length+' 条';$('list').innerHTML=v.slice(0,600).map(e=>'<div class="item'+(e.id===sel?' sel':'')+'" data-go="'+e.id+'"><div class="t"><span class="pill k-'+e.kind+'">'+KIND[e.kind]+'</span>'+esc(e.text.split('\\n')[0])+'</div><div class="sub">['+short(e.id)+'] '+esc(e.project)+' · <span class="s-'+e.status+'">'+ST[e.status]+'</span>'+(e.state!=='active'?' · '+STATE[e.state]:'')+(e.actor?' · '+esc(e.actor):'')+' · 注入 '+e.usage.inject_sessions+' 会话 · 引用 '+e.usage.cited_sessions+'</div></div>').join('')+(v.length>600?'<div class="sub" style="padding:10px">只列前 600 条，请用筛选缩小</div>':'')}
function themeLinks(e){const ts=e.themes.map(id=>nById.get(id)).filter(Boolean);if(ts.length)return ts.map(t=>'<a data-theme="'+esc(t.id)+'">◆ '+esc(t.title.split('\\n')[0].slice(0,50))+'</a>').join(' · ');return nById.has(e.id)?'没归进主题，在知识地图上是单条记忆 <a data-theme="'+esc(e.id)+'">在地图上看</a>':'无（不在知识地图上：模型搜不到这条）'}
function quoteRows(e){const one=(v,from)=>{const loc=esc(v.role)+(v.anchor?' @ '+esc(v.anchor):'')+(from?'（来源 '+esc(from)+'）':'');return v.quote!==undefined?'<details class="q"><summary>'+loc+' · 来源原话'+(v.said_at?' · '+esc(v.said_at.slice(0,16).replace('T',' ')):'')+'</summary><div class="qt">'+esc(v.quote)+'</div></details>':'<div class="sub">'+loc+'（旧记录只存了哈希，没有原话）</div>'};return e.evidence.map(v=>one(v)).join('')+e.extra_evidence.map(v=>one(v,v.from)).join('')}
function ref(id){const e=byId.get(id);return '<a data-go="'+id+'">['+short(id)+']</a> '+(e?esc(e.text.split('\\n')[0].slice(0,60))+(e.state!=='active'?' <span class="dim">('+STATE[e.state]+')</span>':''):'')}
function detail(id){const e=byId.get(id);if(!e)return;sel=id;const u=e.usage;
const days=[];for(let i=29;i>=0;i--)days.push(new Date(gen.getTime()-i*864e5).toISOString().slice(0,10));const dm=new Map(u.daily.map(d=>[d.day,d]));const mx=Math.max(1,...u.daily.map(d=>d.recall+d.brief));
const tl='<svg viewBox="0 0 600 100" width="100%">'+days.map((day,i)=>{const d=dm.get(day);if(!d)return '';let y=92,s='';[['recall','#7c5cff'],['brief','#fbbf24']].forEach(([k,c])=>{const h=80*d[k]/mx;if(h>0){s+='<rect x="'+(i*20+2)+'" y="'+(y-h).toFixed(1)+'" width="16" height="'+h.toFixed(1)+'" fill="'+c+'" rx="2"><title>'+day+' '+PATH[k]+' '+d[k]+'</title></rect>';y-=h}});if(d.cited)s+='<circle cx="'+(i*20+10)+'" cy="'+(y-6)+'" r="3.5" fill="#f8fafc"><title>'+day+' 被引用 '+d.cited+'</title></circle>';return s}).join('')+'</svg>';
$('detail').innerHTML='<div class="card"><div><span class="pill k-'+e.kind+'">'+KIND[e.kind]+'</span><span class="sub">['+short(e.id)+'] '+esc(e.project)+' · </span><span class="s-'+e.status+'">● '+ST[e.status]+'</span><span class="sub"> · '+STATE[e.state]+' · '+(e.origin==='extract'?'自动沉淀':e.origin==='auto'?'收口提炼':e.origin==='import'?'导入':'手动')+' · '+esc(e.host||'命令行')+' · 记录于 '+e.created.slice(0,10)+'</span></div>'+
'<div class="sub" style="margin-top:8px"><b>确认：</b>'+esc(e.confirmed_line)+'</div><div class="sub"><b>写入：</b>'+esc(e.written)+'</div>'+
'<div style="font-size:17px;margin:10px 0;white-space:pre-wrap">'+esc(e.text)+'</div>'+(e.why?'<div class="sub"><b>为什么：</b>'+esc(e.why)+'</div>':'')+(e.trigger?'<div class="sub"><b>触发：</b>'+esc(e.trigger)+'</div>':'')+'<div class="sub"><b>背景：</b>'+esc(e.summary)+'</div>'+'<div class="sub" id="dth"><b>所属主题：</b>'+themeLinks(e)+'</div>'+
'<div class="grid" style="grid-template-columns:repeat(4,1fr);margin-top:14px">'+kpi('注入会话',u.inject_sessions,'共 '+u.inject_total+' 次')+kpi('被引用会话',u.cited_sessions,'共 '+u.cited_total+' 次',u.mismatched?'标题不符 '+u.mismatched:'',u.mismatched?'#fbbf24':'')+kpi('按路径',Object.entries(u.by_path).map(([k,v])=>(PATH[k]||k)+' '+v).join(' · ')||'—','')+kpi('老累计（prop_usage）',u.legacy_uses,'含常驻偏好与 brief')+'</div>'+
'<h3 style="margin-top:14px">注入时间线（近 30 天）</h3>'+tl+'<div class="lg"><span><i style="background:#7c5cff"></i>相似度召回</span><span><i style="background:#fbbf24"></i>brief</span><span><i style="background:#f8fafc;border-radius:50%"></i>被引用</span>'+(u.last_injected?'<span>最近注入 '+esc(u.last_injected.slice(0,16).replace('T',' '))+'</span>':'')+'</div></div>'+
'<div class="grid" style="grid-template-columns:1fr 1fr;margin-top:16px"><div class="card"><h3>关联</h3>'+(e.links.length?e.links.map(l=>'<div style="margin:5px 0"><span class="pill" style="background:#1d2650;color:'+EC[l.type]+'">'+LINK[l.type]+'</span>'+ref(l.id)+'</div>').join(''):'<span class="dim">无</span>')+'</div>'+
'<div class="card"><h3>向量近邻</h3>'+(e.neighbors.length?e.neighbors.map(x=>'<div style="margin:5px 0"><span class="num" style="color:#5eead4">'+x.similarity.toFixed(2)+'</span> '+ref(x.id)+'</div>').join(''):'<span class="dim">无</span>')+'</div></div>'+
(e.sessions.length||e.evidence.length||e.code?'<div class="card" style="margin-top:16px"><h3>来源与证据</h3>'+e.sessions.map(s=>'<div class="sub">会话 '+esc(s)+'</div>').join('')+quoteRows(e)+(e.code?'<div class="sub">'+(e.code.stale?'与代码不符':'代码证据')+'：'+e.code.refs.map(esc).join('<br>')+'</div>':'')+'</div>':'');list()}
document.addEventListener('click',ev=>{const f=ev.target.closest('[data-filter]');if(f){const [k,v]=f.dataset.filter.split('=');$(k).value=v;tab('ls');list();return}const th=ev.target.closest('[data-theme]');if(th){tab('km');goNode(th.dataset.theme);return}const tl=ev.target.closest('[data-tab-link]');if(tl){tab(tl.dataset.tabLink);return}const mp=ev.target.closest('[data-go-project]');if(mp){$('fp').value=mp.dataset.goProject;$('fk').value=mp.dataset.goKind;tab('ls');list();return}const t=ev.target.closest('[data-go]');if(t){const id=t.dataset.go;const e=byId.get(id);if(e&&e.state!=='active')$('fa').checked=true;tab('ls');detail(id)}});
['q','fp','fk','fs','fu','fw','fa'].forEach(k=>$(k).addEventListener('input',list));
// ===== 知识地图 =====
const M=D.map,N=M.nodes,ME=M.edges,nById=new Map(N.map(x=>[x.id,x]));
const TL={red:'红线',auto:'自动给',auto_ondemand:'按需',search_only:'只能搜到'};
const TDESC={red:'红线：安全红线，必须常驻',auto:'自动给模型：有资格被每轮召回挑中（按和当前问题的相关度取前几条）；开工 brief 只可能带上没设场景的规则和坑，不是每次都推',auto_ondemand:'自动给但设了按需：只走每轮召回和搜索，不进开工 brief',search_only:'只能搜到：不会自动给模型，只有 ab search 搜得到'};
const eout=new Map(),ein=new Map(),edeg=new Map();
const push=(m,k,v)=>(m.get(k)||m.set(k,[]).get(k)).push(v);
ME.forEach(e=>{push(eout,e.from,e);push(ein,e.to,e);edeg.set(e.from,(edeg.get(e.from)||0)+1);edeg.set(e.to,(edeg.get(e.to)||0)+1)});
const deg=id=>edeg.get(id)||0;
const refOut=id=>(eout.get(id)||[]).filter(e=>e.type==='refines'),refIn=id=>(ein.get(id)||[]).filter(e=>e.type==='refines');
const tcount={red:0,auto:0,auto_ondemand:0,search_only:0};N.forEach(x=>tcount[x.tier]++);
Object.keys(tcount).forEach(t=>$('kc-'+t).textContent=tcount[t]);
$('kv').textContent=N.length+' 项';
$('kv2').textContent='· 其中主题 '+N.filter(x=>x.kind==='theme').length+' · 自动给过模型 '+N.filter(x=>x.usage.auto>0).length+' 项 · 被引用过 '+N.filter(x=>x.usage.cited>0).length+' 项';
// 节点牵涉的项目：单条记忆 = 自己所在项目；主题 = 主题所在项目 + 每条成员各自所在项目（跨项目主题里的本项目记忆也算该项目的）
N.forEach(x=>{x.ps=new Set([x.project]);if(x.kind==='theme')x.members.forEach(id=>{const m=byId.get(id);if(m)x.ps.add(m.project)})});
const kprojs=[...new Set(N.map(x=>x.project))].map(p=>[p,N.filter(x=>x.project===p).length]).sort((a,b)=>b[1]-a[1]);
kprojs.forEach(([p])=>$('kproj').insertAdjacentHTML('beforeend','<option value="'+esc(p)+'">'+esc(p)+'（'+N.filter(x=>x.ps.has(p)).length+'）</option>'));
const rad=x=>(x.kind==='theme'?4:2.6)+Math.min(14,Math.sqrt(x.usage.cited)*0.85)+(x.kind==='theme'?Math.min(4,Math.sqrt(x.members.length)*.6):0);
N.forEach(x=>{x.r=rad(x);x.x=0;x.y=0});
const cv=$('kcv'),cx=cv.getContext('2d'),ktip=$('ktip');
let G=[],laid=false,sc=.3,ox=10,oy=10,ksel=null,hov=null,koff=new Set(),kpf='',kqs='',onlyLinked=false,RK='cited',TB=[];
function forceLayout(ns){const ids=new Set(ns.map(x=>x.id)),es=ME.filter(e=>ids.has(e.from)&&ids.has(e.to)).map(e=>[nById.get(e.from),nById.get(e.to)]);
 ns.forEach((x,i)=>{const a=i*2.39996,d=Math.sqrt(i+.5)*14;x.lx=Math.cos(a)*d;x.ly=Math.sin(a)*d;x.vx=0;x.vy=0});
 const L=ns.length;for(let it=0;it<260;it++){const k=1-it/260;
  for(let i=0;i<L;i++){const a=ns[i];for(let j=i+1;j<L;j++){const b=ns[j];let dx=a.lx-b.lx,dy=a.ly-b.ly,d2=dx*dx+dy*dy+.01;const m=(a.r+b.r+6);if(d2>m*m*9)continue;const f=m*m/d2*.6;dx*=f;dy*=f;a.vx+=dx;a.vy+=dy;b.vx-=dx;b.vy-=dy}}
  es.forEach(([a,b])=>{const dx=b.lx-a.lx,dy=b.ly-a.ly,d=Math.sqrt(dx*dx+dy*dy)+.01,f=(d-(a.r+b.r+18))*.06;a.vx+=dx/d*f;a.vy+=dy/d*f;b.vx-=dx/d*f;b.vy-=dy/d*f});
  ns.forEach(x=>{x.vx-=x.lx*.012;x.vy-=x.ly*.012;x.lx+=Math.max(-8,Math.min(8,x.vx))*k;x.ly+=Math.max(-8,Math.min(8,x.vy))*k;x.vx*=.5;x.vy*=.5})}
 let R=0;ns.forEach(x=>R=Math.max(R,Math.hypot(x.lx,x.ly)+x.r));return R+24}
function layoutAll(){const order=kprojs.map(p=>p[0]);const gi=order.indexOf('全局');if(gi>0){order.splice(gi,1);order.splice(1,0,'全局')}
 G=order.map(p=>{const ns=N.filter(x=>x.project===p);return {p,ns,n:ns.length,R:Math.max(150,forceLayout(ns))}});
 G.forEach(g=>{[...g.ns].sort((a,b)=>b.usage.cited-a.usage.cited).slice(0,4).forEach(x=>x.star=true)});laid=true}
const TF='500 13px sans-serif';
function titleOf(g){return g.p+'  '+g.n+' 项'}
// 按窗口宽度把项目圈排成若干行；标题宽度按屏幕像素算进每个圈占的宽度，所以窄窗口下换行而不是叠在一起
function pack(s,cw){cx.font=TF;let x=0,y=0,rowH=0,X=0;const gp=18/s,Wm=cw/s-gp,th=30/s;
 G.forEach(g=>{const tw=cx.measureText(titleOf(g)).width/s+20/s,w=Math.max(2*g.R,tw)+gp;if(x>0&&x+w>Wm){x=0;y+=rowH+gp;rowH=0}g.cx=x+w/2;g.cy=y+th+g.R;g.w=w;x+=w;X=Math.max(X,x);rowH=Math.max(rowH,2*g.R+th)});
 return [X,y+rowH]}
function place(){const r=cv.getBoundingClientRect(),cw=Math.max(300,r.width),ch=Math.max(300,r.height);let lo=.005,hi=3;
 for(let i=0;i<40;i++){const m=(lo+hi)/2,[X,Y]=pack(m,cw);if(X*m<=cw-30&&Y*m<=ch-30)lo=m;else hi=m}
 pack(lo,cw);G.forEach(g=>g.ns.forEach(x=>{x.x=x.lx+g.cx;x.y=x.ly+g.cy}));return lo}
function fitAll(){const r=cv.getBoundingClientRect();sc=place();let X=0,Y=0;G.forEach(g=>{X=Math.max(X,g.cx+g.w/2);Y=Math.max(Y,g.cy+g.R)});ox=(r.width-X*sc)/2;oy=12}
function kresize(){const r=cv.getBoundingClientRect();if(r.width<10)return;const dp=devicePixelRatio||1;cv.width=r.width*dp;cv.height=r.height*dp;cx.setTransform(dp,0,0,dp,0,0);if(!laid)layoutAll();if(kpf){place();focusProject(kpf)}else fitAll();draw()}
const shown=x=>!koff.has(x.tier)&&(!kpf||x.ps.has(kpf))&&(!onlyLinked||deg(x.id)>0);
const hit=x=>{if(!kqs)return false;if(x.title.toLowerCase().includes(kqs)||x.points.some(p=>p.text.toLowerCase().includes(kqs)))return true;const e=x.kind==='theme'?null:byId.get(x.id);return !!e&&e.text.toLowerCase().includes(kqs)};
const COL=x=>x.tier==='red'?'#C0392B':x.tier==='search_only'?'#8A8A85':x.kind==='theme'?'#185FA5':'#6B8FB5';
const ECOL={refines:'110,110,110',conflicts:'192,57,43',supersedes:'125,95,190'};
function label(x,full){const t=x.title.split('\\n')[0].replace(/\\s+/g,' ');const L=full?40:16;return (t.length>L?t.slice(0,L)+'…':t)+'  ·'+x.usage.cited}
function edgePath(a,b,e){const dx=b.x-a.x,dy=b.y-a.y,len=Math.hypot(dx,dy)||1,cross=a.project!==b.project,k=cross?.2:e.type==='conflicts'?0:.1;return [(a.x+b.x)/2-dy/len*len*k,(a.y+b.y)/2+dx/len*len*k]}
function draw(){const r=cv.getBoundingClientRect();if(r.width<10||!laid)return;cx.clearRect(0,0,r.width,r.height);cx.save();cx.translate(ox,oy);cx.scale(sc,sc);
 TB=[];const fs0=13/sc;cx.font='500 '+fs0+'px sans-serif';cx.textAlign='center';
 [...G].sort((a,b)=>b.n-a.n).forEach(g=>{if(kpf&&!g.ns.some(shown))return;cx.fillStyle='#fff';cx.strokeStyle='#e4e4df';cx.lineWidth=1/sc;cx.beginPath();cx.arc(g.cx,g.cy,g.R,0,7);cx.fill();cx.stroke();
  const t=titleOf(g),w=cx.measureText(t).width,y=g.cy-g.R-8/sc,bx=[g.cx-w/2,y-fs0,g.cx+w/2,y+4/sc];
  if(TB.some(b=>!(bx[2]<b.box[0]||bx[0]>b.box[2]||bx[3]<b.box[1]||bx[1]>b.box[3])))return;TB.push({p:g.p,box:bx});cx.fillStyle='#333';cx.fillText(t,g.cx,y)});
 const f=ksel||hov,nb=new Set();if(f){(eout.get(f.id)||[]).forEach(e=>nb.add(e.to));(ein.get(f.id)||[]).forEach(e=>nb.add(e.from))}
 const pairs=new Map();
 ME.forEach(e=>{const a=nById.get(e.from),b=nById.get(e.to);if(!shown(a)||!shown(b))return;const on=f&&(e.from===f.id||e.to===f.id),cross=a.project!==b.project,[qx,qy]=edgePath(a,b,e);
  if(cross&&!on&&!kpf){const k=a.project<b.project?a.project+'\\n'+b.project:b.project+'\\n'+a.project;pairs.set(k,(pairs.get(k)||0)+1);return}
  cx.strokeStyle=on?'rgba(230,126,34,.95)':'rgba('+ECOL[e.type]+','+(cross?.25:.4)+')';cx.lineWidth=(on?2.4:1.1)/sc;cx.beginPath();cx.moveTo(a.x,a.y);if(e.type==='conflicts'&&!cross)cx.lineTo(b.x,b.y);else cx.quadraticCurveTo(qx,qy,b.x,b.y);cx.stroke();
  if(on&&e.type!=='conflicts'){const mx=(a.x+2*qx+b.x)/4,my=(a.y+2*qy+b.y)/4,tx=b.x-a.x,ty=b.y-a.y,tl=Math.hypot(tx,ty)||1,ux=tx/tl,uy=ty/tl,s=7/sc;cx.fillStyle='rgba(230,126,34,.95)';cx.beginPath();cx.moveTo(mx+ux*s,my+uy*s);cx.lineTo(mx-ux*s-uy*s*.6,my-uy*s+ux*s*.6);cx.lineTo(mx-ux*s+uy*s*.6,my-uy*s-ux*s*.6);cx.closePath();cx.fill()}});
 // 总览里的跨项目关联：每对项目合并成一条带条数的线，线宽随条数；选中或悬停某点时它的线仍逐条高亮画出
 const pl=[];pairs.forEach((n,k)=>{const [pa,pb]=k.split('\\n'),ga=G.find(g=>g.p===pa),gb=G.find(g=>g.p===pb);if(!ga||!gb)return;const dx=gb.cx-ga.cx,dy=gb.cy-ga.cy,len=Math.hypot(dx,dy)||1,ux=dx/len,uy=dy/len,x1=ga.cx+ux*ga.R,y1=ga.cy+uy*ga.R,x2=gb.cx-ux*gb.R,y2=gb.cy-uy*gb.R;
  cx.strokeStyle='rgba(24,95,165,'+(f?.12:.32)+')';cx.lineWidth=(1.5+Math.min(7,Math.sqrt(n)*.5))/sc;cx.beginPath();cx.moveTo(x1,y1);cx.lineTo(x2,y2);cx.stroke();pl.push([n,(x1+x2)/2,(y1+y2)/2])});
 const pfs=12/sc;cx.font='600 '+pfs+'px sans-serif';cx.textAlign='center';cx.lineJoin='round';
 pl.forEach(([n,mx,my])=>{cx.lineWidth=4/sc;cx.strokeStyle='rgba(255,255,255,.95)';cx.strokeText(n,mx,my+4/sc);cx.fillStyle=f?'rgba(24,95,165,.45)':'#185FA5';cx.fillText(n,mx,my+4/sc)});
 const anyQ=!!kqs,lab=[];
 N.forEach(x=>{if(!shown(x))return;const dim=(anyQ&&!hit(x))||(f&&x!==f&&!nb.has(x.id));cx.globalAlpha=dim?.12:1;cx.beginPath();
  if(x.kind==='theme'){cx.moveTo(x.x,x.y-x.r);cx.lineTo(x.x+x.r,x.y);cx.lineTo(x.x,x.y+x.r);cx.lineTo(x.x-x.r,x.y);cx.closePath()}else cx.arc(x.x,x.y,x.r,0,7);
  if(x.tier==='auto_ondemand'||x.tier==='search_only'){cx.fillStyle='#fff';cx.fill();cx.strokeStyle=COL(x);cx.lineWidth=1.6/sc;if(x.tier==='search_only')cx.setLineDash([3/sc,2.5/sc]);cx.stroke();cx.setLineDash([])}else{cx.fillStyle=COL(x);cx.fill()}
  if(x===f||(anyQ&&hit(x))){cx.strokeStyle='#E67E22';cx.lineWidth=3/sc;cx.stroke()}
  const big=x.r*sc;if(!dim&&(x===f||nb.has(x.id)||(anyQ&&hit(x))||big>7||(x.star&&sc>.12)||(sc>1.3&&deg(x.id)>0)))lab.push(x)});
 cx.globalAlpha=1;const fs=12/sc;cx.font=fs+'px sans-serif';cx.textAlign='left';cx.lineJoin='round';
 lab.sort((a,b)=>(b===f)-(a===f)||nb.has(b.id)-nb.has(a.id)||b.usage.cited-a.usage.cited);const boxes=[];
 lab.forEach(x=>{const t=label(x,sc>.9||x===f),w=cx.measureText(t).width,lx=x.x+x.r+3/sc,ly=x.y+4/sc,bx=[lx,ly-fs,lx+w,ly+3/sc];
  if(x!==f&&boxes.some(b=>!(bx[2]<b[0]||bx[0]>b[2]||bx[3]<b[1]||bx[1]>b[3])))return;boxes.push(bx);
  cx.lineWidth=3.5/sc;cx.strokeStyle='rgba(255,255,255,.95)';cx.strokeText(t,lx,ly);cx.fillStyle=x===f?'#B85C00':'#222';cx.fillText(t,lx,ly)});
 cx.restore()}
function at(ev){const r=cv.getBoundingClientRect(),mx=(ev.clientX-r.left-ox)/sc,my=(ev.clientY-r.top-oy)/sc;let best=null,bd=1e18;N.forEach(x=>{if(!shown(x))return;const d=(x.x-mx)**2+(x.y-my)**2;if(d<(x.r+5/sc)**2&&d<bd){bd=d;best=x}});return best}
function groupAt(ev){const r=cv.getBoundingClientRect(),mx=(ev.clientX-r.left-ox)/sc,my=(ev.clientY-r.top-oy)/sc;return G.find(g=>Math.hypot(g.cx-mx,g.cy-my)<g.R)}
function zoomTo(x,y,s){const r=cv.getBoundingClientRect();sc=s;ox=r.width/2-x*sc;oy=r.height/2-y*sc;draw()}
// 筛项目：镜头框住该项目的圈，加上所有显示出来的节点（跨项目主题可能在别的圈里）
function focusProject(p){const g=G.find(g=>g.p===p),r=cv.getBoundingClientRect();if(!g)return;let b=[g.cx-g.R,g.cy-g.R*1.15,g.cx+g.R,g.cy+g.R];N.forEach(x=>{if(!shown(x))return;b=[Math.min(b[0],x.x-x.r),Math.min(b[1],x.y-x.r),Math.max(b[2],x.x+x.r),Math.max(b[3],x.y+x.r)]});
 const s=Math.min(3,(r.width-60)/(b[2]-b[0]),(r.height-60)/(b[3]-b[1]));zoomTo((b[0]+b[2])/2,(b[1]+b[3])/2,s)}
let drag=null,moved=false;
cv.onmousedown=e=>{drag=[e.clientX,e.clientY,ox,oy];moved=false};
window.addEventListener('mouseup',e=>{if(drag&&!moved&&e.target===cv){const x=at(e);if(x)openNode(x);else{const g=groupAt(e);if(g&&sc<.8){const r=cv.getBoundingClientRect();zoomTo(g.cx,g.cy,Math.min(r.width,r.height)/(2.2*g.R))}else{ksel=null;home();draw()}}}drag=null});
cv.onmousemove=e=>{if(drag){const dx=e.clientX-drag[0],dy=e.clientY-drag[1];if(Math.abs(dx)+Math.abs(dy)>3)moved=true;ox=drag[2]+dx;oy=drag[3]+dy;draw();return}
 const x=at(e);if(x!==hov){hov=x;draw()}const r=cv.getBoundingClientRect();if(x){ktip.style.display='block';ktip.style.left=(e.clientX-r.left+14)+'px';ktip.style.top=(e.clientY-r.top+14)+'px';ktip.textContent=(x.kind==='theme'?'◆ 主题：':'记忆：')+x.title+'\\n被引用 '+x.usage.cited+' 会话 · 自动给 '+x.usage.auto+' 会话 · 关联 '+deg(x.id)+' 条'}else ktip.style.display='none'};
cv.onmouseleave=()=>{ktip.style.display='none'};
cv.onwheel=e=>{e.preventDefault();const r=cv.getBoundingClientRect(),mx=e.clientX-r.left,my=e.clientY-r.top,k=e.deltaY<0?1.15:1/1.15;ox=mx-(mx-ox)*k;oy=my-(my-oy)*k;sc*=k;draw()};
const RANK={cited:['最常被引用',(a,b)=>b.usage.cited-a.usage.cited||b.usage.auto-a.usage.auto,x=>x.usage.cited>0],waste:['推了没人用',(a,b)=>b.usage.auto-a.usage.auto,x=>x.usage.auto>0&&x.usage.cited===0],deg:['关联最多',(a,b)=>deg(b.id)-deg(a.id),x=>deg(x.id)>0]};
function nrow(x,extra){return '<div class="lk" data-node="'+esc(x.id)+'">'+(x.kind==='theme'?'◆ ':'· ')+esc(x.title.split('\\n')[0].slice(0,64))+' <span class="sub">'+esc(x.project)+' · 引用 '+x.usage.cited+' · 自动给 '+x.usage.auto+(extra?' · '+extra:'')+'</span></div>'}
function home(){const [,cmp,ok]=RANK[RK],list=N.filter(x=>shown(x)&&ok(x)).sort(cmp);
 let h='<div style="font-weight:500">怎么看这张图</div><div class="sub">每个圈是一个项目，圈里每个点是一项模型能看到的知识（搜得到的有效记忆）。点越大被引用的会话越多，标题后的数字是被引用的会话数。线表示一条补充、冲突或替代了另一条，点一个点看它的来龙去脉。</div><div class="h tabs">'+Object.entries(RANK).map(([k,v])=>'<span data-rk="'+k+'" class="'+(k===RK?'on':'')+'">'+v[0]+'</span>').join('')+'</div>'+
 '<div class="sub" id="krk" style="margin:4px 0">'+(RK==='waste'?'自动给过模型、却没有引用记录的 <b id="krk-n">'+list.length+'</b> 项，显示前 '+Math.min(20,list.length)+'。其中会混进其实用过但没写出来的':'共 <b id="krk-n">'+list.length+'</b> 项，显示前 '+Math.min(20,list.length))+'</div>';
 list.slice(0,20).forEach(x=>h+=nrow(x,RK==='deg'?'关联 '+deg(x.id):''));
 h+='<div class="sub" style="margin-top:14px;padding-top:8px;border-top:1px dashed #ddd">「被引用」= 模型在回复里写出这条记忆（inject_log cited=1），模型用了没写不算，所以数字只会偏少。主题的数字是它全部成员的会话并集。</div>';side(h);document.querySelectorAll('[data-rk]').forEach(el=>el.onclick=()=>{RK=el.dataset.rk;home()})}
function side(h){const s=$('kside');s.innerHTML=h;s.scrollTop=0}
function goNode(id){const x=nById.get(id);if(!x)return;if(!shown(x)){koff.clear();kpf='';onlyLinked=false;$('kproj').value='';$('klinked').classList.remove('on');document.querySelectorAll('.pill[data-t]').forEach(p=>p.classList.remove('off'));kresize()}zoomTo(x.x,x.y,Math.max(sc,1.1));openNode(x)}
function stat(v,l){return '<div><b>'+v+'</b><span>'+l+'</span></div>'}
function citeChip(id,cnt){const e=byId.get(id),c=cnt!==undefined?cnt:(e?e.usage.cited_sessions:0);return '<a class="id" data-go="'+esc(id)+'">'+short(id)+'<span class="cnt">引用'+c+'</span></a>'}
function lkRows(es,dir){return es.map(e=>nrow(nById.get(dir==='out'?e.to:e.from))).join('')||'<div class="sub">无</div>'}
function openNode(x){ksel=x;draw();const u=x.usage,ro=refOut(x.id),ri=refIn(x.id),isT=x.kind==='theme',e1=isT?null:byId.get(x.id);
 let h='<div class="sub"><a data-back="1">← 返回排行</a></div><div class="sub" style="margin-top:6px">'+(isT?'◆ 主题 · 由 '+x.members.length+' 条记忆归纳':'单条记忆（没归进主题）· '+esc(KIND[x.kind]||x.kind))+' · '+esc(x.project)+'</div><div style="font-size:15px;font-weight:500;margin:4px 0 8px">'+esc(x.title.split('\\n')[0])+'</div><span class="tag" style="background:#EEF4FB;color:#185FA5">'+TDESC[x.tier]+(x.reason?'（'+esc(x.reason)+'）':'')+'</span>'+
 '<div class="st">'+stat(u.cited,isT?'被引用（成员会话并集）':'被引用（会话）')+stat(u.auto,'自动推送（会话）')+stat(u.delivered,'交付（会话，含搜索）')+stat(u.last_cited?u.last_cited.slice(0,10):'—','最近一次引用')+stat(ri.length,'被补充')+stat(ro.length,'补充别人')+'</div>';
 if(isT){h+='<div class="h">要点</div>';if(!x.points.length)h+='<div class="sub">这个主题还没有生成要点</div>';x.points.forEach(p=>{h+='<div class="pt">'+esc(p.text)+(p.conditions.length?'<div class="sub">适用：'+p.conditions.map(esc).join('；')+'</div>':'')+'<div>'+p.cites.map(c=>citeChip(c)).join('')+'</div></div>'});
  const mem=x.members.map(id=>byId.get(id)).filter(Boolean),inP=kpf?mem.filter(m=>m.project===kpf).length:0;h+='<div class="h">由这些记忆归纳（'+x.members.length+'）'+(kpf?'，其中 '+inP+' 条属于 '+esc(kpf):'')+'</div>';mem.sort((a,b)=>b.usage.cited_sessions-a.usage.cited_sessions).forEach(m=>{h+='<div class="pt">'+citeChip(m.id)+'<span class="sub" style="margin-left:6px;'+(m.project===kpf?'color:#185FA5;font-weight:500':'')+'">项目：'+esc(m.project)+'</span><div>'+esc(m.text.split('\\n')[0].slice(0,120))+'</div></div>'})}
 else if(e1){h+='<div class="pt" style="white-space:pre-wrap">'+esc(e1.text)+'</div>'+(e1.trigger?'<div class="sub" style="margin-top:6px">适用场景：'+esc(e1.trigger)+'</div>':'')+'<div style="margin-top:6px">'+citeChip(e1.id)+'<span class="sub">点短 id 看这条记忆的详情和来源原话</span></div>'}
 h+='<div class="h">它补充了（'+ro.length+'）</div>'+lkRows(ro,'out')+'<div class="h">补充它的（'+ri.length+'）</div>'+lkRows(ri,'in');
 const cf=[...(eout.get(x.id)||[]),...(ein.get(x.id)||[])].filter(e=>e.type==='conflicts'),so=(eout.get(x.id)||[]).filter(e=>e.type==='supersedes'),si=(ein.get(x.id)||[]).filter(e=>e.type==='supersedes');
 if(cf.length)h+='<div class="h">冲突（'+cf.length+'）</div>'+cf.map(e=>nrow(nById.get(e.from===x.id?e.to:e.from))).join('');
 if(so.length)h+='<div class="h">它替代了（'+so.length+'）</div>'+lkRows(so,'out');
 if(si.length)h+='<div class="h">替代它的（'+si.length+'）</div>'+lkRows(si,'in');
 side(h)}
document.querySelectorAll('.pill[data-t]').forEach(p=>p.onclick=()=>{const t=p.dataset.t;koff.has(t)?koff.delete(t):koff.add(t);p.classList.toggle('off');ksel=null;home();draw()});
$('klinked').onclick=e=>{onlyLinked=!onlyLinked;ksel=null;home();e.currentTarget.classList.toggle('on');draw()};
$('kproj').onchange=e=>{kpf=e.target.value;ksel=null;home();if(kpf){place();focusProject(kpf);draw()}else{fitAll();draw()}};
$('kq').oninput=e=>{kqs=e.target.value.trim().toLowerCase();draw()};
$('kside').addEventListener('click',ev=>{const n=ev.target.closest('[data-node]');if(n)goNode(n.dataset.node);else if(ev.target.closest('[data-back]')){ksel=null;home();draw()}});
window.addEventListener('resize',()=>{if($('km').classList.contains('on'))kresize()});
// ===== Agent 视角 =====
const AG=D.agent,AI=AG.items,PH=['brief','prefs','recall','search','get','summary'];
$('ag-s').innerHTML='<span class="sub">场景</span> '+AG.scenes.map(x=>'<label style="margin-left:6px"><input type="checkbox" class="ag-sc" value="'+x+'"> '+x+'</label>').join('');
const agScenes=()=>[...document.querySelectorAll('.ag-sc')].filter(c=>c.checked).map(c=>c.value).join(',');
$('ag-p').innerHTML=AG.projects.map(p=>'<option value="'+esc(p)+'">'+esc(p)+'</option>').join('');if(AG.projects.includes('pm'))$('ag-p').value='pm';
let agPick=null;
let agShort=null;
function agLink(text,ids){if(!agShort){agShort=new Map();for(const i of byId.keys())agShort.set(short(i),agShort.has(short(i))?null:i)}
 const m=new Map(ids.map(i=>[short(i),i]));return esc(text).replace(/\\[([0-9a-f]{8})\\]/g,(s,h)=>{const id=m.get(h)||agShort.get(h);return id?'<a class="aid" data-aid="'+id+'">['+h+']</a>':s})}
function agTitle(id){const e=byId.get(id);return e?esc(e.text.split('\\n')[0].slice(0,56)):'（库里找不到）'}
function agUse(id){return AI[id]||{auto:0,delivered:0,cited:0,last_cited:null}}
function agTable(rows,head){return '<table><tr>'+head.map(h=>'<th'+(h[1]?' class="num"':'')+'>'+h[0]+'</th>').join('')+'</tr>'+rows+'</table>'}
function agRender(){const p=$('ag-p').value,r=$('ag-r').value,sc=agScenes(),pk=AG.packs[p+'|'+r+'|'+sc]||{text:'',ids:[]},pf=AG.prefs[r];
 const both=new Set(pk.ids.filter(i=>pf.ids.includes(i))),all=[...pf.ids,...pk.ids.filter(i=>!both.has(i))];
 $('ag-prefs').innerHTML=pf.text?agLink(pf.text,pf.ids):'（没有常驻偏好）';
 $('ag-brief').innerHTML=agLink(pk.text,pk.ids);
 $('ag-stat').textContent=(pk.error?'brief 没生成：':'brief '+pk.text.length+' 字 · '+pk.ids.length+' 条')+'；首轮常驻偏好 '+pf.text.length+' 字 · '+pf.ids.length+' 条'+(both.size?'；两处都有 '+both.size+' 条':'');
 $('ag-sum').textContent='共读到 '+all.length+' 条，其中自动给了却没引用 '+all.filter(i=>agUse(i).auto>0&&agUse(i).cited===0).length+' 条';
 const rank=all.map(i=>({id:i,u:agUse(i),src:both.has(i)?'两处都有':pf.ids.includes(i)?'常驻':'brief'})).sort((a,b)=>{const wa=a.u.auto>0&&a.u.cited===0?1:0,wb=b.u.auto>0&&b.u.cited===0?1:0;return wb-wa||b.u.auto-a.u.auto||b.u.cited-a.u.cited||(a.id<b.id?-1:1)});
 $('ag-use-h').textContent='只列实际注入的（brief 真出现的条目 + 首轮偏好），按「自动给很多、从没被引用」排前面；自动给 = brief / 首轮偏好 / 每轮线索给过的会话数，被引用 = 模型在回复里写出这条的会话数';
 $('ag-use').innerHTML=rank.length?agTable(rank.map(x=>{const w=x.u.auto>0&&x.u.cited===0;return '<tr data-aid="'+x.id+'"'+(x.id===agPick?' class="sel"':'')+'><td><a class="aid">['+short(x.id)+']</a></td><td>'+agTitle(x.id)+(w?'<span class="waste">占了注意力没用上</span>':'')+' <span class="sub">'+x.src+'</span></td><td class="num">'+x.u.auto+'</td><td class="num">'+x.u.cited+'</td><td>'+(x.u.last_cited?x.u.last_cited.slice(0,10):'—')+'</td></tr>'}).join(''),[['id'],['标题'],['自动给（会话）',1],['被引用（会话）',1],['最近一次引用']]):'<div class="sub">这个组合下没有读到任何记忆条目</div>';
 const pool=AG.recall.pool[p+'|'+r],rc=AG.recall.recent[p]||[];
 $('ag-recall').innerHTML='<div>每轮钩子线索：用户每次发话，只有提问命中这个项目（含全局）里某条的高区分词时，才给最多 3 个短 id 线索（不带正文，让我先 ab get）。可能被挑中的候选（已确认或有召回资格）共 <b id="ag-pool">'+(pool===undefined?'—':pool)+'</b> 条。</div><div class="sub" style="margin:6px 0">最近 30 天这个项目真实给过线索的条目（前 20）</div>'+(rc.length?agTable(rc.map(x=>'<tr data-aid="'+x.id+'"><td><a class="aid">['+short(x.id)+']</a></td><td>'+agTitle(x.id)+'</td><td class="num">'+x.sessions+'</td><td class="num">'+x.cited+'</td></tr>').join(''),[['id'],['标题'],['给过线索（会话）',1],['其中被引用（会话）',1]]):'<div class="sub">最近 30 天没有线索记录</div>');
 const ss=AG.sessions[p]||[];
 $('ag-sess').innerHTML=ss.length?'<div class="sub" style="margin-bottom:6px">这个项目最近 30 天的会话（最多 20 个）：按渠道收到几条，引用了几条不同的记忆（recall 列 = 每轮线索）</div>'+agTable(ss.map(x=>'<tr><td>'+x.day+'</td><td>'+esc(x.host)+'</td>'+PH.map(k=>'<td class="num">'+(x.by_path[k]||0)+'</td>').join('')+'<td class="num">'+x.cited+'</td></tr>').join(''),[['日期'],['宿主'],...PH.map(k=>[k,1]),['引用',1]]):'<div class="sub">最近 30 天这个项目没有会话记录</div>';
 const sn=AG.search[p];
 $('ag-search').innerHTML=sn===undefined?'<div class="sub">库里还没有这个项目</div>':'这个项目搜得到 <b id="ag-sn">'+sn+'</b> 条（'+(p==='pm'?'pm 目录里搜整库':'含全局的有效记忆')+'），<a data-ag-km="'+esc(p)+'">去知识地图看</a>'}
function agOpen(id){agPick=id;const e=byId.get(id),u=agUse(id),nd=N.find(x=>x.id===id||x.members.includes(id)),box=$('ag-detail');box.style.display='block';
 box.innerHTML=e?'<div class="sub"><a data-ag-close="1">收起</a> · ['+short(id)+'] '+esc(KIND[e.kind])+' · '+esc(e.project)+' · '+STATE[e.state]+'</div><div style="white-space:pre-wrap;margin:6px 0">'+esc(e.text)+'</div><div class="ag-st"><div><b>'+u.auto+'</b><span>自动给（会话）</span></div><div><b>'+u.delivered+'</b><span>交付（会话，含搜索）</span></div><div><b>'+u.cited+'</b><span>被引用（会话）</span></div><div><b>'+(u.last_cited?u.last_cited.slice(0,10):'—')+'</b><span>最近一次引用</span></div></div><a data-go="'+esc(id)+'">在全部记忆里看完整详情和来源原话</a>'+(nd?' · <a data-ag-node="'+esc(nd.id)+'">在知识地图里看</a>':''):'<div class="sub">库里找不到 ['+short(id)+']</div>';
 document.querySelectorAll('#ag tr[data-aid]').forEach(t=>t.classList.toggle('sel',t.dataset.aid===id))}
['ag-p','ag-r','ag-s'].forEach(k=>$(k).addEventListener('change',()=>{agPick=null;$('ag-detail').style.display='none';agRender()}));
$('ag').addEventListener('click',ev=>{const k=ev.target.closest('[data-ag-km]');if(k){const p=k.dataset.agKm;tab('km');requestAnimationFrame(()=>requestAnimationFrame(()=>{const sel=$('kproj'),v=p==='pm'?'':p;if([...sel.options].some(o=>o.value===v)){sel.value=v;sel.dispatchEvent(new Event('change'))}}));return}
 const nd=ev.target.closest('[data-ag-node]');if(nd){tab('km');requestAnimationFrame(()=>requestAnimationFrame(()=>goNode(nd.dataset.agNode)));return}
 if(ev.target.closest('[data-ag-close]')){agPick=null;$('ag-detail').style.display='none';document.querySelectorAll('#ag tr.sel').forEach(t=>t.classList.remove('sel'));return}
 const a=ev.target.closest('[data-aid]');if(a)agOpen(a.dataset.aid)});
agRender();
home();
overview();list();const first=A.slice().sort((a,b)=>b.usage.inject_sessions-a.usage.inject_sessions)[0];if(first)detail(first.id);
const h0=location.hash.slice(1);if(h0.startsWith('m=')){tab('ls');detail(h0.slice(2))}else if(h0.startsWith('tab=')&&$(h0.slice(4))&&$(h0.slice(4)).tagName==='MAIN')tab(h0.slice(4));else tab('ag');window.scrollTo(0,0);
</script></body></html>`;
}
