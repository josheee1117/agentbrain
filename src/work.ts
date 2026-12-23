/**
 * 切片 3 后台 worker（设计 §19.3 关闭形态）：`ab work` 是短命进程，单实例租约。
 * 会话坐标由 `ab capture` 登记；本文件切窗口 → 去噪 → 脱敏 → 抽取 → 校验 → 近邻复查 → 准入 → 一个事务写 L1。
 * 另做三件定期事：按代码核验未确认的坑/事实、跨会话印证、过期提议归档。
 */
import { prune as pruneTelemetry, refreshCitations, stripAbUsed } from "./telemetry.ts";
import { runLifecyclePass, type LifecycleReport } from "./lifecycle.ts";
import type { DatabaseSync } from "node:sqlite";
import { closeSync, existsSync, mkdirSync, writeFileSync, readdirSync, readFileSync, readSync, realpathSync, statSync, type Dirent } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join, resolve, sep } from "node:path";
import { checkAlternatives, checkBodyField, checkRememberBody, pairKey, parseAnchor, relateInput, sameAlternatives, sameBody } from "./l2.ts";
import { VEC_MIN_SIM, inProjectScope, vectorTextOf, type Store, type Embedder, type PendingAppend } from "./store.ts";
import type { Basis, ConfirmBody, EvidenceBody, Host, Proposition, RememberBody, SourcePointer, TopicProvenance, VerifyBody } from "./l2.ts";
import type { FailureGate } from "./backfill-guard.ts";
import { applyVerdicts, buildRelateMessages, confirmCostly, isCostly, modelRelatedAmong, parseRelate, settleQuestion, shownIds, type RelateItem, type RelateOutcome, type RelateVerdict } from "./relate.ts";
import { backgroundKnowledgeTodo, publishKnowledge, titleWork, type DraftSnapshot, type KnowledgeResult, type SummaryChange, type TitleChange } from "./knowledge.ts";
import { memberOf } from "./consolidate.ts";
import { summarizableMembers, SUMMARY_MIN_MEMBERS } from "./summary.ts";
import type { Titler } from "./retitle.ts";
import { ISOLATED_MODEL, ISOLATED_VERDICT, THEME_BATCH, backgroundThemeTodo, buildThemeItem, buildThemeMessages, obviouslyIsolated, parseThemes, planThemeAppends, relateWontCome, takeThemeBatch, themeVectors, themeViewChanged, type ThemeItem } from "./themes.ts";
import { WorkFailure, parseJsonLoose, type Chat, type WorkError, authFailed, failureDetail } from "./llm.ts";
import { addHits, sanitize, secretKinds } from "./sanitize.ts";
import { lexTokens } from "./lexical.ts";
import { cleanTranscript, isCodexSubagent, type Turn } from "./transcript.ts";
import { locateTranscript } from "./host.ts";
import { opencodeId, opencodeRef, opencodeSession, recentOpencodeSessions } from "./opencode.ts";
import { agyDiscover, agyRoots } from "./agy.ts";
import { allowedTranscript, readTranscript, resolveTranscript } from "./transcript-file.ts";
import { EXTRACT_PROMPT_VERSION, buildMessages, hasExtractableSignal, KIND_FOR_BASIS, MAX_EVIDENCE, sha256, validate, type Candidate, type ExtractWindow, type ProjectContext } from "./extract.ts";
import { GitRefRepoTools, VERIFY_PROMPT_VERSION, verifyProposition } from "./codeverify.ts";
import { resolveTrunkRef, scanChangedProject } from "./changeverify.ts";
import * as intake from "./intake.ts";
import type { RegistryEntry } from "./registry.ts";
import { buildOnePassMessages, parseOnePass } from "./onepass.ts";
import { bindTopicMarks, PROMPT_VERSION, pruneTopicMarks, TOPIC_HEARTBEAT_MS, TOPIC_IDLE_MS, topicChunks, topicMarks, type TopicChunk, type TopicRunReport, type TopicWindowReport } from "./topic.ts";

export const SETTLE_IDLE_MS = 30 * 60_000;
export const WINDOW_MAX_CHARS = 48_000;
export const CONTEXT_OVERLAP_TURNS = 4;
export const MAX_WINDOWS_PER_SESSION_RUN = 6;
/** 候选与已有条目的近重复门槛。2026-10-12 用 17 条真实提议复核后维持 0.80（数字见设计 §21）。 */
export const DUP_CHECK_SIM = 0.8;
/** 同一窗口内两条候选余弦 ≥ 此值视为同一件事，只留一条（§21 2026-10-12）。 */
export const SAME_WINDOW_DUP_SIM = 0.8;
/** 每次 sweep 最多给扫描/补登记来的会话处理的窗口数；hook 登记的会话不受限（§21 2026-10-12）。 */
export const BACKLOG_WINDOWS_PER_SWEEP = 10;
const NEIGHBOR_QUERIES = 8;
const NEIGHBOR_QUERY_CHARS = 500;
const NEIGHBORS_PER_QUERY = 4;
const MAX_NEIGHBORS = 12;
const RECHECK_TOP = 3;
const DOC_MAX_CHARS = 3000;
const PROJECT_DOCS_MAX_CHARS = 6000;
const REGISTRY_MAX_CHARS = 3000;
const CONFIRMED_MAX_CHARS = 3000;
/** 一次巡检最多核验的条数：积压不能霸占租约，剩下的留给下一次巡检；写死，不做配置键。 */
export const MAX_VERIFY_PER_RUN = 10;
/** 手动 ab verify --changed --run 一次最多当场核验的条数。 */
export const MAX_MANUAL_VERIFY_PER_RUN = 3;
export const AUTO_CHANGE_SCAN_ENABLED = true;
const VERIFY_RECHECK_MS = 24 * 3_600_000;
/** 证据不足后再核的间隔：第 1 次 1 天，然后 2、4 天，之后保持 8 天（§12.6.12）。 */
export const VERIFY_BACKOFF_DAYS = [1, 2, 4, 8];
const SCAN_DAYS = 7;
const SCAN_HEAD_BYTES = 64 * 1024;
const CODE_VERIFIABLE = new Set(["pitfall", "note", "decision"]);
/** 关系判定第 2 层（§21 2026-10-13）：近邻余弦下限、每条最多给几个近邻、一次调用判几条、每次运行最多几次调用。 */
export const RELATE_SIM = 0.7;
export const RELATE_TOP = 3;
export const RELATE_BATCH = 6;
const MAX_RELATE_CALLS_PER_RUN = 10;
const CORROBORATE_KINDS = new Set(["rule", "decision"]);
const USER_BASES = new Set<Basis | undefined>(["user_directive", "user_confirmed"]);

export interface WorkDeps {
  store: Store;
  now: () => Date;
  /** 模型不可用时为 { error }，worker 把窗口延后，不当成"没有可记的"。 */
  chat: { chat: Chat; model: string } | { error: WorkError; message: string };
  embedder: Embedder | null;
  registry: RegistryEntry[];
  registryDir: string;
  resolveProject: (cwd: string) => { name: string; path: string } | null;
  projectId: (name: string) => string;
  /** 设了就把每个窗口送模型的轮次与模型原始回复（脱敏后）写到这里，排查证据对不上用；默认不设（AB_DEBUG=1 时 cli 设为 ~/.agentbrain/debug）。 */
  debugDir?: string;
  /** 设了就走话题结束时一步式沉淀（§8.6，开关 extract.json "topic": true）；不设是原来的 48000 字窗口 + 抽取器。 */
  topic?: TopicDeps;
  /** 测试缝：持有者释放租约的那一刻前调用，用来确定地复现"写入方看到忙、持有者正要退出"的窗口。 */
  beforeRelease?: () => void;
  /** 持有者放掉租约之后（正常或异常退出都走）调用：非排空的调用方在这里补查持租约期间登记的唤醒。排空自己会再查，不设。 */
  afterRelease?: () => void;
  /**
   * 主题标题模型（单 63，`<home>/knowledge.json`）：排空里出知识新版时按全部成员重写标题。不设 = 不改标题，行为和没有这个功能时一样。
   */
  titler?: Titler | null;
  /** 配置了标题模型但读不出来（knowledge.json 写坏、钥匙串没有密钥）：排空里报一次问题，照常出原句版。 */
  titlerError?: string;
}

/** 话题模式的依赖：每个宿主用它自己的命令行子模型和额度（§8.6 第 6 点），不跨宿主借额度。 */
export interface TopicDeps {
  run: string;
  chatFor: (host: Host) => { chat: Chat; model: string } | { error: WorkError; message: string };
  /** 每处理完一个窗口落盘一次运行报告（审计记录）。 */
  save?: (r: TopicRunReport) => void;
}

export interface WorkOptions {
  session?: { host: Host; session_id: string };
  sweep: boolean;
  dryRun: boolean;
  changeScan?: boolean;
  /** 只配合 session：清掉该会话的处理进度从头重跑。 */
  redo?: boolean;
  /** 只排空关系判定：不扫 agy、不处理会话（ab work --drain，A4）。 */
  drainOnly?: boolean;
}

export interface WorkReport {
  busy: boolean;
  scanned: number;
  windows: { done: number; deferred: number; failed: number; skipped: number };
  /** 本次 sweep 因补登记上限留到下次的会话数。 */
  backlogLeft: number;
  receipt: intake.Receipt;
  verify: { verified: number; holds: number; contradicted: number; not_verifiable: number; inconclusive: number; errors: number };
  relate: Record<RelateOutcome | "corroborated" | "errors", number>;
  /** 关系 duplicate / supersedes 的单对复核：复核次数、维持批量结论、改判（含复核失败降为 unsure）。 */
  recheck: RecheckStats;
  /** 主题归属判定（B1）：判过的条目数、新建的主题数、join / leave 事件数（含邻居顺带 join）、模型或回复出错数。 */
  theme: { judged: number; created: number; joined: number; left: number; errors: number };
  /**
   * 知识版本（B2，原句；配了标题模型时出新版前调一次它改标题）：出新版的主题数、只写核对事件的主题数、没过校验的主题数、
   * 标题模型成功给出标题并写进版本的次数、标题模型失败的次数（照常写了原句版）、调模型期间依据变了被丢弃重来的次数。
   */
  knowledge: { derived: number; checked: number; rejected: number; retitled: number; titleFailed: number; stale: number };
  dry: { session: string; windows: number; chars: number }[];
  /** 这次运行里拆开重试的窗口数（§12.6.6）。 */
  split: number;
  /** 出错明细：窗口、关系判定、代码核验各自的失败原因（脱敏、截短），每类最多 PROBLEMS_PER_KIND 行。 */
  problems: string[];
  /** 话题模式的运行报告（审计记录，可 ab work --undo <run> 整次撤销）。 */
  topic?: TopicRunReport;
  /** sweep 时执行的四层生命周期自动流转统计。 */
  lifecycle?: LifecycleReport;
  /** 排空模式的结果：empty 没活了，capped 撞上墙钟上限（留着标记），errors 判定出错（留着标记）。 */
  drain?: { outcome: "empty" | "capped" | "errors"; rounds: number };
}

// ---------- 会话登记 ----------

/** Pi 文件名是 <时间>_<session id>.jsonl。 */
export function piSessionId(file: string): string | null {
  const m = /_([^_/]+)\.jsonl$/.exec(file);
  return m ? m[1] : null;
}

function headLines(file: string): any[] {
  let raw: string;
  try {
    raw = readTranscript(file, SCAN_HEAD_BYTES);
  } catch {
    return []; // 读不了就跳过这一项，不能拖垮整个扫描
  }
  return raw.split("\n").slice(0, 50).flatMap((l) => {
    try {
      return [JSON.parse(l)];
    } catch {
      return [];
    }
  });
}

/** 会话开始时间：头部第一条带 timestamp 的记录；没有就用文件创建时间。 */
export function sessionStart(file: string, head?: any[]): number | null {
  if (file.startsWith("opencode://")) {
    try {
      return opencodeSession(file)?.time_created ?? null;
    } catch {
      return null;
    }
  }
  for (const e of head ?? headLines(file)) {
    const t = typeof e?.timestamp === "string" ? e.timestamp : typeof e?.payload?.timestamp === "string" ? e.payload.timestamp : typeof e?.created_at === "string" ? e.created_at : null;
    const ms = t ? Date.parse(t) : NaN;
    if (Number.isFinite(ms)) return ms;
  }
  try {
    const st = statSync(resolveTranscript(file)!);
    return st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs;
  } catch {
    return null;
  }
}

function walk(host: Host, dir: string, depth: number, out: string[]): void {
  let ents: Dirent[];
  try {
    ents = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of ents) {
    const p = join(dir, e.name);
    if (e.isDirectory() && depth > 0) walk(host, p, depth - 1, out);
    else if (e.isFile() && e.name.endsWith(".jsonl")) out.push(p);
    else if (e.isFile() && e.name.endsWith(".jsonl.zst") && host === "codex") out.push(p);
  }
}

/** 兜底：hook 没触发（Codex 未信任等）时，从三宿主会话目录补登记 cwd 落在已登记项目里的近期会话。 */
export function scan(deps: WorkDeps, agy = agyDiscover(agyRoots(), deps.now(), (id) => intake.knownSession(deps.store.workDb, "agy", id))): number {
  const db = deps.store.workDb;
  const since = deps.now().getTime() - SCAN_DAYS * 86_400_000;
  const hook = intake.firstHookAt(db);
  const hookMs = hook ? Date.parse(hook) : null;
  let added = 0;
  const hosts: [Host, string, number][] = [
    ["claude", ".claude/projects", 1],
    ["codex", ".codex/sessions", 3],
    ["pi", ".pi/agent/sessions", 1],
  ];
  for (const [host, rel, depth] of hosts) {
    const files: string[] = [];
    walk(host, join(homedir(), rel), depth, files);
    for (const f of files) {
      let mtime: number;
      try {
        mtime = statSync(resolveTranscript(f)!).mtimeMs;
      } catch {
        continue;
      }
      if (mtime < since) continue;
      const id =
        host === "claude" ? f.split(sep).pop()!.replace(/\.jsonl$/, "")
        : host === "codex" ? (/-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/.exec(f)?.[1] ?? null)
        : piSessionId(f);
      if (!id || intake.knownSession(db, host, id)) continue;
      const head = headLines(f);
      const cwd = head.map((e) => e?.cwd ?? e?.payload?.cwd).find((c) => typeof c === "string") as string | undefined;
      if (!cwd || head.some((e) => e?.isSidechain === true) || isCodexSubagent(head)) continue;
      let project: { name: string } | null = null;
      try {
        project = deps.resolveProject(cwd);
      } catch {
        project = null;
      }
      // 未登记目录的会话也记下坐标（不抽取），下次扫描不再为它跑 git。
      // 开始时间早于第一次 hook 登记的是装 hook 前的历史会话（backfill），不算漏登记
      const started = sessionStart(f, head);
      const via = hookMs !== null && started !== null && started >= hookMs ? "scan" : "backfill";
      intake.upsertSession(db, { host, session_id: id, transcript: realpathSync(f), cwd, ended: false, ephemeral: false, via }, () => project?.name ?? null, deps.now());
      if (project) added++;
    }
  }
  // 缺元数据不猜 cwd；冲突已由发现入口排除，子会话不补登记（§7.8.2）。
  for (const c of agy.conversations) {
    if (c.parent || !c.cwd || intake.knownSession(db, "agy", c.id)) continue;
    let project: { name: string } | null = null;
    try {
      project = deps.resolveProject(c.cwd);
    } catch {
      project = null;
    }
    const started = sessionStart(c.transcript);
    const via = hookMs !== null && started !== null && started >= hookMs ? "scan" : "backfill";
    const result = intake.upsertSession(db, { host: "agy", session_id: c.id, transcript: c.transcript, cwd: c.cwd, ended: false, ephemeral: false, via }, () => project?.name ?? null, deps.now());
    if (result !== "conflict" && project) added++;
  }
  try {
    for (const s of recentOpencodeSessions(since)) {
      if (intake.knownSession(db, "opencode", s.id)) continue;
      const project = deps.resolveProject(s.directory);
      if (!project) continue;
      const via = hookMs !== null && s.time_created >= hookMs ? "scan" : "backfill";
      intake.upsertSession(db, { host: "opencode", session_id: s.id, transcript: opencodeRef(s.id), cwd: s.directory, ended: false, ephemeral: false, via }, () => project.name, deps.now());
      added++;
    }
  } catch {
    // opencode 未安装或库不可读时不影响其他宿主的扫描。
  }
  return added;
}

