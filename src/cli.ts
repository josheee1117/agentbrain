#!/usr/bin/env node
/**
 * agentbrain 命令行（设计 §7.1）：brief / remember / correct / recall / search / get / confirm / archive / tag / status(doctor) / capture / work。
 * 预算类数字是代码常量（§2.2），零配置键。
 */
import { parseArgs } from "node:util";
import { homedir, tmpdir } from "node:os";
import { chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { join } from "node:path";
import { Store, tighten, type Embedder, type SearchHit } from "./store.ts";
import { backup, backupDue, inspectDb, listBackups, purge, purgePlan, renderPurge, restore } from "./admin.ts";
import { createInterface } from "node:readline/promises";
import { checkAnchors, parseAnchor, relateInput, type Alternative, type Host, type Projection, type PropKind, type Proposition, type Scene, type SourcePointer, type TagBody, type Theme, SCENES } from "./l2.ts";
import { embed, loadEmbedConfig, readKey } from "./embed.ts";
import { expandImport, expandSource, latestAnchor } from "./source.ts";
import { firstLine, type Link, LINK_LABEL, linkIndex, stateMark as linkState } from "./links.ts";
import { CITE_CHECK_BUDGET_MS, citationStates } from "./citecheck.ts";
import { ancestors, detectHost, locateTranscript, pickHost } from "./host.ts";
import type { Detection } from "./host.ts";
import { isRegistryHome, loadRegistry, registryDir, resolveProject, type RegistryEntry } from "./registry.ts";
import { chatChain, chatClient, hasVerifyConfig, loadChatConfig, loadVerifyConfig, WorkFailure, type Chat, type ChatConfig } from "./llm.ts";
import { GitRefRepoTools, RepoTools, verifyProposition, VERIFY_PROMPT_VERSION } from "./codeverify.ts";
import { allowedTranscript } from "./transcript-file.ts";
import { formatBackfill, runRelateBackfill } from "./relate-backfill.ts";
import { formatSceneBackfill, runSceneBackfill } from "./scene-backfill.ts";
import { formatThemeBackfill, planThemeBackfill, runThemeBackfill } from "./theme-backfill.ts";
import { formatKnowledgeBuild, formatRetitle, formatSummarize, planKnowledgeBuild, runKnowledgeBuild, runKnowledgeRetitle, runKnowledgeSummarize } from "./knowledge-build.ts";
import { createTitler, loadKnowledgeConfig } from "./retitle.ts";
import { pinPreviousKnowledge, visibleThemes } from "./knowledge.ts";
import { formatKnowledgeUpdates, renderSummaryItem, renderThemeView, SEARCH_THEME_CHARS, SEARCH_THEME_HEADER, SEARCH_THEME_LINES, SEARCH_UNTHEMED_MAX, themeLine as themeRow, themesOfHits } from "./knowledge-read.ts";
import { summaryView } from "./summary.ts";
import { formatSummaryChecks, runSummaryChecks, SUMMARY_CHECK_SAMPLE, wrongSummaryProps } from "./summary-check.ts";
import { describeRun, findRevertable, listRuns, revertRun } from "./runs.ts";
import { BACKLOG_WINDOWS_PER_SWEEP, MAX_MANUAL_VERIFY_PER_RUN, RELATE_BATCH, RELATE_SIM, RELATE_TOP, formatRecheck, kickWork, nextVerifyOutcome, piSessionId, requestWork, runWork, runWorkDrain, verifyQueuedForProject, workPending, type WorkDeps } from "./work.ts";
import { resolveTrunkRef, scanChangedProject, type ChangeScanResult } from "./changeverify.ts";
import { loadSpecs, synthesizeProject } from "./synthesize.ts";
import * as intake from "./intake.ts";
import { buildViewData, renderHtml } from "./view.ts";
import { applyNotes, type NoteAction } from "./notes.ts";
import { citeEnabled, setCite, logInjections, logQuery, recordRecall, refreshCitations, withCiteInstruction, CITE_INSTRUCTION, type Ctx as TelemetryCtx } from "./telemetry.ts";
import { brief, BriefError, buildSceneTriggerLine, overflowStageRules, isUserRule, unlistedProjectsLine } from "./brief.ts";
import { collectInbox, collectNoiseRules, formatInboxText, formatNoiseText, INBOX_DEFAULT_LIMIT, INBOX_KINDS, type InboxKind } from "./inbox.ts";
import { countActiveRedlines, formatLifecycleReport, REDLINE_MAX, runLifecyclePass, NEVER_USED_ARCHIVE_DAYS, USED_ARCHIVE_DAYS } from "./lifecycle.ts";
import { conditionalTriggerHint, guidanceBlock, recall } from "./recall.ts";
import { MainSaid, userQuoteHashes, workerQuoteAudit } from "./audit.ts";
import { sha256 } from "./extract.ts";
import { sanitize } from "./sanitize.ts";
import { cleanTranscript, hasBriefInjected, isWorkerPrompt, isWorkerTranscript, sessionDeliveryProgress, workerIdentity } from "./transcript.ts";
import { opencodeId, opencodeSession } from "./opencode.ts";
import { agyLocate, agySessionId } from "./agy.ts";
import { applyActions, candidateInput, connectPanel, loadReport, planAll, reviewedIds, runPanel, saveReport, undoRun, type RunReport } from "./curate.ts";
import { REVIEWER_ENV } from "./clireviewer.ts";
import { MAX_CONCURRENCY, resolveConcurrency } from "./ordered-pool.ts";
import { addTopicMark, listTopicRuns, newTopicRun, saveTopicReport, topicChatFor, topicEnabled, TOPIC_IDLE_MS, topicReportDir, undoTopicRun } from "./topic.ts";
import { configForHost, loadReviewConfig, QuotaExhausted, type CallStat } from "./review.ts";
import { runSetup, STEPS, type Step } from "./setup.ts";
import { reviewList, sourceClock } from "./expiry.ts";
import { fmtCounts, statusLine, statusReport } from "./status.ts";
import { confirmedLine, disputed, KIND_LABEL, quoteLines, short, trustMark, writtenLine } from "./present.ts";
import { execFileSync } from "node:child_process";
import { displayPath, importPensieve, planImport, type PlanInput } from "./pensieve.ts";
import { agentbrainHome as home, recordHookError, type HookReason, type HookSite } from "../integrations/agy/hook-errors.ts";

const RECALL_EMBED_TIMEOUT_MS = 3000;
const GET_MAX_NEIGHBORS = 3;
/** ab search 前几条显示一整行正文（§8.11.4，2026-12-01 起只给一行，背景走 ab get）。 */
const SEARCH_FULL_ROWS = 8;
/** ab search 一共取多少条：第 SEARCH_FULL_ROWS+1 名到这里每条一行（§11.6 (i)，代码常量，§2.2）。 */
const SEARCH_MAX_HITS = 16;
/** 第 9–16 名那一行正文最多显示的字数。 */
const SEARCH_BRIEF_CHARS = 60;
const KINDS: PropKind[] = ["rule", "decision", "pitfall", "note"];
const SCOPE_LABEL = (p: Proposition, names: Map<string, string>) =>
  p.project_id === null ? "全局" : (names.get(p.project_id) ?? "未知项目");

function die(msg: string): never {
  console.error(msg);
  process.exit(1);
}

function open(): Store {
  const root = home();
  const store = new Store(join(root, "store.db"), join(root, "index.db"));
  // §12.6.5：数据目录和备份目录只有自己能进，日志只有自己能读（库文件在 Store 里收紧）
  tighten(root, 0o700);
  tighten(join(root, "backups"), 0o700);
  tighten(join(root, "work.log"), 0o600);
  return store;
}

function createEmbedder(timeoutMs?: number): { embedder: Embedder | null; reason: string | null } {
  try {
    const config = loadEmbedConfig(home());
    if ("error" in config) return { embedder: null, reason: config.error };
    const key = readKey();
    if (typeof key !== "string") return { embedder: null, reason: key.error };
    const embedder = Object.assign(
      (texts: string[]) => embed(texts, config, key, timeoutMs === undefined ? undefined : { timeoutMs }),
      { model: config.model },
    );
    return { embedder, reason: null };
  } catch (e) {
    return { embedder: null, reason: e instanceof Error ? e.message : String(e) };
  }
}

async function updateVectors(store: Store): Promise<string | null> {
  const { embedder, reason } = createEmbedder();
  if (!embedder) return reason;
  try {
    await store.syncVectors(embedder, embedder.model!);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
}

/** 归属没确认的条目（§8.11.3）：读路径都标出来，不能悄悄当成会话项目的事实。 */
function unresolvedMark(p: Proposition): string {
  return p.value?.flags?.includes("project_unresolved") ? "[归属未定]" : "";
}

/**
 * §8.11.3 归属说明：成功归到别的项目的，写清会话在哪、抽取判归哪个项目，人才能看出错归并纠正；
 * 归属没确认的写清原因。会话项目和归属项目相同时不显示。
 */
function ownershipLine(p: Proposition, names: Map<string, string>): string {
  const here = SCOPE_LABEL(p, names);
  if (p.value?.flags?.includes("project_unresolved")) return `归属: 会话在 ${here}，抽取没能确认归属（这条暂记在会话项目）`;
  const session = p.value?.session_project;
  return session && session !== here ? `归属: 会话在 ${session}，抽取判定归属 ${here}` : "";
}

/** 读路径标记：确认来源（§12.6.7 T2，每条都标）、自动沉淀、归属未定、关系未判定（§9.4.4）、与代码不符。 */
function marks(p: Proposition): string {
  return [
    p.confirmed ? trustMark(p) : p.origin === "extract" ? "[未确认·自动沉淀]" : p.origin === "auto" ? "[未确认·收口提炼]" : "[未确认]",
    p.redline ? "[红线]" : "",
    p.on_demand ? "[按需]" : "",
    unresolvedMark(p),
    p.unreconciled ? "[关系未判定]" : "",
    p.stale ? "[与代码不符]" : "",
    p.superseded_draft ? `[有更新，以 ${short(p.superseded_draft)} 为准]` : "",
  ].join("");
}

const BASIS_LABEL: Record<string, string> = {
  user_directive: "用户原话",
  user_confirmed: "用户认可",
  observed_failure: "工具报错",
  agent_inference: "agent 推断",
};

/** 搜索结果的命中方式（§12.6.7 T3）：字面、相似度，或两者都有。 */
function hitMark(h: { lexical?: boolean; similarity?: number }): string {
  const sim = typeof h.similarity === "number" ? `相似 ${h.similarity.toFixed(2)}` : "";
  return h.lexical && sim ? `[字面+${sim}]` : h.lexical ? "[字面]" : sim ? `[${sim}]` : "";
}

/** 当前这份代码的提交和未提交改动（§12.6.2、I1）：线上跑的可能就是工作区。拿不到（不是 git 仓库、没有 git）返回 null。 */
function codeVersion(): { commit: string; branch: string | null; dirty: number; root: string } | null {
  const root = join(import.meta.dirname, "..");
  const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 3000 }).trim();
  try {
    const commit = git("rev-parse", "--short", "HEAD");
    let branch: string | null = null;
    try {
      branch = git("symbolic-ref", "--short", "-q", "HEAD") || null;
    } catch {
      branch = null; // 游离 HEAD
    }
    const dirty = git("status", "--porcelain", "--untracked-files=no", "--", "src", "integrations", "package.json").split("\n").filter(Boolean).length;
    return { commit, branch, dirty, root };
  } catch {
    return null;
  }
}

function codeRef(r: import("./l2.ts").CodeRef): string {
  return "commit" in r ? `commit ${r.commit.slice(0, 10)}「${r.quote}」` : `${r.path}:${r.line_start}${r.line_end !== r.line_start ? `-${r.line_end}` : ""}「${r.quote}」`;
}

/** 前缀必须唯一命中一条，否则报错退出。 */
function findByPrefix(store: Store, prefix: string): Proposition {
  const hits = [...store.project().props.values()].filter((p) => p.id.startsWith(prefix));
  if (hits.length === 1) return hits[0];
  die(hits.length === 0 ? `找不到记忆: ${prefix}` : `前缀不唯一，匹配了 ${hits.length} 条: ${prefix}`);
}

function namesOf(store: Store): Map<string, string> {
  return new Map(store.listProjects().map((p) => [p.id, p.name]));
}

/**
 * `--body-file` 和可重复的 `--alternative "<方案>::<否掉的原因>"`（§8.11.5）。
 * 解析只在命令行边界：坏格式立即报错，字段校验留给 store 的写入口。
 */
function readDetailArgs(bodyFile: string | undefined, alternatives: string[]): { body?: string; alternatives?: Alternative[] } {
  const body = bodyFile === undefined ? undefined : readFileSync(bodyFile, "utf8").trim();
  const alts: Alternative[] = [];
  for (const raw of alternatives) {
    const k = raw.indexOf("::");
    const option = k < 0 ? "" : raw.slice(0, k).trim();
    const rejected = k < 0 ? "" : raw.slice(k + 2).trim();
    if (!option || !rejected) die(`--alternative 要写成 "<方案>::<否掉的原因>"，收到: ${raw}`);
    alts.push({ option, rejected_because: rejected });
  }
  return { ...(body ? { body } : {}), ...(alts.length ? { alternatives: alts } : {}) };
}

/** `--scene` 的值只在 CLI 边界解析校验（§11.10）；之后内部只用 Scene[]。 */
function parseScenes(raw: string, allowNone: boolean): Scene[] {
  const parts = raw.split(",").map((s) => s.trim()).filter(Boolean);
  if (allowNone && parts.length === 1 && parts[0] === "none") return [];
  const bad = parts.filter((s) => !(SCENES as readonly string[]).includes(s));
  if (!parts.length || bad.length)
    die(`--scene 必须是 ${SCENES.join("|")} 的逗号组合${allowNone ? "，清空用 none" : ""}，收到: ${raw}`);
  return [...new Set(parts)] as Scene[];
}

function headForEntry(entry?: RegistryEntry): string | undefined {
  if (!entry?.path) return undefined;
  try {
    return resolveTrunkRef(entry.path, entry.trunk)?.sha ?? new RepoTools(entry.path).head() ?? undefined;
  } catch {
    return undefined;
  }
}

function resolveAnchorHead(anchors: string[], projectName: string | null, registry: RegistryEntry[]): string | undefined {
  if (!anchors.length) return undefined;
  if (projectName !== null && anchors.some((a) => { const r = parseAnchor(a).repo; return r === null || r === projectName; })) {
    return headForEntry(registry.find((e) => e.name === projectName));
  }
  const repos = [...new Set(anchors.map((a) => parseAnchor(a).repo).filter((r): r is string => r !== null))];
  return repos.length === 1 ? headForEntry(registry.find((e) => e.name === repos[0])) : undefined;
}

function resolveAnchorsForCli(
  raw: string[],
  projectName: string | null,
  registry: RegistryEntry[],
  allowNone: boolean,
): { anchors?: string[]; anchorHead?: string; isNone: boolean } {
  if (!raw.length) return { isNone: false };
  if (raw.some((a) => a.trim() === "none")) {
    if (!allowNone) die("remember 不能传 --anchor none");
    if (raw.length > 1) die("--anchor none 不能与其他 --anchor 混用");
    return { anchors: [], isNone: true };
  }
  let anchors: string[];
  try {
    anchors = checkAnchors(raw) ?? [];
  } catch (e) {
    die((e as Error).message);
  }
  for (const a of anchors) {
    const { repo } = parseAnchor(a);
    if (projectName === null && repo === null) die("全局记忆的锚点必须带 <项目>:<相对路径> 前缀");
    if (repo !== null && !registry.some((e) => e.name === repo)) die(`清单里没有项目: ${repo}`);
  }
  return { anchors, anchorHead: resolveAnchorHead(anchors, projectName, registry), isNone: false };
}

// ---------- 子命令 ----------

// ---------- recall ----------

function readStdin(): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (c: Buffer | string) => chunks.push(typeof c === "string" ? Buffer.from(c) : c));
    process.stdin.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    process.stdin.on("error", reject);
  });
}

function recordCliHookFailure(command: "recall" | "capture", host: Host | undefined, raw: Record<string, unknown>, reason: HookReason): void {
  let detected: ReturnType<typeof pickHost> = null;
  try { if (!host) detected = pickHost(ancestors(process.ppid), process.env); } catch { /* 无会话坐标时仍记错误。 */ }
  const source = host ?? detected?.host ?? "unknown";
  if (source === "opencode") return;
  const event = typeof raw.hook_event_name === "string" ? raw.hook_event_name : command === "recall" ? "UserPromptSubmit" : "capture";
  const site: HookSite = { host: source, event, session_id: raw.session_id ?? detected?.session_id };
  recordHookError(site, reason, reason === "bad_json" ? `${command} 钩子输入无效 JSON 对象` : `${command} 钩子执行异常`);
}

async function readCliHookInput(command: "recall" | "capture", host: Host | undefined): Promise<Record<string, unknown> | undefined> {
  let reason: HookReason = "exception";
  try {
    const text = await readStdin();
    reason = "bad_json";
    const input: unknown = JSON.parse(text);
    if (!input || typeof input !== "object" || Array.isArray(input)) throw new SyntaxError();
    return input as Record<string, unknown>;
  } catch {
    recordCliHookFailure(command, host, {}, reason);
  }
}

async function runCliHook(command: "recall" | "capture", host: Host | undefined, run: (raw: Record<string, unknown>) => void | Promise<void>): Promise<void> {
  if (process.env[REVIEWER_ENV]) return;
  const ignoreTerm = () => {};
  process.on("SIGTERM", ignoreTerm);
  process.on("SIGHUP", ignoreTerm);
  try {
    const raw = await readCliHookInput(command, host);
    if (!raw) return;
    try { await run(raw); } catch { recordCliHookFailure(command, host, raw, "exception"); }
  } finally {
    process.off("SIGTERM", ignoreTerm);
    process.off("SIGHUP", ignoreTerm);
  }
}

function recallFromHook(raw: Record<string, unknown>, t0: number): void {
  const compacted = raw.hook_event_name === "SessionStart" && raw.source === "compact";
  if (!compacted && typeof raw.prompt !== "string") return;
  const cwd = typeof raw.cwd === "string" && raw.cwd ? raw.cwd : process.cwd();
  const store = open();
  try {
    if (compacted) resendAfterCompact(store, raw, cwd, t0);
    else recallHook(store, raw, raw.prompt as string, cwd, t0);
  } finally { store.close(); }
}

/** 会话被压缩后，首轮发的偏好和引用说明可能已不在上下文里：压缩完立刻补发一次，正在做的这一轮也能用上。 */
function resendAfterCompact(store: Store, raw: Record<string, unknown>, cwd: string, t0: number): void {
  const ctx = telemetryCtx(store, raw, cwd);
  const ids: string[] = [];
  const prefs = guidanceBlock(store.project().props.values(), workerIdentity(ctx.transcript) === true, new Set(), ids);
  const cite = citeEnabled(store.workDb);
  const context = (prefs + (cite ? `<agentbrain-recall>\n${CITE_INSTRUCTION}\n</agentbrain-recall>\n` : "")).trimEnd();
  if (!context) return;
  writeHookContext(context, undefined, "SessionStart");
  telemetry(() => recordRecall(store.workDb, ctx, "nohit", [], performance.now() - t0, cite, new Date(), ids));
  if (ids.length) markUsed(store, ids);
}

async function cmdRecall(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { hook: { type: "boolean", default: false } },
    strict: true,
    allowPositionals: true,
  });
  if (values.hook) {
    const t0 = performance.now();
    return runCliHook("recall", undefined, (raw) => recallFromHook(raw, t0));
  }
  const query = positionals.join(" ");
  if (query.trim()) await recallManually(query);
}

async function recallManually(query: string): Promise<void> {
  const cwd = process.cwd();
  const store = open();
  try {
    // 手动调用：ab recall <文本> 保留检索（评测 A 组用旧提交）
    const used: string[] = [];
    const stale: string[] = [];
    const recalled = await recall(store, query, cwd, () => createEmbedder(RECALL_EMBED_TIMEOUT_MS).embedder, used, stale, undefined, false);
    let prefs = "";
    if (!query.trim().startsWith("/")) {
      try {
        prefs = guidanceBlock(store.project().props.values(), false, new Set(used), used);
      } catch {
        prefs = "";
      }
    }
    const block = prefs + recalled;
    if (block) process.stdout.write(block);
    if (!block) return;
    markUsed(store, used);
    if (stale.length) {
      try {
        store.queueReverify(stale, new Date());
      } catch {
        // 库忙或只读时跳过
      }
    }
  } finally {
    store.close();
  }
}

function recallHook(store: Store, raw: Record<string, unknown>, query: string, cwd: string, t0: number): void {
  const ctx = telemetryCtx(store, raw, cwd);
  const worker = typeof raw.worker === "boolean" ? raw.worker : workerIdentity(ctx.transcript);
  const wantState = raw.want_session_state === true;
  if (query.trim().startsWith("/")) {
    if (wantState) writeHookContext("", { worker, brief_present: hasBriefInjected(ctx.transcript) });
    return;
  }

  const { seeded, retryAfter } = sessionDeliveryProgress(ctx.transcript);
  const explicitSession = Boolean(ctx.host && ctx.session_id && raw.session_id === ctx.session_id);
  const { cite, sessionSeen, citeSent } = hookDeliveryState(store, explicitSession && !seeded ? ctx : null, retryAfter);
  const prefIds: string[] = [];
  const isWorker = worker ?? (seeded || sessionSeen || isWorkerPrompt(query));
  let prefs = "";
  if (!seeded && !sessionSeen) telemetry(() => {
    prefs = guidanceBlock(store.project().props.values(), isWorker, new Set(), prefIds);
  });
  let trigger = { block: "", ids: [] as string[] };
  telemetry(() => { trigger = conditionalTriggerHint(store, query, cwd, isWorker, new Set(prefIds)); });
  let reminder = trigger.block;
  if (cite) {
    if (reminder) reminder = withCiteInstruction(reminder);
    else if (!seeded && !citeSent) reminder = `<agentbrain-recall>\n${CITE_INSTRUCTION}\n</agentbrain-recall>\n`;
  }

  writeHookContext((prefs + reminder).trimEnd(), wantState ? { worker, brief_present: hasBriefInjected(ctx.transcript) } : undefined);
  const deliveredPrefs = explicitSession ? prefIds : [];
  telemetry(() => recordRecall(store.workDb, ctx, trigger.ids.length ? "hit" : "nohit", trigger.ids,
    performance.now() - t0, reminder.includes(CITE_INSTRUCTION), new Date(), deliveredPrefs));
  if (prefIds.length) markUsed(store, prefIds);
}

function hookDeliveryState(store: Store, ctx: TelemetryCtx | null, retryAfter?: string | null) {
  const state = { cite: false, sessionSeen: false, citeSent: false };
  telemetry(() => {
    const db = store.workDb;
    state.cite = citeEnabled(db);
    if (!ctx || retryAfter === null) return;
    // Claude 首轮合成错误后的尝试从错误时间起重新计。
    const since = retryAfter ?? "";
    state.sessionSeen = !!db.prepare("SELECT 1 FROM recall_runs WHERE host=? AND session_id=? AND ts>? LIMIT 1").get(ctx.host, ctx.session_id, since);
    state.citeSent = state.cite && !!db.prepare("SELECT 1 FROM recall_runs WHERE host=? AND session_id=? AND ts>? AND cite=1 LIMIT 1").get(ctx.host, ctx.session_id, since);
  });
  return state;
}