// ---------- 窗口 ----------

interface Chunk {
  id: string;
  from: string | null;
  to: string;
  turns: Turn[];
  context: Turn[];
  chars: number;
  truncated: number;
}

function ordinalOf(anchor: string | null | undefined): number | null {
  if (!anchor || !/^\d+$/.test(anchor)) return null;
  const n = Number(anchor);
  return Number.isSafeInteger(n) ? n : null;
}

/** Codex 换文件后旧 ordinal 不在新文件里。新文件第一轮更大，说明内容接在旧进度之后，可以从第一轮接着切。
 * 注意这不等于“新内容”：用户编辑旧消息也会换文件，新文件首轮会把已抽过的原话再送一遍。
 * 重复的原话由 admit 按“同条目 + 同宿主同会话 + 同 quote_sha256”挡住，这里只管接上进度。 */
function codexContinues(host: Host, all: Turn[], from: string): boolean {
  if (host !== "codex") return false;
  const progress = ordinalOf(from);
  const first = ordinalOf(all[0]?.anchor);
  return progress !== null && first !== null && first > progress;
}

/** 进度已经越过这个窗口的终点。Codex 两个锚点都是数字时直接比大小，换文件后两者都不在新文件里也能判。 */
function progressPassed(host: Host, turns: Turn[], processed: string, to: string): boolean {
  if (host === "codex") {
    const progress = ordinalOf(processed);
    const end = ordinalOf(to);
    if (progress !== null && end !== null) return end <= progress;
  }
  const at = turns.findIndex((t) => t.anchor === processed);
  const end = turns.findIndex((t) => t.anchor === to);
  if (at < 0 || end < 0) return false;
  return end <= at;
}

/** 出错明细每类最多记几行。 */
const PROBLEMS_PER_KIND = 10;

function problem(report: Pick<WorkReport, "problems">, kind: string, text: string): void {
  if (report.problems.filter((p) => p.startsWith(`${kind} `)).length < PROBLEMS_PER_KIND) report.problems.push(`${kind} ${text}`);
}

/** 拆窗口的切点：前一半最后一轮的定位点，按字数对半。只有一轮或不够大时不拆，返回 null。 */
export function splitPoint(c: Pick<Chunk, "turns" | "chars">): string | null {
  if (c.turns.length < 2 || c.chars <= intake.SPLIT_MIN_CHARS) return null;
  let sum = 0;
  for (let i = 0; i < c.turns.length - 1; i++) {
    sum += c.turns[i].text.length;
    if (sum >= c.chars / 2) return c.turns[i].anchor;
  }
  return c.turns[c.turns.length - 2].anchor;
}

/**
 * 从 checkpoint 之后按轮次边界切块，每块 ≤ WINDOW_MAX_CHARS；单轮超长时截断并计数（不静默）。
 * cuts 是拆过的窗口留下的切点：到这些定位点一定切一刀，拆出来的小窗口才不会又被拼回大窗口。
 */
export function chunk(host: Host, sessionId: string, all: Turn[], from: string | null, settled: boolean, cuts: ReadonlySet<string> = new Set()): Chunk[] | "anchor_missing" {
  let start = 0;
  if (from !== null) {
    const i = all.findIndex((t) => t.anchor === from);
    if (i >= 0) start = i + 1;
    else if (!codexContinues(host, all, from)) return "anchor_missing";
    // 接上新文件时 start 仍是 0，窗口 from 保持旧进度，finishWindow 的 CAS 才能通过
  }
  const chunks: Chunk[] = [];
  let cur: Turn[] = [];
  let chars = 0;
  let truncated = 0;
  let prev = from;
  let begin = start;
  const flush = (end: number) => {
    if (!cur.length) return;
    const to = cur[cur.length - 1].anchor;
    chunks.push({
      id: windowId(host, sessionId, prev, to),
      from: prev,
      to,
      turns: cur,
      context: all.slice(Math.max(0, begin - CONTEXT_OVERLAP_TURNS), begin),
      chars,
      truncated,
    });
    prev = to;
    begin = end;
    cur = [];
    chars = 0;
    truncated = 0;
  };
  for (let i = start; i < all.length; i++) {
    let t = all[i];
    if (t.text.length > WINDOW_MAX_CHARS) {
      t = { ...t, text: t.text.slice(0, WINDOW_MAX_CHARS) + "…（超长已截断）" };
      truncated++;
    }
    if (cur.length && chars + t.text.length > WINDOW_MAX_CHARS) flush(i);
    cur.push(t);
    chars += t.text.length;
    if (cuts.has(t.anchor)) flush(i + 1);
  }
  if (settled) flush(all.length);
  return chunks;
}

function windowId(host: Host, sessionId: string, from: string | null, to: string): string {
  return createHash("sha256").update(`${host}|${sessionId}|${from ?? ""}|${to}`).digest("hex");
}

// ---------- 项目背景（业务理解，§21 2026-10-12） ----------

function readBounded(path: string, max: number): string {
  try {
    const t = readFileSync(path, "utf8");
    return t.length > max ? t.slice(0, max) + "\n…（截断）" : t;
  } catch {
    return "";
  }
}

export function projectContext(deps: WorkDeps, projectName: string | null, projectId: string | null): ProjectContext {
  const entry = projectName ? deps.registry.find((e) => e.name === projectName) : undefined;
  const docs: string[] = [];
  let used = 0;
  if (entry?.path) {
    const seen = new Set<string>();
    for (const name of ["AGENTS.md", "CLAUDE.md", "README.md"]) {
      const text = readBounded(join(entry.path, name), DOC_MAX_CHARS);
      if (!text || seen.has(text)) continue;
      seen.add(text);
      const room = PROJECT_DOCS_MAX_CHARS - used;
      if (room <= 0) break;
      const part = `## ${name}\n${text.slice(0, room)}`;
      docs.push(part);
      used += part.length;
    }
  }
  const registry = projectName ? readBounded(join(deps.registryDir, `${projectName}.md`), REGISTRY_MAX_CHARS) : "";
  // 已登记项目清单（名字 + ~ 路径，与窗口同口径，§8.11.3）
  const projects = deps.registry
    .map((e) => `- ${e.name}${e.path ? ` ${e.path.replace(new RegExp(`^${homedir()}`), "~")}` : ""}`)
    .join("\n");
  const rows = [...deps.store.project().props.values()]
    .filter((p) => p.state === "active" && p.confirmed && p.kind !== "note" && (p.project_id === null || p.project_id === projectId))
    .sort((a, b) => b.seq - a.seq);
  let confirmed = "";
  for (const p of rows) {
    const line = `- [${p.kind}${p.project_id === null ? "，全局" : ""}] ${p.text.replace(/\s+/g, " ")}\n`;
    if (confirmed.length + line.length > CONFIRMED_MAX_CHARS) break;
    confirmed += line;
  }
  return {
    name: projectName,
    docs: sanitize(docs.join("\n\n")).text,
    registry: sanitize(registry).text,
    confirmed: sanitize(confirmed).text.trim(),
    projects: sanitize(projects).text,
  };
}

// ---------- 近邻 ----------

const QUOTA = /\b429\b|quota|rate.?limit|too many requests/i;

/** embedding 出错：额度/限流归成 http_429（窗口延后、不算失败），其余是 embed_unavailable。 */
function embedFailure(e: unknown, prefix: string): WorkFailure {
  if (e instanceof WorkFailure && (e.code === "http_429" || e.code === "embed_unavailable")) return e;
  const msg = (e as Error).message ?? String(e);
  return new WorkFailure(QUOTA.test(msg) ? "http_429" : "embed_unavailable", `${prefix}：${msg}`);
}

async function embedOrDefer(embedder: Embedder | null, texts: string[]): Promise<Float32Array[]> {
  if (!embedder) throw new WorkFailure("embed_unavailable", "未配置 embedding");
  try {
    const v = await embedder(texts);
    if (v.length !== texts.length) throw new Error("条数不一致");
    return v;
  } catch (e) {
    throw embedFailure(e, "embedding 不可用");
  }
}

function neighborQueries(turns: Turn[]): string[] {
  return turns.filter((t) => t.role === "user").slice(0, NEIGHBOR_QUERIES).map((t) => t.text.slice(0, NEIGHBOR_QUERY_CHARS));
}

async function prefetchNeighbors(deps: WorkDeps, turns: Turn[], projectIds: string[]): Promise<Proposition[]> {
  const embedder = deps.embedder;
  if (!embedder) throw new WorkFailure("embed_unavailable", "未配置 embedding");
  await deps.store.syncVectors((texts) => embedOrDefer(embedder, texts), embedder.model!);
  const queries = neighborQueries(turns);
  if (!queries.length) return [];
  const vecs = await embedOrDefer(embedder, queries);
  const best = new Map<string, { prop: Proposition; similarity: number }>();
  const hits = vecs.flatMap((v) => projectIds.flatMap((id) =>
    deps.store.nearestByVector(v, id, NEIGHBORS_PER_QUERY, VEC_MIN_SIM),
  ));
  for (const n of hits) {
    const prev = best.get(n.prop.id);
    if (!prev || prev.similarity < n.similarity) best.set(n.prop.id, n);
  }
  return [...best.values()].sort((a, b) => b.similarity - a.similarity).slice(0, MAX_NEIGHBORS).map((n) => n.prop);
}

function ftsQuery(text: string): string {
  // FTS5 trigram 需要三个字符，中文二字词会把整次搜索降成 LIKE。
  const terms = [...lexTokens(text)].filter((t) => t.length >= 3);
  for (const m of text.matchAll(/(?=(\p{Script=Han}{3}))/gu)) terms.push(m[1]);
  return [...new Set(terms)].slice(0, 48).join(" ");
}

function ftsNeighbors(store: Store, turns: Turn[], projectIds: string[]): Proposition[] {
  const props = store.project().props;
  const ids = new Set(neighborQueries(turns).flatMap((query) =>
    store.search(ftsQuery(query), { projects: projectIds, includeGlobal: true, limit: NEIGHBORS_PER_QUERY }).map((hit) => hit.id),
  ));
  return [...ids].slice(0, MAX_NEIGHBORS).map((id) => props.get(id)!);
}

function reportVectorDegradation(error: unknown, report: WorkReport, session: intake.SessionRow): void {
  if (!(error instanceof WorkFailure) || error.code !== "embed_unavailable") throw error;
  problem(report, "向量降级", `${session.host}:${session.session_id.slice(0, 8)} 使用 FTS：${failureDetail(error)}`);
}

function cosine(a: Float32Array, b: Float32Array): number {
  let d = 0;
  let x = 0;
  let y = 0;
  for (let i = 0; i < a.length; i++) {
    d += a[i] * b[i];
    x += a[i] * a[i];
    y += b[i] * b[i];
  }
  return x && y ? d / Math.sqrt(x * y) : 0;
}

/** 同窗近重复只留一条。优先选 kind 与 basis 对得上的条目，再比证据条数，合并双方证据。 */
function mergeSameWindow<T extends { cand: Candidate }>(items: T[], matches: (a: T, b: T) => boolean): T[] {
  const score = (c: Candidate) => (KIND_FOR_BASIS[c.basis] === c.kind ? 10 : 0) + c.evidence.length;
  const kept: T[] = [];
  for (const cur of items) {
    // 关系不同（比如一条是对旧条目的纠正、一条是新提议）不合并，免得丢掉纠正信号
    const j = kept.findIndex(
      (k) =>
        k.cand.project === cur.cand.project &&
        k.cand.relation.type === cur.cand.relation.type &&
        k.cand.relation.target === cur.cand.relation.target &&
        sameAlternatives(k.cand.alternatives, cur.cand.alternatives) &&
        matches(k, cur),
    );
    if (j < 0) {
      kept.push(cur);
      continue;
    }
    const [win, lose] = score(cur.cand) > score(kept[j].cand) ? [cur, kept[j]] : [kept[j], cur];
    const seen = new Set(win.cand.evidence.map((e) => `${e.anchor}|${e.quote_sha256}`));
    const evidence = [...win.cand.evidence, ...lose.cand.evidence.filter((e) => !seen.has(`${e.anchor}|${e.quote_sha256}`))].slice(0, MAX_EVIDENCE);
    kept[j] = { ...win, cand: { ...win.cand, evidence } };
  }
  return kept;
}

// ---------- 准入（§7.2 矩阵，没有一行直接转正） ----------

interface Admission {
  appends: PendingAppend[];
  keys: string[];
  /** 与 keys 配对：候选的旧版（main）候选键；旧键已在库时这条事件算已处理，不写入（§21 2026-11-03）。 */
  legacyKeys: (string | undefined)[];
  receipt: Pick<intake.Receipt, "proposals" | "attached" | "corrections" | "unreconciled" | "corroborated" | "dropped">;
}

function distinctUserSessions(p: Proposition, extra: { host: Host | null; session_id: string | null; basis: Basis; quote_sha256: string[] } | null): string[] {
  const list: { key: string; quotes: string[] }[] = [];
  const add = (host: Host | null, sid: string | null, basis: Basis | undefined, quotes: string[]) => {
    if (!sid || !USER_BASES.has(basis)) return;
    list.push({ key: `${host}:${sid}`, quotes });
  };
  add(p.source.host, p.source.session_id, p.basis, p.evidence.filter((e) => e.role === "user").map((e) => e.quote_sha256));
  for (const s of p.extra_sources) add(s.host, s.session_id, s.basis, s.evidence.map((e) => e.quote_sha256));
  if (extra) add(extra.host, extra.session_id, extra.basis, extra.quote_sha256);
  // 同一句原话出现在两个会话里多半是 resume/fork 复制的历史：后出现的那个会话不算独立
  const quotesBy = new Map<string, Set<string>>();
  for (const x of list) {
    const set = quotesBy.get(x.key) ?? new Set<string>();
    x.quotes.forEach((q) => set.add(q));
    quotesBy.set(x.key, set);
  }
  const seen = new Set<string>();
  const independent: string[] = [];
  for (const [key, quotes] of quotesBy) {
    if (![...quotes].some((q) => seen.has(q))) independent.push(key);
    quotes.forEach((q) => seen.add(q));
  }
  return independent;
}