function writeHookContext(additionalContext: string, session?: { worker: boolean | null; brief_present: boolean }, hookEventName: "UserPromptSubmit" | "SessionStart" = "UserPromptSubmit"): void {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: { hookEventName, additionalContext },
    ...(session ? { agentbrain: { session } } : {}),
  }) + "\n");
}

function detectCtx(store: Store, cwd: string): TelemetryCtx {
  let host: Host | null = null;
  let session_id: string | null = null;
  let transcript: string | null = null;
  try {
    const found = detectHost();
    if (found.ok && found.detection) {
      host = found.detection.host;
      session_id = found.detection.session_id;
      transcript = found.detection.transcript;
    }
  } catch {
    // 忽略检测失败，保持 null
  }
  return { host, session_id, transcript, project_id: projectIdOf(store, cwd) };
}

function telemetry(fn: () => void): void {
  try {
    fn();
  } catch {
    // 库忙、只读或表不存在时跳过
  }
}

/** 从 hook 输入认出宿主和会话：transcript_path 必须在该宿主会话目录下（allowedTranscript），否则看环境变量。 */
function telemetryCtx(store: Store, raw: Record<string, unknown>, cwd: string): TelemetryCtx {
  let host: Host | null = null;
  let session_id: string | null = null;
  let transcript: string | null = null;
  const given = typeof raw.transcript_path === "string" && raw.transcript_path ? raw.transcript_path : null;
  const sid = typeof raw.session_id === "string" && raw.session_id ? raw.session_id : null;
  if (given) {
    for (const h of HOSTS) {
      const ok = allowedTranscript(h, given);
      if (!ok) continue;
      host = h;
      transcript = ok;
      session_id = h === "opencode" ? opencodeId(given) : h === "pi" ? sid ?? piSessionId(ok) : h === "agy" ? agySessionId(ok) : sid ?? codexOrClaudeId(ok);
      break;
    }
  }
  if (!host) {
    const found = detectHost();
    if (found.ok && found.detection) {
      host = found.detection.host;
      session_id = sid ?? found.detection.session_id;
      const file = sid && sid !== found.detection.session_id ? locateTranscript(host, sid) : found.detection.transcript;
      try {
        transcript = file ? (host === "opencode" || host === "agy" ? file : realpathSync(file)) : null;
      } catch {
        transcript = null; // 定位后文件可能已消失
      }
    }
  }
  return { host, session_id, transcript, project_id: projectIdOf(store, cwd) };
}

function projectIdOf(store: Store, cwd: string): string | null {
  try {
    const here = resolveProject(cwd);
    return here ? (store.listProjects().find((p) => p.name === here.name)?.id ?? null) : null;
  } catch {
    return null;
  }
}

/** Claude 是 <uuid>.jsonl，Codex 是 rollout-…-<uuid>.jsonl（可能带 .zst）：取末尾 uuid。 */
function codexOrClaudeId(file: string): string | null {
  const m = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/i.exec(file);
  return m ? m[1] : null;
}

/** 记"最近被注入"（到期复审用）。只是统计：失败不影响 brief/recall 的输出。 */
function markUsed(store: Store, ids: string[]): void {
  try {
    store.markUsed(ids, new Date());
  } catch {
    // 库忙或只读时跳过
  }
}

function cmdBrief(argv: string[]): void {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { worker: { type: "boolean", default: false }, scene: { type: "string" } },
    strict: true,
    allowPositionals: true,
  });
  const scenes = values.scene === undefined ? [] : parseScenes(values.scene, false);
  const store = open();
  try {
    let out: string;
    const used: string[] = [];
    try {
      out = brief(store, process.cwd(), positionals[0], values.worker === true, used, scenes);
    } catch (e) {
      if (e instanceof BriefError) die(e.message);
      throw e;
    }
    process.stdout.write(out);
    markUsed(store, used);
    if (used.length) {
      telemetry(() => logInjections(store.workDb, detectCtx(store, process.cwd()), "brief", used, new Date()));
    }
  } finally {
    store.close();
  }
}

function cmdInbox(argv: string[]): void {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      all: { type: "boolean", default: false },
      noise: { type: "boolean", default: false },
      kind: { type: "string" },
      limit: { type: "string" },
      json: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: true,
  });
  if (positionals.length > 1) die(`用法: ab inbox [项目名] [--all] [--noise] [--kind ${INBOX_KINDS.join("|")}] [--limit <n>] [--json]\n${usageFor("inbox")}`);
  if (positionals.length === 1 && !positionals[0].trim()) die("项目名不能为空");
  if (positionals.length === 1 && values.all) die("项目名与 --all 不能同时用");
  if (values.noise) {
    const handle = openReadOnlySnapshot(home(), "ab-inbox-ro-");
    try {
      const items = collectNoiseRules(handle.store, { now: new Date() });
      if (values.json) process.stdout.write(JSON.stringify({ count: items.length, items }) + "\n");
      else console.log(formatNoiseText(items));
    } finally {
      handle.cleanup();
    }
    return;
  }
  let kind: InboxKind | undefined;
  if (values.kind !== undefined) {
    if (!(INBOX_KINDS as readonly string[]).includes(values.kind)) {
      die(`--kind 必须是 ${INBOX_KINDS.join("|")}，收到: ${values.kind}`);
    }
    kind = values.kind as InboxKind;
  }
  let limit = INBOX_DEFAULT_LIMIT;
  if (values.limit !== undefined) {
    if (!/^[1-9]\d*$/.test(values.limit)) die(`--limit 必须是正整数，收到: ${values.limit}`);
    limit = Number.parseInt(values.limit, 10);
  }
  const handle = openReadOnlySnapshot(home(), "ab-inbox-ro-");
  try {
    let res;
    try {
      res = collectInbox(handle.store, {
        cwd: process.cwd(),
        projectName: positionals[0],
        all: values.all === true,
        kind,
        limit,
        now: new Date(),
        clock: sourceClock(),
      });
    } catch (e) {
      if (!(e instanceof BriefError)) throw e;
      // 不能 die()：process.exit 会跳过外层 finally，只读快照（整库副本）就留在系统临时目录里
      console.error(e.message);
      process.exitCode = 1;
      return;
    }
    if (values.json) process.stdout.write(JSON.stringify(res) + "\n");
    else {
      console.log(formatInboxText(res, { kind }));
      // 知识更新只通知，不是待确认项：不算进上面的条数，--kind 筛特定待确认类型时不插
      const updates = kind ? "" : formatKnowledgeUpdates(res.knowledge_updates);
      if (updates) console.log(updates);
    }
  } finally {
    handle.cleanup();
  }
}

const HOSTS: Host[] = ["claude", "codex", "pi", "opencode", "agy"];

function parseSessionKey(raw: string, errorMessage: string): { host: Host; session_id: string } {
  const i = raw.indexOf(":");
  const host = raw.slice(0, i);
  const session_id = raw.slice(i + 1);
  if (i <= 0 || !HOSTS.includes(host as Host) || !session_id) die(`${errorMessage}，收到: ${raw}`);
  return { host: host as Host, session_id };
}

/** 当前主会话。检测失败或没有宿主时为 null。 */
function relayedBy(): { host: Host; session_id: string | null } | null {
  const found = detectHost();
  return found.ok && found.detection ? { host: found.detection.host, session_id: found.detection.session_id } : null;
}

/** 来源指向子代理。找不到它的 transcript 时 transcript 与 anchor 为 null，并提示。 */
function workerSource(raw: string, summary: string): { source: SourcePointer; missing: boolean } {
  const w = parseSessionKey(raw, "--from-worker 必须是 claude|codex|pi|opencode|agy:<session_id>");
  const found = locateTranscript(w.host, w.session_id);
  const transcript = found ? (w.host === "opencode" || w.host === "agy" ? found : realpathSync(found)) : null;
  const anchor = transcript ? latestAnchor(w.host, transcript) : null;
  return {
    source: { host: w.host, session_id: w.session_id, transcript, anchor, summary, relayed_by: relayedBy() },
    missing: transcript === null,
  };
}

async function cmdRemember(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      kind: { type: "string" },
      text: { type: "string" },
      summary: { type: "string" },
      why: { type: "string" },
      global: { type: "boolean", default: false },
      project: { type: "string" },
      "for-workers": { type: "boolean", default: false },
      confirmed: { type: "boolean", default: false },
      "from-worker": { type: "string" },
      scene: { type: "string" },
      "body-file": { type: "string" },
      alternative: { type: "string", multiple: true, default: [] },
      anchor: { type: "string", multiple: true, default: [] },
    },
    strict: true,
  });
  const kind = values.kind as PropKind | undefined;
  if (!kind || !KINDS.includes(kind)) die(`--kind 必须是 ${KINDS.join("|")}`);
  const scenes = values.scene === undefined ? undefined : parseScenes(values.scene, false);
  if (!values.text) die("缺少 --text");
  if (!values.summary) die("缺少 --summary");
  if (values["for-workers"] && !values.global) die("--for-workers 只能和 --global 一起用");
  if (values.global && values.project) die("--global 与 --project 不能同时用");
  const detail = readDetailArgs(values["body-file"], values.alternative as string[]);
  const registry = loadRegistry();
  let projectName: string | null = null;
  if (!values.global) {
    if (values.project) {
      if (!registry.some((e) => e.name === values.project)) die(`清单里没有项目: ${values.project}`);
      projectName = values.project;
    } else {
      const here = resolveProject(process.cwd());
      if (!here) die("当前目录不是已登记项目。记全局记忆加 --global，或用 --project <名> 指定项目。");
      projectName = here.name;
    }
  }
  const resolvedAnchors = resolveAnchorsForCli(values.anchor as string[], projectName, registry, false);

  const store = open();
  try {
    const projectId = projectName ? store.ensureProject(projectName) : null;
    const found = detectHost();
    const det: Detection | null = found.ok ? found.detection : null;
    let transcript = det?.transcript ?? null;
    let anchor = det && transcript ? latestAnchor(det.host, transcript) : null;
    let source: SourcePointer = {
      host: det?.host ?? null,
      session_id: det?.session_id ?? null,
      transcript,
      anchor,
      summary: values.summary,
    };
    let missingWorker = false;
    if (values["from-worker"]) {
      const w = workerSource(values["from-worker"], values.summary);
      source = w.source;
      transcript = source.transcript;
      missingWorker = w.missing;
    }
    const confirmed = values.confirmed === true;
    let id: string;
    try {
      id = store.remember(projectId, source.session_id, false, {
        kind,
        text: values.text,
        why: values.why,
        ...detail,
        for_workers: values["for-workers"] || undefined,
        confirmed,
        scenes,
        ...(resolvedAnchors.anchors?.length ? { anchors: resolvedAnchors.anchors, ...(resolvedAnchors.anchorHead ? { anchor_head: resolvedAnchors.anchorHead } : {}) } : {}),
        source,
      });
    } catch (e) {
      die((e as Error).message);
    }
    let out = `已记住 [${short(id)}] ${KIND_LABEL[kind]}: ${values.text}`;
    if (missingWorker) out += "\n未找到子代理会话记录";
    else if (transcript === null) out += "\n未找到会话记录，这条记忆没有可展开的来源。";
    if (!confirmed) out += `\n未确认：不进 brief，用户认可后 ab confirm ${short(id)}`;
    const reason = await updateVectors(store);
    if (reason) out += `\n向量未更新：${reason}`;
    console.log(out);
    kickAfterWrite(store);
  } finally {
    store.close();
  }
}

/**
 * 搜索结果逐级展开（§8.11.4，2026-12-01 用户定）：search 每条只给一行，背景走 ab get，原话走 ab get --expand。
 * 冲突和待确认纠正仍在行内（disputed），不能藏到 ab get 里（§11.3）。
 */
const SEARCH_THEME_HINT = "主题的要点、引用和成员用 ab get <主题 id>；下面是命中的条目";
const SEARCH_EXPAND_HINT = "背景（为什么、正文、关联）用 ab get <id>；当时的原话加 --expand";
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim();
const linkCount = (links: Map<string, Link[]>, id: string) => {
  const n = links.get(id)?.length ?? 0;
  return n ? `（关联 ${n}，ab get 看）` : "";
};

async function cmdSearch(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      kind: { type: "string" },
      archived: { type: "boolean", default: false },
      project: { type: "string" },
      all: { type: "boolean", default: false },
      scene: { type: "string" },
    },
    strict: true,
    allowPositionals: true,
  });
  const scenes = values.scene === undefined ? [] : parseScenes(values.scene, false);
  const query = positionals.join(" ");
  if (scenes.length && query) die("ab search --scene 只列出该场景的条目，不和关键词同用");
  if (!query && !scenes.length) die("用法: ab search <关键词…>");
  if (values.kind && !KINDS.includes(values.kind as PropKind)) die(`--kind 必须是 ${KINDS.join("|")}`);
  // 场景分支列范围内全部种类（2026-12-01，§11.10.2），--kind 再筛一层；只看有效条目
  if (scenes.length && values.archived) die("ab search --scene 不查归档条目，--archived 不能和 --scene 同用");
  if (values.project && values.all) die("--project 与 --all 不能同时用");

  const store = open();
  try {
    const scope = searchScope(store, values, scenes);
    if (scenes.length) searchByScene(scope, scenes, values.kind as PropKind | undefined);
    else await searchByQuery(scope, query, values);
  } finally {
    store.close();
  }
}

/** ab search 的范围：哪些项目、带不带全局、项目目录里要不要多搜一段跨项目。 */
interface SearchScope {
  store: Store;
  projects: string[] | "all";
  includeGlobal: boolean;
  crossProject?: { excludeProjectId: string };
  /** 当前项目（项目目录或 --project），用于 --scene 排序：全局在前、当前项目其次、其他项目最后。 */
  focusProjectId?: string | null;
  /** pm 目录且没指明项目、按场景列规则：范围只有全局，末尾提示其他项目的规则条数。 */
  sceneGlobalOnly?: boolean;
}

/** 关键词搜索在 pm 照旧搜全库；按场景列规则在 pm 且没指明项目时只给全局规则（07 单）。 */
function searchScope(store: Store, values: { project?: string; all?: boolean }, scenes: Scene[]): SearchScope {
  const inPm = isRegistryHome(process.cwd());
  const here = inPm ? null : resolveProject(process.cwd());
  const hereId = here ? store.ensureProject(here.name) : null;
  const sceneGlobalOnly = inPm && !values.project && !values.all && scenes.length > 0;
  let projects: string[] | "all";
  if (values.all || (inPm && !values.project && !scenes.length)) projects = "all";
  else if (values.project) {
    const hit = store.listProjects().find((p) => p.name === values.project);
    if (!hit) die(`没有名为 ${values.project} 的项目记忆`);
    projects = [hit.id];
  } else projects = hereId ? [hereId] : [];
  // §8.11.4：只在项目目录里搜、且没指定范围时带跨项目段；pm 目录本来就搜全库，--scene 列举不算搜索
  const crossProject = hereId && !values.project && !values.all ? { excludeProjectId: hereId } : undefined;
  const focusProjectId = values.project ? (projects as string[])[0] : hereId;
  return { store, projects, includeGlobal: true, crossProject, focusProjectId, sceneGlobalOnly };
}

const projectInScope = (s: SearchScope) => (id: string | null): boolean => s.projects === "all" || (id === null ? s.includeGlobal : s.projects.includes(id));

/** 搜索结果最前面的"知识（主题）"块：命中的主题一行一个，后面跟下钻提示。 */
function printThemeBlock(rows: { theme: Theme; points?: number }[]): void {
  if (!rows.length) return;
  console.log("知识（主题）:");
  for (const t of rows) console.log(`  ${themeRow(t.theme, t.points)}`);
  console.log(SEARCH_THEME_HINT);
}

/** --scene：不带 --kind 只列用户确认的规则原句（按需的、超出项目预算的只进触发器），其余种类报条数；--kind 照旧全列该种类。 */
function searchByScene(scope: SearchScope, scenes: Scene[], onlyKind: PropKind | undefined): void {
  const { store } = scope;
  const names = namesOf(store);
  const projection = store.project();
  const props = projection.props;
  const inScope = projectInScope(scope);
  // 不走混合检索（两条通道先截断再融合，事后过滤会漏，§11.10）；当前场景条目全查。
  const every = [...props.values()].filter((p) => p.state === "active" && p.scenes.some((s) => scenes.includes(s)));
  const all = every.filter((p) => inScope(p.project_id));
  const projectRank = (id: string | null): number => (id === null ? 0 : id === scope.focusProjectId ? 1 : 2);
  all.sort((a, b) => projectRank(a.project_id) - projectRank(b.project_id) || b.seq - a.seq);
  const links = linkIndex(props, projection.relations);
  const rowLine = (p: Proposition) =>
    `[${short(p.id)}] ${SCOPE_LABEL(p, names)} ${KIND_LABEL[p.kind]}${marks(p)}${linkState(p)}${disputed(p)}: ${oneLine(p.text)}${linkCount(links, p.id)}`;
  const listed = (p: Proposition): boolean => (onlyKind ? p.kind === onlyKind : isUserRule(p) && !p.on_demand);
  const candidates = all.filter(listed);
  const overflow = onlyKind ? [] : overflowStageRules(candidates);
  const rows = candidates.filter((p) => !overflow.includes(p));
  for (const p of rows) console.log(rowLine(p));
  if (onlyKind) {
    if (!rows.length) console.log(`没有该场景的${KIND_LABEL[onlyKind]}。`);
  } else printSceneSummary(all, rows, overflow, scenes);
  if (rows.length) console.log(SEARCH_EXPAND_HINT);
  if (scope.sceneGlobalOnly) {
    const hint = unlistedProjectsLine(every.filter(isUserRule), store.listProjects(), "加 --project <项目> 看");
    if (hint) console.log(hint);
  }
  telemetry(() => {
    const ctx = detectCtx(store, process.cwd());
    const now = new Date();
    logQuery(store.workDb, ctx, "search", now);
    logInjections(store.workDb, ctx, "search", rows.map((p) => p.id), now);
  });
}

/** 不带 --kind 时其余种类报条数，并按需触发器一行；一条都没列也没剩时报一句。 */
function printSceneSummary(all: Proposition[], rows: Proposition[], overflow: Proposition[], scenes: Scene[]): void {
  const printed = new Set(rows.map((p) => p.id));
  const rest = all.filter((p) => !printed.has(p.id));
  if (rest.length) {
    const counts = KINDS.map((k) => [KIND_LABEL[k], rest.filter((p) => p.kind === k).length] as const)
      .filter(([, n]) => n > 0)
      .map(([label, n]) => `${label} ${n} 条`);
    console.log(`其余 ${rest.length} 条：${counts.join("、")}；用 --kind <${KINDS.join("|")}> 或关键词查。`);
  } else if (!rows.length) console.log("没有该场景的条目。");
  const trigger = buildSceneTriggerLine([...all.filter((p) => p.on_demand), ...overflow], scenes);
  if (trigger) console.log(trigger);
}

/** 默认页：最多 8 个主题各一句最贴的总结/原句，没归主题的最多 4 条原句。返回要记账的原句和总结依据条目。 */
function printCompactSearch(scope: SearchScope, projection: Projection, hits: readonly SearchHit[]): { printedSearch: string[]; printedSummary: string[] } {
  const { store } = scope;
  const names = namesOf(store);
  const props = projection.props;
  const links = linkIndex(props, projection.relations);
  const hitRank = new Map<string, number>();
  hits.forEach((h, i) => { if (!hitRank.has(h.id)) hitRank.set(h.id, i); });
  const inScope = projectInScope(scope);
  const propInScope = (id: string): boolean => { const p = props.get(id); return p !== undefined && inScope(p.project_id); };
  const printedSearch: string[] = [];
  const printedSummary: string[] = [];
  const themeList = themesOfHits(projection, hits.map((h) => h.id), inScope);
  if (themeList.length) {
    console.log(SEARCH_THEME_HEADER);
    for (const theme of themeList) {
      console.log(`[${theme.id}] ${theme.title}（${theme.members.length} 条${theme.dirty ? "，更新中" : ""}）`);
      const wrongProps = wrongSummaryProps(store.workDb, theme.knowledge?.summary_event_id ?? null);
      const items = summaryView(theme, projection, wrongProps).flatMap((item, idx) => {
        const rank = Math.min(...item.cites.map((id) => hitRank.get(id) ?? Infinity));
        if (item.cites.every(propInScope)) return [{ item, idx, rank }];
        // 依据里有范围外成员：换成范围内最靠前的命中原句，没命中就不列这句
        const hit = hits.find((h) => item.cites.includes(h.id) && propInScope(h.id))?.id;
        return hit ? [{ item: { source: "原句" as const, text: props.get(hit)!.text, cites: [hit] }, idx, rank: hitRank.get(hit)! }] : [];
      }).sort((a, b) => a.rank - b.rank || a.idx - b.idx).slice(0, SEARCH_THEME_LINES);
      for (const { item } of items) {
        console.log(renderSummaryItem(item, props, "  - ", SEARCH_THEME_CHARS));
        (item.source === "原句" ? printedSearch : printedSummary).push(...item.cites);
      }
    }
  }
  const visibleIds = new Set(visibleThemes(projection).filter((t) => inScope(t.project_id)).map((t) => t.id));
  const unthemed = hits.filter((h) => !props.get(h.id)?.themes.some((id) => visibleIds.has(id))).slice(0, SEARCH_UNTHEMED_MAX);
  if (unthemed.length) {
    console.log("没归主题的:");
    for (const h of unthemed) {
      const p = props.get(h.id);
      const scopeName = p ? SCOPE_LABEL(p, names) : "未知";
      console.log(`[${short(h.id)}] ${scopeName} ${KIND_LABEL[h.kind]}${p ? marks(p) : ""}${hitMark(h)}${p ? linkState(p) : ""}${p ? disputed(p) : ""}: ${oneLine(p ? p.text : h.text)}${p ? linkCount(links, p.id) : ""}`);
      printedSearch.push(h.id);
    }
  }
  return { printedSearch, printedSummary };
}

/** 带 --kind 或 --archived：照旧先列主题，再列前 8 条全文和第 9 名起的一行版。 */
function printFullSearch(scope: SearchScope, projection: Projection, hits: readonly SearchHit[]): void {
  const { store } = scope;
  const names = namesOf(store);
  const props = projection.props;
  const links = linkIndex(props, projection.relations);
  printThemeBlock(themesOfHits(projection, hits.map((h) => h.id), projectInScope(scope)).map((theme) => ({ theme })));
  hits.slice(0, SEARCH_FULL_ROWS).forEach((h) => {
    const p = props.get(h.id);
    const scopeName = p ? SCOPE_LABEL(p, names) : "未知";
    console.log(`[${short(h.id)}] ${scopeName} ${KIND_LABEL[h.kind]}${p ? marks(p) : ""}${hitMark(h)}${p ? linkState(p) : ""}${p ? disputed(p) : ""}: ${oneLine(p ? p.text : h.text)}${p ? linkCount(links, p.id) : ""}`);
  });
  const more = hits.slice(SEARCH_FULL_ROWS);
  if (more.length) {
    console.log(`更多（第 ${SEARCH_FULL_ROWS + 1}–${SEARCH_FULL_ROWS + more.length} 名）:`);
    for (const h of more) {
      const p = props.get(h.id);
      console.log(`  [${short(h.id)}] ${p ? SCOPE_LABEL(p, names) : "未知"} ${KIND_LABEL[h.kind]}${p ? marks(p) : ""}${hitMark(h)}${p ? linkState(p) : ""}${p ? disputed(p) : ""}: ${firstLine(p ? p.text : h.text, SEARCH_BRIEF_CHARS)}`);
    }
  }
  if (hits.length) console.log(SEARCH_EXPAND_HINT);
}