export function corroborationConfirm(target: Proposition, extra: Pick<EvidenceBody, "source" | "basis" | "evidence">): ConfirmBody | null {
  if (!CORROBORATE_KINDS.has(target.kind) || target.project_id === null || target.confirmed || target.demoted || target.unreconciled || target.disputed_by_duplicate || target.conflicts.length || target.pending_corrections.length || target.supersedes) return null;
  const sessions = distinctUserSessions(target, {
    host: extra.source.host,
    session_id: extra.source.session_id,
    basis: extra.basis,
    quote_sha256: extra.evidence.filter((e) => e.role === "user").map((e) => e.quote_sha256),
  });
  return sessions.length >= 2 ? { by: "corroboration", sessions } : null;
}

/** 同一条目、同宿主同会话里已经记过的原话哈希。用于挡住 Codex 编辑旧消息后换文件造成的重放。 */
function quotesIn(p: Proposition, host: Host, sessionId: string): Set<string> {
  const out = new Set<string>();
  if (p.source.host === host && p.source.session_id === sessionId) {
    for (const e of p.evidence) out.add(e.quote_sha256);
  }
  for (const s of p.extra_sources) {
    if (s.host !== host || s.session_id !== sessionId) continue;
    for (const e of s.evidence) out.add(e.quote_sha256);
  }
  return out;
}

export function admit(
  candidates: (Candidate & { unreconciled: boolean })[],
  s: intake.SessionRow,
  projectId: string,
  windowId: string,
  props: Map<string, Proposition>,
  model: string,
  projectIdOf?: (name: string) => string,
): Admission {
  const out: Admission = { appends: [], keys: [], legacyKeys: [], receipt: { proposals: 0, attached: 0, corrections: 0, unreconciled: 0, corroborated: 0, dropped: {} } };
  for (const c of candidates) {
    const source: SourcePointer = {
      host: s.host,
      session_id: s.session_id,
      transcript: s.transcript,
      anchor: c.evidence[c.evidence.length - 1].anchor,
      summary: `自动沉淀（ab work）：${c.trigger ?? c.text}`.slice(0, 120),
    };
    const target = c.relation.target ? props.get(c.relation.target) : undefined;
    // §8.11.3：候选归属最终项目（global → null，会话项目 → projectId，别的项目 → 该项目的 id）
    const pid = c.project === "global" ? null : c.project && c.project !== s.project ? projectIdOf?.(c.project) ?? projectId : projectId;
    // §8.11.3：所有关系目标必须在最终项目或全局里；越界关系清除，按新条目处理，交给第 2 层重新判
    const outOfScope = !!target && target.project_id !== null && target.project_id !== pid;
    let rel = outOfScope ? { type: "new" as const, target: null } : c.relation;
    let relTarget = outOfScope ? undefined : target;
    // §8.11.3：拒绝把候选当成别的项目条目的重复，这种情况按新条目处理
    const crossProjectDup = outOfScope && c.relation.type === "duplicate" && !!target;
    // §8.11.3：候选带详情而目标没有或详情不同，判重复会丢内容：清掉关系按新条目写入，交给第 2 层判
    const detailDiffers =
      (c.body !== undefined || !!c.alternatives?.length) &&
      (!relTarget || !sameBody(c.body, relTarget.body) || !sameAlternatives(c.alternatives, relTarget.alternatives));
    if (!c.unreconciled && !crossProjectDup && rel.type === "duplicate" && relTarget && relTarget.state === "active" && !detailDiffers) {
      // duplicate 追加的证据事件也带 quote 和 said_at（§8.11.2），密钥检查在 store.commit 前由 checkRememberBody 负责；
      // 证据事件不经过 checkRememberBody，这里用与 extract 相同的 secretKinds 自查，脏引文只丢该条证据
      const kept = c.evidence.filter((e) => !e.quote || secretKinds(e.quote).length === 0);
      // 同宿主同会话里已有的原话不再追另一份：Codex 编辑旧消息会换文件，新文件首轮把已抽过的原话再送一遍。
      // 只看同一会话（跨会话印证有意义）；不是重复关系的条目本来就不走这里。
      const known = quotesIn(relTarget, s.host, s.session_id);
      const evidence = kept.filter((e) => !known.has(e.quote_sha256));
      // 原话全在本会话里记过：整条来源跳掉，不写事件（keys 与 appends 按下标配对，不能只推键）
      if (!evidence.length) continue;
      const body: EvidenceBody = { source, basis: c.basis, evidence, window_id: windowId, model, prompt_version: EXTRACT_PROMPT_VERSION };
      out.appends.push({ kind: "evidence", project_id: relTarget.project_id, session_id: s.session_id, target_id: relTarget.id, body });
      out.keys.push(c.key);
      out.legacyKeys.push(c.legacyKey);
      out.receipt.attached++;
      const cb = corroborationConfirm(relTarget, body);
      if (cb) {
        out.appends.push({ kind: "confirm", project_id: relTarget.project_id, session_id: null, target_id: relTarget.id, body: cb });
        out.keys.push(`${c.key}:confirm`);
        // confirm 与这条证据同生共死：证据按旧键算已处理时，confirm 也不能单独写进去（§21 2026-11-03）
        out.legacyKeys.push(c.legacyKey);
        out.receipt.corroborated++;
      }
      continue;
    }
    if (detailDiffers && rel.type === "duplicate") {
      rel = { type: "new", target: null };
      relTarget = undefined;
    }
    const body: RememberBody = {
      model,
      prompt_version: EXTRACT_PROMPT_VERSION,
      kind: c.kind,
      text: c.text,
      why: c.why,
      trigger: c.trigger,
      source,
      confirmed: false,
      origin: "extract",
      basis: c.basis,
      evidence: c.evidence,
      window_id: windowId,
      relation: { type: rel.type, target: relTarget ? relTarget.id : null },
      ...(c.valid_days ? { valid_days: c.valid_days } : {}),
      ...(c.said_at ? { said_at: c.said_at } : {}),
      ...(c.guidance ? { guidance: true } : {}),
      ...(c.scenes?.length && !c.guidance ? { scenes: c.scenes } : {}),
      ...(c.on_demand && !c.guidance ? { on_demand: true } : {}),
      ...(c.body ? { body: c.body } : {}),
      ...(c.alternatives ? { alternatives: c.alternatives } : {}),
      ...(c.value ? { value: c.value } : {}),
    };
    let bucket: "proposals" | "unreconciled" | "corrections";
    // 显式 duplicate 因详情不同被改成新条目：关系还没定，首次写入就标待判（§9.4.4）
    const demotedDup = detailDiffers && c.relation.type === "duplicate";
    if (crossProjectDup) {
      // §8.11.3：候选被判定为别的项目条目的重复，按新条目处理（不并、不标关系未判定）
      body.relation = { type: "new", target: null };
      bucket = "proposals";
    } else if (c.unreconciled || demotedDup || rel.type === "unsure" || (rel.type !== "new" && !relTarget)) {
      body.unreconciled = true;
      bucket = "unreconciled";
    } else if ((rel.type === "conflicts" || rel.type === "supersedes") && relTarget && relTarget.state === "active") {
      body.supersedes = relTarget.id; // 未确认的纠正：只标"有待确认的纠正"，不盖掉旧条目（§9.2）
      // 目标是 note 时保留候选自己的种类（§8.11.3 旧行为）；其他目标带详情的决定不强制改成目标种类
      if (relTarget.kind !== "note") {
        try {
          checkBodyField(relTarget.kind, c.body);
          checkAlternatives(relTarget.kind, c.alternatives);
          body.kind = relTarget.kind;
        } catch {
          // 保留候选自己的种类
        }
      }
      bucket = "corrections";
    } else {
      bucket = "proposals";
    }
    // 一条候选过不了写入口校验时只丢这一条（§8.11.3），不能拖垮整个窗口；被丢的不算进任何计数
    try {
      checkRememberBody(body);
    } catch {
      out.receipt.dropped.body_rejected = (out.receipt.dropped.body_rejected ?? 0) + 1;
      continue;
    }
    out.receipt[bucket]++;
    out.appends.push({ kind: "remember", project_id: pid, session_id: s.session_id, target_id: null, body });
    out.keys.push(c.key);
    out.legacyKeys.push(c.legacyKey);
  }
  return out;
}

// ---------- 主流程 ----------

function transcriptMtime(s: intake.SessionRow): number {
  if (s.host === "opencode") {
    const session = s.transcript ? opencodeSession(s.transcript) : null;
    if (!session) throw new Error("opencode session does not exist");
    return session.time_updated;
  }
  return statSync(resolveTranscript(s.transcript!)!).mtimeMs;
}

function settled(s: intake.SessionRow, now: Date): boolean {
  if (s.ended_at && s.ended_at >= s.last_touch) return true; // 结束后又有新 prompt（resume）就不算结束
  try {
    return now.getTime() - transcriptMtime(s) >= SETTLE_IDLE_MS;
  } catch {
    return false;
  }
}

function lexicalKey(text: string): string {
  return text.normalize("NFKC").toLowerCase().replace(/\s+/gu, " ").trim();
}

function lexicalRecheck(store: Store, cand: Candidate, projectId: string | null): string[] {
  const key = lexicalKey(`${cand.text}\n${cand.body ?? ""}`);
  const words = lexTokens(key);
  const props = store.project().props;
  const hits = store.search(ftsQuery(key), { projects: projectId ? [projectId] : [], includeGlobal: true, limit: MAX_NEIGHBORS });
  return hits.filter(({ id }) => {
    const p = props.get(id)!;
    const other = lexicalKey(`${p.text}\n${p.body ?? ""}`);
    if (other === key) return true;
    const otherWords = lexTokens(other);
    const common = [...words].filter((word) => otherWords.has(word)).length;
    return common > 0 && (2 * common) / (words.size + otherWords.size) >= DUP_CHECK_SIM;
  }).slice(0, RECHECK_TOP).map(({ id }) => id);
}

function checkRelations<T extends { cand: Candidate }>(deps: WorkDeps, merged: T[], neighbors: Proposition[], nearby: (item: T, projectId: string | null) => string[]) {
  // 没给模型看的近重复，或模型看过仍判 new，留第 2 层判定。
  const shown = new Set(neighbors.map((n) => n.id));
  return merged.map((item) => {
    const { cand } = item;
    const projectId = cand.project === "global" ? null : deps.projectId(cand.project);
    const hits = nearby(item, projectId);
    return { ...cand, unreconciled: hits.some((id) => !shown.has(id) || (cand.relation.type === "new" && id !== cand.relation.target)) };
  });
}

async function checkWindowCandidates(deps: WorkDeps, candidates: Candidate[], neighbors: Proposition[], useFts: boolean, onDegraded: (e: unknown) => void) {
  if (!candidates.length) return [];
  let vecs: Float32Array[] = [];
  if (!useFts) {
    try {
      vecs = await embedOrDefer(deps.embedder, candidates.map((c) => vectorTextOf(c.text, c.why, c.body)));
    } catch (e) {
      onDegraded(e);
    }
  }
  if (vecs.length) {
    const merged = mergeSameWindow(candidates.map((cand, i) => ({ cand, vec: vecs[i] })), (a, b) =>
      sameBody(a.cand.body, b.cand.body) && cosine(a.vec, b.vec) >= SAME_WINDOW_DUP_SIM,
    );
    return checkRelations(deps, merged, neighbors, ({ vec }, projectId) =>
      deps.store.nearestByVector(vec, projectId, RECHECK_TOP, DUP_CHECK_SIM).map((n) => n.prop.id),
    );
  }
  const merged = mergeSameWindow(candidates.map((cand) => ({ cand, title: lexicalKey(cand.text), body: lexicalKey(cand.body ?? "") })), (a, b) =>
    a.title === b.title && a.body === b.body,
  );
  return checkRelations(deps, merged, neighbors, ({ cand }, projectId) => lexicalRecheck(deps.store, cand, projectId));
}

function windowProjectIds(deps: WorkDeps, c: Chunk, projectId: string): string[] {
  // §8.11.3：给抽取器看会话项目、全局和窗口中提到的已登记项目。
  const text = c.turns.map((t) => t.text).join("\n");
  const mentioned = deps.registry.filter((e) => text.includes(e.name) ||
    (e.path !== null && text.includes(e.path.replace(new RegExp(`^${homedir()}`), "~"))),
  ).map((e) => deps.projectId(e.name));
  return [...new Set([projectId, ...mentioned])];
}

async function extractWindow(deps: WorkDeps, c: Chunk, s: intake.SessionRow, projectId: string, receipt: intake.Receipt, report: WorkReport, worker = false): Promise<Admission> {
  const chat = deps.chat;
  if ("error" in chat) throw new WorkFailure(chat.error, chat.message);
  if (!hasExtractableSignal(c.turns)) {
    receipt.no_signal += 1;
    return emptyAdmission();
  }
  const ctx = projectContext(deps, s.project, projectId);
  const projects = windowProjectIds(deps, c, projectId);
  const onDegraded = (e: unknown) => reportVectorDegradation(e, report, s);
  const near = await windowNeighbors(deps, c.turns, projects, onDegraded);
  const win: ExtractWindow = { turns: c.turns, context: c.context, ...(worker ? { worker: true } : {}) };
  const { candidates, model } = await extractCandidates(deps, chat, win, ctx, near.items, s, c, receipt);
  const checked = await checkWindowCandidates(deps, candidates, near.items, near.useFts, onDegraded);
  receipt.merged += candidates.length - checked.length;
  return admit(checked, s, projectId, c.id, deps.store.project().props, model, deps.projectId);
}

async function windowNeighbors(deps: WorkDeps, turns: Turn[], projectIds: string[], onDegraded: (e: unknown) => void) {
  try {
    return { items: await prefetchNeighbors(deps, turns, projectIds), useFts: false };
  } catch (e) {
    onDegraded(e);
  }
  return { items: ftsNeighbors(deps.store, turns, projectIds), useFts: true };
}

async function extractCandidates(deps: WorkDeps, chat: { chat: Chat; model: string }, win: ExtractWindow, ctx: ProjectContext, neighbors: Proposition[], s: intake.SessionRow, c: Chunk, receipt: intake.Receipt) {
  const messages = buildMessages(win, ctx, neighbors);
  const db = deps.store.workDb;
  let r = await chat.chat(messages, { json: true });
  intake.spend(db, deps.now(), 1, r.tokens);
  receipt.tokens += r.tokens;
  let parsed = parseJsonLoose(r.message.content);
  if (!parsed) {
    messages.push({ role: "assistant", content: r.message.content ?? "" }, { role: "user", content: "上面的输出不是合法 JSON。只输出 JSON 对象。" });
    r = await chat.chat(messages, { json: true });
    intake.spend(db, deps.now(), 1, r.tokens);
    receipt.tokens += r.tokens;
    parsed = parseJsonLoose(r.message.content);
    if (!parsed) throw new WorkFailure("invalid_output", "抽取输出两次都不是 JSON");
  }
  const v = validate(parsed, win, neighbors, c.id, ctx);
  if (deps.debugDir) dumpDebug(deps.debugDir, s, c, r.message.content ?? "", v);
  receipt.candidates += Array.isArray((parsed as any).candidates) ? (parsed as any).candidates.length : 0;
  for (const [k, n] of Object.entries(v.dropped)) receipt.dropped[k] = (receipt.dropped[k] ?? 0) + (n ?? 0);
  for (const [k, n] of Object.entries(v.evidenceDropped)) receipt.evidence_dropped[k] = (receipt.evidence_dropped[k] ?? 0) + (n ?? 0);
  return { candidates: v.candidates, model: r.model ?? chat.model };
}

function dumpDebug(dir: string, s: intake.SessionRow, c: Chunk, raw: string, v: ReturnType<typeof validate>): void {
  const body = {
    session: `${s.host}:${s.session_id}`,
    window: c.id,
    turns: c.turns.map((t, i) => ({ n: `#${i + 1}`, role: t.role, text: t.text })), // 已脱敏
    raw: sanitize(raw).text,
    dropped: v.dropped,
    evidenceDropped: v.evidenceDropped,
  };
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(join(dir, `${s.host}-${s.session_id}-${c.id.slice(0, 12)}.json`), JSON.stringify(body, null, 1), { mode: 0o600 });
  } catch {
    /* 调试输出写不了不影响抽取 */
  }
}

/** 本次运行里补登记会话还能处理几个窗口（sweep 才有上限）。 */
interface Backlog {
  left: number;
}

const isBacklog = (s: intake.SessionRow) => s.via === "scan" || s.via === "backfill";

async function processSession(deps: WorkDeps, s: intake.SessionRow, opts: WorkOptions, report: WorkReport, holder: string, backlog: Backlog): Promise<void> {
  const db = deps.store.workDb;
  const now = deps.now();
  if (!s.ephemeral && s.project && !s.transcript) {
    // hook 来时 transcript 还没落盘（Codex 常见）：按 session id 再找一次
    const found = locateTranscript(s.host, s.session_id);
    const ok = found ? allowedTranscript(s.host, found, s.session_id) : null;
    if (ok) {
      if (!opts.dryRun) intake.setTranscript(db, s, ok); // dry-run 不写库，只在内存里继续
      s = { ...s, transcript: ok };
    }
  }
  if (s.ephemeral || !s.project || !s.transcript) {
    report.windows.skipped++;
    return;
  }
  if (deps.store.sessionPurged(s.session_id)) {
    if (!opts.dryRun) intake.setSessionError(db, s, "purged");
    report.windows.skipped++;
    return;
  }
  if (!deps.registry.some((e) => e.name === s.project)) {
    if (!opts.dryRun) intake.setSessionError(db, s, "unregistered_project");
    report.windows.skipped++;
    return;
  }
  // §7.6：每次读之前对所有宿主过准入，库里记的路径不算可信（登记后可能被换成目录外符号链接等）；不过关记 source_unavailable、进度不动
  const file = allowedTranscript(s.host, s.transcript, s.session_id);
  if (!file) {
    report.windows.skipped++;
    if (!opts.dryRun) intake.setSessionError(db, s, "source_unavailable");
    return;
  }
  // 不改写库里的 transcript：§7.6 第 1 条，capture_sessions.transcript 保持登记时的路径，下一次压缩/恢复也不失效
  let turns: Turn[];
  let stripped = 0;
  let worker = false;
  try {
    const cleaned = cleanTranscript(s.host, file);
    if (cleaned.subagent) {
      if (!opts.dryRun) intake.markEphemeral(db, s);
      report.windows.skipped++;
      return;
    }
    // 只去掉 ab-used 行、不删轮次：旧进度可能正停在只有这一行的回复上
    turns = cleaned.turns.map((t) => (t.role === "assistant" ? { ...t, text: stripAbUsed(t.text) } : t));
    stripped = cleaned.stripped;
    worker = cleaned.worker;
    // 旧版把 Claude 压缩摘要当成一轮，处理进度可能停在它上面；现在它被跳过，进度换成它前面那一轮（两种模式都适用）
    const a = s.processed_anchor;
    if (a !== null && cleaned.aliases?.has(a) && !turns.some((t) => t.anchor === a)) {
      const to = cleaned.aliases.get(a) ?? null;
      if (!opts.dryRun && !intake.remapCheckpoint(db, s, a, to)) return; // 别的进程刚推进过，下次再说；预览只在内存里换
      s = { ...s, processed_anchor: to };
    }
  } catch {
    if (!opts.dryRun) intake.setSessionError(db, s, "source_unavailable");
    return;
  }
  if (!opts.dryRun && s.error_code === "source_unavailable") intake.setSessionError(db, s, null);
  const hitsByAnchor = new Map<string, Record<string, number>>();
  turns = turns.map((t) => {
    const r = sanitize(t.text);
    hitsByAnchor.set(t.anchor, r.hits as Record<string, number>);
    return { ...t, text: r.text };
  });
  if (!opts.dryRun && s.processed_anchor && intake.deferredWindows(db, s.host, s.session_id).length) {
    // 清理“进度已越过”的旧延后行。上面的进度来自启动时读的会话列表，可能已经过时（旧进程暂停期间另一进程接管租约、
    // --redo 后重新延后）。所以租约和当前进度都在短写事务里重读再判；租约已不在自己手里就抛错中止，一个行也不改。
    db.exec("BEGIN IMMEDIATE");
    try {
      holdsLease(db, holder, deps.now());
      const behind = intake.sessions(db, { host: s.host, session_id: s.session_id })[0]?.processed_anchor;
      if (behind) {
        for (const w of intake.deferredWindows(db, s.host, s.session_id)) {
          if (progressPassed(s.host, turns, behind, w.to_anchor)) intake.failSuperseded(db, w.window_id, deps.now());
        }
      }
      db.exec("COMMIT");
    } catch (e) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw e;
    }
  }
  if (deps.topic && s.host !== "opencode" && s.host !== "agy") return processTopicSession(deps, deps.topic, s, turns, stripped, hitsByAnchor, worker, opts, report, holder, backlog);
  const chunks = chunk(s.host, s.session_id, turns, s.processed_anchor, settled(s, now), intake.sessionCuts(db, s.host, s.session_id));
  if (chunks === "anchor_missing") {
    if (!opts.dryRun) intake.setSessionError(db, s, "source_unavailable");
    return;
  }
  if (opts.dryRun) {
    report.dry.push({ session: `${s.host}:${s.session_id}`, windows: chunks.length, chars: chunks.reduce((n, c) => n + c.chars, 0) });
    return;
  }
  const projectId = deps.projectId(s.project!);
  let row = s;
  const capped = opts.sweep && isBacklog(s);
  if (capped && chunks.length && backlog.left <= 0) {
    report.backlogLeft++;
    return;
  }
  for (const c of chunks.slice(0, MAX_WINDOWS_PER_SESSION_RUN)) {
    const prev = intake.getWindow(db, c.id);
    // 旧版向量故障和停用的日预算留下的延后，可以立即按新合同重做。
    if (prev?.state === "deferred" && prev.error_code !== "budget_exhausted" && prev.error_code !== "embed_unavailable" && !intake.deferDue(prev, deps.now())) break;
    if (capped && backlog.left <= 0) {
      report.backlogLeft++;
      break;
    }
    if (capped) backlog.left--;
    const receipt = intake.emptyReceipt();
    receipt.turns = c.turns.length;
    receipt.chars = c.chars;
    receipt.truncated = c.truncated;
    receipt.stripped = row.processed_anchor === null ? stripped : 0; // 去噪计数是整份 transcript 的，只记在首个窗口
    for (const t of c.turns) addHits(receipt.sanitizer, hitsByAnchor.get(t.anchor) ?? {});
    let adm: Admission;
    try {
      adm = await extractWindow(deps, c, row, projectId, receipt, report, worker);
    } catch (e) {
      const code: WorkError = e instanceof WorkFailure ? e.code : "network";
      // 密钥失效（401/403）和没配密钥一样：重试没用，不计失败次数，否则所有窗口 4 次后都被永久跳过（§12.6.6）
      const config = code === "no_config" || code === "no_key" || authFailed(e);
      // 额度/限流不算一次失败尝试：额度要几小时才恢复，不能因此把窗口判成失败、跳过这段内容
      const limited = code === "http_429";
      const after = e instanceof WorkFailure ? e.retryAfterMs : undefined;
      const until = limited && typeof after === "number" ? new Date(deps.now().getTime() + after) : undefined;
      const detail = failureDetail(e);
      problem(report, "窗口", `${row.host}:${row.session_id.slice(0, 8)} ${c.chars} 字 ${code}: ${detail}`);
      const terminal = intake.deferWindow(db, row, c, code, deps.now(), !config && !limited, until, detail);
      if (terminal) {
        // 用完重试次数：够大就对半拆开各自重试，不直接跳过这段内容；拆到不能再拆仍失败才是终态
        const at = splitPoint(c);
        if (at) {
          intake.splitWindow(db, row, c, at, detail, deps.now());
          report.split++;
          return processSession(deps, row, opts, report, holder, backlog);
        }
        deps.store.commit([], (tx) => intake.finishWindow(tx, row, c, "failed", code, receipt, deps.now(), detail));
        report.windows.failed++;
        row = { ...row, processed_anchor: c.to };
        continue;
      }
      report.windows.deferred++;
      break;
    }
    const fresh = intake.freshAdmissions(db, adm.keys, adm.legacyKeys);
    const appends = adm.appends.filter((_, i) => fresh[i]);
    const keys = adm.keys.filter((_, i) => fresh[i]);
    // receipt.dropped 已在前面累加了抽取自己的丢弃原因，这里只并入准入阶段的，不能整体覆盖
    const { dropped: admDropped, ...admReceipt } = adm.receipt;
    Object.assign(receipt, admReceipt);
    for (const [k, n] of Object.entries(admDropped)) receipt.dropped[k] = (receipt.dropped[k] ?? 0) + n;
    deps.store.commit(appends, (tx, ids) => {
      intake.recordCandidates(tx, keys.map((key, i) => ({ key, event_id: ids[i], window_id: c.id })));
      intake.finishWindow(tx, row, c, "done", null, receipt, deps.now());
    });
    intake.addReceipt(report.receipt, receipt);
    intake.setMeta(db, "last_success", deps.now().toISOString());
    report.windows.done++;
    row = { ...row, processed_anchor: c.to };
    intake.renewLease(db, holder, deps.now());
  }
}

// ---------- 话题结束时一步式沉淀（§8.6） ----------

const emptyAdmission = (): Admission => ({ appends: [], keys: [], legacyKeys: [], receipt: { proposals: 0, attached: 0, corrections: 0, unreconciled: 0, corroborated: 0, dropped: {} } });

/**
 * 写库事务里确认租约还在自己手里（顺便续期）。租约过期被别人接管（如 ab work --undo、另一个 ab work）后，
 * 暂停后恢复的旧进程不能再往库里写：抛错回滚整个窗口的写入。
 */
export function holdsLease(tx: DatabaseSync, holder: string, now: Date): void {
  if (!intake.renewLease(tx, holder, now)) throw new LeaseLostError("工作租约已被接管，本窗口不写库");
}

/** 租约被别的进程接管：调用方据此停手，和库写失败这类别的错误区分开。 */
export class LeaseLostError extends Error {}

/** 本次运行里已经撞上额度/限流的宿主：同一次运行不再给它发请求（窗口照常延后，到时再跑）。 */
const hostCooldown = new WeakMap<TopicDeps, Map<Host, string>>();

async function processTopicSession(
  deps: WorkDeps,
  t: TopicDeps,
  s: intake.SessionRow,
  turns: Turn[],
  stripped: number,
  hitsByAnchor: Map<string, Record<string, number>>,
  worker: boolean,
  opts: WorkOptions,
  report: WorkReport,
  holder: string,
  backlog: Backlog,
): Promise<void> {
  const db = deps.store.workDb;
  const now = deps.now();
  const ended = !!(s.ended_at && s.ended_at >= s.last_touch); // 结束后又有新 prompt（resume）就不算结束
  let idleTail = false;
  try {
    idleTail = now.getTime() - transcriptMtime(s) >= TOPIC_IDLE_MS;
  } catch {
    idleTail = false;
  }
  const cut = topicChunks(s.host, s.session_id, turns, s.processed_anchor, { marks: topicMarks(db, s.host, s.session_id), ended, idleTail });
  if (cut === "anchor_missing") {
    if (!opts.dryRun) intake.setSessionError(db, s, "source_unavailable");
    return;
  }
  if (opts.dryRun) {
    report.dry.push({ session: `${s.host}:${s.session_id}`, windows: cut.chunks.length, chars: cut.chunks.reduce((n, c) => n + c.chars, 0) });
    return;
  }
  bindTopicMarks(db, s.host, s.session_id, cut.bindings);
  const projectId = deps.projectId(s.project!);
  let row = s;
  const capped = opts.sweep && isBacklog(s);
  if (capped && cut.chunks.length && backlog.left <= 0) {
    report.backlogLeft++;
    return;
  }
  let cooldown = hostCooldown.get(t);
  if (!cooldown) hostCooldown.set(t, (cooldown = new Map()));
  for (const c of cut.chunks.slice(0, MAX_WINDOWS_PER_SESSION_RUN)) {
    const prev = intake.getWindow(db, c.id);
    if (prev?.state === "deferred" && prev.error_code !== "budget_exhausted" && !intake.deferDue(prev, deps.now())) break;
    const cool = cooldown.get(s.host) ?? intake.meta(db, `topic_cooldown:${s.host}`);
    if (cool && !intake.cooldownDue(cool, deps.now())) {
      report.windows.deferred++;
      break;
    }
    if (capped && backlog.left <= 0) {
      report.backlogLeft++;
      break;
    }
    if (capped) backlog.left--;
    const receipt = intake.emptyReceipt();
    receipt.turns = c.turns.length;
    receipt.chars = c.chars;
    receipt.truncated = c.truncated;
    receipt.stripped = row.processed_anchor === null ? stripped : 0;
    for (const x of c.turns) addHits(receipt.sanitizer, hitsByAnchor.get(x.anchor) ?? {});
    const wr: TopicWindowReport = {
      window_id: c.id,
      session: `${s.host}:${s.session_id}`,
      trigger: c.trigger,
      part: c.part,
      from: c.from,
      to: c.to,
      turns: c.turns.length,
      chars: c.chars,
      model: "",
      prompt_version: PROMPT_VERSION,
      ms: 0,
      outcome: "done",
      created: [],
      merges: [],
      skipped_known: 0,
    };
    const saveReport = () => {
      if (!report.topic) return;
      const i = report.topic.windows.findIndex((w) => w.window_id === wr.window_id);
      if (i >= 0) report.topic.windows[i] = wr;
      else report.topic.windows.push(wr);
      try {
        t.save?.(report.topic);
      } catch {
        /* 报告写不了不影响写库；撤销以 L1 为准（body.topic.run） */
      }
    };
    let adm: Admission & { meta: Map<string, TopicWindowReport["created"][number]> };
    try {
      adm = await onePassWindow(deps, t, c, row, projectId, receipt, worker, holder, wr);
    } catch (e) {
      const code: WorkError = e instanceof WorkFailure ? e.code : "network";
      const config = code === "no_config" || code === "no_key" || authFailed(e);
      // 额度/限流不算一次失败尝试：额度用完要等几小时，不能因此把话题判成终态失败丢掉（§8.6 第 6 点）
      const limited = code === "http_429";
      const after = e instanceof WorkFailure ? e.retryAfterMs : undefined;
      const until = limited && typeof after === "number" ? new Date(deps.now().getTime() + after) : undefined;
      if (limited) {
        // 记到 work_meta：之后几次 ab work（别的会话、下一轮 hook 拉起的）在恢复前也不再给这个宿主发请求。
        // 截止时间与窗口延后共用一个封顶：429 报的“八天后重置”不能把这个宿主锁住几天；没给重试时间时按一分钟试
        const cap = deps.now().getTime() + intake.MAX_DEFER_MS;
        const wanted = until?.getTime() ?? deps.now().getTime() + 60_000;
        const iso = new Date(Math.min(wanted, cap)).toISOString();
        cooldown.set(s.host, iso);
        intake.setMeta(db, `topic_cooldown:${s.host}`, iso);
      }
      const detail = failureDetail(e);
      problem(report, "窗口", `${row.host}:${row.session_id.slice(0, 8)} ${c.chars} 字 ${code}: ${detail}`);
      const terminal = intake.deferWindow(db, row, c, code, deps.now(), !config && !limited, until, detail);
      wr.error = sanitize(`${code}: ${(e as Error).message ?? ""}`).text.slice(0, 300);
      wr.outcome = terminal ? "failed" : "deferred";
      saveReport();
      if (terminal) {
        deps.store.commit([], (tx) => {
          holdsLease(tx, holder, deps.now());
          intake.finishWindow(tx, row, c, "failed", code, receipt, deps.now(), detail);
        });
        report.windows.failed++;
        row = { ...row, processed_anchor: c.to };
        continue;
      }
      report.windows.deferred++;
      break;
    }
    const fresh = intake.freshAdmissions(db, adm.keys, adm.legacyKeys);
    const appends = adm.appends.filter((_, i) => fresh[i]);
    const keys = adm.keys.filter((_, i) => fresh[i]);
    wr.skipped_known = adm.keys.length - keys.length;
    // receipt.dropped 已在前面累加了抽取自己的丢弃原因，这里只并入准入阶段的，不能整体覆盖
    const { dropped: admDropped, ...admReceipt } = adm.receipt;
    Object.assign(receipt, admReceipt);
    for (const [k, n] of Object.entries(admDropped)) receipt.dropped[k] = (receipt.dropped[k] ?? 0) + n;
    const ids = deps.store.commit(appends, (tx, ids) => {
      holdsLease(tx, holder, deps.now());
      intake.recordCandidates(tx, keys.map((key, i) => ({ key, event_id: ids[i], window_id: c.id })));
      intake.finishWindow(tx, row, c, "done", null, receipt, deps.now());
    });
    keys.forEach((k, i) => {
      const m = adm.meta.get(k);
      if (m) wr.created.push({ ...m, id: ids[i] });
    });
    saveReport();
    intake.addReceipt(report.receipt, receipt);
    intake.setMeta(db, "last_success", deps.now().toISOString());
    report.windows.done++;
    row = { ...row, processed_anchor: c.to };
    intake.renewLease(db, holder, deps.now());
  }
}