/** 项目目录里搜索：其他项目里相近的段；返回要记入 search 的跨项目条目 id。 */
function printCrossProject(store: Store, projection: Projection, cross: Awaited<ReturnType<Store["searchHybrid"]>>["cross"]): string[] {
  if (!cross || (!cross.hits.length && cross.pending <= 0)) return [];
  const names = namesOf(store);
  const props = projection.props;
  if (cross.hits.length) {
    console.log("其他项目里相近的：");
    for (const h of cross.hits) {
      const p = props.get(h.id);
      console.log(`[${short(h.id)}] ${names.get(h.project_id) ?? "未知项目"} ${KIND_LABEL[h.kind]}${p ? marks(p) : ""}${p ? disputed(p) : ""}: ${firstLine(p ? p.text : h.text, SEARCH_BRIEF_CHARS)}（${h.similarity.toFixed(2)}）`);
    }
  }
  if (cross.pending > 0) console.log(`另有 ${cross.pending} 条其他项目的记忆还没算向量，可能漏`);
  return cross.hits.map((h) => h.id);
}

/** 关键词：混合检索命中。默认页列最贴的总结（主题与没归主题的原句），带 --kind / --archived 时照旧列条目；项目目录里再带一段其他项目里相近的。 */
async function searchByQuery(scope: SearchScope, query: string, values: { kind?: string; archived?: boolean }): Promise<void> {
  const { store, projects, includeGlobal, crossProject } = scope;
  const projection = store.project();
  const { embedder, reason } = createEmbedder();
  const { hits, cross, degraded } = await store.searchHybrid(query, {
    projects,
    includeGlobal,
    kind: values.kind as PropKind | undefined,
    includeArchived: values.archived,
    limit: SEARCH_MAX_HITS,
    crossProject,
  }, embedder);
  if (!hits.length) console.log("没有匹配的记忆。");
  const compact = !values.kind && !values.archived;
  const printed = compact ? printCompactSearch(scope, projection, hits) : (printFullSearch(scope, projection, hits), { printedSearch: [], printedSummary: [] });
  if (degraded) console.log(`（仅全文检索：${reason ?? degraded}${crossProject && !cross ? "；跨项目段也要算查询向量，这次没查" : ""}）`);
  const crossIds = printCrossProject(store, projection, cross);
  telemetry(() => {
    const ctx = detectCtx(store, process.cwd());
    const now = new Date();
    logQuery(store.workDb, ctx, "search", now);
    if (compact) {
      logInjections(store.workDb, ctx, "search", [...printed.printedSearch, ...crossIds], now);
      if (printed.printedSummary.length) logInjections(store.workDb, ctx, "summary", printed.printedSummary, now);
    } else {
      logInjections(store.workDb, ctx, "search", [...hits.map((h) => h.id), ...crossIds], now);
    }
  });
}

/** ab get <条目> 多的一行：本条当前所属的主题（B1）。 */
function themeLine(store: Store, p: Proposition): string {
  if (!p.themes.length) return "";
  const themes = visibleThemes(store.project()).filter((t) => p.themes.includes(t.id)).sort((a, b) => a.id.localeCompare(b.id));
  return themes.length ? `所属主题: ${themes.map((t) => `[${t.id}] ${t.title}`).join("；")}（ab get <主题 id> 看全部成员）` : "";
}

const SCENE_ZH: Record<string, string> = { design: "设计", code: "开发", test: "测试", review: "review" };

/** ab get <主题>：标题、全部句子和依据编号；--expand 再加成员原句。 */
function showTheme(store: Store, proj: Projection, theme: Theme, expand: boolean): { summaryIds: string[]; originalIds: string[] } {
  const names = namesOf(store);
  const scope = theme.project_id === null ? "全局" : (names.get(theme.project_id) ?? "未知项目");
  const wrongProps = wrongSummaryProps(store.workDb, theme.knowledge?.summary_event_id ?? null);
  const view = renderThemeView(theme, proj, { scope, wrongProps, expand });
  console.log(view.lines.join("\n"));
  return { summaryIds: view.summaryIds, originalIds: view.originalIds };
}

function propAltLines(p: Proposition): string[] {
  if (!p.alternatives.length) return [];
  return ["否掉的方案:", ...p.alternatives.map((a) => {
    const q = a.evidence === undefined ? "" : p.evidence[a.evidence]?.quote;
    return `  ${a.option}：${a.rejected_because}${q ? `（「${q}」）` : ""}`;
  })];
}

/** 按编号代码核验的条目资格；不可核验时给原因。 */
function verifyBlockReason(p: Proposition): { ok: true } | { ok: false; reason: string } {
  if (p.project_id === null) return { ok: false, reason: "全局记忆不能按项目代码核验" };
  if (p.state !== "active") return { ok: false, reason: `只能核验仍有效的记忆，这条是 ${p.state}: ${short(p.id)}` };
  if (p.kind === "rule") return { ok: false, reason: "规则不走代码核验" };
  if (p.superseded_draft) return { ok: false, reason: `有更新，以 [${short(p.superseded_draft)}] 为准的旧条目不自动核验；先归档新条目或核验新条目` };
  return { ok: true };
}

/** 条目当前是否真的能按编号做代码核验（和工作入口同样的前提）。 */
function canVerifyProp(store: Store, p: Proposition, registry: RegistryEntry[]): boolean {
  if (!verifyBlockReason(p).ok) return false;
  const name = store.listProjects().find((x) => x.id === p.project_id)?.name;
  const root = name ? (registry.find((e) => e.name === name)?.path ?? null) : null;
  if (!root) return false;
  try { realpathSync(root); return true; } catch { return false; }
}

/** 默认输出里的警示和操作提示。 */
function propWarningLines(store: Store, p: Proposition, registry: RegistryEntry[]): string[] {
  const proj = store.project();
  const all = proj.props;
  const supersededBy = p.superseded_by ? all.get(p.superseded_by) : undefined;
  const updatedTargets = proj.relations
    .filter((r) => r.outcome === "supersedes" && r.source !== "user" && r.from === p.id)
    .map((r) => all.get(r.to))
    .filter((n): n is Proposition => n !== undefined)
    .sort((a, b) => b.seq - a.seq);
  const updatedLines = updatedTargets.map((n) => `更新了 [${short(n.id)}]：${firstLine(n.text, 60)}`);
  const crossUpdate = p.state === "active" && !(p.confirmed && (p.confirmed_by === null || p.confirmed_by === "user"))
    ? proj.relations
      .filter((r) => r.outcome === "supersedes" && r.source !== "user" && r.to === p.id)
      .map((r) => all.get(r.from))
      .filter((n): n is Proposition => n !== undefined && n.state === "active" && n.project_id !== p.project_id)
      .sort((a, b) => b.seq - a.seq)[0]
    : undefined;
  const verifyHint = canVerifyProp(store, p, registry) ? `ab verify ${short(p.id)} 重核，` : "";
  return [
    p.expired ? `到期未确认，已归档（撤销用 ab archive --reactivate ${short(p.id)}）` : "",
    ...updatedLines,
    crossUpdate ? `[${short(crossUpdate.id)}]（${SCOPE_LABEL(crossUpdate, namesOf(store))}）有更新的说法：${firstLine(crossUpdate.text, 60)}` : "",
    p.stale ? `与代码不符（HEAD ${p.stale.head.slice(0, 10)}）: ${p.stale.refs.map(codeRef).join("；")}（待用户核实：${verifyHint}ab confirm ${short(p.id)} 保留）` : "",
    p.state === "superseded" ? `已被替代${supersededBy ? `: [${short(supersededBy.id)}] ${supersededBy.text}` : ""}（${supersededBy ? `要恢复就归档那条更正：ab archive ${short(supersededBy.id)}` : `要恢复旧条目用 ab archive --reactivate ${short(p.id)}`}）` : "",
    p.superseded_draft ? `有更新，以 [${short(p.superseded_draft)}] 为准（旧条目里还成立的内容自己补进新条目）` : "",
    p.merged_into ? `已判定为重复并归档（撤销用 ab archive --reactivate ${short(p.id)}）` : "",
    ...p.conflicts.map((id) => {
      const c = all.get(id)!;
      return `与 [${short(id)}] 冲突（关系判定）: ${c.text}（两条不能同时成立；作废哪条就 ab archive 哪条）`;
    }),
    ...p.pending_corrections.map((id) => {
      const c = all.get(id)!;
      // 模型建议替代已确认条目：确认建议方改不了本条，要采纳就归档本条
      if (c.supersedes_by_relate && p.confirmed) return `模型建议替代本条 [${short(id)}]: ${c.text}（采纳用 ab archive ${short(p.id)}，不采纳用 ab relate ${short(id)} ${short(p.id)} --coexist）`;
      return `待确认的纠正 [${short(id)}]: ${c.text}（认可用 ab confirm ${short(id)}，否决用 ab archive ${short(id)}）`;
    }),
    ...proj.relations.flatMap((r) => {
      if (r.outcome !== "duplicate" || !r.ids.includes(p.id)) return [];
      const other = all.get(r.ids[0] === p.id ? r.ids[1] : r.ids[0])!;
      if (other.state !== "active" || p.state !== "active" || !(p.confirmed || other.confirmed)) return [];
      return [`疑似重复 [${short(other.id)}]（关系判定）: ${other.text}（确属重复就 ab archive ${short(p.id)} 或 ab archive ${short(other.id)}（归档多余的那条）；不是重复用 ab relate ${short(p.id)} ${short(other.id)} --coexist）`];
    }),
  ].filter(Boolean);
}

/** --expand 的来由、否掉的方案、原话、归属、锚点、主题与来源。 */
function propExpandDetailLines(store: Store, p: Proposition, names: Map<string, string>, altLines: string[], quotes: string[]): string[] {
  return [
    writtenLine(p),
    p.import_ref ? `导入自 Pensieve ${p.import_ref.id}: ${p.import_ref.path}${p.import_ref.also?.length ? `（另有 ${p.import_ref.also.length} 处相同副本）` : ""}` : "",
    p.why ? `为什么: ${p.why}` : "",
    ...altLines,
    ...quotes,
    ownershipLine(p, names),
    p.basis ? `依据: ${BASIS_LABEL[p.basis] ?? p.basis}，引文 ${p.evidence.length} 处（${p.evidence.map((e) => `${e.role}@${e.anchor.slice(0, 12)}`).join("、")}）` : "",
    p.extra_sources.length ? `另有 ${p.extra_sources.length} 处来源（${p.extra_sources.map((x) => `${x.host ?? "?"}:${(x.session_id ?? "?").slice(0, 8)} ${BASIS_LABEL[x.basis] ?? x.basis}`).join("、")}）` : "",
    p.anchors.length ? `代码锚点（基准 ${p.anchor_head ? p.anchor_head.slice(0, 10) : "未记"}）: ${p.anchors.join("；")}` : "",
    p.code_evidence ? `代码证据（HEAD ${p.code_evidence.head.slice(0, 10)}）: ${p.code_evidence.refs.map(codeRef).join("；")}` : "",
    themeLine(store, p),
    `来源: ${p.source.summary}（${p.source.host ?? "命令行"}）${p.source.transcript ? "" : "（没有可展开的对话记录）"}${p.source.relayed_by ? `（经 ${p.source.relayed_by.host} 主会话转记）` : ""}  记录于 ${p.ts.slice(0, 10)}`,
  ].filter(Boolean);
}

/** --expand 的模型产出记录、双向关联和向量近邻。 */
function propRelationLines(store: Store, p: Proposition, names: Map<string, string>): string[] {
  const proj = store.project();
  const all = proj.props;
  const rel = (linkIndex(all, proj.relations).get(p.id) ?? []).filter((l) => !p.pending_corrections.includes(l.id) && !(l.type === "conflicts" && p.conflicts.includes(l.id)));
  const lines: string[] = [];
  if (p.model_outputs.length) {
    const rememberLabel = p.origin === "auto" ? "收口提炼" : "抽取";
    const labels = { remember: rememberLabel, evidence: "追加证据", relate: "关系判定", verify: "代码核验" };
    lines.push("模型产出记录:", ...p.model_outputs.map((o) => `  [${short(o.event_id)}] ${labels[o.kind]}: ${o.model ?? "未记录"}，提示词版本 ${o.prompt_version ?? "未记录"}`));
  }
  if (rel.length) {
    lines.push("关联:", ...rel.map((l) => {
      const n = all.get(l.id)!;
      return `  ${LINK_LABEL[l.type]} [${short(n.id)}]${linkState(n)} ${SCOPE_LABEL(n, names)} ${KIND_LABEL[n.kind]}${marks(n)}: ${firstLine(n.text, SEARCH_BRIEF_CHARS)}`;
    }));
  }
  const shown = new Set<string | undefined>([p.supersedes, p.superseded_by, ...p.conflicts, ...p.pending_corrections, ...rel.map((l) => l.id)]);
  const near = store.neighbors(p.id);
  if (near === null) lines.push("相关: 近邻不可用，这条还没有向量");
  else {
    const rows = near.filter((n) => !shown.has(n.prop.id)).slice(0, GET_MAX_NEIGHBORS).map(({ prop: n, similarity }) =>
      `  [${short(n.id)}] ${SCOPE_LABEL(n, names)} ${KIND_LABEL[n.kind]}${marks(n)}: ${n.text.split("\n")[0]}（${similarity.toFixed(2)}）`);
    if (rows.length) lines.push("相关（向量近邻）:", ...rows);
  }
  return lines;
}

/** --expand 的当时对话或导入的原文件。 */
function propDiscussionLines(p: Proposition, quotes: string[]): string[] {
  const disc = expandSource(p.source);
  if (disc || !p.import_ref) {
    // §8.11.4：原对话不在了，先列库里存的原话，再说原对话不可用
    if (!disc && quotes.length) return ["", `--- 原对话已不可用：transcript 不存在或定位点失效（${p.source.transcript ? "定位点失效" : "没有 transcript"}），下面是库里存的原话 ---`, ...quotes];
    return ["", "--- 当时的讨论 ---", disc ? disc : "来源不可用：transcript 不存在或定位点失效。"];
  }
  // Pensieve 导入条没有 transcript：打开导入时记下的原 md 文件（§11.6 (iii)）
  const r = expandImport(p.import_ref);
  if (r.ok) return ["", "--- Pensieve 原文件 ---", `${displayPath(r.path, homedir())}${r.changed ? "（导入后改过：内容哈希与导入时不同，下面是现在的内容）" : ""}`, r.text, ...(r.truncated ? ["（已截断，完整内容看原文件）"] : [])];
  return ["", "--- Pensieve 原文件 ---", `原文件不可用：${r.reason}`];
}

/**
 * ab get 的「用前先核对代码」行（设计 2026-12-23 第 1 条）：只对有项目的坑/事实/决定、有效（active）的条目，不调模型。
 * 有代码依据就逐条标还在/已变（沿用 citationsStale 的时间预算，超时就只列位置）；没有就提示先读代码。
 * 引用已变或从没核对过，排进现有 verify_queue（同一条不重复放；没有本地仓库的项目不入队）。
 */
function precheckLine(store: Store, p: Proposition, registry: RegistryEntry[]): string {
  if (p.state !== "active" || p.project_id === null || p.kind === "rule") return "";
  const last = intake.lastVerify(store.workDb, p.id);
  if (last?.outcome === "not_verifiable" || last?.outcome.startsWith("not_verifiable:")) return "";
  const name = store.listProjects().find((x) => x.id === p.project_id)?.name;
  const root = name ? (registry.find((e) => e.name === name)?.path ?? null) : null;
  let hasRepo = false;
  if (root) { try { realpathSync(root); hasRepo = true; } catch { hasRepo = false; } }
  const correct = `ab correct ${short(p.id)} --text <新内容> --summary <…>（写全：旧条目里还成立的也写进去）`;
  const refs = p.code_evidence?.refs ?? [];
  let shouldQueue = false;
  let line: string;
  if (refs.length) {
    const states = hasRepo
      ? citationStates(root!, refs, performance.now() + CITE_CHECK_BUDGET_MS)
      : refs.map(() => "unchecked" as const);
    shouldQueue = states.includes("changed");
    const where = (r: (typeof refs)[number]) => "path" in r ? `${r.path}:${r.line_start}${r.line_end !== r.line_start ? `-${r.line_end}` : ""}` : `commit ${r.commit.slice(0, 10)}`;
    const shown = refs.map((r, i) => states[i] === "present" ? `${where(r)}（还在）` : states[i] === "changed" ? `${where(r)}（已变）` : where(r)).join("、");
    line = `用前先核对代码：${shown}；对不上就改：${correct}`;
  } else {
    if (p.stale || last?.outcome === "contradicted") line = `上次核对和代码对不上，用前先读代码；对不上就改：${correct}`;
    else if (last?.outcome.startsWith("inconclusive")) line = `核对过，没找到足够依据，用前先读代码；对不上就改：${correct}`;
    else line = `还没和代码核对过，用前先读代码；对不上就改：${correct}`;
    // 证据不足/出错仍是没下结论，继续排队；与代码不符已有结论，不重复排队
    shouldQueue = !last || last.outcome.startsWith("inconclusive") || last.outcome.startsWith("error:");
  }
  if (hasRepo && shouldQueue) {
    try { store.queueReverify([p.id], new Date()); } catch { /* 库忙或只读时跳过 */ }
  }
  return line;
}

/** 输出一个条目：默认给编号行、原句、适用情形、详情、可信状态和警示；末尾一行用前先核对代码；其余放 --expand。 */
function showProp(store: Store, p: Proposition, expand: boolean, registry: RegistryEntry[] = []): void {
  const names = namesOf(store);
  const stateMark = p.state === "archived" ? "（已归档）" : p.state === "superseded" ? "（已被替代）" : "";
  const header = `[${short(p.id)}] ${SCOPE_LABEL(p, names)} ${KIND_LABEL[p.kind]}${stateMark}${p.confirmed ? "" : p.origin === "extract" ? " 未确认（自动沉淀）" : p.origin === "auto" ? " 未确认（收口提炼）" : " 未确认（agent 自记）"}${unresolvedMark(p)}${p.unreconciled ? " 关系未判定" : ""}: ${p.text}`;
  const linesOut = [
    header,
    p.trigger ? `触发: ${p.trigger}` : "",
    p.scenes.length ? `场景: ${p.scenes.map((s) => SCENE_ZH[s] ?? s).join("/")}` : "",
    p.body ? `正文:\n${p.body}` : "",
    p.value?.flags?.includes("body_dropped") ? "正文未入库（抽取时被校验拦下）" : "",
    confirmedLine(p),
    ...propWarningLines(store, p, registry),
  ].filter(Boolean);
  const precheck = precheckLine(store, p, registry);
  if (!expand) {
    linesOut.push(`更多用 ab get ${short(p.id)} --expand 看：来由、否掉的方案、原话、关联、近邻、当时对话`);
    if (precheck) linesOut.push(precheck);
    console.log(linesOut.join("\n"));
    return;
  }
  const quotes = quoteLines(p);
  linesOut.push(...propExpandDetailLines(store, p, names, propAltLines(p), quotes));
  linesOut.push(...propRelationLines(store, p, names));
  linesOut.push(...propDiscussionLines(p, quotes));
  if (precheck) linesOut.push(precheck);
  console.log(linesOut.join("\n"));
}

type GetTarget = { kind: "theme"; theme: Theme } | { kind: "prop"; prop: Proposition };

/** 按前缀解析 ab get 的目标；找不到或前缀不唯一时返回一行说明。主题 id 以 th 开头，条目 id 是十六进制，不会混。 */
function resolveGetTarget(proj: Projection, prefix: string): GetTarget | string {
  if (prefix.startsWith("th")) {
    const hits = [...proj.themes.values()].filter((t) => t.id.startsWith(prefix));
    if (hits.length === 1) return { kind: "theme", theme: hits[0] };
    return hits.length === 0 ? `找不到主题: ${prefix}` : `前缀不唯一，匹配了 ${hits.length} 个主题: ${prefix}`;
  }
  const hits = [...proj.props.values()].filter((p) => p.id.startsWith(prefix));
  if (hits.length === 1) return { kind: "prop", prop: hits[0] };
  return hits.length === 0 ? `找不到记忆: ${prefix}` : `前缀不唯一，匹配了 ${hits.length} 条: ${prefix}`;
}

function printGetTarget(store: Store, proj: Projection, target: GetTarget, expand: boolean, logged: { get: string[]; summary: string[] }, registry: RegistryEntry[] = []): void {
  const add = (id: string): void => { if (!logged.get.includes(id)) logged.get.push(id); };
  if (target.kind === "theme") {
    const shown = showTheme(store, proj, target.theme, expand);
    for (const id of shown.originalIds) add(id);
    logged.summary.push(...shown.summaryIds);
  } else {
    showProp(store, target.prop, expand, registry);
    add(target.prop.id);
  }
}

function logGetDeliveries(store: Store, logged: { get: string[]; summary: string[] }): void {
  if (!logged.get.length && !logged.summary.length) return;
  telemetry(() => {
    const ctx = detectCtx(store, process.cwd());
    const now = new Date();
    logQuery(store.workDb, ctx, "get", now);
    if (logged.get.length) logInjections(store.workDb, ctx, "get", logged.get, now);
    if (logged.summary.length) logInjections(store.workDb, ctx, "summary", logged.summary, now);
  });
}

function cmdGet(argv: string[]): void {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { expand: { type: "boolean", default: false } },
    strict: true,
    allowPositionals: true,
  });
  if (!positionals.length || !positionals[0]) die("用法: ab get <id 前缀>… [--expand]");
  const store = open();
  let failed = false;
  let blocks = 0;
  const separate = (): void => { if (blocks++) console.log(""); };
  const logged = { get: [] as string[], summary: [] as string[] };
  const seen = new Set<string>();
  try {
    const proj = store.project();
    const registry = loadRegistry();
    for (const prefix of positionals) {
      const target = resolveGetTarget(proj, prefix);
      if (typeof target === "string") {
        // 写在正文里：agent 常丢掉 stderr，说明写在那里等于没说
        failed = true;
        separate();
        console.log(target);
        continue;
      }
      const id = target.kind === "theme" ? target.theme.id : target.prop.id;
      if (seen.has(id)) continue;
      seen.add(id);
      separate();
      printGetTarget(store, proj, target, values.expand === true, logged, registry);
    }
    logGetDeliveries(store, logged);
  } finally {
    store.close();
  }
  if (failed) process.exitCode = 1;
}