/**
 * 一个话题窗口：宿主子模型读话题 + 背景 + 《好记忆的标准》 + 附近已有记忆，一次给出 new / merge / 不记。
 * new 直接写正式库（未确认、origin=extract、可撤销）；merge 不改目标、不写库，只进运行报告（见 §8.6 实现说明）。
 */
async function onePassWindow(
  deps: WorkDeps,
  t: TopicDeps,
  c: TopicChunk,
  s: intake.SessionRow,
  projectId: string,
  receipt: intake.Receipt,
  worker: boolean,
  holder: string,
  wr: TopicWindowReport,
): Promise<Admission & { meta: Map<string, TopicWindowReport["created"][number]> }> {
  const meta = new Map<string, TopicWindowReport["created"][number]>();
  if (!hasExtractableSignal(c.turns)) {
    receipt.no_signal += 1;
    wr.outcome = "no_signal";
    return { ...emptyAdmission(), meta };
  }
  const chat = t.chatFor(s.host);
  if ("error" in chat) throw new WorkFailure(chat.error, chat.message);
  wr.model = chat.model;
  const neighbors = await prefetchNeighbors(deps, c.turns, [projectId]);
  const win: ExtractWindow = { turns: c.turns, context: c.context, ...(worker ? { worker: true } : {}) };
  const messages = buildOnePassMessages(win, projectContext(deps, s.project, projectId), neighbors);
  const db = deps.store.workDb;
  const beat = setInterval(() => intake.renewLease(db, holder, deps.now()), TOPIC_HEARTBEAT_MS);
  beat.unref?.();
  const t0 = Date.now();
  let r;
  try {
    r = await chat.chat(messages, { json: true });
  } finally {
    clearInterval(beat);
    wr.ms = Date.now() - t0;
  }
  intake.spend(db, deps.now(), 1, r.tokens);
  receipt.tokens += r.tokens;
  const parsed = parseOnePass(r.message.content, neighbors);
  if (!parsed) throw new WorkFailure("invalid_output", "一步式输出不是合法 JSON（缺 items 数组）");
  const invalidN = Object.values(parsed.invalid).reduce((a, b) => a + (b ?? 0), 0);
  receipt.candidates += parsed.items.length + invalidN;
  for (const [k, n] of Object.entries(parsed.invalid)) receipt.dropped[k] = (receipt.dropped[k] ?? 0) + (n ?? 0);
  if (invalidN) wr.invalid = parsed.invalid as Record<string, number>;
  const props = deps.store.project().props;
  for (const it of parsed.items.filter((x) => x.action === "merge")) {
    const target = props.get(it.into!);
    wr.merges.push({ into: it.into!, into_confirmed_by_user: target?.confirmed_by === "user", text: sanitize(it.text).text, reason: sanitize(it.reason).text });
  }
  const news = parsed.items.filter((x) => x.action === "new").map((it) => ({ ...it, text: sanitize(it.text).text, scenario: sanitize(it.scenario).text, why: it.why ? sanitize(it.why).text : null, reason: sanitize(it.reason).text }));
  const vecs = news.length ? await embedOrDefer(deps.embedder, news.map((x) => x.text)) : [];
  const out = emptyAdmission();
  const kept: Float32Array[] = [];
  const lastTs = [...c.turns].reverse().find((x) => x.ts)?.ts;
  const prov: Omit<TopicProvenance, "class"> = { run: t.run, window_id: c.id, trigger: c.trigger, from: c.from, to: c.to, part: c.part };
  news.forEach((it, i) => {
    // 同一窗口两条讲同一件事只留第一条
    if (kept.some((v) => cosine(v, vecs[i]) >= SAME_WINDOW_DUP_SIM)) {
      receipt.merged++;
      return;
    }
    kept.push(vecs[i]);
    // 模型说 new，但库里有高相似条目（不论模型看没看过）：不由向量自动合并，标关系未判定交给用户（§9.4.4，与抽取器同规则）
    const hits = deps.store.nearestByVector(vecs[i], projectId, RECHECK_TOP, DUP_CHECK_SIM);
    const unreconciled = hits.length > 0;
    const body: RememberBody = {
      model: r.model ?? chat.model,
      prompt_version: PROMPT_VERSION,
      kind: it.kind,
      text: it.text,
      ...(it.why ? { why: it.why } : {}),
      trigger: it.scenario,
      source: {
        host: s.host,
        session_id: s.session_id,
        transcript: s.transcript,
        anchor: c.to,
        summary: `话题沉淀（ab work，${c.trigger}）：${it.scenario}`.slice(0, 120),
      },
      confirmed: false,
      origin: "extract",
      // 一步式输出没有逐字引文（eval 07 的原提示词和 §8.7 的 V1 都不要引文），不能声称"用户原话"：一律记 agent 推断
      basis: "agent_inference",
      evidence: [],
      window_id: c.id,
      relation: { type: "new", target: null },
      ...(lastTs ? { said_at: lastTs } : {}),
      ...(it.guidance ? { guidance: true } : {}),
      value: { scenario: it.scenario, flags: [] },
      topic: { ...prov, class: it.class },
      ...(unreconciled ? { unreconciled: true } : {}),
    };
    const key = sha256(`${c.id}|${it.kind}|${it.text.replace(/\s+/g, " ").trim()}`);
    out.appends.push({ kind: "remember", project_id: projectId, session_id: s.session_id, target_id: null, body });
    out.keys.push(key);
    out.legacyKeys.push(undefined);
    meta.set(key, { id: "", kind: it.kind, text: it.text, scenario: it.scenario, reason: it.reason, unreconciled });
    if (unreconciled) out.receipt.unreconciled++;
    else out.receipt.proposals++;
  });
  return { ...out, meta };
}

/** 第 2 层覆盖水位在 work_meta 里的键：L1 最大 seq，第一次运行时记下，之后不再变（§9.4.5 2026-12-01 修订）。 */
export const RELATE_WATERMARK_KEY = "relate_watermark_seq";

/**
 * 水位之前从没判过的存量不由 worker 自动判，由数据线用回填命令在副本上演练后再跑正式库；
 * 不设这道线，覆盖放开当天 worker 会把几千条存量自动判一遍。已有水位不动。
 */
export function ensureRelateWatermark(store: Store): void {
  const db = store.workDb;
  if (intake.meta(db, RELATE_WATERMARK_KEY) !== null) return;
  const max = db.prepare("SELECT COALESCE(MAX(seq), 0) AS max FROM events").get() as { max: number };
  intake.setMeta(db, RELATE_WATERMARK_KEY, String(max.max));
}

/**
 * 待判关系的条目：active、非话题沉淀，不限来源和确认状态；满足其一才进：
 * - 从没判过，且写入在覆盖水位之后（"new"）；
 * - 判过且判定时记了内容指纹，而内容现在变了（"changed"，比如 detail 补了正文）。
 * 近邻是同范围余弦 ≥ RELATE_SIM 的 active 条目，不限来源和确认状态，用户用 ab relate 裁决过的对不再判。
 * 每对只判一次：新条目不以"同一轮待判或已判过、seq 比自己大、且看得到本条"的条目为目标（轮到它们时已经以本条为目标判过了）。
 * 没有水位（从没跑过 ab work）时没有"新"条目，只剩内容变了的。
 *
 * 回填（ab relate --backfill，A3）：不看水位，从没判过、或判过但没记内容指纹的都算"新"，"内容变了"不算；
 * `projectId` 只限制主语所在的项目，近邻规则不变。
 */
export function relateTodo(store: Store, backfill?: { projectId?: string }): RelateItem[] {
  const watermark = backfill ? -Infinity : Number(intake.meta(store.workDb, RELATE_WATERMARK_KEY) ?? Infinity);
  const proj = store.project();
  const userPairs = new Set(proj.relations.filter((r) => r.source === "user").map((r) => pairKey(r.ids[0], r.ids[1])));
  const why = new Map<string, "new" | "changed">();
  // 话题沉淀写的条目不进关系判定：判成重复会给旧条目追加来源并归档本条，这一步整次撤销撤不回（§8.6 第 12 点）；它们和库里高相似时已标"关系未判定"交给用户
  for (const p of proj.props.values()) {
    if (p.state !== "active" || p.topic_run) continue;
    if (!p.judged || (backfill && p.judged.input === null)) {
      if (p.seq > watermark) why.set(p.id, "new");
    } else if (!backfill && p.judged.input !== null && p.judged.input !== relateInput(p)) {
      why.set(p.id, "changed");
    }
  }
  const items: RelateItem[] = [];
  for (const p of [...proj.props.values()].filter((x) => why.has(x.id)).sort((a, b) => a.seq - b.seq)) {
    if (backfill?.projectId !== undefined && p.project_id !== backfill.projectId) continue;
    const ns = store.neighbors(p.id);
    if (!ns) continue;
    const near = ns.filter((n) => {
      if (n.similarity < RELATE_SIM || userPairs.has(pairKey(p.id, n.prop.id))) return false;
      // 后来者看得到本条才会来判它：后写入的全局条目看不到项目条目，这一对只能由本条判
      const turnComesLater = why.get(p.id) === "new" && n.prop.seq > p.seq && inProjectScope(n.prop, p) && (why.has(n.prop.id) || n.prop.judged !== null);
      return !turnComesLater;
    });
    if (near.length) items.push({ prop: p, neighbors: near.slice(0, RELATE_TOP).map((n) => n.prop) });
  }
  return items;
}

interface RelatePassResult {
  /** 这一轮写下结论的条目数。 */
  judged: number;
  /** 模型、向量、租约或这一批出错：待判还在，不能当成判完。 */
  errored: boolean;
  /** 撞上排空的墙钟上限。 */
  capped: boolean;
}

type RelateChat = { chat: Chat; model: string };
type RelateVerdicts = ReturnType<typeof parseRelate>;

export const LEASE_LOST_TEXT = "工作租约已被别的进程接管，这一轮停止判定，不写库";

/**
 * 向量一批批算到没有积压。syncVectors 单次最多 200 条，没算向量的新条目 relateTodo 会跳过：
 * 只算一批就去判，会把"没轮到"误当成"没有待判"。没排空前返回 capped / errored，调用方不能推进已处理水位。
 * 出错和没进展的原因交给 onProblem 记；ab themes --backfill 也复用这一步。
 */
export async function syncVectorsToEnd(deps: Pick<WorkDeps, "store" | "now">, embedder: Embedder, holder: string, onProblem: (text: string) => void, deadline?: Date): Promise<"ready" | "capped" | "errored"> {
  for (;;) {
    let sync;
    let failure: unknown = null;
    try {
      sync = await deps.store.syncVectors(embedder, embedder.model!);
    } catch (e) {
      failure = e;
    }
    // 失租优先于向量失败：向量请求期间被接管，旧进程不能带着普通错误继续去做巡检维护
    if (!intake.renewLease(deps.store.workDb, holder, deps.now())) throw new LeaseLostError(LEASE_LOST_TEXT);
    if (!sync) {
      onProblem(`向量没更新，这一轮没判: ${failureDetail(failure)}`);
      return "errored";
    }
    if (sync.pending === 0) return "ready";
    if (sync.embedded === 0) {
      onProblem(`向量没有进展，还有 ${sync.pending} 条没算，这一轮没判`);
      return "errored";
    }
    if (deadline && deps.now() >= deadline) return "capped";
  }
}

/** 判一批：调模型、记额度、解析结论。模型出错返回 null（原因已记进 problems）；回来时租约已被接管抛 LeaseLostError。 */
async function judgeBatch(deps: WorkDeps, chat: RelateChat, report: WorkReport, holder: string, batch: RelateItem[]): Promise<{ verdicts: RelateVerdicts; model: string } | null> {
  const db = deps.store.workDb;
  // 关系判定可能落到备用渠道：记下这一批真正回话的模型名
  let model = chat.model;
  let verdicts;
  let failure: unknown = null;
  try {
    const r = await chat.chat(buildRelateMessages(batch), { json: true });
    if (r.model) model = r.model;
    intake.spend(db, deps.now(), 1, r.tokens);
    verdicts = parseRelate(parseJsonLoose(r.message.content), batch);
  } catch (e) {
    failure = e;
  }
  // 失租优先于模型失败：旧进程的任何结论、任何后续写入都不再认
  if (!intake.renewLease(db, holder, deps.now())) throw new LeaseLostError(LEASE_LOST_TEXT);
  if (failure) {
    report.relate.errors++;
    problem(report, "关系判定", `${batch.length} 条这一批没判（${batch.map((b) => b.prop.id.slice(0, 8)).join("、")}）: ${failureDetail(failure)}`);
    return null;
  }
  return { verdicts: verdicts!, model };
}

export interface RecheckStats {
  /** 复核了多少次（每个 duplicate / supersedes 结论一次）。 */
  asked: number;
  /** 复核维持了批量结论。 */
  kept: number;
  /** 复核改判了批量结论；复核调用失败降为 unsure 也算改判。 */
  changed: number;
  /** changed 里有多少是复核调用报错或回复读不出。 */
  failed: number;
  /** 复核调用花掉的 token，用来算额外占比。 */
  tokens: number;
}

export const emptyRecheckStats = (): RecheckStats => ({ asked: 0, kept: 0, changed: 0, failed: 0, tokens: 0 });

export const formatRecheck = (s: RecheckStats): string => `复核 ${s.asked} 次、维持 ${s.kept} 次、改判 ${s.changed} 次`;

/** 复核一对之后对整批的决定：继续本批；放弃本批（这一批的结论都不提交，主语留在待判，后批照常）；停止后批（整体故障，不再发新批）。 */
export const RECHECK_DECISIONS = ["continue", "abandon-batch", "stop"] as const;
export type RecheckDecision = (typeof RECHECK_DECISIONS)[number];

/** 带停发对象的复核（回填）的结果：继续本批时带着复核后的结论，放弃或停止时本批没有可提交的结论。 */
export type RecheckOutcome = { decision: "continue"; verdicts: RelateVerdicts } | { decision: "abandon-batch" | "stop" };

/**
 * 对一个批量结论单独复核一次：发出时记调用，收到用量后记 token，回来验租（被接管抛 LeaseLostError，旧进程的结论不再认），更新统计。
 * 有停发对象（回填）时：整体故障（鉴权、限流、传输全败）结论不能降成 unsure 写下去，决定"stop"；
 * 复核请求本身被拒 413（这一对请求太大，初判能发不代表复核也能发）决定"abandon-batch"：不能让它降成可提交的 unsure，也不是渠道故障。
 * 后台普通单对（没有停发对象）失败照旧按 unsure 写，决定恒为"continue"。
 */
async function recheckPair(deps: Pick<WorkDeps, "store" | "now">, chat: RelateChat, holder: string, item: RelateItem, v: RelateVerdict, stats: RecheckStats, onFailure: (text: string) => void, gate?: FailureGate): Promise<{ verdict: RelateVerdict; decision: RecheckDecision }> {
  const db = deps.store.workDb;
  // 发出一次记一次调用（额度和报告计数同一时刻），收到用量后累计 token，再验租：失租抛错时报告也不漏这一次
  intake.spend(db, deps.now(), 1, 0);
  stats.asked++;
  const checked = await confirmCostly(chat.chat, item.prop, v);
  if (checked.replied) intake.spend(db, deps.now(), 0, checked.tokens);
  stats.tokens += checked.tokens;
  if (checked.kept) stats.kept++;
  else stats.changed++;
  if (checked.failed) stats.failed++;
  // 失租优先于复核结论：旧进程的任何结论都不再认
  if (!intake.renewLease(db, holder, deps.now())) throw new LeaseLostError(LEASE_LOST_TEXT);
  const pair = `[${item.prop.id.slice(0, 8)}→${v.target!.id.slice(0, 8)}]`;
  const tooLarge = gate !== undefined && checked.failed && checked.error instanceof WorkFailure && checked.error.status === 413;
  if (tooLarge) onFailure(`${pair} 复核请求被拒（HTTP 413，请求太大），这一批的结论不提交、主语留在待判: ${failureDetail(checked.error)}`);
  else if (checked.failed) onFailure(`${pair} ${checked.verdict.reason}`);
  if (gate) {
    if (checked.failed) gate.failed(checked.error);
    else gate.succeeded();
    if (gate.stopped) return { verdict: checked.verdict, decision: "stop" };
  }
  return { verdict: checked.verdict, decision: tooLarge ? "abandon-batch" : "continue" };
}

/**
 * 判一批和提交一批之间：批量结论里的 duplicate / supersedes 各自单对复核，用复核结论替换（设计 §9.4.5 2026-12-02）。
 * 复核失败按 unsure 写，不重试；带停发对象的调用方（回填）按 recheckPair 的决定放弃本批或停止后批。
 * ab work 的关系判定和 ab relate --backfill 共用这一步。
 */
export async function recheckCostly(deps: Pick<WorkDeps, "store" | "now">, chat: RelateChat, holder: string, batch: RelateItem[], verdicts: RelateVerdicts, stats: RecheckStats, onFailure: (text: string) => void): Promise<RelateVerdicts>;
export async function recheckCostly(deps: Pick<WorkDeps, "store" | "now">, chat: RelateChat, holder: string, batch: RelateItem[], verdicts: RelateVerdicts, stats: RecheckStats, onFailure: (text: string) => void, gate: FailureGate): Promise<RecheckOutcome>;
export async function recheckCostly(
  deps: Pick<WorkDeps, "store" | "now">,
  chat: RelateChat,
  holder: string,
  batch: RelateItem[],
  verdicts: RelateVerdicts,
  stats: RecheckStats,
  onFailure: (text: string) => void,
  gate?: FailureGate,
): Promise<RelateVerdicts | RecheckOutcome> {
  const settled: RelateVerdicts = [];
  for (let k = 0; k < batch.length; k++) {
    const vs = verdicts[k];
    if (!vs || !vs.some((v) => isCostly(v.outcome))) {
      settled.push(vs);
      continue;
    }
    const replaced: RelateVerdict[] = [];
    for (const v of vs) {
      if (!isCostly(v.outcome)) {
        replaced.push(v);
        continue;
      }
      // 回填：别的批或前一次复核已判定渠道整体故障，不再发新复核，这一批整批放弃（未提交的主语留在待判）
      if (gate?.stopped) return { decision: "stop" };
      const step = await recheckPair(deps, chat, holder, batch[k], v, stats, onFailure, gate);
      if (step.decision !== "continue") return { decision: step.decision };
      replaced.push(step.verdict);
    }
    settled.push(settleQuestion(replaced));
  }
  return gate ? { decision: "continue", verdicts: settled } : settled;
}

/** 一批的结论逐条落库；每条提交时在事务里复核租约，被接管就抛 LeaseLostError，旧进程一条都不再写。返回写下结论的条数，errored 表示有条没拿到结论。 */
function commitBatch(deps: WorkDeps, report: WorkReport, holder: string, batch: RelateItem[], batchVerdicts: { verdicts: RelateVerdicts; model: string }): { judged: number; errored: boolean } {
  const { verdicts, model } = batchVerdicts;
  let judged = 0;
  let errored = false;
  for (let k = 0; k < batch.length; k++) {
    const vs = verdicts[k];
    if (!vs) {
      report.relate.errors++;
      errored = true;
      problem(report, "关系判定", `[${batch[k].prop.id.slice(0, 8)}] 模型的回复里没有这一条的结论`);
      continue;
    }
    // 同一批里前面的结论可能已经归档了本条或目标：以当前投影为准，目标不在了的那条留到下次
    const props = deps.store.project().props;
    const p = props.get(batch[k].prop.id);
    if (!p || p.state !== "active") continue;
    const live = vs.filter((v) => !v.target || props.get(v.target.id)?.state === "active");
    if (!live.length) continue;
    // 已确认的条目也判，但模型的建议到不了它：applyVerdicts 和 fold 保证只记关系、不归档不替代（§9.4.5 2026-12-01 修订）
    const { appends, applied } = applyVerdicts(p, live.map((v) => ({ ...v, target: v.target ? props.get(v.target.id)! : null })), model, {
      mode: "absorb-new",
      corroborate: (np, t, basis) => corroborationConfirm(t, { source: np.source, basis, evidence: np.evidence }),
    }, modelRelatedAmong(p, batch[k].neighbors, deps.store.project().relations), shownIds(batch[k]), deps.store.project().relations);
    deps.store.commit(appends, (tx) => holdsLease(tx, holder, deps.now()));
    judged++;
    for (const a of applied) {
      if (a.corroborated) report.relate.corroborated++;
      report.relate[a.outcome]++;
    }
  }
  return { judged, errored };
}

/** 关系判定第 2 层：重复（两端都未确认才并）→ 来源并入旧条目并归档本条（可 reactivate 撤销）；补充 / 无关 → 解除关系未判定；冲突 → 待确认纠正；拿不准 → 照旧。 */
async function relatePass(deps: WorkDeps, report: WorkReport, holder: string, deadline?: Date): Promise<RelatePassResult> {
  const { chat, embedder } = deps;
  // 模型或 embedding 不可用时待判留着：排空模式要把它当"出错"，不能当"判完了"去清标记；原因写进 problems
  if ("error" in chat || !embedder) {
    report.relate.errors++;
    problem(report, "关系判定", "error" in chat ? `模型不可用: ${chat.message}` : "向量服务不可用，没法找近邻");
    return { judged: 0, errored: true, capped: false };
  }
  const vectors = await syncVectorsToEnd(deps, embedder, holder, (text) => {
    report.relate.errors++;
    problem(report, "关系判定", text);
  }, deadline);
  if (vectors !== "ready") return { judged: 0, errored: vectors === "errored", capped: vectors === "capped" };

  const todo = relateTodo(deps.store);
  const result: RelatePassResult = { judged: 0, errored: false, capped: false };
  for (let i = 0, calls = 0; i < todo.length && calls < MAX_RELATE_CALLS_PER_RUN; i += RELATE_BATCH, calls++) {
    if (deadline && deps.now() >= deadline) {
      result.capped = true;
      break;
    }
    const batch = todo.slice(i, i + RELATE_BATCH);
    const judgedBatch = await judgeBatch(deps, chat, report, holder, batch);
    if (!judgedBatch) {
      result.errored = true;
      break;
    }
    const rechecked = await recheckCostly(deps, chat, holder, batch, judgedBatch.verdicts, report.recheck, (text) => problem(report, "关系判定", text));
    const committed = commitBatch(deps, report, holder, batch, { verdicts: rechecked, model: judgedBatch.model });
    result.judged += committed.judged;
    if (committed.errored) result.errored = true;
  }
  return result;
}

type ThemeVerdicts = ReturnType<typeof parseThemes>;

/** 判一批主题归属：调模型、记额度、解析回复。模型出错返回 null（原因已记进 problems）；回来时租约已被接管抛 LeaseLostError。 */
async function judgeThemeBatch(deps: WorkDeps, chat: RelateChat, report: WorkReport, holder: string, items: ThemeItem[]): Promise<{ verdicts: ThemeVerdicts; model: string } | null> {
  const db = deps.store.workDb;
  let model = chat.model;
  let verdicts;
  let failure: unknown = null;
  try {
    const r = await chat.chat(buildThemeMessages(items), { json: true });
    if (r.model) model = r.model;
    intake.spend(db, deps.now(), 1, r.tokens);
    verdicts = parseThemes(parseJsonLoose(r.message.content), items);
  } catch (e) {
    failure = e;
  }
  // 失租优先于模型失败：旧进程的任何结论、任何后续写入都不再认
  if (!intake.renewLease(db, holder, deps.now())) throw new LeaseLostError(LEASE_LOST_TEXT);
  if (failure) {
    report.theme.errors++;
    problem(report, "主题归属", `${items.length} 条这一批没判（${items.map((b) => b.prop.id.slice(0, 8)).join("、")}）: ${failureDetail(failure)}`);
    return null;
  }
  return { verdicts: verdicts!, model };
}

/**
 * 一批的结论逐条落库；每条提交时在事务里复核租约，被接管就抛 LeaseLostError。errored 表示有条没拿到结论。
 * 同一批里更早的提交改了这条主语看得到的主题或归属（提示词里没有刚开的主题）：旧答案作废，条目放进 deferred，下一批用最新候选重判。
 */
function commitThemeBatch(deps: WorkDeps, report: WorkReport, holder: string, items: ThemeItem[], judged: { verdicts: ThemeVerdicts; model: string }): { judged: number; errored: boolean; deferred: string[] } {
  let count = 0;
  let errored = false;
  const deferred: string[] = [];
  items.forEach((item, k) => {
    const verdict = judged.verdicts[k];
    if (!verdict) {
      report.theme.errors++;
      errored = true;
      problem(report, "主题归属", `[${item.prop.id.slice(0, 8)}] 模型的回复里没有这一条的合格结论`);
      return;
    }
    const proj = deps.store.project();
    if (themeViewChanged(deps.store, proj, item)) {
      deferred.push(item.prop.id);
      return;
    }
    const plan = planThemeAppends(proj, item, verdict, judged.model);
    if (!plan) return;
    deps.store.commit(plan.appends, (tx) => holdsLease(tx, holder, deps.now()));
    count++;
    report.theme.judged++;
    report.theme.created += plan.created.length;
    report.theme.joined += plan.joined;
    report.theme.left += plan.left;
  });
  return { judged: count, errored, deferred };
}

/**
 * 主题归属判定（B1，设计 §5.7"主题与成员"）：关系判定之后，同一租约里给新增或内容变更、已判过关系的条目归主题。
 * 每批现读待判和上下文，前一批开的主题后一批看得到；同一批里看不到的靠 commitThemeBatch 作废旧答案、下一批重判。
 * ab relate --backfill 判出的存量不在这里判（backgroundThemeTodo），留给 ab themes --backfill。
 */
async function themePass(deps: WorkDeps, report: WorkReport, holder: string, deadline?: Date): Promise<RelatePassResult> {
  const { chat } = deps;
  const result: RelatePassResult = { judged: 0, errored: false, capped: false };
  if ("error" in chat) {
    report.theme.errors++;
    problem(report, "主题归属", `模型不可用: ${chat.message}`);
    return { ...result, errored: true };
  }
  const attempted = new Set<string>();
  // 关系判定不会来的新条目（孤立，或近邻都是后来者且已判过）直接判主题；关系判定上线前的存量仍留给 ab themes --backfill
  const watermark = Number(intake.meta(deps.store.workDb, RELATE_WATERMARK_KEY) ?? Infinity);
  const memo = new Map<string, boolean>();
  const isolated = (p: Proposition) => relateWontCome(deps.store, deps.store.project(), p, memo, true);
  for (let calls = 0; calls < MAX_RELATE_CALLS_PER_RUN; calls++) {
    if (deadline && deps.now() >= deadline) {
      result.capped = true;
      break;
    }
    const proj = deps.store.project();
    const batch = takeThemeBatch(backgroundThemeTodo(proj, isolated, watermark).filter((p) => !attempted.has(p.id)), THEME_BATCH);
    if (!batch.length) break;
    batch.forEach((p) => attempted.add(p.id));
    const tv = themeVectors(deps.store, proj);
    const built = batch.map((p) => buildThemeItem(deps.store, proj, p, tv));
    // 明显孤立的不问模型，直接记孤立记号；不占模型调用
    const lone = built.filter(obviouslyIsolated);
    if (lone.length) {
      const committed = commitThemeBatch(deps, report, holder, lone, { verdicts: lone.map(() => ISOLATED_VERDICT), model: ISOLATED_MODEL });
      committed.deferred.forEach((id) => attempted.delete(id));
      result.judged += committed.judged;
    }
    const items = built.filter((item) => !obviouslyIsolated(item));
    if (!items.length) {
      calls--; // 这一轮没问模型，不占调用上限
      continue;
    }
    const judged = await judgeThemeBatch(deps, chat, report, holder, items);
    if (!judged) {
      result.errored = true;
      break;
    }
    const committed = commitThemeBatch(deps, report, holder, items, judged);
    committed.deferred.forEach((id) => attempted.delete(id));
    result.judged += committed.judged;
    if (committed.errored) result.errored = true;
  }
  return result;
}