async function cmdCorrect(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      text: { type: "string" },
      summary: { type: "string" },
      why: { type: "string" },
      confirmed: { type: "boolean", default: false },
      "from-worker": { type: "string" },
      "body-file": { type: "string" },
      alternative: { type: "string", multiple: true, default: [] },
      anchor: { type: "string", multiple: true, default: [] },
    },
    strict: true,
    allowPositionals: true,
  });
  if (!positionals[0]) die("用法: ab correct <id 前缀> --text <新内容> --summary <当时在讨论什么>");
  if (!values.text) die("缺少 --text");
  if (!values.summary) die("缺少 --summary");
  // 详情是结论内容：标题改了不能照搬，不继承旧条目的 body 和 alternatives（§8.11.5）
  const detail = readDetailArgs(values["body-file"], values.alternative as string[]);
  const store = open();
  try {
    const old = findByPrefix(store, positionals[0]);
    if (old.state !== "active") die(`只能纠正仍有效的记忆，这条是 ${old.state}: ${short(old.id)}`);
    const projectName = old.project_id === null ? null : (namesOf(store).get(old.project_id) ?? null);
    const registry = loadRegistry();
    const rawAnchors = values.anchor as string[];
    let anchors: string[] | undefined;
    let anchorHead: string | undefined;
    if (rawAnchors.length === 0) {
      if (old.anchors.length) {
        anchors = old.anchors;
        anchorHead = resolveAnchorHead(old.anchors, projectName, registry);
      }
    } else {
      const resolved = resolveAnchorsForCli(rawAnchors, projectName, registry, true);
      if (!resolved.isNone && resolved.anchors?.length) {
        anchors = resolved.anchors;
        anchorHead = resolved.anchorHead;
      }
    }
    let source: SourcePointer;
    let missingWorker = false;
    if (values["from-worker"]) {
      const w = workerSource(values["from-worker"], values.summary);
      source = w.source;
      missingWorker = w.missing;
    } else {
      const found = detectHost();
      const det: Detection | null = found.ok ? found.detection : null;
      const transcript = det?.transcript ?? null;
      source = {
        host: det?.host ?? null,
        session_id: det?.session_id ?? null,
        transcript,
        anchor: det && transcript ? latestAnchor(det.host, transcript) : null,
        summary: values.summary,
      };
    }
    // 新条目沿用旧条目的主题：成员跟着条目走，不改关系不改状态（旧条目被替代后主题成员只剩新条目）
    const inheritInput = relateInput({ kind: old.kind, text: values.text, why: values.why, trigger: old.trigger ?? undefined, body: detail.body ?? null, alternatives: detail.alternatives ?? [] });
    const id = store.rememberWithMembers(old.project_id, source.session_id, false, {
      kind: old.kind,
      text: values.text,
      why: values.why,
      ...detail,
      for_workers: old.for_workers || undefined,
      confirmed: values.confirmed === true,
      supersedes: old.id,
      trigger: old.trigger,
      scenes: old.scenes.length ? old.scenes : undefined,
      on_demand: old.on_demand || undefined,
      ...(anchors?.length ? { anchors, ...(anchorHead ? { anchor_head: anchorHead } : {}) } : {}),
      source,
    }, (newId) => old.themes.map((theme) => ({
      kind: "member" as const,
      project_id: old.project_id,
      session_id: null,
      target_id: newId,
      body: {
        theme,
        op: "join" as const,
        project_id: old.project_id,
        reason: `ab correct 继承旧条目主题 ${short(old.id)}`,
        model: "user",
        prompt_version: "user",
        input: inheritInput,
        peer: true as const,
      },
    })));
    let out = values.confirmed === true || (old.confirmed_by !== "user" && !old.redline)
      ? `已纠正 [${short(id)}] 替代 [${short(old.id)}]: ${values.text}`
      : `已写下更正 [${short(id)}]，旧条目 [${short(old.id)}] ${old.redline ? "是红线" : "是用户确认的"}，仍然有效；用户认可后 ab confirm ${short(id)} 才替代`;
    if (missingWorker) out += "\n未找到子代理会话记录";
    else if (source.transcript === null) out += "\n未找到会话记录，这条记忆没有可展开的来源。";
    if (!values.confirmed) out += `\n未确认：不进 brief，用户认可后 ab confirm ${short(id)}`;
    const reason = await updateVectors(store);
    if (reason) out += `\n向量未更新：${reason}`;
    console.log(out);
    kickAfterWrite(store);
  } finally {
    store.close();
  }
}

function cmdConfirm(argv: string[]): void {
  const { positionals } = parseArgs({ args: argv, strict: true, allowPositionals: true });
  if (!positionals[0]) die("用法: ab confirm <id 前缀>");
  const store = open();
  try {
    const p = findByPrefix(store, positionals[0]);
    if (p.confirmed && p.confirmed_by === "user" && !p.stale) {
      console.log(`已是确认状态 [${short(p.id)}] ${p.text}`);
      return;
    }
    const found = detectHost();
    const det = found.ok ? found.detection : null;
    if (p.stale) {
      const name = store.listProjects().find(project => project.id === p.project_id)?.name;
      const entry = loadRegistry().find(entry => entry.name === name);
      let head: string | null = p.stale.head;
      if (entry?.path) {
        try { head = resolveTrunkRef(entry.path, entry.trunk)?.sha ?? p.stale.head ?? new RepoTools(entry.path).head(); } catch { /* 本地仓库不可用时仍允许用户确认 */ }
      }
      const now = new Date();
      store.commit([{ kind: "confirm", project_id: p.project_id, session_id: det?.session_id ?? null, target_id: p.id, body: { by: "user", override_stale: true } }], tx => {
        if (head) intake.recordVerify(tx, p.id, head, "verified", now);
        intake.dequeueReverify(tx, p.id);
      });
    } else store.lifecycle("confirm", p.id, det?.session_id ?? null);
    console.log(`已确认${p.stale ? "并清除与代码不符标记" : ""} [${short(p.id)}] ${p.text}`);
    // §12.6.7 T7：在 agent 会话里执行也记成用户确认，所以把这件事说出来，并记下是哪个会话执行的
    if (det) console.log(`这次记为用户确认，由 ${det.host} 会话 ${(det.session_id ?? "未知").slice(0, 8)} 执行。只有用户明确说认可时才该执行这条命令；如果不是，请如实告诉用户。`);
    kickAfterWrite(store);
  } finally {
    store.close();
  }
}

type VerifyFlags = { ref?: string; changed?: boolean; run?: boolean; "dry-run"?: boolean; json?: boolean; stale?: boolean; limit?: string };

/** 只做参数校验与分派：--changed 扫描入队（可当场核验）、--stale 重核带标记条目和按 id 单条核验是三条独立子命令。 */
async function cmdVerify(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args: argv, options: { ref: { type: "string" }, changed: { type: "boolean" }, run: { type: "boolean" }, "dry-run": { type: "boolean" }, json: { type: "boolean" }, stale: { type: "boolean" }, limit: { type: "string" } }, strict: true, allowPositionals: true });
  if (values.stale) {
    if (values.changed || values.ref !== undefined || values.run || values["dry-run"] || values.json || positionals.length > 0) die("用法: ab verify --stale [--limit N]");
    if (values.limit !== undefined && !/^[1-9]\d*$/.test(values.limit)) die("--limit 必须是正整数");
    const store = open();
    try {
      await runVerifyStale(store, values.limit === undefined ? undefined : Number.parseInt(values.limit, 10));
    } finally { store.close(); }
    return;
  }
  if (values.limit !== undefined) die("--limit 只能配合 --stale 使用");
  if (!values.changed && (values.run || values["dry-run"] || values.json)) die("--run、--dry-run、--json 只能配合 --changed 使用");
  if (values.run && values["dry-run"]) die("--run 与 --dry-run 不能同时使用");
  if (positionals.length !== 1) die(values.changed ? "用法: ab verify --changed <项目> [--ref <git-ref>] [--run | --dry-run] [--json]" : "用法: ab verify <id 前缀> [--ref <git-ref>]");
  const store = open();
  try {
    if (values.changed) await runVerifyChanged(store, positionals[0], values);
    else await runVerifySingle(store, positionals[0], values);
  } finally { store.close(); }
}

/** 队列只按主干核验：显式 --ref 指向非主干提交时，不带 --run 入队的任务永远等不到核验，直接拒绝。 */
function rejectNonTrunkRef(entry: RegistryEntry, ref: string): void {
  let target, trunk;
  try {
    target = resolveTrunkRef(entry.path!, entry.trunk, ref);
    trunk = resolveTrunkRef(entry.path!, entry.trunk);
  } catch (e) { die((e instanceof Error ? e.message : String(e)).split("\n")[0]); }
  if (target && target.sha !== trunk?.sha) die(`--ref ${ref} 不是主干（${trunk?.ref ?? "无主干"}）：队列只按主干核验，非主干 ref 请加 --run 当场核验（最多当场核 ${MAX_MANUAL_VERIFY_PER_RUN} 条，余项不会按此 ref 自动续核，需逐条 ab verify <id> --ref ${ref}）`);
}

/** --ref 是否解析到非主干提交（解析失败当作否，由后面的扫描报错）。 */
function isNonTrunkRef(entry: RegistryEntry, ref: string): boolean {
  try {
    const target = resolveTrunkRef(entry.path!, entry.trunk, ref);
    return !!target && target.sha !== resolveTrunkRef(entry.path!, entry.trunk)?.sha;
  } catch { return false; }
}

function printChangeScan(result: ChangeScanResult, values: VerifyFlags, leftover: string[] = []): void {
  if (values.json) return void console.log(JSON.stringify(result));
  console.log(`${values["dry-run"] ? "预演，未写入。" : ""}项目 ${result.project}，trunk-ref ${result.trunkRef ?? "无"} @${result.head?.slice(0, 7) ?? "无提交"}`);
  console.log(`检查 ${result.checked}，命中 ${result.hits}，基线平移 ${result.shifted}，预筛跳过 ${result.prescreened}，${values["dry-run"] ? "预计" : ""}入队 ${result.enqueued}，截掉 ${result.truncated}`);
  console.log(`跳过：${Object.entries(result.skipped).map(([reason, count]) => `${reason} ${count}`).join("，")}`);
  if (result.run) console.log(`核验：${Object.entries(result.run).filter(([key]) => key !== "problems").map(([verdict, count]) => `${verdict} ${count}`).join("，")}${result.run.problems.length ? `\n${result.run.problems.join("\n")}` : ""}`);
  if (values.run && values.ref !== undefined && leftover.length > 0) {
    const shown = leftover.slice(0, 10).map(short).join("、");
    console.log(`--run 最多当场核 ${MAX_MANUAL_VERIFY_PER_RUN} 条，余项不会按 ref ${values.ref} 自动续核；逐条用法 ab verify <id> --ref ${values.ref}，余项：${shown}${leftover.length > 10 ? `，等 ${leftover.length} 条` : ""}`);
  }
  if (!values.run && !values["dry-run"] && result.enqueued > 0) console.log("已入队，下一次巡检（约 30 分钟内）开始处理，每轮最多核验 10 条；积压或失败项留待后续巡检；要当场核验加 --run。");
}

/** ab verify --changed：扫描入队，只入队不唤醒后台，由 30 分钟一次的巡检核验；--run 当场核验本项目队列（最多 3 条），写了核验事件就登记有活让排空重算知识。 */
async function runVerifyChanged(store: Store, project: string, values: VerifyFlags): Promise<void> {
  const entry = loadRegistry().find(entry => entry.name === project);
  if (!entry) die(`未登记项目：${project}`);
  if (!entry.path) die(`项目 ${entry.name} 没有本地仓库路径`);
  try { realpathSync(entry.path); } catch { die(`本地项目仓库不可用：${entry.path}`); }
  if (values.ref !== undefined && !values.run) rejectNonTrunkRef(entry, values.ref);
  let result;
  let failure: string | null = null;
  let holder: string | null = null;
  try {
    const deps = values.run ? workDeps(store) : null;
    if (deps?.verifyChat && "error" in deps.verifyChat) throw new Error(`核验模型不可用：${deps.verifyChat.message}`);
    holder = values.run ? intake.acquireLease(store.workDb, new Date()) : null;
    if (values.run && !holder) throw new Error("后台 work 正在运行，租约忙，请稍后重试");
    result = scanChangedProject(store, entry, { ref: values.ref, dryRun: !!values["dry-run"], now: new Date() });
    if (deps && holder) {
      if (!result.head) throw new Error("项目主干提交不可用");
      result.run = await verifyQueuedForProject(deps, entry, result.head, holder);
    }
  } catch (e) {
    failure = (e instanceof Error ? e.message : String(e)).split("\n")[0];
  } finally {
    if (holder) {
      intake.releaseLease(store.workDb, holder);
      if (failure !== null) kickIfPending(store);
    }
  }
  if (failure !== null || !result) die(failure ?? "核验失败"); // die 直接退出进程，要等租约放掉、补查完再调
  let leftover: string[] = [];
  if (values.run && values.ref !== undefined && isNonTrunkRef(entry, values.ref)) {
    const queued = intake.queuedReverify(store.workDb);
    const pid = store.listProjects().find(p => p.name === entry.name)?.id;
    leftover = [...store.project().props.values()].filter(p => queued.has(p.id) && (p.project_id === pid || p.anchors.some(a => parseAnchor(a).repo === entry.name))).sort((a, b) => a.seq - b.seq).map(p => p.id);
  }
  printChangeScan(result, values, leftover);
  if (!values.run) return;
  if (result.run && result.run.verified + result.run.holds + result.run.contradicted > 0) kickAfterWrite(store); // 持租期间别人的请求，放租后补查
  else kickIfPending(store);
}

/** 核验模型底链：读 <home>/verify.json（没有就用 extract.json）和钥匙串。 */
function verifyChatBase(): { chat: Chat; model: string } {
  const cfg = loadVerifyConfig(home());
  if ("error" in cfg) die(`核验模型配置不可用：${cfg.error}`);
  const base = chatChain(cfg, readKey, (c, k) => chatClient(c, k, undefined));
  if ("error" in base) die(`核验模型不可用：${base.message}`);
  return base;
}

/** 给一条核验包一层独立的模型名记录：并发时每条各自记住实际用到的模型（备用渠道时是备用那个）。 */
function trackingVerifyChat(base: Chat, initialModel: string): { chat: Chat; model: () => string } {
  let model = initialModel;
  const chat: Chat = async (messages, opts) => {
    const r = await base(messages, opts);
    if (r.model) model = r.model;
    return r;
  };
  return { chat, model: () => model };
}

/** 核验模型客户端：返回 chat 与最近一次回话的模型名。 */
function verifyChatClient(): { chat: Chat; model: () => string } {
  const base = verifyChatBase();
  return trackingVerifyChat(base.chat, base.model);
}

/** ab verify <id>：当场核验一条，写下 verify 事件后唤醒重算。 */
async function runVerifySingle(store: Store, prefix: string, values: VerifyFlags): Promise<void> {
  const p = findByPrefix(store, prefix);
  const blocked = verifyBlockReason(p);
  if (!blocked.ok) die(blocked.reason);
  const name = store.listProjects().find(project => project.id === p.project_id)?.name;
  const root = name ? loadRegistry().find(entry => entry.name === name)?.path ?? null : null;
  if (!root) die("找不到该记忆的本地项目仓库");
  try { realpathSync(root); } catch { die(`本地项目仓库不可用：${root}`); }
  let tools: RepoTools;
  try {
    tools = values.ref !== undefined ? new GitRefRepoTools(root, values.ref) : new RepoTools(root);
  } catch {
    die(values.ref !== undefined ? `无法解析 --ref ${values.ref}，请检查提交或分支是否有效` : `本地项目仓库不可用：${root}`);
  }
  const head = tools.head();
  if (!head) die("项目仓库无法解析 HEAD");
  const { chat, model } = verifyChatClient();
  let result;
  try {
    result = await verifyProposition(chat, tools, p);
  } catch (e) {
    die(`核验失败：${e instanceof Error ? e.message : String(e)}`);
  }
  if (commitSingleVerify(store, p, head, result, model())) kickAfterWrite(store);
}

/** ab verify --stale [--limit N]：一条显式命令重核带"与代码不符"标记的条目（不自动开跑，当场调用模型）。 */
const STALE_VERIFY_CONCURRENCY = 4;

async function runVerifyStale(store: Store, limit: number | undefined): Promise<void> {
  const props = [...store.project().props.values()];
  const lastAt = new Map(props.map((p) => {
    const last = intake.lastVerify(store.workDb, p.id);
    const ms = last ? Date.parse(last.at) : NaN;
    return [p.id, Number.isFinite(ms) ? ms : 0] as const;
  }));
  const all = props
    .filter((p) => p.state === "active" && p.stale !== null && p.project_id !== null && p.kind !== "rule")
    .sort((a, b) => lastAt.get(a.id)! - lastAt.get(b.id)! || a.seq - b.seq);
  if (!all.length) {
    console.log("没有带与代码不符标记的条目。");
    return;
  }
  const registry = loadRegistry();
  const names = namesOf(store);
  const repoCache = new Map<string, { root: string; tools: RepoTools; head: string } | { skip: string }>();
  const repoOf = (name: string | undefined): { root: string; tools: RepoTools; head: string } | { skip: string } => {
    const key = name ?? "(未登记项目)";
    const cached = repoCache.get(key);
    if (cached) return cached;
    const root = name ? (registry.find((e) => e.name === name)?.path ?? null) : null;
    let info: { root: string; tools: RepoTools; head: string } | { skip: string };
    if (!root) info = { skip: "找不到该记忆的本地项目仓库" };
    else {
      try {
        const tools = new RepoTools(root);
        const head = tools.head();
        info = head ? { root, tools, head } : { skip: "项目仓库无法解析 HEAD" };
      } catch {
        info = { skip: `本地项目仓库不可用（${root}）` };
      }
    }
    repoCache.set(key, info);
    return info;
  };
  const targets: { p: Proposition; repo: { root: string; tools: RepoTools; head: string } }[] = [];
  let skipped = 0;
  for (const p of all) {
    if (limit !== undefined && targets.length >= limit) break;
    const info = repoOf(p.project_id === null ? undefined : names.get(p.project_id));
    if ("skip" in info) { console.log(`跳过 [${short(p.id)}]：${info.skip}`); skipped++; continue; }
    targets.push({ p, repo: info });
  }
  const base = verifyChatBase();
  let wrote = 0;
  let failed = 0;
  const runOne = async ({ p, repo }: { p: Proposition; repo: { root: string; tools: RepoTools; head: string } }): Promise<void> => {
    const client = trackingVerifyChat(base.chat, base.model);
    let result;
    try {
      result = await verifyProposition(client.chat, repo.tools, p);
    } catch (e) {
      console.log(`核验 [${short(p.id)}] 失败：${(e instanceof Error ? e.message : String(e)).split("\n")[0]}`);
      failed++;
      intake.recordVerify(store.workDb, p.id, repo.head, `error:${e instanceof WorkFailure ? e.code : "network"}`, new Date());
      return;
    }
    if (commitSingleVerify(store, p, repo.head, result, client.model())) wrote++;
  };
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(STALE_VERIFY_CONCURRENCY, targets.length) }, async () => {
    while (next < targets.length) await runOne(targets[next++]);
  }));
  const left = all.length - targets.length - skipped;
  console.log(`带标记 ${all.length} 条，这次处理 ${targets.length} 条：写核验事件 ${wrote} 条，跳过 ${skipped} 条，失败 ${failed} 条${left > 0 ? `，还剩 ${left} 条（用 --limit 继续）` : ""}`);
  if (wrote > 0) kickAfterWrite(store);
}

/** 单条核验结果同事务写：verify 事件（转正 / holds / 与代码不符才写）、尝试记录、出队；打印结论。返回有没有写事件。 */
function commitSingleVerify(store: Store, p: Proposition, head: string, result: Awaited<ReturnType<typeof verifyProposition>>, model: string): boolean {
  const appends = result.verdict === "verified" || result.verdict === "holds" || result.verdict === "contradicted"
    ? [{ kind: "verify" as const, project_id: p.project_id, session_id: null, target_id: p.id, body: { outcome: result.verdict, head, refs: result.refs, model, prompt_version: VERIFY_PROMPT_VERSION } }]
    : [];
  store.commit(appends, tx => {
    intake.recordVerify(tx, p.id, head, result.verdict === "inconclusive" ? nextVerifyOutcome(intake.lastVerify(tx, p.id)?.outcome, result.verdict) : result.verdict, new Date());
    intake.dequeueReverify(tx, p.id);
  });
  const after = store.project().props.get(p.id)!;
  console.log(`核验 [${short(p.id)}] ${result.verdict} @${head.slice(0, 7)}${!p.confirmed && !after.confirmed && (result.verdict === "verified" || result.verdict === "holds") ? "，不自动转正" : ""}`);
  return appends.length > 0;
}

/** withIndex：连向量库一起复制（主题回填预演要靠已存向量认孤立条目，空向量库会把它们全算成"等向量"）。 */
function openReadOnlySnapshot(root: string, prefix = "ab-synth-ro-", withIndex = false): { store: Store; cleanup: () => void } {
  const storeFile = join(root, "store.db");
  if (!existsSync(storeFile)) {
    const store = new Store(":memory:", ":memory:");
    let closed = false;
    return {
      store,
      cleanup: () => {
        if (closed) return;
        closed = true;
        store.close();
      },
    };
  }
  const tmpDir = mkdtempSync(join(tmpdir(), prefix));
  const files = withIndex && existsSync(join(root, "index.db")) ? ["store.db", "index.db"] : ["store.db"];
  for (const file of files) {
    for (const suffix of ["", "-wal", "-shm"]) {
      const src = join(root, `${file}${suffix}`);
      if (existsSync(src)) copyFileSync(src, join(tmpDir, `${file}${suffix}`));
    }
  }
  const store = new Store(join(tmpDir, "store.db"), files.includes("index.db") ? join(tmpDir, "index.db") : ":memory:");
  let cleaned = false;
  return {
    store,
    cleanup: () => {
      if (cleaned) return;
      cleaned = true;
      try {
        store.close();
      } finally {
        rmSync(tmpDir, { recursive: true, force: true });
      }
    },
  };
}

async function cmdSynthesize(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      spec: { type: "string", multiple: true, default: [] },
      "diff-base": { type: "string" },
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: true,
  });
  const specs = values.spec as string[];
  if (positionals.length !== 1 || !specs.length) {
    die(`用法: ab synthesize <项目> --spec <文件>... [--diff-base <ref>] [--dry-run] [--json]\n${usageFor("synthesize")}`);
  }
  const projectName = positionals[0];
  const registry = loadRegistry();
  const entry = registry.find((e) => e.name === projectName);
  if (!entry) die(`未登记项目：${projectName}\n${usageFor("synthesize")}`);
  if (!entry.path) die(`项目 ${entry.name} 没有本地仓库路径`);
  try {
    realpathSync(entry.path);
  } catch {
    die(`本地项目仓库不可用：${entry.path}`);
  }
  try {
    loadSpecs(specs);
  } catch (e) {
    die((e instanceof Error ? e.message : String(e)).split("\n")[0]);
  }

  const cfg = loadChatConfig(home());
  if ("error" in cfg) die(`沉淀模型配置不可用：${cfg.error}`);
  const base = chatChain(cfg, readKey, (c, k) => chatClient(c, k, undefined));
  if ("error" in base) die(`沉淀模型不可用：${base.message}`);
  let model = base.model;
  const chat: Chat = async (messages, opts) => {
    const r = await base.chat(messages, opts);
    if (r.model) model = r.model;
    return r;
  };

  const dryRun = values["dry-run"] === true;
  const handle = dryRun ? openReadOnlySnapshot(home()) : (() => {
    const s = open();
    return { store: s, cleanup: () => s.close() };
  })();

  let fatalError: string | null = null;
  try {
    const found = detectHost();
    const det = found.ok ? found.detection : null;
    const source: SourcePointer = {
      host: det?.host ?? null,
      session_id: det?.session_id ?? null,
      transcript: det?.transcript ?? null,
      anchor: det?.transcript && det ? latestAnchor(det.host, det.transcript) : null,
      summary: "ab synthesize 需求收口综合沉淀",
    };

    let result;
    try {
      result = await synthesizeProject({
        store: handle.store,
        project: projectName,
        registry,
        specs,
        diffBase: values["diff-base"],
        dryRun,
        chat,
        model,
        source,
        updateVectors: dryRun ? undefined : updateVectors,
      });
    } catch (e) {
      fatalError = (e instanceof Error ? e.message : String(e)).split("\n")[0];
    }

    if (!fatalError && result) {
      if (values.json) {
        console.log(JSON.stringify(result));
      } else {
        const lines: string[] = [
          `${result.dryRun ? "预演，未写入。" : ""}项目 ${result.project}（HEAD @${result.head.slice(0, 7)}，模型 ${result.model}，提示词 ${result.promptVersion}${result.truncated ? "，spec 已截断" : ""}）`,
        ];
        if (!result.created.length) {
          lines.push(`没有提炼出新的项目收口记忆（跳过 ${result.skipped.length} 条）。`);
        } else {
          lines.push(`产出 ${result.created.length} 条未确认收口记忆（绝不自动转正/归档）：`);
          for (const item of result.created) {
            const tags = `${item.onDemand ? "[按需]" : ""}${item.scenes?.length ? `[场景:${item.scenes.join(",")}]` : ""}`;
            lines.push(`  ${item.id ? `[${short(item.id)}]` : "[预演]"} ${KIND_LABEL[item.kind]}[未确认·收口提炼]${tags}: ${item.text}`);
            lines.push(`    锚点（基准 ${item.anchorHead.slice(0, 7)}）: ${item.anchors.join("；")}`);
            if (item.why) lines.push(`    为什么: ${item.why}`);
            if (item.supersedes) lines.push(`    拟替代: [${short(item.supersedes)}]（未确认前不盖掉旧条目）`);
            if (!result.dryRun && item.id) lines.push(`    确认用: ab confirm ${short(item.id)}`);
          }
        }
        if (result.skipped.length) {
          lines.push(`跳过 ${result.skipped.length} 条:`);
          for (const s of result.skipped) lines.push(`  - ${s.text}（${s.reason}）`);
        }
        if (result.draftHints.length) {
          lines.push(`同项目未确认草稿/待处理条目 ${result.draftHints.length} 条（未自动修改或归档）：`);
          for (const h of result.draftHints) {
            lines.push(`  [${h.shortId}] ${KIND_LABEL[h.kind]}（${h.reasons.join("、")}）: ${h.text}`);
          }
          lines.push("清理提示：认可保留用 ab confirm <id>；废案归档用 ab archive <id>");
        }
        if (result.vectorWarning) lines.push(`向量未更新：${result.vectorWarning}`);
        console.log(lines.join("\n"));
      }
      if (!result.dryRun && result.created.length > 0) kickAfterWrite(handle.store);
    }
  } finally {
    handle.cleanup();
  }
  if (fatalError !== null) die(fatalError);
}

function cmdArchive(argv: string[]): void {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { reactivate: { type: "boolean", default: false } },
    strict: true,
    allowPositionals: true,
  });
  if (!positionals[0]) die("用法: ab archive <id 前缀>");
  const store = open();
  try {
    const p = findByPrefix(store, positionals[0]);
    if (values.reactivate && p.state === "superseded" && p.superseded_by) die(`这条旧条目被更正 [${short(p.superseded_by)}] 有效替代，不能直接恢复；要恢复就归档那条更正：ab archive ${short(p.superseded_by)}`);
    const found = detectHost();
    store.lifecycle(values.reactivate ? "reactivate" : "archive", p.id, found.ok ? (found.detection?.session_id ?? null) : null);
    console.log(`${values.reactivate ? "已恢复" : "已归档"} [${short(p.id)}] ${p.text}`);
    kickAfterWrite(store);
  } finally {
    store.close();
  }
}

/** ab tag：改元数据标记，不改正文。支持场景标签（§11.10）、代码锚点（§9.7.7）、按需检索与安全红线标记。 */
function cmdTag(argv: string[]): void {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      scene: { type: "string" },
      anchor: { type: "string", multiple: true, default: [] },
      "on-demand": { type: "boolean", default: false },
      "no-on-demand": { type: "boolean", default: false },
      redline: { type: "boolean", default: false },
      "no-redline": { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: true,
  });
  const hasScene = values.scene !== undefined;
  const rawAnchors = values.anchor as string[];
  const hasAnchor = rawAnchors.length > 0;
  const hasOnDemand = values["on-demand"] === true || values["no-on-demand"] === true;
  const hasRedline = values.redline === true || values["no-redline"] === true;
  if (values["on-demand"] && values["no-on-demand"]) die("--on-demand 与 --no-on-demand 不能同时用");
  if (values.redline && values["no-redline"]) die("--redline 与 --no-redline 不能同时用");
  if (values.redline && values["on-demand"]) die("--redline（常驻安全红线）与 --on-demand（按需检索）不能同时用");
  if (!positionals[0] || (!hasScene && !hasAnchor && !hasOnDemand && !hasRedline))
    die(`用法: ab tag <id 前缀> [--scene <${SCENES.join(",")}|none>] [--anchor <路径>… | --anchor none] [--on-demand | --no-on-demand] [--redline | --no-redline]`);
  const scenes = hasScene ? parseScenes(values.scene!, true) : undefined;
  const store = open();
  try {
    const p = findByPrefix(store, positionals[0]);
    const body: TagBody = {};
    if (hasScene) {
      if (scenes!.length && p.guidance)
        die(`[${short(p.id)}] 是干活偏好（guidance），不能带场景；先 ab guidance ${short(p.id)} --off`);
      body.scenes = scenes;
    }
    if (hasRedline) {
      const wantRedline = values.redline === true;
      if (wantRedline && (!p.confirmed || p.confirmed_by !== "user")) {
        die(`[${short(p.id)}] 必须先由用户本人确认，才能标为安全红线`);
      }
      if (wantRedline && !p.redline) {
        const cur = countActiveRedlines(store.project().props.values());
        if (cur >= REDLINE_MAX) {
          die(`安全红线上限为 ${REDLINE_MAX} 条，当前已有 ${cur} 条；请先用 ab tag <id> --no-redline 腾出名额`);
        }
      }
      body.redline = wantRedline;
      if (wantRedline && p.on_demand) body.on_demand = false;
    }
    if (hasOnDemand) {
      if (values["on-demand"] && p.guidance)
        die(`[${short(p.id)}] 是常驻干活偏好（guidance），不能同时标成按需；先 ab guidance ${short(p.id)} --off`);
      if (values["on-demand"] && (body.redline ?? p.redline))
        die(`[${short(p.id)}] 是安全红线，不能同时标成按需；先 ab tag ${short(p.id)} --no-redline`);
      body.on_demand = values["on-demand"] === true;
    }
    let anchorInfo: { anchors?: string[]; anchorHead?: string; isNone: boolean } | null = null;
    if (hasAnchor) {
      const projectName = p.project_id === null ? null : (namesOf(store).get(p.project_id) ?? null);
      anchorInfo = resolveAnchorsForCli(rawAnchors, projectName, loadRegistry(), true);
      body.anchors = anchorInfo.isNone ? [] : anchorInfo.anchors;
      if (!anchorInfo.isNone && anchorInfo.anchorHead) body.anchor_head = anchorInfo.anchorHead;
    }
    store.lifecycle("tag", p.id, null, body);
    const out: string[] = [];
    if (hasScene) out.push(scenes!.length ? `已设场景 [${short(p.id)}] ${scenes!.join(",")}: ${p.text}` : `已清空场景 [${short(p.id)}]: ${p.text}`);
    if (anchorInfo) out.push(anchorInfo.isNone ? `已清空锚点 [${short(p.id)}]: ${p.text}` : `已设锚点 [${short(p.id)}] ${anchorInfo.anchors!.join("，")}: ${p.text}`);
    if (hasRedline) out.push(body.redline ? `已设为安全红线（豁免衰减） [${short(p.id)}]: ${p.text}` : `已取消安全红线 [${short(p.id)}]: ${p.text}`);
    if (hasOnDemand) out.push(body.on_demand ? `已设为按需检索（不进被动 brief） [${short(p.id)}]: ${p.text}` : `已恢复进被动 brief [${short(p.id)}]: ${p.text}`);
    console.log(out.join("\n"));
    kickAfterWrite(store);
  } finally {
    store.close();
  }
}

function cmdLifecycle(argv: string[]): void {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: true,
  });
  if (positionals.length > 0) die(`用法: ab lifecycle [--dry-run] [--json]\n${usageFor("lifecycle")}`);
  const dryRun = values["dry-run"] === true;
  const handle = dryRun
    ? openReadOnlySnapshot(home())
    : (() => {
        const s = open();
        return { store: s, cleanup: () => s.close() };
      })();
  try {
    const now = new Date();
    if (!dryRun) refreshCitations(handle.store, now);
    const report = runLifecyclePass(handle.store, { dryRun, now });
    if (values.json) console.log(JSON.stringify(report));
    else console.log(formatLifecycleReport(report));
  } finally {
    handle.cleanup();
  }
}

/** --concurrency 的入口校验：1 到 MAX_CONCURRENCY 的整数；不给返回 undefined，由各命令用自己的默认值。 */
function concurrencyFlag(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  try {
    return resolveConcurrency(/^\d+$/.test(raw) ? Number(raw) : NaN);
  } catch {
    return die(`--concurrency 必须是 1 到 ${MAX_CONCURRENCY} 的整数，收到: ${raw}`);
  }
}

/** ab relate --backfill：存量关系回填（A3）。只记关系不改状态，写下的事件带运行 id，ab revert 整次撤销。 */
async function cmdRelateBackfill(values: { project?: string; limit?: string; concurrency?: string; "dry-run"?: boolean; json?: boolean }): Promise<void> {
  const limit = values.limit === undefined ? undefined : Number(values.limit);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) die("--limit 必须是正整数");
  const concurrency = concurrencyFlag(values.concurrency);
  const dryRun = values["dry-run"] === true;
  const store = open();
  try {
    // 租约在服务里放掉，放掉后补查持租约期间的唤醒；向量服务报错这类异常退出也走同一个出口
    const report = await runRelateBackfill(workDeps(store, () => kickIfPending(store)), { project: values.project, limit, concurrency, dryRun, home: home() });
    if (values.json) {
      const { verdicts, ...summary } = report;
      console.log(JSON.stringify(summary));
    } else {
      console.log(formatBackfill(report, dryRun));
    }
    if (report.busy || report.errors > 0) process.exitCode = 1; // 驱动脚本靠退出码判断有没有批没判成
  } catch (e) {
    die(e instanceof Error ? e.message : String(e));
  } finally {
    store.close();
  }
}

const SCENES_USAGE = "用法: ab scenes --backfill [--project <名>] [--kind rule|pitfall|note|decision] [--limit N] [--concurrency 1-8] [--dry-run] [--json]";

/** ab scenes 的参数校验：非法输入在这里一次拒掉，之后相信合同。 */
function parseScenesArgs(argv: string[]): { project?: string; kind?: PropKind; limit?: number; concurrency?: number; dryRun: boolean; json: boolean } {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      backfill: { type: "boolean", default: false },
      project: { type: "string" },
      kind: { type: "string" },
      limit: { type: "string" },
      concurrency: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: true,
  });
  if (!values.backfill || positionals.length) die(SCENES_USAGE);
  if (values.kind !== undefined && !KINDS.includes(values.kind as PropKind)) die(`--kind 必须是 ${KINDS.join("|")}，收到: ${values.kind}`);
  const limit = values.limit === undefined ? undefined : Number(values.limit);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) die("--limit 必须是正整数");
  return { project: values.project, kind: values.kind as PropKind | undefined, limit, concurrency: concurrencyFlag(values.concurrency), dryRun: values["dry-run"] === true, json: values.json === true };
}

/** ab scenes --backfill：存量场景回填（S2）。用抽取模型判场景，每条结论（含空场景）写 tag 事件（带运行 id），ab revert 整次撤销。 */
async function cmdScenes(argv: string[]): Promise<void> {
  const { json, ...opts } = parseScenesArgs(argv);
  const store = open();
  try {
    const report = await runSceneBackfill(workDeps(store, () => kickIfPending(store)), { ...opts, home: home() });
    if (json) {
      const { verdicts, ...summary } = report;
      console.log(JSON.stringify(summary));
    } else {
      console.log(formatSceneBackfill(report, opts.dryRun));
    }
    if (report.busy || report.errors > 0) process.exitCode = 1; // 驱动脚本靠退出码判断有没有批没判成
  } catch (e) {
    die(e instanceof Error ? e.message : String(e));
  } finally {
    store.close();
  }
}

const THEMES_USAGE = "用法: ab themes --backfill [--project <名>] [--limit N] [--concurrency 1-8] [--dry-run] [--json]";

/** ab themes 的参数校验：非法输入在这里一次拒掉，之后相信合同。 */
function parseThemesArgs(argv: string[]): { project?: string; limit?: number; concurrency?: number; dryRun: boolean; json: boolean } {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      backfill: { type: "boolean", default: false },
      project: { type: "string" },
      limit: { type: "string" },
      concurrency: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: true,
  });
  if (!values.backfill || positionals.length) die(THEMES_USAGE);
  const limit = values.limit === undefined ? undefined : Number(values.limit);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) die("--limit 必须是正整数");
  return { project: values.project, limit, concurrency: concurrencyFlag(values.concurrency), dryRun: values["dry-run"] === true, json: values.json === true };
}

/** ab themes --backfill：存量主题归属回填（B1）。给已判过关系的 active 条目判主题，member 事件带运行 id，ab revert 整次撤销。 */
async function cmdThemes(argv: string[]): Promise<void> {
  const { json, ...parsed } = parseThemesArgs(argv);
  const opts = { ...parsed, home: home() };
  // 预演只算计划：读快照，不创建、不迁移真实库，也不初始化模型和向量依赖
  const handle = opts.dryRun ? openReadOnlySnapshot(home(), "ab-themes-ro-", true) : null;
  const store = handle?.store ?? open();
  try {
    const report = handle ? planThemeBackfill(store, opts) : await runThemeBackfill(workDeps(store, () => kickIfPending(store)), opts);
    if (json) {
      const { verdicts, ...summary } = report;
      console.log(JSON.stringify(summary));
    } else {
      console.log(formatThemeBackfill(report, opts.dryRun));
    }
    if (report.busy || report.errors > 0) process.exitCode = 1; // 驱动脚本靠退出码判断有没有批没判成
  } catch (e) {
    // 不能在这里 die()：process.exit 会跳过 finally，预演的只读快照（整库副本）就留在系统临时目录里
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  } finally {
    if (handle) handle.cleanup();
    else store.close();
  }
}

const KNOWLEDGE_USAGE = "用法: ab knowledge --build [--project <名>] [--limit N] [--dry-run] [--json] | ab knowledge --retitle [--project <名>] [--limit N] [--concurrency N] [--dry-run] [--json] | ab knowledge --summarize [--project <名>] [--limit N] [--concurrency N] [--dry-run] [--json] | ab knowledge --check-summaries --judge <模型> [--sample N] [--json] | ab knowledge revert <主题 id 前缀>";

/** ab knowledge 的参数校验：非法输入在这里一次拒掉，之后相信合同。 */
function parseCheckSummariesOptions(values: { project?: string; limit?: string; concurrency?: string; "dry-run"?: boolean; judge?: string; sample?: string }): { judge: string; sample: number } {
  if (values.project !== undefined || values.limit !== undefined || values.concurrency !== undefined || values["dry-run"] === true) die("--check-summaries 只接受 --judge <模型> [--sample N] [--json]");
  const judge = typeof values.judge === "string" ? values.judge.trim() : "";
  if (!judge) die("--check-summaries 需要 --judge <模型>");
  const sample = values.sample === undefined ? SUMMARY_CHECK_SAMPLE : Number(values.sample);
  if (!Number.isInteger(sample) || sample < 1) die("--sample 必须是正整数");
  return { judge, sample };
}

function parseKnowledgeArgs(argv: string[]): { retitle: boolean; summarize: boolean; checkSummaries: boolean; concurrency?: number; project?: string; limit?: number; dryRun: boolean; json: boolean; judge?: string; sample?: number } {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      build: { type: "boolean", default: false },
      retitle: { type: "boolean", default: false },
      summarize: { type: "boolean", default: false },
      "check-summaries": { type: "boolean", default: false },
      judge: { type: "string" },
      sample: { type: "string" },
      concurrency: { type: "string" },
      project: { type: "string" },
      limit: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: true,
  });
  const modes = Number(values.build === true) + Number(values.retitle === true) + Number(values.summarize === true) + Number(values["check-summaries"] === true);
  if (modes !== 1 || positionals.length) die(KNOWLEDGE_USAGE);
  const checkSummaries = values["check-summaries"] === true;
  if (checkSummaries) {
    const { judge, sample } = parseCheckSummariesOptions(values);
    return { retitle: false, summarize: false, checkSummaries: true, dryRun: false, json: values.json === true, judge, sample };
  }
  if (values.judge !== undefined || values.sample !== undefined) die("--judge 和 --sample 只能和 --check-summaries 一起用");
  const limit = values.limit === undefined ? undefined : Number(values.limit);
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) die("--limit 必须是正整数");
  const concurrency = values.concurrency === undefined ? undefined : Number(values.concurrency);
  if (concurrency !== undefined && (!(values.retitle || values.summarize) || !Number.isInteger(concurrency) || concurrency < 1)) die("--concurrency 只能和 --retitle 或 --summarize 一起用，且必须是正整数");
  return { retitle: values.retitle === true, summarize: values.summarize === true, checkSummaries: false, concurrency, project: values.project, limit, dryRun: values["dry-run"] === true, json: values.json === true };
}

/** ab knowledge --build：存量主题的原句知识批量生成（B2）。零模型，derive 事件带运行 id，ab revert 整次撤销。 */
async function cmdKnowledge(argv: string[]): Promise<void> {
  if (argv[0] === "revert") return cmdKnowledgeRevert(argv.slice(1));
  const { json, retitle, summarize, checkSummaries, judge, sample, ...parsed } = parseKnowledgeArgs(argv);
  if (checkSummaries) return cmdKnowledgeCheckSummaries({ judge: judge!, sample: sample! }, json);
  if (retitle) return cmdKnowledgeRetitle(parsed, json);
  if (summarize) return cmdKnowledgeSummarize(parsed, json);
  const { concurrency: _unused, ...rest } = parsed;
  const opts = { ...rest, home: home() };
  // 预演只算计划：读快照，不创建、不迁移真实库
  const handle = opts.dryRun ? openReadOnlySnapshot(home(), "ab-knowledge-ro-") : null;
  const store = handle?.store ?? open();
  try {
    // 零模型零向量：不走 workDeps（它会读模型配置、查钥匙串），只给租约和收尾唤醒要用的三样
    const report = handle ? planKnowledgeBuild(store, opts) : runKnowledgeBuild({ store, now: () => new Date(), afterRelease: () => kickIfPending(store) }, opts);
    if (json) {
      const { themes, ...summary } = report;
      console.log(JSON.stringify(summary));
    } else {
      console.log(formatKnowledgeBuild(report, opts.dryRun));
    }
    if (report.busy || report.errors > 0) process.exitCode = 1; // 驱动脚本靠退出码判断有没有主题没处理成
  } catch (e) {
    // 不能在这里 die()：process.exit 会跳过 finally，预演的只读快照就留在系统临时目录里
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  } finally {
    if (handle) handle.cleanup();
    else store.close();
  }
}

/** ab knowledge --retitle（单 63）：对已有知识的主题调标题模型换标题，并发调用、逐主题串行提交，derive 事件带运行 id，ab revert 整次撤销。 */
async function cmdKnowledgeRetitle(parsed: { concurrency?: number; project?: string; limit?: number; dryRun: boolean }, json: boolean): Promise<void> {
  const titler = createTitler(home());
  if (titler === null) die(`没有 ${join(home(), "knowledge.json")}：先配置标题模型（baseUrl、model、keyService，可选 extraBody、timeoutMs、concurrency）`);
  if ("error" in titler) die(titler.error);
  const opts = { ...parsed, home: home() };
  const handle = opts.dryRun ? openReadOnlySnapshot(home(), "ab-knowledge-ro-") : null;
  const store = handle?.store ?? open();
  try {
    const report = await runKnowledgeRetitle({ store, now: () => new Date(), afterRelease: () => kickIfPending(store), titler }, opts);
    if (json) {
      const { themes, ...summary } = report;
      console.log(JSON.stringify(summary));
    } else console.log(formatRetitle(report, opts.dryRun));
    // 模型失败的主题、调用期间成员变了被丢弃的主题都没处理成：驱动脚本靠退出码判断
    if (report.busy || report.errors > 0 || report.failed > 0 || report.stale > 0) process.exitCode = 1;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  } finally {
    if (handle) handle.cleanup();
    else store.close();
  }
}

/** ab knowledge --summarize：给不脏的主题补写短总结（没有、模型/提示词版本不同、或有句子已失效），脏主题跳过留给后台。 */
async function cmdKnowledgeSummarize(parsed: { concurrency?: number; project?: string; limit?: number; dryRun: boolean }, json: boolean): Promise<void> {
  const titler = createTitler(home());
  if (titler === null) die(`没有 ${join(home(), "knowledge.json")}：先配置标题和总结模型（baseUrl、model、keyService，可选 extraBody、timeoutMs、concurrency）`);
  if ("error" in titler) die(titler.error);
  const opts = { ...parsed, home: home() };
  const handle = opts.dryRun ? openReadOnlySnapshot(home(), "ab-knowledge-ro-") : null;
  const store = handle?.store ?? open();
  try {
    const report = await runKnowledgeSummarize({ store, now: () => new Date(), afterRelease: () => kickIfPending(store), titler }, opts);
    if (json) {
      const { themes, ...summary } = report;
      console.log(JSON.stringify(summary));
    } else console.log(formatSummarize(report, opts.dryRun));
    // 模型失败、调用期间成员变了被丢弃、出错或租约忙：驱动脚本靠退出码判断
    if (report.busy || report.errors > 0 || report.failed > 0 || report.stale > 0) process.exitCode = 1;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exitCode = 1;
  } finally {
    if (handle) handle.cleanup();
    else store.close();
  }
}

/** ab knowledge --check-summaries --judge <模型>：抽当前总结给另一个模型逐条判够不够用、会不会说错。 */
async function cmdKnowledgeCheckSummaries(parsed: { judge: string; sample: number }, json: boolean): Promise<void> {
  const cfg = loadKnowledgeConfig(home());
  if (cfg === null) die(`没有 ${join(home(), "knowledge.json")}：先配置评判模型用的地址和密钥（baseUrl、model、keyService）`);
  if ("error" in cfg) die(cfg.error);
  if (parsed.judge === cfg.model) die(`评判模型 ${parsed.judge} 和写总结的模型同名：换一个别的模型做评判（地址和密钥沿用 knowledge.json）`);
  const key = readKey(cfg.keyService);
  if (typeof key !== "string") die(`knowledge.json 的钥匙串 ${cfg.keyService} 读不到密钥: ${key.error}`);
  const chat = chatClient({ baseUrl: cfg.baseUrl, model: parsed.judge, keyService: cfg.keyService, ...(cfg.extraBody !== undefined ? { extraBody: cfg.extraBody } : {}) }, key, cfg.timeoutMs);
  const store = open();
  try {
    let report;
    try {
      report = await runSummaryChecks({ store, now: () => new Date(), chat, concurrency: cfg.concurrency, judge: parsed.judge }, { sample: parsed.sample });
    } catch (e) {
      die(e instanceof Error ? e.message : String(e));
    }
    console.log(json ? JSON.stringify(report) : formatSummaryChecks(report));
    if (report.failed > 0 || report.errors > 0) process.exitCode = 1;
  } finally {
    store.close();
  }
}