/**
 * 知识版本（B2，设计 §5.7"知识版本（原句）"）：主题归属判完之后，给每个脏主题重算原句知识，按主题逐个短事务，
 * 每个事务里验租、事务前后各续一次租（失租抛 LeaseLostError，旧进程什么都不再写），主题之间查墙钟上限。
 * 批量运行建立、从没有过知识的存量主题不在这里做（backgroundKnowledgeTodo），留给 ab knowledge --build。
 * 配了标题模型（deps.titler，单 63）时：一个脏主题算出来要出**新版**才调一次它（只写核对事件的不调），调用在写事务外面——
 * 先读投影快照、调模型，再进写事务重新算草稿，basis 和 groups 和快照一致才写；不一致丢掉这次结果、主题保持脏、下一轮再来。
 * 模型失败或解析不过照常写原句新版（标题沿用，计一次失败）；剩余时间不够跑完一次调用就不发起、也不写这个主题（保持脏，
 * 否则写了不带新标题的版，要点以后不再变，标题就永远旧了），其余主题照常。
 * 返回的 judged 恒为 0：知识版本不产生新的关系或归属待判，不触发下一轮。校验不过的主题算 errored（原句方式下是 bug，留标记不空转）。
 */
async function titleAndSummary(
  store: WorkDeps["store"],
  titler: Titler,
  work: NonNullable<ReturnType<typeof titleWork>>,
  holder: string,
  now: () => Date,
): Promise<{ title: { change: TitleChange; snapshot: DraftSnapshot }; summary?: { change: SummaryChange; snapshot: DraftSnapshot } }> {
  const stats0 = { ...titler.stats };
  const eligible = summarizableMembers(work.members);
  const [titled, summarized] = await Promise.all([
    titler.title(work.title, work.members.map(memberOf)),
    eligible.length >= SUMMARY_MIN_MEMBERS ? titler.summarize(work.title, eligible.map(memberOf)) : Promise.resolve(null),
  ]);
  intake.spend(store.workDb, now(), titler.stats.calls - stats0.calls, titler.stats.tokens - stats0.tokens); // 只记录，不拦截
  holdsLease(store.workDb, holder, now());
  const title = { change: titled.ok ? { value: titled.value, by: titler.by } : ({ failed: true } as const), snapshot: work.snapshot };
  return { title, ...(summarized?.ok ? { summary: { change: { lines: summarized.value, by: titler.summaryBy }, snapshot: work.snapshot } } : {}) };
}

function recordKnowledgeResult(report: WorkReport, themeId: string, published: KnowledgeResult, title?: { change: TitleChange }): boolean {
  if (published.outcome === "version") report.knowledge.derived++;
  if (published.outcome === "version" && title && "value" in title.change) report.knowledge.retitled++;
  if (published.outcome === "version" && title && "failed" in title.change) report.knowledge.titleFailed++;
  if (published.outcome === "check") report.knowledge.checked++;
  if (published.outcome === "stale") report.knowledge.stale++;
  if (published.outcome !== "rejected") return false;
  report.knowledge.rejected++;
  problem(report, "知识版本", `[${themeId}] 校验没过，没写新版: ${published.missing.slice(0, 3).join("；")}`);
  return true;
}

async function knowledgePass(deps: WorkDeps, report: WorkReport, holder: string, deadline?: Date): Promise<RelatePassResult> {
  const result: RelatePassResult = { judged: 0, errored: false, capped: false };
  const titler = deps.titler ?? null;
  if (deps.titlerError) problem(report, "知识版本", `标题和总结模型不可用，这次不改标题也不写总结: ${deps.titlerError}`);
  for (const theme of backgroundKnowledgeTodo(deps.store.project())) {
    if (deadline && deps.now() >= deadline) {
      result.capped = true;
      break;
    }
    // 每次提交前后各续一次租：提交前被接管就不写；提交（和计数）之后被接管，下一个主题不再写，旧进程停手
    holdsLease(deps.store.workDb, holder, deps.now());
    let title: { change: TitleChange; snapshot: DraftSnapshot } | undefined;
    let summary: { change: SummaryChange; snapshot: DraftSnapshot } | undefined;
    const work = titler ? titleWork(deps.store.project(), theme.id) : null;
    if (titler && work) {
      if (deadline && deadline.getTime() - deps.now().getTime() < titler.timeoutMs) {
        result.capped = true;
        continue;
      }
      const changes = await titleAndSummary(deps.store, titler, work, holder, deps.now);
      title = changes.title;
      summary = changes.summary;
    }
    const published = publishKnowledge(deps.store, theme.id, {
      fence: (tx) => holdsLease(tx, holder, deps.now()),
      ...(title ? { title } : {}),
      ...(summary ? { summary } : {}),
    });
    if (recordKnowledgeResult(report, theme.id, published, title)) result.errored = true;
    holdsLease(deps.store.workDb, holder, deps.now());
  }
  return result;
}

/** 关系判定接主题归属再接知识版本：前一步这一轮还有新判的、出错或撞上限，就先不进下一步（下一步读的是前一步完整的结果）。 */
async function relateThenThemes(deps: WorkDeps, report: WorkReport, holder: string, deadline?: Date): Promise<RelatePassResult> {
  const related = await relatePass(deps, report, holder, deadline);
  if (related.judged > 0 || related.errored || related.capped) return related;
  const themed = await themePass(deps, report, holder, deadline);
  if (themed.judged > 0 || themed.errored || themed.capped) return themed;
  return knowledgePass(deps, report, holder, deadline);
}

/** 这次改动之前留下的「证据不足」没有次数，按已经重复过算，等满 8 天。 */
function inconclusiveTries(outcome: string): number {
  if (outcome === "inconclusive") return VERIFY_BACKOFF_DAYS.length;
  return Number(/^inconclusive:(\d+)$/.exec(outcome)?.[1] ?? 0);
}

function verifyWaitMs(outcome: string): number {
  const n = inconclusiveTries(outcome);
  const days = VERIFY_BACKOFF_DAYS[Math.min(Math.max(n, 1), VERIFY_BACKOFF_DAYS.length) - 1];
  return days * 86_400_000;
}

/** 没出错的核验还要不要再花一次（§12.6.12）。出错的不跳过。 */
export function skipVerify(last: { head: string; outcome: string; at: string } | undefined, head: string, now: Date): boolean {
  if (!last || last.outcome.startsWith("error:")) return false;
  if (skipQueuedVerify(last, head, now)) return true;
  if (last.outcome === "inconclusive" || last.outcome.startsWith("inconclusive:")) return false;
  return now.getTime() - Date.parse(last.at) < VERIFY_RECHECK_MS;
}

/** 入队只受无法核验、同 head 和证据不足退避限制，新提交上的确定结论立即重核。 */
export function skipQueuedVerify(last: { head: string; outcome: string; at: string } | undefined, head: string, now: Date): boolean {
  if (!last || last.outcome.startsWith("error:")) return false;
  if (last.outcome === "not_verifiable" || last.outcome.startsWith("not_verifiable:") || last.head === head) return true;
  return (last.outcome === "inconclusive" || last.outcome.startsWith("inconclusive:")) && now.getTime() - Date.parse(last.at) < verifyWaitMs(last.outcome);
}

/** 记下这次没结论的结果，次数加一。无法核验不记次数。 */
export function nextVerifyOutcome(previous: string | undefined, verdict: string): string {
  if (verdict !== "inconclusive") return verdict;
  const prev = previous && (previous === "inconclusive" || previous.startsWith("inconclusive:")) ? inconclusiveTries(previous) : 0;
  return `inconclusive:${prev + 1}`;
}

function seenVerify(db: DatabaseSync, id: string): boolean {
  const last = intake.lastVerify(db, id);
  return !!last && !last.outcome.startsWith("error:");
}

export type VerifyDeps = Pick<WorkDeps, "store" | "chat" | "now">;
export type VerifyRunResult = WorkReport["verify"] & { problems: string[] };
const queueEligible = (p: Proposition) =>
  p.state === "active" &&
  p.kind !== "rule" &&
  !p.stale &&
  !p.superseded_draft &&
  (p.project_id !== null || p.anchors.some(a => parseAnchor(a).repo !== null));

/** 一次核验有没有写下 verify 事件（写了才需要补判知识）。出错的条目留在队里等下一次。 */
type VerifyRun = { wrote: boolean };
/** limit：最多核几条，默认 MAX_VERIFY_PER_RUN；deadline：墙钟上限，到点不再开新的核验。 */
type VerifyLimits = { limit?: number; deadline?: Date };

/**
 * CLI 和 sweep 共用核验、退避、记账及出队逻辑。每条核完先看租约还在不在：被接管就抛 LeaseLostError（失租优先于模型报错），
 * 提交事务里再验一次，被接管的旧进程不写 verify、不出队。
 */
async function verifyCandidates(deps: VerifyDeps, report: Pick<WorkReport, "verify" | "problems">, holder: string, todo: Proposition[], toolsFor: (p: Proposition) => GitRefRepoTools | null, limits: VerifyLimits = {}): Promise<VerifyRun> {
  const out: VerifyRun = { wrote: false };
  if ("error" in deps.chat) return out;
  const baseChat = deps.chat;
  const db = deps.store.workDb;
  const queued = intake.queuedReverify(db);
  let tried = 0;
  for (const p of todo) {
    let tools: GitRefRepoTools | null;
    try { tools = toolsFor(p); } catch (e) { problem(report, "代码核验", `[${p.id.slice(0, 8)}] ${failureDetail(e)}`); continue; }
    if (!tools) continue;
    const head = tools.head();
    const last = intake.lastVerify(db, p.id);
    if (queued.has(p.id)) {
      if (skipQueuedVerify(last, head, deps.now())) { intake.dequeueReverify(db, p.id); continue; }
    } else if (skipVerify(last, head, deps.now())) continue;
    if (tried >= (limits.limit ?? MAX_VERIFY_PER_RUN) || (limits.deadline && deps.now() >= limits.deadline)) break;
    tried++;
    let result: Awaited<ReturnType<typeof verifyProposition>> | undefined;
    let failure: unknown;
    let usedModel = baseChat.model;
    const chatOf: Chat = async (messages, opts) => {
      const r = await baseChat.chat(messages, opts);
      if (r.model) usedModel = r.model;
      return r;
    };
    try {
      result = await verifyProposition(chatOf, tools, p);
    } catch (e) {
      failure = e;
    }
    if (!intake.renewLease(db, holder, deps.now())) throw new LeaseLostError(LEASE_LOST_TEXT);
    if (!result) {
      const e = failure;
      intake.recordVerify(db, p.id, head, `error:${e instanceof WorkFailure ? e.code : "network"}`, deps.now());
      report.verify.errors++;
      problem(report, "代码核验", `[${p.id.slice(0, 8)}] ${e instanceof WorkFailure ? e.code : "network"}: ${failureDetail(e)}`);
      if (e instanceof WorkFailure && e.code === "http_429") break;
      continue;
    }
    intake.spend(db, deps.now(), result.rounds, result.tokens);
    report.verify[result.verdict]++;
    const appends = result.verdict === "verified" || result.verdict === "holds" || result.verdict === "contradicted"
      ? [{ kind: "verify" as const, project_id: p.project_id, session_id: null, target_id: p.id, body: { outcome: result.verdict, head, refs: result.refs, model: usedModel, prompt_version: VERIFY_PROMPT_VERSION } satisfies VerifyBody }]
      : [];
    const verdict = result;
    deps.store.commit(appends, tx => {
      holdsLease(tx, holder, deps.now());
      intake.recordVerify(tx, p.id, head, nextVerifyOutcome(last?.outcome, verdict.verdict), deps.now());
      intake.dequeueReverify(tx, p.id);
    });
    if (appends.length > 0) out.wrote = true;
  }
  return out;
}

export async function verifyQueuedForProject(deps: VerifyDeps, entry: RegistryEntry, head: string, holder: string): Promise<VerifyRunResult> {
  if (!entry.path) throw new Error(`项目 ${entry.name} 没有本地仓库路径`);
  const pid = deps.store.listProjects().find(p => p.name === entry.name)?.id;
  const queued = intake.queuedReverify(deps.store.workDb);
  const todo = [...deps.store.project().props.values()].filter(
    p => (p.project_id === pid || p.anchors.some(a => parseAnchor(a).repo === entry.name)) && queued.has(p.id),
  );
  for (const p of todo) if (!queueEligible(p)) intake.dequeueReverify(deps.store.workDb, p.id);
  const report = { verify: { verified: 0, holds: 0, contradicted: 0, not_verifiable: 0, inconclusive: 0, errors: 0 }, problems: [] as string[] };
  const tools = new GitRefRepoTools(entry.path, head);
  await verifyCandidates(deps, report, holder, todo.filter(queueEligible).sort((a, b) => a.seq - b.seq), () => tools, { limit: MAX_MANUAL_VERIFY_PER_RUN });
  return { ...report.verify, problems: report.problems };
}

/** 巡检的核验：入队项优先；首次未确认核验含未核出代码证据的坑、事实和决定（决定不自动转正）。一次最多 MAX_VERIFY_PER_RUN 条。 */
async function verifyPass(deps: WorkDeps, report: WorkReport, holder: string, opts: VerifyLimits = {}): Promise<VerifyRun> {
  if ("error" in deps.chat) return { wrote: false };
  const db = deps.store.workDb;
  const names = new Map(deps.store.listProjects().map(p => [p.id, p.name]));
  const queued = intake.queuedReverify(db);
  const all = [...deps.store.project().props.values()];
  const requeued = all.filter(p => queued.has(p.id) && queueEligible(p));
  const valid = new Set(requeued.map(p => p.id));
  for (const id of queued) if (!valid.has(id)) intake.dequeueReverify(db, id);
  const todo = [
    ...requeued.sort((a, b) => a.seq - b.seq),
    ...all.filter(p => !queued.has(p.id) && p.state === "active" && !p.confirmed && !p.demoted && p.project_id !== null && CODE_VERIFIABLE.has(p.kind) && !p.code_evidence && !p.unreconciled && !p.supersedes && !p.stale && !p.superseded_draft)
      .sort((a, b) => Number(seenVerify(db, a.id)) - Number(seenVerify(db, b.id)) || a.seq - b.seq),
  ];
  const repos = new Map<string, GitRefRepoTools | null>();
  const repoTools = (name: string): GitRefRepoTools | null => {
    if (!repos.has(name)) {
      const entry = deps.registry.find(e => e.name === name);
      const trunk = entry?.path && existsSync(entry.path) ? resolveTrunkRef(entry.path, entry.trunk) : null;
      repos.set(name, trunk && entry?.path ? new GitRefRepoTools(entry.path, trunk.sha) : null);
    }
    return repos.get(name) ?? null;
  };
  const ownHasCommit = (tools: GitRefRepoTools, sha: string): boolean => {
    try {
      return /^[0-9a-f]{7,40}$/.test(sha) && tools.git(["cat-file", "-t", sha]).trim() === "commit";
    } catch {
      return false;
    }
  };
  return verifyCandidates(deps, report, holder, todo, p => {
    const ownName = p.project_id !== null ? names.get(p.project_id) : undefined;
    const onlyExternalAnchors = p.anchors.length > 0 && !p.anchors.some(a => {
      const r = parseAnchor(a).repo;
      return r === null || (ownName !== undefined && r === ownName);
    });
    if (ownName && (!onlyExternalAnchors || !!p.code_evidence)) {
      const ownTools = repoTools(ownName);
      if (!onlyExternalAnchors || (ownTools && ownHasCommit(ownTools, p.code_evidence!.head))) return ownTools;
    }
    for (const a of p.anchors) {
      const repo = parseAnchor(a).repo;
      if (!repo) continue;
      const tools = repoTools(repo);
      if (tools) return tools;
    }
    return null;
  }, opts);
}