/** ab knowledge revert <主题 id>：把该主题钉回上一版知识，直到它的依据（成员或成员内容）下次变化时后台自动重算（单 41）。 */
function cmdKnowledgeRevert(argv: string[]): void {
  const { positionals } = parseArgs({ args: argv, options: {}, strict: true, allowPositionals: true });
  if (positionals.length !== 1) die(KNOWLEDGE_USAGE);
  const store = open();
  try {
    const hits = [...store.project().themes.values()].filter((t) => t.id.startsWith(positionals[0]));
    if (hits.length !== 1) die(hits.length === 0 ? `找不到主题: ${positionals[0]}` : `前缀不唯一，匹配了 ${hits.length} 个主题: ${positionals[0]}`);
    let pinned;
    try {
      pinned = pinPreviousKnowledge(store, hits[0].id);
    } catch (e) {
      die(e instanceof Error ? e.message : String(e));
    }
    console.log(`已把主题 [${hits[0].id}] 钉回上一版（${pinned.points} 个要点）；成员或成员内容下次变化时后台自动重算，不是永久钉住。`);
    if (pinned.missing.length) console.log(`注意：上一版和现在的成员对不上：${pinned.missing.slice(0, 3).join("；")}${pinned.missing.length > 3 ? `…共 ${pinned.missing.length} 处` : ""}`);
  } finally {
    store.close();
  }
}

/** ab revert：整次撤销一个运行 id 写下的事件（追加 revert 事件，fold 跳过那次运行）；--list 列出库里出现过的运行。 */
function cmdRevert(argv: string[]): void {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      "dry-run": { type: "boolean", default: false },
      reason: { type: "string" },
      list: { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: true,
  });
  const store = open();
  try {
    if (values.list) {
      if (positionals.length) die("用法: ab revert --list [--json]");
      const runs = listRuns(store);
      console.log(values.json ? JSON.stringify(runs) : runs.length ? runs.map(describeRun).join("\n") : "库里没有带运行 id 的事件。");
      return;
    }
    if (positionals.length !== 1) die("用法: ab revert <run> [--dry-run] [--reason <文字>] | ab revert --list [--json]");
    const run = positionals[0];
    let summary;
    try {
      summary = findRevertable(store, run);
    } catch (e) {
      die(e instanceof Error ? e.message : String(e));
    }
    console.log(describeRun(summary));
    if (values["dry-run"]) {
      console.log("dry-run：没写库。");
      return;
    }
    revertRun(store, run, values.reason?.trim() || "ab revert");
    console.log(`已撤销 ${run}：fold 之后跳过它写下的 ${summary.events} 条事件。`);
  } finally {
    store.close();
  }
}

/** ab relate：显式解除关系判定误报冲突（--coexist 共存无关 / --refines 补充细化），走既有 relate L1 事件；成功后唤醒后台，两端的主题归属按新关系重判。 */
async function cmdRelate(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      coexist: { type: "boolean", default: false },
      refines: { type: "boolean", default: false },
      reason: { type: "string" },
      backfill: { type: "boolean", default: false },
      project: { type: "string" },
      limit: { type: "string" },
      concurrency: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      json: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: true,
  });
  if (values.backfill) {
    if (positionals.length || values.coexist || values.refines) die("--backfill 不能和 <id1> <id2>、--coexist、--refines 同用");
    return await cmdRelateBackfill(values);
  }
  if (positionals.length !== 2 || (values.coexist === values.refines)) {
    die("用法: ab relate <id1> <id2> (--coexist | --refines) [--reason <说明>]");
  }
  if (values.concurrency !== undefined) die("--concurrency 只用于 ab relate --backfill，手工关系裁决不接受");
  const store = open();
  try {
    const a = findByPrefix(store, positionals[0]);
    const b = findByPrefix(store, positionals[1]);
    if (a.id === b.id) die("不能对同一条记忆建立关联");
    if (a.state !== "active" || b.state !== "active") die("只能关联仍有效的记忆");
    const outcome = values.refines ? ("refines" as const) : ("unrelated" as const);
    const reason = values.reason?.trim() || (values.refines ? "用户确认补充细化关系，解除误报冲突" : "用户确认两条互补共存，解除误报冲突");
    const found = detectHost();
    const sid = found.ok ? (found.detection?.session_id ?? null) : null;
    store.commit(
      [
        {
          kind: "relate",
          project_id: a.project_id,
          session_id: sid,
          target_id: a.id,
          body: { outcome, target: b.id, reason, model: "user" },
        },
      ],
      () => {},
    );
    console.log(
      outcome === "refines"
        ? `已标记 [${short(a.id)}] 补充了 [${short(b.id)}]（冲突已解除）：${reason}`
        : `已标记 [${short(a.id)}] 与 [${short(b.id)}] 互补共存（冲突已解除）：${reason}`,
    );
    kickAfterWrite(store); // 关系变了，两端的主题归属要重判
  } finally {
    store.close();
  }
}

function cmdGuidance(argv: string[]): void {
  const { values, positionals } = parseArgs({ args: argv, options: { off: { type: "boolean", default: false } }, strict: true, allowPositionals: true });
  if (!positionals[0]) die("用法: ab guidance <id 前缀> [--off]");
  const store = open();
  try {
    const p = findByPrefix(store, positionals[0]);
    const on = !values.off;
    if (on && p.scenes.length)
      die(`[${short(p.id)}] 带场景标签（${p.scenes.join(",")}），不能同时标成干活偏好；先 ab tag ${short(p.id)} --scene none`);
    if (p.guidance === on) return console.log(`未变 [${short(p.id)}] ${p.text}`);
    store.lifecycle("tag", p.id, null, { guidance: on });
    const note = on && !(p.project_id === null && p.confirmed && p.confirmed_by === "user") ? "（只有用户确认过的全局条目才会在会话首轮注入）" : "";
    console.log(`${on ? "已标为干活偏好" : "已取消干活偏好"} [${short(p.id)}] ${p.text}${note}`);
  } finally {
    store.close();
  }
}

function cmdAudit(argv: string[]): void {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { apply: { type: "boolean", default: false } },
    strict: true,
    allowPositionals: true,
  });
  if (positionals[0] !== "worker-quotes") die("用法: ab audit worker-quotes [--apply]");
  const store = open();
  try {
    const saidInMain = mainSessionQuotes(store);
    const projection = store.project();
    const plan = workerQuoteAudit(projection.props.values(), projection.relations, sessionTranscript(store), isWorkerTranscript, saidInMain);
    const names = namesOf(store);
    const line = (p: Proposition) => `  [${short(p.id)}] ${SCOPE_LABEL(p, names)} ${KIND_LABEL[p.kind]}${p.confirmed ? `（已确认:${p.confirmed_by}）` : "（未确认）"}: ${p.text.split("\n")[0]}`;
    console.log(`只靠 worker 派活提示当"用户原话"的条目：撤销 ${plan.demote.length} 条，需用户复核 ${plan.review.length} 条（用户确认过的不自动改）。`);
    for (const p of plan.demote) console.log(line(p));
    if (plan.review.length) console.log("需用户复核（用户亲自确认过，不自动改；不要了用 ab archive）：");
    for (const p of plan.review) console.log(line(p));
    if (!values.apply) return console.log(plan.demote.length ? "预览，未写入。加 --apply 撤销上面这些条目的自动转正。" : "");
    for (const p of plan.demote) store.lifecycle("unconfirm", p.id, null, { reason: "worker_prompt", note: "证据是父 agent 写给 worker 的派活提示，不是用户原话" });
    console.log(`已撤销 ${plan.demote.length} 条。用户认可后可 ab confirm <id> 重新确认。`);
  } finally {
    store.close();
  }
}


/**
 * 用户主会话里说过的话（所有登记会话里非 worker 会话的 user 轮），以及每个 worker 会话的 user 轮（派活提示）。
 * 返回判定函数：一条记忆的用户原话哈希能在它的 worker 派活提示里找到对应片段、且这段原文主会话里也逐字出现过 → true。
 * 只在审计时读 transcript；读不了的会话跳过。
 */
function mainSessionQuotes(store: Store): (p: Proposition) => boolean {
  let built: { main: MainSaid; worker: Map<string, string[]> } | null = null;
  const build = () => {
    const main = new MainSaid();
    const worker = new Map<string, string[]>();
    const rows = store.workDb.prepare("SELECT host,session_id,transcript FROM capture_sessions WHERE transcript IS NOT NULL").all() as { host: Host; session_id: string; transcript: string }[];
    for (const r of rows) {
      let cleaned;
      try {
        cleaned = cleanTranscript(r.host, r.transcript);
      } catch {
        continue;
      }
      if (cleaned.subagent) continue;
      const users = cleaned.turns.filter((t) => t.role === "user").map((t) => sanitize(t.text).text);
      if (cleaned.worker || isWorkerTranscript(r.transcript)) worker.set(`${r.host}:${r.session_id}`, users);
      else for (const u of users) main.add(u);
    }
    // 用户自己维护的全局指令文件也是用户的话：派活提示照抄其中的规则时不算 worker-only
    for (const f of [join(homedir(), ".codex/AGENTS.md"), join(homedir(), ".claude/CLAUDE.md"), join(homedir(), ".pi/agent/AGENTS.md")]) {
      try {
        main.add(sanitize(readFileSync(f, "utf8")).text);
      } catch {
        // 没有这个文件
      }
    }
    return { main, worker };
  };
  return (p) => {
    built ??= build();
    const texts = [p.source, ...p.extra_sources].flatMap((s) => built!.worker.get(`${s.host}:${s.session_id}`) ?? []);
    return built.main.quotedIn(texts, userQuoteHashes(p), sha256);
  };
}

/** capture_sessions 里登记的 transcript 路径。 */
function sessionTranscript(store: Store): (host: Host | null, sessionId: string | null) => string | null {
  const q = store.workDb.prepare("SELECT transcript FROM capture_sessions WHERE host=? AND session_id=?");
  return (host, sid) => {
    if (!host || !sid) return null;
    const row = q.get(host, sid) as { transcript?: string | null } | undefined;
    return row?.transcript ?? null;
  };
}

function cmdReview(argv: string[]): void {
  const { values, positionals } = parseArgs({
    args: argv,
    options: { archive: { type: "boolean", default: false }, all: { type: "boolean", default: false }, limit: { type: "string", default: "20" } },
    strict: true,
    allowPositionals: true,
  });
  const store = open();
  try {
    const names = namesOf(store);
    const due = reviewList(store.project().props.values(), store.used(), new Date(), sourceClock());
    if (!values.archive) {
      if (!due.length) return console.log("没有到期待复审的条目。");
      console.log(`到期待复审 ${due.length} 条（未确认、过了预计有效期、期间没被打开或引用过；已确认的不会出现在这里）：`);
      const limit = Math.max(1, Number.parseInt(values.limit ?? "20", 10) || 20);
      for (const d of due.slice(0, limit))
        console.log(`  [${short(d.prop.id)}] ${SCOPE_LABEL(d.prop, names)} ${KIND_LABEL[d.prop.kind]}${marks(d.prop)}: ${d.prop.text.split("\n")[0]}（有效 ${d.validDays} 天，超期 ${d.overdueDays} 天，${d.lastUsed ? `最近用过 ${d.lastUsed.slice(0, 10)}` : "从未用过"}）`);
      if (due.length > limit) console.log(`  …还有 ${due.length - limit} 条（按超期天数排序），用 --limit ${due.length} 看全部，或处理完这批再看。`);
      console.log("确认有用：ab confirm <id>；不要了：ab review --archive <id…> 或 --all（归档可用 ab archive --reactivate 撤销）。");
      return;
    }
    if (!values.all && !positionals.length) die("用法: ab review --archive <id 前缀…> | ab review --archive --all");
    const picked = values.all ? due.map((d) => d.prop) : positionals.map((x) => findByPrefix(store, x));
    const dueIds = new Set(due.map((d) => d.prop.id));
    const notDue = picked.filter((p) => !dueIds.has(p.id));
    if (notDue.length) die(`这些不在到期复审清单里（已确认、未到期或已不是 active），不归档: ${notDue.map((p) => short(p.id)).join(" ")}`);
    const found = detectHost();
    const session = found.ok ? (found.detection?.session_id ?? null) : null;
    for (const p of picked) {
      store.lifecycle("archive", p.id, session, { reason: "expired" });
      console.log(`已归档（到期） [${short(p.id)}] ${p.text.split("\n")[0]}`);
    }
    if (picked.length) console.log("撤销：ab archive --reactivate <id>");
  } finally {
    store.close();
  }
}

function cmdView(argv: string[]): void {
  const { values } = parseArgs({
    args: argv,
    options: { out: { type: "string" }, "no-open": { type: "boolean", default: false } },
    strict: true,
  });
  const out = values.out ?? join(home(), "view.html");
  const store = open();
  let data;
  let scan = { sessions: 0, cited: 0, dropped: 0, unreadable: 0 };
  try {
    scan = refreshCitations(store, new Date());
    data = buildViewData(store, new Date(), { home: home(), code: codeVersion() });
  } finally {
    store.close();
  }
  writeFileSync(out, renderHtml(data), { mode: 0o600 });
  chmodSync(out, 0o600);
  console.log(`已生成 ${out}：共 ${data.counts.total} 条（有效 ${data.counts.active}），有向量 ${data.counts.vectors} 条`);
  console.log(`引用扫描：${scan.sessions} 个会话，记到 ${scan.cited} 次引用，丢弃 ${scan.dropped} 个对不上注入记录的 id${scan.unreadable ? `，${scan.unreadable} 个会话读不到对话` : ""}`);
  if (!values["no-open"]) {
    const opener = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
    spawn(opener, [out], { stdio: "ignore", detached: true }).on("error", () => console.log(`没能自动打开，请手动打开 ${out}`)).unref();
  }
}

// ---------- capture / work（切片 3） ----------

/** work.log 超过这么大就改名成 work.log.1 再写，只留一份旧的。 */
const WORK_LOG_MAX_BYTES = 5 * 1024 * 1024;

function rotateWorkLog(root: string): void {
  const log = join(root, "work.log");
  try {
    if (statSync(log).size > WORK_LOG_MAX_BYTES) renameSync(log, `${log}.1`);
  } catch {
    // 还没有日志
  }
}

/**
 * 拉起分离的 ab work（args 是 work 之后的参数）。宿主或写入命令等不到它，它自己有租约。
 * 输出追加到 work.log（§12.6.6）：以前直接丢掉，近一半的窗口由这种进程处理，出了错没有任何记录。
 */
function spawnWork(args: string[]): void {
  let out: number | "ignore" = "ignore";
  try {
    mkdirSync(home(), { recursive: true, mode: 0o700 });
    rotateWorkLog(home());
    out = openSync(join(home(), "work.log"), "a", 0o600);
  } catch {
    // 日志打不开不能挡住抽取
  }
  const child = spawn(process.execPath, [...process.execArgv, process.argv[1], "work", ...args], {
    detached: true,
    stdio: ["ignore", out, out],
    env: process.env,
  });
  // 拉不起来（找不到可执行文件、fork 失败）不能让写命令崩：标记已在库里，巡检会接着做
  child.on("error", () => {});
  child.unref();
  if (typeof out === "number") closeSync(out);
}

/** 唤醒后台判定失败不能推翻已经成功的写命令：业务写入已在库里，巡检按水位接着做；只在 stderr 说一声。 */
function tryWake(wake: () => void): void {
  try {
    wake();
  } catch (e) {
    console.error(`业务写入已成功，后台判定唤醒失败（请求标记不一定登记上，巡检会接着做）：${e instanceof Error ? e.message : String(e)}`);
  }
}

/**
 * 手工写命令（remember / correct / confirm / archive / tag / synthesize）提交并打印成功之后调：记"有活"标记，没有存活的持有者就拉一个 ab work --drain。
 * 批量命令（ab relate --backfill、ab scenes --backfill）和 ab work 自己不调它，它们用 kickIfPending（A4）。
 */
function kickAfterWrite(store: Store): void {
  tryWake(() => {
    requestWork(store);
    kickWork(store.workDb, new Date(), () => spawnWork(["--drain"]));
  });
}

/**
 * 持过工作租约的命令（回填、核验、ab work、purge、restore……）释放租约后调：
 * 它们持租约期间手工写入的唤醒被 kickWork 当成"持有者会再查"而放过，这里补查一次。
 * 自己不写标记：没有人请求过时 workPending 为假，什么都不拉。
 */
function kickIfPending(store: Store): void {
  tryWake(() => {
    if (workPending(store.workDb)) kickWork(store.workDb, new Date(), () => spawnWork(["--drain"]));
  });
}

/**
 * hook 热路径只登记坐标。入口记录异常，宿主这一轮照常进行。
 * stdin 是宿主给的 JSON：session_id、transcript_path、cwd、hook_event_name；Pi 扩展额外可给 ephemeral。
 */
function captureHook(host: Host, raw: Record<string, unknown>): void {
  const given = typeof raw.transcript_path === "string" && raw.transcript_path ? raw.transcript_path : null;
  let ephemeral = raw.ephemeral === true;
  let sessionId = typeof raw.session_id === "string" && raw.session_id ? raw.session_id : null;
  if (!sessionId && host === "pi" && given) sessionId = piSessionId(given);
  if (!sessionId) return;
  let transcript: string | null = null;
  if (given) {
    transcript = allowedTranscript(host, given, sessionId);
    if (!transcript) return; // 不在宿主会话目录里的路径一律不登记
  } else if (!ephemeral) {
    const located = host === "agy" ? agyLocate(sessionId, { appDataDir: process.env.ANTIGRAVITY_APP_DATA_DIR, geminiHome: process.env.GEMINI_HOME }) : null;
    if (located?.conflict.length) return;
    const found = located ? located.path : locateTranscript(host, sessionId);
    transcript = found ? allowedTranscript(host, found, sessionId) : null;
  }
  let cwd = typeof raw.cwd === "string" && raw.cwd ? raw.cwd : null;
  if (host === "opencode") {
    const session = transcript ? opencodeSession(transcript) : null;
    if (!session) return;
    cwd = session.directory;
    ephemeral = !!session.parent_id;
  }
  recordCapture({ host, session_id: sessionId, transcript, cwd, ephemeral }, raw.hook_event_name);
}

function recordCapture(coords: Omit<intake.Registration, "ended" | "via">, event: unknown): void {
  const { host, session_id: sessionId, cwd, ephemeral } = coords;
  const ended = event === "SessionEnd";
  // 话题结束触发（§8.6）只在开关打开时生效；关着时压缩事件什么都不做，下一轮也不判断静置
  const topic = topicEnabled(home());
  const compact = event === "PreCompact";
  if (compact && !topic) return;
  const now = new Date();
  const store = open();
  let project: string | null = null;
  let idle = false;
  try {
    const before = intake.sessions(store.workDb, { host, session_id: sessionId })[0];
    // 候选 B：下一轮进来时距上次登记已超过 20 分钟，上一个话题多半结束了，拉起 ab work 去看（真正的边界由 transcript 里的时间差决定）
    if (topic && !ended && !compact && before && now.getTime() - Date.parse(before.last_touch) >= TOPIC_IDLE_MS) idle = true;
    const result = intake.upsertSession(store.workDb, { ...coords, ended, via: "hook" }, () => {
      project = cwd ? (resolveProject(cwd)?.name ?? null) : null;
      return project;
    }, now);
    if (result === "conflict") return;
    if (compact && !ephemeral) addTopicMark(store.workDb, host, sessionId, now);
    if (ended || compact || idle) {
      const row = intake.sessions(store.workDb, { host, session_id: sessionId })[0];
      project = row?.project ?? null;
    }
  } finally {
    store.close();
  }
  if ((ended || compact || idle) && project && !ephemeral) spawnWork(["--session", `${host}:${sessionId}`]);
}

async function cmdCapture(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      hook: { type: "boolean", default: false },
      host: { type: "string" },
      transcript: { type: "string" },
      cwd: { type: "string" },
      end: { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: true,
  });
  if (values.hook) {
    const host = values.host as Host;
    if (!values.host || !HOSTS.includes(host)) return;
    return runCliHook("capture", host, (raw) => captureHook(host, raw));
  }
  if (!positionals[0]) die("用法: ab capture <claude|codex|pi|opencode|agy>:<session_id> [--transcript <路径>] [--cwd <目录>] [--end]");
  captureManually(positionals[0], values);
}

function captureManually(input: string, values: { transcript?: string; cwd?: string; end?: boolean }): void {
  const key = parseSessionKey(input, "会话必须写成 claude|codex|pi|opencode|agy:<session_id>");
  const located = !values.transcript && key.host === "agy" ? agyLocate(key.session_id, { appDataDir: process.env.ANTIGRAVITY_APP_DATA_DIR, geminiHome: process.env.GEMINI_HOME }) : null;
  if (located?.conflict.length) die(`agy 会话 ${key.session_id} 在多处有完整日志，已跳过：${located.conflict.map((root) => root.root).join("，")}`);
  const found = values.transcript ?? (located ? located.path : locateTranscript(key.host, key.session_id));
  if (!found) die("找不到这个会话的 transcript，用 --transcript 指定");
  const transcript = allowedTranscript(key.host, found, key.session_id);
  if (!transcript) die(`transcript 必须在 ${key.host} 的会话目录下: ${found}`);
  const session = key.host === "opencode" ? opencodeSession(transcript) : null;
  const cwd = session?.directory ?? values.cwd ?? process.cwd();
  const store = open();
  try {
    const project = resolveProject(cwd)?.name ?? null;
    const r = intake.upsertSession(store.workDb, { ...key, transcript, cwd, ended: values.end === true, ephemeral: !!session?.parent_id, via: "manual" }, () => project, new Date());
    if (r === "conflict") die(`agy 会话 ${key.session_id} 来源冲突：已登记路径不能替换，或多处有完整日志；会话保持原样，请使用原应用根。`);
    console.log(`${r === "new" ? "已登记" : "已刷新"} ${key.host}:${key.session_id}${project ? `（项目 ${project}）` : "（cwd 不是已登记项目，不会抽取）"}`);
  } finally {
    store.close();
  }
}

/** 排空里改标题用的模型：没有 knowledge.json 就是不改标题；配置坏了或没有密钥报在排空问题里。 */
function titlerDeps(): Pick<WorkDeps, "titler" | "titlerError"> {
  const t = createTitler(home());
  return t === null ? {} : "error" in t ? { titlerError: t.error } : { titler: t };
}

/** 主渠道与备用渠道串成一条链；备用渠道读不到 key 就跳过它（chatChain 负责）。 */
function connectChat(cfg: ChatConfig | { error: string }): WorkDeps["chat"] {
  return "error" in cfg ? { error: "no_config", message: cfg.error } : chatChain(cfg, readKey, (c, k) => chatClient(c, k, undefined));
}

function workDeps(store: Store, afterRelease?: () => void): WorkDeps {
  return {
    store,
    now: () => new Date(),
    chat: connectChat(loadChatConfig(home())),
    verifyChat: connectChat(loadVerifyConfig(home())),
    embedder: createEmbedder().embedder,
    registry: loadRegistry(),
    registryDir: registryDir(),
    resolveProject: (cwd) => resolveProject(cwd),
    projectId: (name) => store.ensureProject(name),
    afterRelease,
    debugDir: process.env.AB_DEBUG === "1" ? join(home(), "debug") : undefined,
    // 话题结束时一步式沉淀（§8.6）：extract.json "topic": true 才开（默认关）
    ...titlerDeps(),
    ...(topicEnabled(home()) ? { topic: { run: newTopicRun(new Date()), chatFor: topicChatFor(home()), save: (r) => void saveTopicReport(home(), r) } } : {}),
  };
}

async function cmdWork(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      session: { type: "string" },
      sweep: { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      redo: { type: "boolean", default: false },
      drain: { type: "boolean", default: false },
      undo: { type: "string" },
      runs: { type: "boolean", default: false },
    },
    strict: true,
  });
  if (values.redo && !values.session) die("--redo 必须和 --session 一起用");
  if (values.drain && values["dry-run"]) die("--drain 不支持 --dry-run");
  if (values.runs) {
    const runs = listTopicRuns(home());
    console.log(runs.length ? runs.join("\n") : `没有话题沉淀运行记录（${topicReportDir(home())}）。`);
    return;
  }
  if (values.undo) {
    const store = open();
    // 拿工作租约：后台 ab work 还在跑（可能正往这次运行里写）时不撤，免得撤一半、后面又写进来
    const holder = intake.acquireLease(store.workDb, new Date());
    if (!holder) {
      store.close();
      die("后台 ab work 正在跑，等它跑完再撤（ab status 看进度）。");
    }
    try {
      const r = undoTopicRun(store, values.undo.replace(/\.json$/, ""));
      console.log(`已归档 ${r.archived.length} 条（可 ab archive --reactivate <id> 逐条恢复）${r.archived.length ? "：" + r.archived.map(short).join("、") : ""}`);
      for (const k of r.kept) console.log(`  未动 [${short(k.id)}]：${k.why}`);
      if (!r.archived.length && !r.kept.length) console.log(`L1 里没有 ${values.undo} 写的条目。`);
    } finally {
      intake.releaseLease(store.workDb, holder!);
      kickIfPending(store);
      store.close();
    }
    return;
  }
  const store = open();
  try {
    const workOpts = {
      session: values.session ? parseSessionKey(values.session, "会话必须写成 claude|codex|pi|opencode|agy:<session_id>") : undefined,
      sweep: values.sweep === true,
      dryRun: values["dry-run"] === true,
      redo: values.redo === true,
      drainOnly: values.drain === true && !values.session && !values.sweep,
    };
    // --session（钩子）和 --sweep（巡检）跑完原有处理后都进排空循环；--drain 只排空，不处理会话（A4）
    const drain = values.drain || values.session || values.sweep;
    const label = `ab work${values.sweep ? " --sweep" : values.session ? ` --session ${values.session}` : ""}${values.drain ? " --drain" : ""}`;
    // 无参 ab work 一轮判不完也不排空：放掉租约后补查期间手工写入的标记（排空模式自己会再查，出错时不能再拉，免得空转）
    const r = await (drain ? runWorkDrain : runWork)(workDeps(store, drain ? undefined : () => kickIfPending(store)), workOpts);
    if (r.busy) {
      console.log(`${new Date().toISOString()} ${label}：另一个 ab work 正在运行，本次跳过。`);
      return;
    }
    if (values["dry-run"]) {
      console.log(r.dry.length ? r.dry.map((d) => `${d.session}: 待处理窗口 ${d.windows}，${d.chars} 字`).join("\n") : "没有待处理的会话。");
      return;
    }
    const x = r.receipt;
    // §12.6.4：巡检顺手备份，距上次超过 24 小时才做。失败写进这次的汇报，不让巡检失败
    let backupLine = "";
    if (values.sweep && !values["dry-run"] && backupDue(home(), new Date())) {
      try {
        const b = backup(store, home(), new Date());
        backupLine = `备份: 已写 ${b.path}（${b.events} 条事件${b.removed.length ? `，删掉 ${b.removed.length} 份旧备份` : ""}）`;
      } catch (e) {
        backupLine = `备份: 失败（${e instanceof Error ? e.message : String(e)}）`;
      }
    }
    console.log(
      [
        `${new Date().toISOString()} ${label}`,
        `窗口: 完成 ${r.windows.done}，延后 ${r.windows.deferred}，失败 ${r.windows.failed}，跳过 ${r.windows.skipped}${r.split ? `，拆开重试 ${r.split}` : ""}${r.scanned ? `；扫描补登记 ${r.scanned}` : ""}${r.backlogLeft ? `；补登记会话留到下次 ${r.backlogLeft}（每次 sweep 最多 ${BACKLOG_WINDOWS_PER_SWEEP} 个窗口）` : ""}`,
        `产出: 候选 ${x.candidates}，提议 ${x.proposals}，附加来源 ${x.attached}，待确认纠正 ${x.corrections}，关系未判定 ${x.unreconciled}，跨会话印证转正 ${x.corroborated}，同窗口合并 ${x.merged}`,
        `丢弃: 整条候选 ${fmtCounts(x.dropped)}；单条证据 ${fmtCounts(x.evidence_dropped)}`,
        Object.values(r.relate).some(Boolean) ? `关系判定: 重复 ${r.relate.duplicate}（两端有已确认条目的只标疑似重复，不并入），补充 ${r.relate.refines}，替代 ${r.relate.supersedes}，冲突 ${r.relate.conflicts}，无关 ${r.relate.unrelated}，拿不准 ${r.relate.unsure}，并入后跨会话印证转正 ${r.relate.corroborated}，出错 ${r.relate.errors}` : "",
        r.recheck.asked ? `关系复核（duplicate / supersedes 写前单对再问）: ${formatRecheck(r.recheck)}，其中复核调用失败 ${r.recheck.failed} 次` : "",
        Object.values(r.theme).some(Boolean) ? `主题归属: 判过 ${r.theme.judged} 条，新建主题 ${r.theme.created} 个，加入 ${r.theme.joined} 次，退出 ${r.theme.left} 次，出错 ${r.theme.errors}` : "",
        Object.values(r.knowledge).some(Boolean) ? `知识版本: 新版 ${r.knowledge.derived} 个主题，只核对 ${r.knowledge.checked} 个，校验没过 ${r.knowledge.rejected} 个${r.knowledge.retitled || r.knowledge.titleFailed || r.knowledge.stale ? `；换标题 ${r.knowledge.retitled} 次，标题模型失败 ${r.knowledge.titleFailed} 次，调用期间成员变了丢弃 ${r.knowledge.stale} 次` : ""}` : "",
        r.drain ? `排空: ${r.drain.rounds} 轮，${{ empty: "没有待判了", capped: "撞上墙钟上限，标记留着等下次", errors: "判定出错，标记留着等下次" }[r.drain.outcome]}` : "",
        (values.sweep || Object.values(r.verify).some(Boolean)) ? `代码核验: 转正 ${r.verify.verified}，还成立 ${r.verify.holds}，与代码不符 ${r.verify.contradicted}，代码无法核验 ${r.verify.not_verifiable}，证据不足 ${r.verify.inconclusive}，出错 ${r.verify.errors}` : "",
        r.lifecycle
          ? `生命周期: 印证转正 ${r.lifecycle.promotedCorroboration.length}，采纳转正 ${r.lifecycle.promotedAdoption.length}，核验入温层 ${r.lifecycle.warmTieredCode.length}，衰减转按需 ${r.lifecycle.demotedToOnDemand.length}，草稿归档（从未用过 ${NEVER_USED_ARCHIVE_DAYS} 天，用过或有争议 ${USED_ARCHIVE_DAYS} 天） ${r.lifecycle.archivedDrafts.length}`
          : "",
        r.topic && r.topic.windows.length
          ? `话题沉淀: 运行 ${r.topic.run}，话题窗口 ${r.topic.windows.length}，写入正式库 ${r.topic.windows.reduce((n, w) => n + w.created.length, 0)} 条（未确认），并入建议 ${r.topic.windows.reduce((n, w) => n + w.merges.length, 0)} 条（只进报告）；报告 ${join(topicReportDir(home()), `${r.topic.run}.json`)}；整次撤销 ab work --undo ${r.topic.run}`
          : "",
        backupLine,
        ...(r.problems.length ? ["出错明细:", ...r.problems.map((p) => `  ${p}`)] : []),
      ].filter(Boolean).join("\n"),
    );
  } finally {
    store.close();
  }

}

// ---------- 清除、备份、恢复（§12.6.3、§12.6.4） ----------

/** 清除只能由人在终端里发起（§10.2）：标准输入不是终端时只打印范围，不执行；是终端时要手动输入会话 id 前 8 位。 */
async function cmdPurge(argv: string[]): Promise<void> {
  const { values } = parseArgs({ args: argv, options: { session: { type: "string" }, "drop-backups": { type: "boolean", default: false } }, strict: true });
  if (!values.session) die("用法: ab purge --session <宿主:会话id> [--drop-backups]");
  const sessionId = values.session.includes(":") ? parseSessionKey(values.session, "会话必须写成 claude|codex|pi|opencode|agy:<session_id>").session_id : values.session;
  const store = open();
  try {
    const plan = purgePlan(store, sessionId);
    console.log(
      [
        `将清除会话 ${sessionId}${plan.already ? "（之前已清除过，这次只补做没完成的面）" : ""}：`,
        `  事件 ${plan.events} 条（这个会话写的，加上指向这些记忆的详情、关系判定、代码核验、去留事件，以及反查到的：关系另一端的同一段理由、主题归属、依赖它们的知识版本）`,
        `  记忆 ${plan.props.length} 条${plan.props.length ? "：" : ""}`,
        ...plan.props.slice(0, 20).map((p) => `    [${short(p.id)}] ${KIND_LABEL[p.kind as PropKind]}: ${p.text}`),
        ...(plan.props.length > 20 ? [`    …另有 ${plan.props.length - 20} 条`] : []),
        "  覆盖的面：L1 正文、统计表、全文索引与向量、两个库文件的空闲页、看板 view.html、调试文件、批量运行报告 runs/",
        `  只报告不删：备份与库副本（加 --drop-backups 才删含这个会话的）、runs/ 以外的报告文件、宿主的会话文件`,
        "  清除不能撤销。",
      ].join("\n"),
    );
    if (!plan.events && !plan.already) {
      console.log("库里没有这个会话的内容，不执行。");
      process.exitCode = 1;
      return;
    }
    if (!process.stdin.isTTY) {
      console.log("没有执行：清除只能由人在终端里发起，agent 和脚本不能代做。请用户自己在终端运行这条命令。");
      process.exitCode = 1;
      return;
    }
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    // Ctrl-D / Ctrl-C 会让 question 以 ABORT_ERR 结束：按取消处理
    const typed = (await rl.question(`输入会话 id 前 8 位（${sessionId.slice(0, 8)}）确认，其他输入取消：`).catch(() => "")).trim();
    rl.close();
    if (typed !== sessionId.slice(0, 8)) {
      console.log("已取消，没有清除。");
      process.exitCode = 1;
      return;
    }
    // 拿工作租约：后台 ab work 正在往库里写时不清，压实库文件也需要独占
    const holder = intake.acquireLease(store.workDb, new Date());
    if (!holder) die("后台 ab work 正在跑，等它跑完再清除（ab status 看进度）。");
    try {
      const report = purge(store, home(), sessionId, { dropBackups: values["drop-backups"] === true });
      console.log(renderPurge(report));
      if (!report.complete) process.exitCode = 2;
    } finally {
      intake.releaseLease(store.workDb, holder!);
      kickIfPending(store);
    }
  } finally {
    store.close();
  }
}

function cmdBackup(argv: string[]): void {
  const { values } = parseArgs({ args: argv, options: { list: { type: "boolean", default: false } }, strict: true });
  if (values.list) {
    const all = listBackups(home());
    console.log(all.length ? all.map((b) => `${b.at.toISOString()}  ${(b.bytes / 1048576).toFixed(1)} MB  ${b.path}`).join("\n") : "还没有备份。ab backup 做一份。");
    return;
  }
  const store = open();
  try {
    const b = backup(store, home(), new Date());
    console.log(`已备份 ${b.path}（${b.events} 条事件，已核对完整性）${b.removed.length ? `\n删掉 ${b.removed.length} 份旧备份（只留最近 14 份）` : ""}\n恢复用 ab restore <文件> --yes`);
  } finally {
    store.close();
  }
}

function cmdRestore(argv: string[]): void {
  const { values, positionals } = parseArgs({ args: argv, options: { yes: { type: "boolean", default: false } }, strict: true, allowPositionals: true });
  if (!positionals[0]) die("用法: ab restore <备份文件> --yes");
  let file: string;
  try {
    file = realpathSync(positionals[0]);
  } catch {
    die(`找不到备份文件: ${positionals[0]}`);
  }
  const info = inspectDb(file);
  if (!info.ok) die(`备份文件不能用：${info.reason}`);
  const store = open();
  try {
    const now = store.eventCount();
    console.log(`备份 ${file}：${info.events} 条事件，库版本 ${info.version}。现库 ${now} 条事件。`);
    if (!values.yes) {
      console.log(`没有执行。恢复会把现库换成备份的内容，备份之后写入的 ${Math.max(0, now - info.events)} 条事件会从现库消失（恢复前会把现库另存一份）。确认要做就加 --yes，并先关掉其他正在用 ab 的会话。`);
      process.exitCode = 1;
      return;
    }
    // 拿工作租约：后台 ab work 正在写库时不换
    const holder = intake.acquireLease(store.workDb, new Date());
    if (!holder) die("后台 ab work 正在跑，等它跑完再恢复（ab status 看进度）。");
    try {
      const r = restore(store, home(), file, new Date());
      console.log(
        [
          `已恢复：现库 ${r.events} 条事件。恢复前的库另存在 ${r.saved}`,
          r.emptied.length ? `备份里没有、已清空的表：${r.emptied.join("、")}` : "",
          r.repurged.length ? `重做了 ${r.repurged.length} 个会话的清除（清除过的内容不会跟着备份回来）` : "",
          ...r.partial.map((p) => `没做完：${p}`),
          "全文索引已重建；向量缺的会在下次 ab search 或 ab work 时补算。",
        ].filter(Boolean).join("\n"),
      );
    } finally {
      intake.releaseLease(store.workDb, holder!);
      kickIfPending(store);
    }
  } finally {
    store.close();
  }
}