// ---------- 后台判定排空（A4，设计 §5.7"依赖实时维护"） ----------

/** 写入方记的"有活"标记：提交后的 L1 最大 seq，只增不减。 */
export const WORK_REQUESTED_KEY = "work_requested_seq";
/** 持有者排空到空之后记下的"已处理到"：它开始那一轮时看到的 WORK_REQUESTED_KEY。 */
export const WORK_DONE_KEY = "work_done_seq";
/**
 * 一个排空进程的墙钟上限：目标 P95 ≤ 10 分钟，巡检 30 分钟一次，租约每次调用续 10 分钟；
 * 20 分钟够一个几百条的积压判完（单次调用几秒到几十秒），又保证在下一次巡检前退出，不无限占着租约和额度。
 */
export const DRAIN_MAX_MS = 20 * 60_000;

type DrainOutcome = NonNullable<WorkReport["drain"]>["outcome"];

/** 原子地把 key 抬到 value（只增不减），一条语句，两个写入方并发也不会把大的覆盖成小的。 */
function raiseMeta(db: DatabaseSync, key: string, value: string): void {
  db.prepare(
    `INSERT INTO work_meta(key,value) VALUES(?,?)
     ON CONFLICT(key) DO UPDATE SET value=CAST(MAX(CAST(value AS INTEGER), CAST(excluded.value AS INTEGER)) AS TEXT)`,
  ).run(key, value);
}

function metaSeq(db: DatabaseSync, key: string): number {
  return Number(intake.meta(db, key) ?? 0);
}

/** 写入方提交事件之后调：标记"有活"（= 此刻 L1 最大 seq）。返回标记值。 */
export function requestWork(store: Store): number {
  const db = store.workDb;
  const max = (db.prepare("SELECT COALESCE(MAX(seq), 0) AS max FROM events").get() as { max: number }).max;
  raiseMeta(db, WORK_REQUESTED_KEY, String(max));
  return metaSeq(db, WORK_REQUESTED_KEY);
}

/** 有没有人请求过、持有者还没处理到的活。 */
export function workPending(db: DatabaseSync): boolean {
  return metaSeq(db, WORK_REQUESTED_KEY) > metaSeq(db, WORK_DONE_KEY);
}

/**
 * 写入方记完标记后调：已有存活的租约持有者就什么都不做（它释放租约后会再查标记），
 * 否则用 spawn 拉一个分离的 ab work --drain。
 */
export function kickWork(db: DatabaseSync, now: Date, spawn: () => void): "spawned" | "held" {
  if (intake.leaseHeld(db, now)) return "held";
  spawn();
  return "spawned";
}

/** 推进"已处理到"水位：验租和写水位在同一个写事务里，被接管的旧进程推不动新持有者的水位。 */
function markDone(deps: WorkDeps, holder: string, seen: number): void {
  const db = deps.store.workDb;
  db.exec("BEGIN IMMEDIATE");
  try {
    holdsLease(db, holder, deps.now());
    raiseMeta(db, WORK_DONE_KEY, String(seen));
    db.exec("COMMIT");
  } catch (e) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw e;
  }
}

/**
 * 持租约做关系→主题→知识判定。向量续租、模型续租、提交围栏任一处发现租约被接管就抛 LeaseLostError，在这里统一记下并返回 "lost"：
 * 调用方必须马上收手，不能再写任何 L1（核验、生命周期、last_run 都不写）。普通的模型失败不走这里，照旧留待下轮。
 * 没丢租约时返回这次有没有干净做完（"clean"；出错或撞上限是 "unclean"）：依赖关系结论的步骤（生命周期归档待判草稿）只在 "clean" 时做。
 */
async function relateHoldingLease(deps: WorkDeps, report: WorkReport, holder: string, drainDeadline?: Date): Promise<"clean" | "unclean" | "lost"> {
  try {
    if (drainDeadline) {
      await drainRelate(deps, report, holder, drainDeadline);
      return report.drain?.outcome === "empty" ? "clean" : "unclean";
    }
    const pass = await relateThenThemes(deps, report, holder);
    return pass.errored || pass.capped ? "unclean" : "clean";
  } catch (e) {
    if (!(e instanceof LeaseLostError)) throw e;
    report.relate.errors++;
    problem(report, "关系判定", LEASE_LOST_TEXT);
    if (report.drain) report.drain.outcome = "errors";
    return "lost";
  }
}

/** 一直判到没有待判，结果记在 report.drain.outcome。每一轮开始先记下标记，判空后把它记为已处理，再看标记有没有被抬高，抬高了就再来。 */
async function drainRelate(deps: WorkDeps, report: WorkReport, holder: string, deadline: Date): Promise<void> {
  const db = deps.store.workDb;
  const drain = (report.drain ??= { outcome: "empty", rounds: 0 });
  for (;;) {
    const seen = metaSeq(db, WORK_REQUESTED_KEY);
    drain.rounds++;
    drain.outcome = await relateUntilEmpty(deps, report, holder, deadline);
    if (drain.outcome !== "empty") return;
    if (seen > 0) markDone(deps, holder, seen);
    if (metaSeq(db, WORK_REQUESTED_KEY) <= seen) return;
  }
}

async function relateUntilEmpty(deps: WorkDeps, report: WorkReport, holder: string, deadline: Date): Promise<DrainOutcome> {
  for (;;) {
    if (deps.now() >= deadline) return "capped";
    const pass = await relateThenThemes(deps, report, holder, deadline);
    if (pass.errored) return "errors";
    if (pass.capped) return "capped";
    if (pass.judged === 0) return "empty";
  }
}

function releaseHeld(deps: WorkDeps, holder: string): void {
  deps.beforeRelease?.();
  intake.releaseLease(deps.store.workDb, holder);
  deps.afterRelease?.();
}

/**
 * 排空入口：先跑 runWork（它的关系判定一直做到空），释放租约后再查标记；
 * 比处理过的新就重新抢租约继续，堵住"写入方看到忙、持有者刚好检查完准备退出"的窗口。
 * 抢不到说明别的进程接手了，由它负责；撞上上限或出错时留着标记，等巡检或下一次触发。
 */
export async function runWorkDrain(deps: WorkDeps, opts: WorkOptions): Promise<WorkReport> {
  const deadline = new Date(deps.now().getTime() + DRAIN_MAX_MS);
  const report = await runWork(deps, opts, deadline);
  if (report.busy || opts.dryRun) return report;
  const db = deps.store.workDb;
  while (report.drain?.outcome === "empty" && workPending(db) && deps.now() < deadline) {
    const holder = intake.acquireLease(db, deps.now());
    if (!holder) break;
    try {
      if (await relateHoldingLease(deps, report, holder, deadline) === "lost") break;
    } finally {
      releaseHeld(deps, holder);
    }
  }
  // 释放后再查时已经到上限、标记还高于已处理：没判完，不能报"没有待判了"
  if (report.drain?.outcome === "empty" && workPending(db)) report.drain.outcome = "capped";
  return report;
}

function lifecycleChanged(r: LifecycleReport): boolean {
  return r.promotedCorroboration.length + r.promotedAdoption.length + r.warmTieredCode.length + r.demotedToOnDemand.length + r.archivedDrafts.length > 0;
}

/** 变更扫描：每个登记项目每个本地日扫一次，把锚点代码变了的条目入核验队列。扫描失败记进 problems，不影响别的项目。 */
function scanRegistryChanges(deps: WorkDeps, report: WorkReport): void {
  const db = deps.store.workDb;
  for (const entry of deps.registry) {
    const day = intake.localDay(deps.now()), key = `verify_scan_day:${entry.name}`;
    if (intake.meta(db, key) === day) continue;
    try {
      scanChangedProject(deps.store, entry, { dryRun: false, now: deps.now() });
      intake.setMeta(db, key, day);
    } catch (e) { problem(report, "变更扫描", `${entry.name}: ${failureDetail(e)}`); }
  }
}

/**
 * 巡检维护（单 56：代码变更核验只在这里和手动 ab verify --run 里做，后台排空不碰核验队列）：
 * 变更扫描 → 核验（一次，最多 MAX_VERIFY_PER_RUN 条，到 deadline 为止）→ 引文刷新 → 生命周期 → prune；
 * 前面的关系判定没有干净做完（relation 是 "unclean"）时跳过生命周期，待判草稿不能在判关系前被归档，扫描和核验照做；
 * 核验或生命周期真写了事件，再补跑一次关系→主题→知识，让同一次巡检写下的标记当轮重算。失租立刻收手。
 */
async function sweepMaintenance(deps: WorkDeps, report: WorkReport, holder: string, opts: WorkOptions, run: { relation: "clean" | "unclean"; drainDeadline?: Date; deadline: Date }): Promise<"done" | "lost"> {
  const db = deps.store.workDb;
  try {
    if (opts.changeScan ?? AUTO_CHANGE_SCAN_ENABLED) scanRegistryChanges(deps, report);
    const verified = await verifyPass(deps, report, holder, { deadline: run.deadline });
    const now = deps.now();
    refreshCitations(deps.store, now);
    if (run.relation === "clean") report.lifecycle = runLifecyclePass(deps.store, { now, fence: (tx: DatabaseSync) => holdsLease(tx, holder, deps.now()) });
    else problem(report, "巡检", "关系判定没做完，本轮跳过生命周期（待判草稿不能在判关系前被归档）");
    intake.prune(db, deps.now());
    pruneTopicMarks(db, deps.now());
    const wrote = verified.wrote || (report.lifecycle !== undefined && lifecycleChanged(report.lifecycle));
    if (wrote && await relateHoldingLease(deps, report, holder, run.drainDeadline) === "lost") return "lost";
    return "done";
  } catch (e) {
    if (!(e instanceof LeaseLostError)) throw e;
    report.relate.errors++;
    problem(report, "巡检", LEASE_LOST_TEXT);
    if (report.drain) report.drain.outcome = "errors";
    return "lost";
  }
}

/** drainDeadline 只由 runWorkDrain 传：有就把关系判定一直做到没有待判（墙钟到它为止），没有就一轮最多 MAX_RELATE_CALLS_PER_RUN 次调用。 */
export async function runWork(deps: WorkDeps, opts: WorkOptions, drainDeadline?: Date): Promise<WorkReport> {
  const report: WorkReport = {
    busy: false,
    scanned: 0,
    windows: { done: 0, deferred: 0, failed: 0, skipped: 0 },
    backlogLeft: 0,
    receipt: intake.emptyReceipt(),
    verify: { verified: 0, holds: 0, contradicted: 0, not_verifiable: 0, inconclusive: 0, errors: 0 },
    relate: { duplicate: 0, refines: 0, supersedes: 0, conflicts: 0, unrelated: 0, unsure: 0, corroborated: 0, errors: 0 },
    recheck: emptyRecheckStats(),
    theme: { judged: 0, created: 0, joined: 0, left: 0, errors: 0 },
    knowledge: { derived: 0, checked: 0, rejected: 0, retitled: 0, titleFailed: 0, stale: 0 },
    dry: [],
    split: 0,
    problems: [],
    ...(deps.topic ? { topic: { run: deps.topic.run, at: deps.now().toISOString(), windows: [] } } : {}),
  };
  const db = deps.store.workDb;
  const holder = opts.dryRun ? "dry-run" : intake.acquireLease(db, deps.now());
  if (!holder) {
    report.busy = true;
    return report;
  }
  try {
    if (!opts.dryRun) ensureRelateWatermark(deps.store);
    const agy = opts.drainOnly ? { conversations: [], conflicts: [], problems: [], noWorkspace: [] } : agyDiscover(agyRoots(), deps.now(), (id) => intake.knownSession(db, "agy", id));
    const conflictIds = new Set(agy.conflicts.map((c) => c.id));
    for (const c of agy.conflicts) report.problems.push(`agy 会话 ${c.id} 在多处有完整日志，已跳过：${c.roots.join("，")}`);
    // 缺元数据、无工作区、尚无摘要库都不是用户能处理的出错，只在 status 的 agy 明细行里看；这里只报无法读取
    for (const p of agy.problems) {
      if (p.kind !== "unreadable") continue;
      let detail = "无法读取";
      if (p.count) detail += `（${p.count} 份完整日志）`;
      if (p.summariesUnreadable) detail += "，摘要库无法读取";
      report.problems.push(`agy ${p.root}：${detail}`);
    }
    if (opts.sweep && !opts.dryRun) {
      intake.reclassifyScanned(db, (t) => sessionStart(t));
      report.scanned = scan(deps, agy);
    }
    if (opts.redo && opts.session && !opts.dryRun
        && !(opts.session.host === "agy" && conflictIds.has(opts.session.session_id))) {
      intake.resetSession(db, opts.session.host, opts.session.session_id);
    }
    // hook / 手动登记的会话先处理；扫描补登记的排后面，并受 BACKLOG_WINDOWS_PER_SWEEP 限制
    // 单会话运行（hook 拉起）也顺带重试别的会话里已到期的延后窗口：launchd 没开时它们没有别的机会重跑
    const list = opts.drainOnly ? [] : opts.session ? [...intake.sessions(db, opts.session), ...intake.dueDeferredSessions(db, deps.now(), opts.session)] : intake.sessions(db);
    const ordered = [...list.filter((x) => !isBacklog(x)), ...list.filter(isBacklog)];
    const backlog: Backlog = { left: BACKLOG_WINDOWS_PER_SWEEP };
    for (const s of ordered) {
      if (s.host === "agy" && conflictIds.has(s.session_id)) continue;
      await processSession(deps, s, opts, report, holder, backlog);
    }
    // 先判关系→主题→知识：未判关系的草稿要在生命周期归档它之前判完（跨会话印证、替代已确认条目的保护都靠这一步）
    const relation = opts.dryRun ? "clean" : await relateHoldingLease(deps, report, holder, drainDeadline);
    if (relation === "lost") return report;
    if (opts.sweep && !opts.dryRun && await sweepMaintenance(deps, report, holder, opts, { relation, drainDeadline, deadline: drainDeadline ?? new Date(deps.now().getTime() + DRAIN_MAX_MS) }) === "lost") return report;
    if (!opts.dryRun) {
      pruneTelemetry(db, deps.now());
      intake.setMeta(db, "last_run", deps.now().toISOString());
    }
  } finally {
    if (!opts.dryRun) releaseHeld(deps, holder);
  }
  return report;
}