async function cmdImport(argv: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args: argv,
    options: {
      global: { type: "string", multiple: true, default: [] },
      "skip-file": { type: "string" },
      "dry-run": { type: "boolean", default: false },
    },
    strict: true,
    allowPositionals: true,
  });
  if (positionals[0] !== "pensieve") die("用法: ab import pensieve <仓库目录>... [--global <目录>]... [--skip-file <文件>] [--dry-run]");
  const dirs = positionals.slice(1);
  const globals = (values.global as string[]).map((d) => realpathSync(d));
  if (!dirs.length && !globals.length) die("至少给一个含 .pensieve 的目录");
  const skip = new Map<string, string>();
  if (values["skip-file"]) {
    for (const line of readFileSync(values["skip-file"], "utf8").split(/\r?\n/)) {
      const m = /^\s*([^\s#]+)\s*(.*)$/.exec(line);
      if (m) skip.set(m[1], m[2].trim() || "整理时判为不导入");
    }
  }
  const inputs: PlanInput[] = globals.map((root) => ({ root, project: null }));
  const unresolved: string[] = [];
  for (const d of dirs) {
    const root = realpathSync(d);
    const here = resolveProject(root);
    if (!here) unresolved.push(root);
    else inputs.push({ root, project: here.name });
  }
  const plan = planImport(inputs, skip);
  for (const u of unresolved) plan.skipped.push({ path: u, id: "*", reason: "目录不属于已登记项目（要记全局请用 --global）" });
  const h = homedir();
  if (values["dry-run"]) {
    for (const it of plan.items) {
      console.log(`[${it.project ?? "全局"}] ${it.doc.type}→${it.kind} ${it.doc.id}\n  正文: ${it.text}\n  背景: ${it.why ?? "（无）"}\n  详情正文: ${it.body ? `${[...it.body].length} 字` : "（无）"}\n  出处: ${displayPath(it.doc.path, h)}${it.also.length ? `（另有 ${it.also.length} 处相同副本）` : ""}`);
    }
    for (const s of plan.skipped) console.log(`跳过 ${s.id} ${displayPath(s.path, h)}：${s.reason}`);
    console.log(`共 ${plan.items.length} 条待导入，跳过 ${plan.skipped.length} 条（试运行，未写入）`);
    return;
  }
  const store = open();
  try {
    const deps = workDeps(store);
    const r = await importPensieve(
      {
        store,
        projectId: (name) => store.ensureProject(name),
        embedder: deps.embedder,
        chat: "error" in deps.chat ? null : deps.chat,
        relateSim: RELATE_SIM,
        relateTop: RELATE_TOP,
        relateBatch: RELATE_BATCH,
      },
      plan,
    );
    const reason = await updateVectors(store);
    const x = r.relate;
    console.log(
      [
        `导入 Pensieve: 新增 ${r.created.length}，内容变更改为纠正 ${r.corrected.length}，未变 ${r.unchanged}，此前已归档不再导 ${r.archivedSkip}，补上正文 ${r.detailed.length}，跳过 ${r.skipped.length}`,
        `关系判定: 已有条目并入导入条 ${x.mergedExisting}，导入条并入已确认条目 ${x.mergedIntoExisting}，补充 ${x.refines}，冲突 ${x.conflicts.length}${x.conflicts.length ? `（${x.conflicts.join("、")}）` : ""}，无关 ${x.unrelated}，拿不准 ${x.unsure}，出错 ${x.errors}`,
        ...x.errorDetails.map((d) => `  出错原因: ${d}`),
        x.errors ? "  出错的条目下次运行同一命令会补判（未变的导入条只要还没判过关系就会重判）" : "",
        ...(r.detailSkipped.length
          ? [
              `正文没写进库的文档 ${r.detailSkipped.length} 篇（这些仓库的 .pensieve 不能删）：`,
              ...r.detailSkipped.map((d) => `  ${d.id} ${displayPath(d.path, h)}：${d.reason}`),
            ]
          : []),
        reason ? `向量未更新：${reason}` : "",
      ].filter(Boolean).join("\n"),
    );
  } finally {
    store.close();
  }
}

function cmdStatus(argv: string[] = []): void {
  const { values } = parseArgs({ args: argv, options: { line: { type: "boolean", default: false } }, strict: true });
  const store = open();
  try {
    if (values.line) {
      process.stdout.write(JSON.stringify(statusLine(store, new Date())) + "\n");
      return;
    }
    const { embedder, reason } = createEmbedder();
    console.log(statusReport(store, {
      cwd: process.cwd(),
      userHome: homedir(),
      storeHome: home(),
      host: detectHost(),
      embedder,
      embedReason: reason,
      chatConfig: loadChatConfig(home()),
      ...(hasVerifyConfig(home()) ? { verifyConfig: loadVerifyConfig(home()) } : {}),
      now: new Date(),
      code: codeVersion(),
    }));
  } finally {
    store.close();
  }
}

const USAGE = `用法:
  ab brief [项目名] [--worker] [--scene design,code,test,review]
                                    开工先跑：全局规则 + 当前项目的坑与规则；--worker 给被派活的子代理
                                    --scene 另加载该场景的规则与坑（设计/开发/测试/review，可逗号多选）：先列用户确认的规则原句
                                    （全局的全列，每个项目最多 1000 字，放不下的留一行线索；场景段硬上限 7000 字），再用原 8 条 / 3000 字补其余条目；不给只多一行索引
  ab inbox [项目名] [--all] [--noise] [--kind stale|correction|synth|review|conflict|duplicate|rule] [--limit <n>] [--json]
                                    只读列出高信号待用户拍板清单（不符/纠正/收口提炼/复审/冲突/规则转正，规则转正按引用次数排）；--noise 扫描高注入低引用规则；不写库
  ab remember --kind <rule|decision|pitfall|note> --text <内容> --summary <当时在讨论什么>
              [--why <理由>] [--global | --project <项目名>] [--for-workers] [--confirmed]
              [--body-file <文件>] [--alternative "<方案>::<否掉的原因>"]…
              [--from-worker <claude|codex|pi|opencode|agy>:<session_id>] [--scene design,code,test,review]
              [--anchor <相对路径|项目:相对路径>]…
                                    干活时不用记：后台会从会话里自动抽取。只有用户明确要你记时才用，并加 --confirmed
                                    --kind note 即事实
                                    不加 --confirmed 的照常生效、标未确认（能搜到，没争议的坑/规则/决定也进每轮召回）
                                    默认记到当前目录所属项目；--global 记全局；--for-workers 让子代理也看到这条全局规则
                                    --body-file 给决定/事实/坑补详情正文（≤40000 字，规则不能带）
                                    --alternative 记讨论时否掉的方案，只用于决定，最多 5 项
                                    --from-worker 把来源指回子代理会话，当前主会话记在转记人上
                                    --scene 按场景打标签（四种 kind 都能打）；brief 的场景段收规则和坑
                                    --anchor 挂代码路径锚点（最多 5 个；全局记忆必须带 <项目>:<路径>）
  ab correct <id 前缀> --text <新内容> --summary <当时在讨论什么>
              [--why <理由>] [--confirmed] [--body-file <文件>] [--alternative "<方案>::<原因>"]…
              [--from-worker <claude|codex|pi|opencode|agy>:<session_id>]
              [--anchor <相对路径|项目:相对路径>… | --anchor none]
                                    追加一条替代旧记忆的纠正：旧条目不是用户确认的、不是红线就直接变已被替代（不等新条目被确认），
                                    用户确认过的照旧等用户确认；写全：旧条目里还成立的也写进去
                                    继承旧条目的项目、适用情形、场景和主题；不继承正文和否掉的方案，要沿用就显式重给；不传 --anchor 默认继承，--anchor none 清空
  ab recall [--hook] [文本…]            按文本检索相关记忆，或用 --hook 在会话首轮注入偏好
                                    --hook 从 stdin 读 JSON；第 2 轮起仅在条件命中时注入记忆线索
  ab search <关键词…> [--kind <种类>] [--project <项目名> | --all] [--archived]
                                    默认页：最多 8 个主题各给一句最贴的总结或原句，没归主题的再列最多 4 条原句；带 --kind 或 --archived 时列条目（前 8 条完整，第 9–16 名截断）；背景用 ab get <id>，原话加 --expand
                                    在已登记项目目录里还会多出一段「其他项目里相近的」（相似度 ≥0.65 的前 3 条）
  ab search --scene <design,code,test,review> [--kind <种类>]
                                    不带 --kind：只列当前范围内用户确认的规则原句（全局在前、当前项目其次、其他项目最后；每个项目最多 1000 字），
                                    按需的和放不下的规则全部进触发器行（编号 + 一句线索）；其余种类报条数，用 --kind 或关键词查；不再列主题
                                    带 --kind：列出该场景该种类的全部条目（含未确认；不和关键词、--archived 同用）
  ab get <id 前缀>… [--expand]      默认给原句、触发/场景、详情正文、可信状态与警示和用前核对；--expand 再展开为什么、否掉的方案、全部原话（带角色和时间）、归属/依据/锚点/代码证据、所属主题、双向关联、向量近邻和当时对话；
                                    编号可混用条目与主题（id 以 th 开头，列标题、范围和总结句，--expand 给全部句子和成员原句）；
                                    重复的只出一次；找不到或前缀不唯一时在该位置写一行说明，其余照常输出，退出码 1；
                                    原对话不在时先列库里存的原话（Pensieve 导入条打开原 md 文件）
  ab verify --changed <项目> [--ref <git-ref>] [--run] [--dry-run] [--json]
                                    只读主干扫描变更，默认最多入队 20 条；--run 持租约同步核 3 条，--dry-run 不写入
  ab verify --stale [--limit N]     显式重核带"与代码不符"标记的条目（不自动开跑）；核出 holds 清掉标记不转正
  ab verify <id 前缀> [--ref <git-ref>]
                                    强制单条代码重核；--ref 只读目标提交，不切分支或改工作区；决定不自动转正
  ab synthesize <项目> --spec <文件>... [--diff-base <ref>] [--dry-run] [--json]
                                    需求收口综合沉淀：结合文档与 git diff 提炼 ≤3 条带锚点未确认决定/规则/坑；--dry-run 零写库
  ab confirm <id 前缀>
  ab archive <id 前缀> [--reactivate]
  ab tag <id 前缀> [--scene <design,code,test,review|none>] [--anchor <路径>… | --anchor none] [--on-demand | --no-on-demand] [--redline | --no-redline]
                                    改元数据标记（至少传一项）：--scene 打场景标签；--anchor 挂/清代码锚点；--on-demand 退出被动 brief；--redline 设为永久安全红线（红线档，上限 15 条）
  ab lifecycle [--dry-run] [--json]   执行四档注入档位流转（红线/常驻/按需/草稿：印证/采纳自动转正（规则不自动转正，列进 ab inbox）、零引用衰减转按需、未用且无争议满 ${NEVER_USED_ARCHIVE_DAYS} 天归档，用过或有争议满 ${USED_ARCHIVE_DAYS} 天归档）
  ab relate <id1> <id2> (--coexist | --refines) [--reason <说明>]
                                    显式解除误报冲突：--coexist 标记互补共存，--refines 标记 id1 补充细化 id2
  ab relate --backfill [--project <名>] [--limit N] [--concurrency 1-8] [--dry-run] [--json]
                                    存量关系回填：不看覆盖水位，只记关系、不改状态（duplicate 也不并入）；事件带运行 id，逐条结论写 <库>/runs/<run>.json；持工作租约；--dry-run 只报待判数与预计调用次数，不调模型
                                    --concurrency N：最多 N 批模型请求同时在途（默认 4，关系回填和主题回填默认 2，上限 8），提交仍按批次顺序在租约内逐批写，结果和串行一致；runs/<run>.json 记并发数和耗时（scenes、themes 同）
  ab scenes --backfill [--project <名>] [--kind rule|pitfall|note|decision] [--limit N] [--concurrency 1-8] [--dry-run] [--json]
                                    存量场景回填：抽取模型给 active、场景为空、非偏好的条目判场景，非空才写 tag 事件（带运行 id）；用户确认过的条目也加，报告单独计数；空场景也算判过，撤销前不重判；逐条结论写 <库>/runs/<run>.json；持工作租约；--dry-run 不调模型
  ab themes --backfill [--project <名>] [--limit N] [--concurrency 1-8] [--dry-run] [--json]
                                    存量主题归属回填：给已判过关系的 active 条目判属于哪些主题（一条可属多个；没有讲同一件事的邻居就不入主题）；join / leave 事件带运行 id，逐条结论写 <库>/runs/<run>.json；持工作租约；--dry-run 只报待判数与预计调用次数，不调模型；有一批模型没判成退出码为 1
  ab knowledge revert <主题 id 前缀>
                                    把该主题钉回上一版知识（写一个 derive 事件），直到它的依据（成员或成员内容）下次变化时后台自动重算；不是永久钉住；上一版引用了已退出的条目时拒绝
  ab knowledge --retitle [--project <名>] [--limit N] [--concurrency N] [--dry-run] [--json]
                                    用 <home>/knowledge.json 配的标题模型，给已有知识的主题按全部成员重写标题（并发调用，逐主题提交）；写带运行 id 的新版，ab revert <run> 整次撤销，重跑跳过已改过的
  ab knowledge --summarize [--project <名>] [--limit N] [--concurrency N] [--dry-run] [--json]
                                    用 <home>/knowledge.json 配的模型，给不脏的主题补写短总结（没有总结、模型/提示词版本不同或有句子已失效）；跳过脏主题留给后台；写带运行 id 的总结事件（points 为 null、of 指向当前版本），ab revert <run> 整次撤销，重跑跳过已写好的；运行报告里不放总结正文
  ab knowledge --check-summaries --judge <模型> [--sample N] [--json]
                                    用另一个模型抽查当前总结准不准（地址和密钥用 knowledge.json，只换模型名，和写总结的模型同名拒绝）；近 30 天给出过的先抽，同一版总结同一评判模型不重复；判成说错的条目，之后引用它的总结句按失效换成原句
  ab knowledge --build [--project <名>] [--limit N] [--dry-run] [--json]
                                    存量主题的原句知识批量生成：给脏主题（没有知识、成员或成员内容变了）用成员原句生成要点（引用、适用条件、场景、冲突），不调模型；内容没变只写核对事件；derive 事件带运行 id，逐主题结果写 <库>/runs/<run>.json；持工作租约；--dry-run 只报待处理主题数；有主题没过校验退出码为 1。后台排空自己维护新增主题的知识，存量主题（批量运行建立、从没有过知识）留给本命令
  ab revert <run> [--dry-run] [--reason <文字>]
                                    整次撤销一次批量运行：先列写了多少条、按种类计数、涉及多少条目，--dry-run 到此为止；否则追加 revert 事件，投影跳过那次运行的事件
  ab revert --list [--json]           列出库里出现过的运行（运行 id、种类计数、首末时间、是否已撤销）
  ab guidance <id 前缀> [--off]          标成"指导干活方式的偏好"（用户确认的全局偏好在会话首轮注入；带场景标签的不能标）
  ab audit worker-quotes [--apply]       找出只靠 worker 派活提示当"用户原话"的条目；--apply 撤销其自动转正
  ab review [--limit <n>] [--archive <id 前缀…> | --archive --all]
                                    到期复审：未确认、过了预计有效期、期间没被打开或引用过的条目；--archive 归档（可撤销），已确认的永不进清单
  ab view [--out <路径>] [--no-open]  生成记忆看板（默认页 Agent 视角：agent 开工读到的原文、用量、线索和会话；知识地图：模型能看到的知识、关联和被引用次数；全部记忆；运行状况；默认 ~/.agentbrain/view.html）。只手动生成
  ab status | ab doctor             当前项目、宿主、接线自检，沉淀积压、失败与转正
  ab status --line                  一行 JSON {review, work_failed}：到期待复审数、近 7 天失败窗口数（宿主状态栏用）
  ab backup [--list]                备份 store.db 到 ~/.agentbrain/backups/（写完核对完整性，只留最近 14 份；ab work --sweep 每天自动做一次）
  ab restore <备份文件> --yes       把现库换成备份的内容（先把现库另存一份；清除过的会话不会跟着备份回来）；不加 --yes 只预览
  ab purge --session <宿主:会话id> [--drop-backups]
                                    物理清除一个会话写进库的全部内容，不能撤销。只能由用户本人在终端里运行并输入确认，agent 不要代做
                                    清完逐面报告；--drop-backups 连含这个会话的备份一起删。日常“不要这条了”用 ab archive
  ab capture --hook --host <claude|codex|pi|opencode|agy>
                                    宿主 hook 用：从 stdin 登记会话坐标；SessionEnd 时拉起分离的 ab work
                                    话题沉淀开着时：PreCompact 记话题边界并拉起 ab work；距上一轮超过 20 分钟也拉起
  ab capture <host>:<session_id> [--transcript <路径>] [--cwd <目录>] [--end]
                                    手动登记一个会话（hook 没生效时）
  ab import pensieve <仓库目录>... [--global <目录>]... [--skip-file <文件>] [--dry-run]
                                    把 .pensieve 的 maxim/decision/knowledge 导成已确认记忆（rule/decision/坑或事实），重导不重复，内容变了记为纠正
                                    md 正文存成条目的详情正文；重导时给旧条目补上缺的正文（不换 id）
  ab setup [--only fast,reviewers,panel,keys,hosts,test]
  ab setup --cite on|off [--dry-run]      召回块末尾的引用指令开关（默认关）
  ab setup --notes [--dry-run] [--adopt]  安装/更新宿主指令文件里的 agentbrain 托管块（写前备份，先打印 diff）
  ab setup --remove-notes [--dry-run]     只删托管块
                                    上手向导：快模型、按宿主的审稿人（默认 Claude Haiku max）、主审稿配置、key 进钥匙串、接哪些宿主、连通测试；可重复运行
  ab curate [--apply] [--host claude|codex|pi|opencode|agy] [--limit N] [--concurrency 1-8] [--skip-run <run>]... | ab curate --undo <run>
                                    审稿（review.json：primary 一位主审 / panel 投票+仲裁；成员可以是 API，也可以是宿主命令行 claude -p / codex exec / pi -p）按《好记忆的标准》审已生效的未确认条目，给出归档建议
                                    只手动跑；自动抽取和 agent 自记的条目直接生效（未确认），不靠它转正
                                    默认 dry-run 只写报告（~/.agentbrain/curate/）；--apply 才写库，只动未确认条目，用户确认过的不动；--undo 整次撤销
                                    --skip-run <run>（可重复）：跳过那次运行审过的候选和它改写新建的条目，只审之后新抽进来的
                                    --concurrency N：同时审 N 批、每家审稿人同时 N 个请求（上限 8；不给保持同时 2 批、每家 1 个）；--apply 的写入仍按批次顺序
                                    --host：只审该宿主会话抽出的未确认条目，用 review.json hostReviewers 里给它配的审稿人（用该宿主自己的额度）
  ab work [--session <host>:<id> [--redo]] [--sweep] [--drain] [--dry-run]
                                    处理已静置或已结束会话的新内容，自动沉淀为未确认记忆
                                    --redo 清掉该会话的处理进度从头重跑（已入库的候选不重复）
                                    extract.json 写 "topic": true 时改为话题结束时一步式沉淀（§8.6，默认关）：静置 20 分钟、上下文压缩、会话结束
                                    算话题结束，由该宿主的命令行子模型一次决定记不记，直接写进正式库（未确认）
  ab work --runs | ab work --undo <run>
                                    话题沉淀的运行记录（~/.agentbrain/topic/）；--undo 整次撤销（归档该次写入、之后没被动过的条目）
                                    --sweep 另扫描漏登记的会话、按代码核验未确认的坑（到期条目不再自动归档，见 ab review）（launchd 每 30 分钟）
                                    --drain 只把关系判定做到没有待判（手工 ab remember / tag / correct / confirm / archive 提交后自动拉起）；
                                    --session / --sweep 跑完原有处理后也这样排空，单个进程最多 20 分钟，到上限留着标记等下次`;

async function cmdCurate(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: { apply: { type: "boolean", default: false }, host: { type: "string" }, limit: { type: "string" }, concurrency: { type: "string" }, undo: { type: "string" }, "skip-run": { type: "string", multiple: true } },
    strict: true,
  });
  const root = home();
  if (values.undo) {
    if (values.concurrency !== undefined) die("--concurrency 只用于审稿，--undo 不接受");
    if (values["skip-run"]) die("--skip-run 只用于审稿，--undo 不接受");
    const report = loadReport(root, values.undo);
    const store = open();
    try {
      console.log(`已撤销 ${report.run}：${undoRun(store, report)} 条恢复原状`);
    } finally {
      store.close();
    }
    return;
  }
  // 审稿子进程里不再递归审稿
  if (process.env[REVIEWER_ENV]) return;
  const loaded = loadReviewConfig(root);
  if ("error" in loaded) die(loaded.error);
  if (values.host !== undefined && !HOSTS.includes(values.host as Host)) die(`--host 只能是 ${HOSTS.join("/")}`);
  // --host：只审从这个宿主会话抽出来的候选，用该宿主配的审稿人（hostReviewers），用它自己的额度
  const { cfg, onlyHost } = values.host === "opencode"
    ? { cfg: loaded, onlyHost: "opencode" as const }
    : configForHost(loaded, (values.host as "claude" | "codex" | "pi" | undefined) ?? null);
  const wantApply = values.apply;
  const concurrency = concurrencyFlag(values.concurrency);
  const reviewed = reviewedIds((values["skip-run"] ?? []).map((r) => {
    try {
      return loadReport(root, r);
    } catch {
      return die(`找不到审稿报告 ${r}（ab curate --apply 打印的运行名，报告在 ${root}/curate/ 下）`);
    }
  }));
  const store = open();
  const run = `curate-${new Date().toISOString().replace(/[:.]/g, "-")}-${process.pid}`;
  try {
    const props = store.project().props;
    const names = namesOf(store);
    const cap = values.limit ? Math.max(1, Number(values.limit) || 1) : cfg.batchSize * cfg.maxBatches;
    const unconfirmed = [...props.values()].filter((p) => p.state === "active" && !p.confirmed && (!onlyHost || p.source.host === onlyHost)).sort((a, b) => a.seq - b.seq);
    const pending = unconfirmed.filter((p) => !reviewed.has(p.id));
    const skipped = unconfirmed.length - pending.length ? `（--skip-run 跳过已审 ${unconfirmed.length - pending.length} 条）` : "";
    const cands = pending.slice(0, cap);
    if (!cands.length) {
      console.log(`没有未确认的有效条目，没有要审的${skipped}。`);
      return;
    }
    // 不给 --concurrency 保持原样（同时 2 批、每家同时 1 个请求）；给了就批数和每家同时在途的请求数都跟着走
    const { panel, arbiter, missing } = connectPanel(cfg, undefined, undefined, concurrency);
    if (!arbiter || panel.length === 0) die(`审稿团连不上：${missing.join("；") || "仲裁不可用"}`);
    // panel 模式要 3 家都在；primary 模式要主审和配置里的参考成员都在（缺参考意见也不写库，避免悄悄退化）
    const full = missing.length === 0 && (cfg.mode === "primary" ? true : panel.length >= 3);
    const apply = wantApply && full;
    const stats: CallStat[] = [];
    const inputs = cands.map((p) => candidateInput(store, p, props, names));
    let results: Awaited<ReturnType<typeof runPanel>>;
    try {
      results = await runPanel(inputs, panel, arbiter, cfg.batchSize, stats, concurrency ?? 2, cfg.mode === "primary" ? cfg.primary : null);
    } catch (e) {
      if (e instanceof QuotaExhausted) die(`审稿团停下了，什么都没写：${e.message}`);
      throw e;
    }
    // 审稿要几分钟：期间用户可能确认/归档了某条。按此刻的库重新规划，planAction 会跳过已归档或已确认的
    const fresh = store.project().props;
    const actions = planAll(results, fresh, store.project().relations);
    const report: RunReport = {
      run,
      at: new Date().toISOString(),
      dry_run: !apply,
      panel: cfg.panel.map((m) => ({ name: m.name, model: m.type === "cli" ? `${m.host}:${m.model || "默认"}${m.effort ? `@${m.effort}` : ""}` : m.model })),
      arbiter: cfg.mode === "primary" ? `primary:${cfg.primary}` : cfg.arbiter,
      results: results.map((r, i) => ({ ...r, action: actions[i], text: (fresh.get(r.id) ?? props.get(r.id))!.text })),
      stats,
      applied: [],
    };
    // 先落盘报告再写库，每写一步更新一次：中途出错也能 ab curate --undo
    let path = saveReport(root, report);
    if (apply)
      applyActions(store, run, actions, fresh, (applied) => {
        report.applied = applied;
        path = saveReport(root, report);
      });
    const count = (op: string) => actions.filter((a) => a.op === op).length;
    const routes = results.map((r) => r.decision.route);
    const arb = routes.filter((r) => r === "arbiter" || r === "arbiter_wording").length;
    const advisors = cfg.panel.filter((m) => m.name !== cfg.primary).map((m) => m.name);
    const cost = stats.reduce((n, s) => n + (s.costUsd ?? 0), 0);
    console.log(
      [
        `${new Date().toISOString()} ${apply ? "已执行" : "dry-run（没写库）"}：${cands.length} 条候选${skipped}`,
        `  沉淀 ${count("promote")}，改写 ${count("rewrite")}，并入 ${count("merge")}，丢弃 ${count("discard")}，跳过 ${count("skip")}`,
        cfg.mode === "primary" ? `  主审 ${cfg.primary} 定结论 ${routes.filter((r) => r === "primary").length}，未决 ${routes.filter((r) => r === "undecided").length}${advisors.length ? `（参考意见：${advisors.join("、")}）` : ""}` : `  三票一致 ${routes.filter((r) => r === "unanimous").length}，仲裁 ${arb}（其中只定写法 ${routes.filter((r) => r === "arbiter_wording").length}），未决 ${routes.filter((r) => r === "undecided").length}`,
        `  调用 ${stats.length} 次，失败 ${stats.filter((s) => !s.ok).length}，token ${stats.reduce((n, s) => n + s.tokens, 0)}${cost ? `，费用约 $${cost.toFixed(4)}` : ""}`,
        missing.length ? `  审稿团缺人（只出报告，不写库）：${missing.join("；")}` : "",
        wantApply && !full ? `  --apply 被忽略：${cfg.mode === "primary" ? "主审或参考成员连不上" : "审稿团不满 3 家"}` : "",
        `报告：${path}${apply ? `\n撤销：ab curate --undo ${run}` : ""}`,
      ].filter(Boolean).join("\n"),
    );
  } finally {
    store.close();
  }
}

function setupNotes(v: { cite?: string; notes?: boolean; "remove-notes"?: boolean; "dry-run"?: boolean; adopt?: boolean }): void {
  if (v.cite !== undefined && v.cite !== "on" && v.cite !== "off") die("--cite 只能是 on 或 off");
  if (v["remove-notes"] && v.notes) die("--remove-notes 不能和 --notes 一起用");
  if (v.cite !== undefined) {
    if (!v["dry-run"]) {
      const store = open();
      try {
        setCite(store.workDb, v.cite === "on");
      } finally {
        store.close();
      }
    }
    console.log(`${v["dry-run"] ? "（预演，未写入）" : ""}引用指令：${v.cite === "on" ? "开" : "关"}`);
  }
  if (!v.notes && !v["remove-notes"]) return;
  const res = applyNotes({ dryRun: !!v["dry-run"], adopt: !!v.adopt, remove: !!v["remove-notes"], home: process.env.AB_HOST_HOME || undefined });
  const LABEL: Record<NoteAction, string> = { create: "新建文件并写入托管块", append: "追加托管块", "replace-legacy": "手写段换成托管块", adopt: "（--adopt）改过的手写段换成托管块", update: "更新托管块", unchanged: "托管块已是最新，不改", "needs-adopt": "手写段被改过，不替换；确认后加 --adopt", remove: "删除托管块", absent: "没有托管块，不改", broken: "标记不成对，不改，请手动检查" };
  for (const r of res) {
    console.log(`\n${r.host}  ${r.path}\n  ${LABEL[r.action]}${r.wrote ? "（已写入）" : r.diff && v["dry-run"] ? "（预演，未写入）" : ""}${r.backup ? `\n  备份：${r.backup}` : ""}`);
    if (r.diff) console.log(r.diff.trimEnd());
  }
}

async function cmdSetup(argv: string[]): Promise<void> {
  const { values } = parseArgs({
    args: argv,
    options: {
      only: { type: "string" },
      cite: { type: "string" },
      notes: { type: "boolean", default: false },
      "remove-notes": { type: "boolean", default: false },
      "dry-run": { type: "boolean", default: false },
      adopt: { type: "boolean", default: false },
    },
    strict: true,
  });
  if (values.cite !== undefined || values.notes || values["remove-notes"]) return setupNotes(values);
  const only = values.only ? (values.only.split(",").map((s) => s.trim()) as Step[]) : null;
  if (only?.some((s) => !STEPS.includes(s))) die(`--only 只能是 ${STEPS.join(",")}`);
  await runSetup(home(), only);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "help" || rest.includes("--help") || rest.includes("-h") || cmd === "--help" || cmd === "-h") {
    console.log(USAGE);
    return;
  }
  try {
    if (cmd === "brief") return cmdBrief(rest);
    if (cmd === "inbox") return cmdInbox(rest);
    if (cmd === "recall") {
      try {
        await cmdRecall(rest);
      } catch {
        // 召回失败不能让宿主这一轮失败，也不写 stderr。
      }
      return;
    }
    if (cmd === "remember") return await cmdRemember(rest);
    if (cmd === "correct") return await cmdCorrect(rest);
    if (cmd === "search") return await cmdSearch(rest);
    if (cmd === "get") return cmdGet(rest);
    if (cmd === "confirm") return cmdConfirm(rest);
    if (cmd === "verify") return await cmdVerify(rest);
    if (cmd === "synthesize") return await cmdSynthesize(rest);
    if (cmd === "archive") return cmdArchive(rest);
    if (cmd === "tag") return cmdTag(rest);
    if (cmd === "lifecycle") return cmdLifecycle(rest);
    if (cmd === "relate") return await cmdRelate(rest);
    if (cmd === "revert") return cmdRevert(rest);
    if (cmd === "scenes") return await cmdScenes(rest);
    if (cmd === "themes") return await cmdThemes(rest);
    if (cmd === "knowledge") return await cmdKnowledge(rest);
    if (cmd === "guidance") return cmdGuidance(rest);
    if (cmd === "audit") return cmdAudit(rest);
    if (cmd === "status" || cmd === "doctor") return cmdStatus(rest);
    if (cmd === "capture") return await cmdCapture(rest);
    if (cmd === "work") return await cmdWork(rest);
    if (cmd === "import") return await cmdImport(rest);
    if (cmd === "view") return cmdView(rest);
    if (cmd === "review") return cmdReview(rest);
    if (cmd === "curate") return await cmdCurate(rest);
    if (cmd === "setup") return await cmdSetup(rest);
    if (cmd === "purge") return await cmdPurge(rest);
    if (cmd === "backup") return cmdBackup(rest);
    if (cmd === "restore") return cmdRestore(rest);
  } catch (e) {
    // §12.6.7 T6：参数写错只给这个子命令的用法，不把全部用法倒出来
    if ((e as { code?: string }).code?.startsWith("ERR_PARSE_ARGS")) die(`${(e as Error).message}\n${usageFor(cmd)}`);
    throw e;
  }
  die(`未知子命令: ${cmd}\n${USAGE}`);
}

/** USAGE 里某个子命令的那几段（以“  ab <命令>”开头，到下一个命令为止）。 */
function usageFor(cmd: string): string {
  const out: string[] = [];
  let on = false;
  for (const line of USAGE.split("\n").slice(1)) {
    const m = /^  ab (\S+)/.exec(line);
    if (m) on = m[1] === cmd;
    if (on) out.push(line);
  }
  return out.length ? `用法:\n${out.join("\n")}\n全部命令看 ab help` : USAGE;
}

await main();
