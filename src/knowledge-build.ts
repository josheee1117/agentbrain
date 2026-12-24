/**
 * 知识批量生成（`ab knowledge --build`，知识层 B2，设计 §5.7"知识版本（原句）"）：数据线 M4 用它给存量主题建原句知识。
 * 和后台排空共用 publishKnowledge，区别：处理全部脏主题（含后台不碰的存量主题）、可按项目和个数限制，
 * 写的 derive 事件带运行 id，`ab revert <run>` 整次撤销；写报告 `<AB_HOME>/runs/<run>.json`。
 * 零模型、零向量：只持 work 租约（和后台排空互斥），每个主题一个短事务，事务里验租。
 * 同文件还有 `ab knowledge --retitle`（单 63，runKnowledgeRetitle）：对已有知识的主题调标题模型，按运行写新标题版，同一套运行号、租约、报告和撤销。
 */
import type { DatabaseSync } from "node:sqlite";
import * as intake from "./intake.ts";
import type { Theme } from "./l2.ts";
import { deriveVerbatim, knowledgeTodo, publishKnowledge, publishRetitle, publishSummary, type KnowledgeOutcome, type KnowledgeResult, type TitleChange } from "./knowledge.ts";
import { memberOf } from "./consolidate.ts";
import { summarizableMembers, summaryOutdated, SUMMARY_MIN_MEMBERS } from "./summary.ts";
import { wrongSummaryProps } from "./summary-check.ts";
import type { Titler } from "./retitle.ts";
import { newRunId, runFile, saveRunReport } from "./runs.ts";
import { resolveProjectId } from "./relate-backfill.ts";
import { LEASE_LOST_TEXT, LeaseLostError, holdsLease, type WorkDeps } from "./work.ts";

export interface KnowledgeBuildOptions {
  /** 项目名；不给就是全库（含全局主题）。给了只处理范围是该项目的主题。 */
  project?: string;
  /** 一次最多处理多少个主题；不给就处理完。 */
  limit?: number;
  dryRun: boolean;
  /** 逐主题结果文件写到 `<home>/runs/<run>.json`。 */
  home: string;
}

export interface KnowledgeBuildThemeLog {
  theme: string;
  title: string;
  outcome: KnowledgeOutcome;
  /** 处理后的要点数。 */
  points: number;
}

export interface KnowledgeBuildReport {
  run: string | null;
  /** 全库（或项目内）待生成或核对的主题总数 */
  pending: number;
  /** 这一次要处理的主题数（受 --limit 限制） */
  selected: number;
  /** 出新版的主题数、只写核对事件的主题数、校验没过没写的主题数 */
  versions: number;
  checks: number;
  rejected: number;
  /** 出新版和核对之后这些主题的要点总数，以及平均每主题要点数 */
  points: number;
  avgPoints: number;
  errors: number;
  problems: string[];
  busy?: boolean;
  file: string | null;
  themes: KnowledgeBuildThemeLog[];
}

function emptyReport(): KnowledgeBuildReport {
  return { run: null, pending: 0, selected: 0, versions: 0, checks: 0, rejected: 0, points: 0, avgPoints: 0, errors: 0, problems: [], file: null, themes: [] };
}

/** 算待处理和这次要处理的主题数；不写库。 */
function plan(store: WorkDeps["store"], opts: KnowledgeBuildOptions, projectId: string | undefined): { report: KnowledgeBuildReport; chosen: { id: string; title: string }[] } {
  const todo = knowledgeTodo(store.project(), projectId);
  const chosen = opts.limit === undefined ? todo : todo.slice(0, opts.limit);
  const report = emptyReport();
  report.pending = todo.length;
  report.selected = chosen.length;
  return { report, chosen: chosen.map((t) => ({ id: t.id, title: t.title })) };
}

/** 预演：只读 store，不写库。 */
export function planKnowledgeBuild(store: WorkDeps["store"], opts: KnowledgeBuildOptions): KnowledgeBuildReport {
  return plan(store, opts, resolveProjectId(store, opts.project)).report;
}

/** 一个主题的结果记进报告：没过校验记问题，写了的累计要点数。 */
function recordResult(report: KnowledgeBuildReport, themeId: string, title: string, result: KnowledgeResult): void {
  if (result.outcome === "rejected") {
    report.rejected++;
    report.errors++;
    report.problems.push(`[${themeId}] 校验没过，没写新版: ${result.missing.slice(0, 3).join("；")}`);
  } else {
    // --build 不带标题快照，publishKnowledge 不会返回 stale；这里只剩 version 和 check
    if (result.outcome === "version") report.versions++;
    else report.checks++;
    report.points += result.points;
  }
  report.themes.push({ theme: themeId, title, outcome: result.outcome, points: result.points });
}

/**
 * 一个主题一个事务，每次提交前后各续一次租（失租抛 LeaseLostError，记进报告）；某个主题没过校验记进报告并继续下一个。
 * 提交之后先记结果再续租：失租停下时刚提交的那个主题也在报告里。
 * 不管正常结束还是失租停下，已提交的主题都汇总平均要点数并落报告，用户拿得到清单和撤销命令。
 */
function buildThemes(deps: Pick<WorkDeps, "store" | "now">, holder: string, opts: KnowledgeBuildOptions, chosen: { id: string; title: string }[], report: KnowledgeBuildReport): void {
  const run = report.run!;
  const { store } = deps;
  try {
    for (const { id: themeId, title } of chosen) {
      holdsLease(store.workDb, holder, deps.now());
      const result = publishKnowledge(store, themeId, { fence: (tx) => holdsLease(tx, holder, deps.now()), run, visibleOnly: true });
      if (result.outcome !== "clean") recordResult(report, themeId, title, result);
      holdsLease(store.workDb, holder, deps.now());
    }
  } catch (e) {
    if (!(e instanceof LeaseLostError)) throw e;
    report.errors++;
    report.problems.push(e.message || LEASE_LOST_TEXT);
  } finally {
    const written = report.versions + report.checks;
    report.avgPoints = written ? Math.round((report.points / written) * 10) / 10 : 0;
    if (written) {
      saveRunReport(opts.home, run, report);
      report.file = runFile(opts.home, run); // 落盘成功后才给路径；没写过事件的运行没有报告也没有路径
    }
  }
}

export function runKnowledgeBuild(deps: Pick<WorkDeps, "store" | "now" | "afterRelease">, opts: KnowledgeBuildOptions): KnowledgeBuildReport {
  const { store } = deps;
  if (opts.dryRun) return planKnowledgeBuild(store, opts);
  const projectId = resolveProjectId(store, opts.project);

  // 先拿租约再算待处理：和后台 ab work 互斥
  const holder = intake.acquireLease(store.workDb, deps.now());
  if (!holder) return { ...emptyReport(), busy: true };
  const { report, chosen } = plan(store, opts, projectId);
  try {
    if (!chosen.length) return report;
    report.run = newRunId("knowledge", deps.now());
    buildThemes(deps, holder, opts, chosen, report);
    return report;
  } finally {
    intake.releaseLease(store.workDb, holder);
    deps.afterRelease?.();
  }
}

export function formatKnowledgeBuild(r: KnowledgeBuildReport, dryRun: boolean): string {
  if (r.busy) return "后台 ab work 正在跑，等它跑完再生成（ab status 看进度）。";
  if (dryRun) return `待生成或核对 ${r.pending} 个主题，这次处理 ${r.selected} 个（dry-run，没写库）。`;
  if (!r.run) return "没有待生成的主题。";
  const written = r.versions + r.checks;
  return [
    `运行 ${r.run}：待处理 ${r.pending} 个主题，这次处理 ${r.selected} 个，新版 ${r.versions}、只核对 ${r.checks}、校验没过 ${r.rejected}，要点共 ${r.points} 个（平均每主题 ${r.avgPoints}），出错 ${r.errors}`,
    ...(written ? [...(r.file ? [`逐主题结果：${r.file}`] : []), `整次撤销：ab revert ${r.run}`] : ["本次没写任何事件，没有可撤销的运行。"]),
    ...r.problems.map((p) => `问题：${p}`),
  ].join("\n");
}

// ---------- ab knowledge --retitle（单 63） ----------

export interface BatchOptions {
  project?: string;
  limit?: number;
  dryRun: boolean;
  home: string;
  /** 同时在途的模型调用数；不给取模型的默认（配置 concurrency，缺省 8）。 */
  concurrency?: number;
}
export type RetitleOptions = BatchOptions;
export type SummarizeOptions = BatchOptions;

export interface ModelBatchReport {
  run: string | null;
  pending: number;
  skipped: number;
  selected: number;
  errors: number;
  problems: string[];
  busy?: boolean;
  file: string | null;
  /** 墙钟（毫秒）、模型调用次数（含重试）、token：全量估算用。 */
  wallMs: number;
  calls: number;
  tokens: number;
  concurrency: number;
}

interface BatchGuard {
  ensureLease: () => void;
  fence: (tx: DatabaseSync) => void;
  stopped: () => boolean;
}

interface ModelBatchHooks<R extends ModelBatchReport> {
  step: "retitle" | "summarize";
  opts: BatchOptions;
  empty: (concurrency: number) => R;
  plan: (concurrency: number) => { report: R; chosen: Theme[] };
  runTheme: (theme: Theme, guard: BatchGuard, report: R) => Promise<void>;
  wrote: (report: R) => boolean;
}

const LEASE_HEARTBEAT_MS = 60_000;

async function runBatchThemes<R extends ModelBatchReport>(
  deps: Pick<WorkDeps, "store" | "now">,
  hooks: ModelBatchHooks<R>,
  chosen: Theme[],
  concurrency: number,
  holder: string,
  report: R,
): Promise<void> {
  const { store } = deps;
  let stopped = false;
  const lost = (message: string): void => {
    if (stopped) return;
    stopped = true; // 失租：不再派发新调用，已在飞的结果回来也丢弃
    report.errors++;
    report.problems.push(message || LEASE_LOST_TEXT);
  };
  const heartbeat = setInterval(() => {
    if (!stopped && !intake.renewLease(store.workDb, holder, deps.now())) lost(LEASE_LOST_TEXT);
  }, LEASE_HEARTBEAT_MS);
  heartbeat.unref();
  const guard: BatchGuard = {
    ensureLease: () => holdsLease(store.workDb, holder, deps.now()),
    fence: (tx) => holdsLease(tx, holder, deps.now()),
    stopped: () => stopped,
  };
  let next = 0;
  const worker = async (): Promise<void> => {
    while (!stopped && next < chosen.length) {
      const theme = chosen[next++];
      try {
        await hooks.runTheme(theme, guard, report);
      } catch (e) {
        if (!(e instanceof LeaseLostError)) throw e;
        lost(e.message);
        return;
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(concurrency, chosen.length) }, worker));
  } finally {
    clearInterval(heartbeat);
  }
}

function finishModelBatch<R extends ModelBatchReport>(
  deps: Pick<WorkDeps, "store" | "now" | "afterRelease"> & { titler: Titler },
  hooks: ModelBatchHooks<R>,
  report: R,
  holder: string,
  started: number,
  stats0: { calls: number; tokens: number },
): void {
  const { store, titler } = deps;
  report.wallMs = Date.now() - started;
  report.calls = titler.stats.calls - stats0.calls;
  report.tokens = titler.stats.tokens - stats0.tokens;
  if (report.calls > 0) intake.spend(store.workDb, deps.now(), report.calls, report.tokens); // 只记录，和其他后台模型调用一致
  if (report.run && hooks.wrote(report)) {
    saveRunReport(hooks.opts.home, report.run, report);
    report.file = runFile(hooks.opts.home, report.run);
  }
  intake.releaseLease(store.workDb, holder);
  deps.afterRelease?.();
}

/** 标题和总结批量命令共用的循环：预演、租约和续租、并发派发、失租停手、调用记账、报告落盘。 */
async function runModelBatch<R extends ModelBatchReport>(deps: Pick<WorkDeps, "store" | "now" | "afterRelease"> & { titler: Titler }, hooks: ModelBatchHooks<R>): Promise<R> {
  const { store, titler } = deps;
  const concurrency = hooks.opts.concurrency ?? titler.concurrency;
  if (hooks.opts.dryRun) return hooks.plan(concurrency).report;
  const holder = intake.acquireLease(store.workDb, deps.now());
  if (!holder) return { ...hooks.empty(concurrency), busy: true };
  const { report, chosen } = hooks.plan(concurrency);
  const started = Date.now();
  const stats0 = { ...titler.stats };
  try {
    if (!chosen.length) return report;
    report.run = newRunId(hooks.step, deps.now());
    await runBatchThemes(deps, hooks, chosen, concurrency, holder, report);
    return report;
  } finally {
    finishModelBatch(deps, hooks, report, holder, started, stats0);
  }
}

// ---------- ab knowledge --retitle（单 63） ----------

export type RetitleOutcome = "changed" | "same" | "failed" | "stale";

export interface RetitleThemeLog {
  theme: string;
  old: string;
  /** 模型给的新标题；失败为 null。 */
  title: string | null;
  outcome: RetitleOutcome;
  /** failed 时的原因。 */
  reason?: string;
}

export interface RetitleReport extends ModelBatchReport {
  /** 写了新版的、新标题和现标题相同没写的、模型失败跳过的、调模型期间成员变了丢弃的。 */
  changed: number;
  same: number;
  failed: number;
  stale: number;
  themes: RetitleThemeLog[];
}

const RETITLE_FAIL_NOTES = 3;

function emptyRetitle(concurrency: number): RetitleReport {
  return { run: null, pending: 0, skipped: 0, selected: 0, changed: 0, same: 0, failed: 0, stale: 0, errors: 0, problems: [], file: null, wallMs: 0, calls: 0, tokens: 0, concurrency, themes: [] };
}

/** 能改标题的主题：有成员、有非空知识；已经用同一模型和提示词改过的算 skipped。 */
function retitleCandidates(store: WorkDeps["store"], titler: Titler, projectId: string | undefined): { todo: Theme[]; skipped: number } {
  const eligible = [...store.project().themes.values()]
    .filter((t) => t.members.length > 0 && t.knowledge !== null && t.knowledge.points.length > 0 && (projectId === undefined || t.project_id === projectId))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const done = (t: Theme): boolean => t.knowledge!.title_by?.model === titler.by.model && t.knowledge!.title_by?.prompt_version === titler.by.prompt_version;
  return { todo: eligible.filter((t) => !done(t)), skipped: eligible.filter(done).length };
}

export async function runKnowledgeRetitle(deps: Pick<WorkDeps, "store" | "now" | "afterRelease"> & { titler: Titler }, opts: RetitleOptions): Promise<RetitleReport> {
  const { store, titler } = deps;
  const projectId = resolveProjectId(store, opts.project);
  const plan = (concurrency: number): { report: RetitleReport; chosen: Theme[] } => {
    const { todo, skipped } = retitleCandidates(store, titler, projectId);
    const chosen = opts.limit === undefined ? todo : todo.slice(0, opts.limit);
    return { report: { ...emptyRetitle(concurrency), pending: todo.length, skipped, selected: chosen.length }, chosen };
  };
  const log = (report: RetitleReport, t: Theme, outcome: RetitleOutcome, title: string | null, reason?: string): void => {
    report[outcome]++;
    report.themes.push({ theme: t.id, old: t.title, title, outcome, ...(reason ? { reason } : {}) });
  };
  return runModelBatch(deps, {
    step: "retitle",
    opts,
    empty: emptyRetitle,
    plan,
    wrote: (r) => r.changed + r.same + r.failed > 0,
    runTheme: async (theme, guard, report) => {
      guard.ensureLease();
      const proj = store.project();
      const fresh = proj.themes.get(theme.id)!;
      const basis = deriveVerbatim(fresh, proj).basis;
      const titleSessions = fresh.title_sessions;
      const members = fresh.members.map((id) => memberOf(proj.props.get(id)!));
      const titled = await titler.title(theme.title, members, { attempts: 2 });
      if (guard.stopped()) return; // 已失租：这个结果丢弃
      guard.ensureLease();
      // 模型失败也写一条 title_failed 的事件（不带标题）：ab status 看得见，重跑会重试
      const change: TitleChange = titled.ok ? { value: titled.value, by: titler.by } : { failed: true };
      const r = publishRetitle(store, theme.id, change, { fence: guard.fence, run: report.run!, basis, titleSessions });
      if (r.outcome === "stale") log(report, theme, "stale", titled.ok ? titled.value : null);
      else if (!titled.ok) {
        log(report, theme, "failed", null, titled.reason);
        if (report.failed <= RETITLE_FAIL_NOTES) report.problems.push(`[${theme.id}] 标题模型失败，跳过: ${titled.reason}`);
      } else log(report, theme, r.outcome === "version" ? "changed" : "same", titled.value);
      guard.ensureLease();
    },
  });
}

export function formatRetitle(r: RetitleReport, dryRun: boolean): string {
  if (r.busy) return "后台 ab work 正在跑，等它跑完再改标题（ab status 看进度）。";
  if (dryRun) return `待改标题 ${r.pending} 个主题（已用这个模型改过、跳过 ${r.skipped} 个），这次处理 ${r.selected} 个（dry-run，没写库）。`;
  if (!r.run) return `没有待改标题的主题（已用这个模型改过 ${r.skipped} 个）。`;
  return [
    `运行 ${r.run}：待改 ${r.pending} 个主题（已改过跳过 ${r.skipped}），这次处理 ${r.selected} 个，新标题 ${r.changed}、标题没变 ${r.same}、模型失败 ${r.failed}、调用期间成员变了丢弃 ${r.stale}，出错 ${r.errors}`,
    `模型调用 ${r.calls} 次（含重试），token ${r.tokens}，并发 ${r.concurrency}，墙钟 ${(r.wallMs / 1000).toFixed(0)} 秒`,
    ...(r.changed + r.same + r.failed > 0 ? [...(r.file ? [`逐主题结果：${r.file}`] : []), `整次撤销：ab revert ${r.run}`] : ["本次没写任何事件，没有可撤销的运行。"]),
    ...r.problems.map((p) => `问题：${p}`),
  ].join("\n");
}

// ---------- ab knowledge --summarize ----------

export type SummarizeOutcome = "written" | "stale" | "failed";

export interface SummarizeThemeLog {
  theme: string;
  outcome: SummarizeOutcome;
  /** 写入的句子数；失败或丢弃为 0；报告里不放总结正文。 */
  lines: number;
  ms: number;
  reason?: string;
}

export interface SummarizeReport extends ModelBatchReport {
  written: number;
  failed: number;
  stale: number;
  themes: SummarizeThemeLog[];
}

const SUMMARIZE_FAIL_NOTES = 3;

function emptySummarize(concurrency: number): SummarizeReport {
  return { run: null, pending: 0, skipped: 0, selected: 0, written: 0, failed: 0, stale: 0, errors: 0, problems: [], file: null, wallMs: 0, calls: 0, tokens: 0, concurrency, themes: [] };
}

/** 待补写或更新总结的主题：不脏、非用户确认成员够 3 条，且没有总结、模型/提示词版本不同或有一句已失效。 */
function summarizeCandidates(store: WorkDeps["store"], titler: Titler, projectId: string | undefined): { todo: Theme[]; skipped: number } {
  const proj = store.project();
  const eligible = [...proj.themes.values()]
    .filter((t) => t.members.length > 0 && t.knowledge !== null && t.knowledge.points.length > 0 && (projectId === undefined || t.project_id === projectId))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const todo = eligible.filter((t) => !t.dirty && summarizableMembers(t.members.map((id) => proj.props.get(id)!)).length >= SUMMARY_MIN_MEMBERS && (summaryOutdated(t, proj, titler.summaryBy) || wrongSummaryProps(store.workDb, t.knowledge?.summary_event_id ?? null).size > 0));
  return { todo, skipped: eligible.length - todo.length };
}

function recordSummary(report: SummarizeReport, themeId: string, outcome: SummarizeOutcome, lines: number, ms: number, reason?: string): void {
  if (outcome === "written") report.written++;
  else if (outcome === "failed") report.failed++;
  else report.stale++;
  report.themes.push({ theme: themeId, outcome, lines, ms, ...(reason ? { reason } : {}) });
}

async function summarizeTheme(store: WorkDeps["store"], titler: Titler, theme: Theme, guard: BatchGuard, report: SummarizeReport): Promise<void> {
  guard.ensureLease();
  const proj = store.project();
  const fresh = proj.themes.get(theme.id);
  const members = fresh ? summarizableMembers(fresh.members.map((id) => proj.props.get(id)!)) : [];
  if (!fresh || fresh.dirty || !fresh.knowledge || fresh.knowledge.points.length === 0 || members.length < SUMMARY_MIN_MEMBERS) {
    recordSummary(report, theme.id, "stale", 0, 0);
    return;
  }
  const basis = deriveVerbatim(fresh, proj).basis;
  const started = Date.now();
  const summarized = await titler.summarize(fresh.title, members.map(memberOf));
  const ms = Date.now() - started;
  if (guard.stopped()) return;
  guard.ensureLease();
  if (!summarized.ok) {
    recordSummary(report, theme.id, "failed", 0, ms, summarized.reason);
    if (report.failed <= SUMMARIZE_FAIL_NOTES) report.problems.push(`[${theme.id}] 总结失败，跳过: ${summarized.reason}`);
    return;
  }
  const r = publishSummary(store, theme.id, { lines: summarized.value, by: titler.summaryBy }, { fence: guard.fence, run: report.run!, basis });
  if (r.outcome === "stale") recordSummary(report, theme.id, "stale", 0, ms);
  else recordSummary(report, theme.id, "written", summarized.value.length, ms);
  guard.ensureLease();
}

export async function runKnowledgeSummarize(deps: Pick<WorkDeps, "store" | "now" | "afterRelease"> & { titler: Titler }, opts: SummarizeOptions): Promise<SummarizeReport> {
  const { store, titler } = deps;
  const projectId = resolveProjectId(store, opts.project);
  const plan = (concurrency: number): { report: SummarizeReport; chosen: Theme[] } => {
    const { todo, skipped } = summarizeCandidates(store, titler, projectId);
    const chosen = opts.limit === undefined ? todo : todo.slice(0, opts.limit);
    return { report: { ...emptySummarize(concurrency), pending: todo.length, skipped, selected: chosen.length }, chosen };
  };
  return runModelBatch(deps, {
    step: "summarize",
    opts,
    empty: emptySummarize,
    plan,
    wrote: (r) => r.written > 0,
    runTheme: (theme, guard, report) => summarizeTheme(store, titler, theme, guard, report),
  });
}

export function formatSummarize(r: SummarizeReport, dryRun: boolean): string {
  if (r.busy) return "后台 ab work 正在跑，等它跑完再写总结（ab status 看进度）。";
  if (dryRun) return `待补写或更新总结 ${r.pending} 个主题（跳过 ${r.skipped} 个），这次处理 ${r.selected} 个（dry-run，没写库）。`;
  if (!r.run) return `没有待补写或更新总结的主题（跳过 ${r.skipped} 个）。`;
  return [
    `运行 ${r.run}：待补写或更新 ${r.pending} 个主题（跳过 ${r.skipped} 个），这次处理 ${r.selected} 个，写入总结 ${r.written}、模型失败 ${r.failed}、调用期间成员变了丢弃 ${r.stale}，出错 ${r.errors}`,
    `模型调用 ${r.calls} 次（含重试），token ${r.tokens}，并发 ${r.concurrency}，墙钟 ${(r.wallMs / 1000).toFixed(0)} 秒`,
    ...(r.written > 0 ? [...(r.file ? [`逐主题结果：${r.file}`] : []), `整次撤销：ab revert ${r.run}`] : ["本次没写任何事件，没有可撤销的运行。"]),
    ...r.problems.map((p) => `问题：${p}`),
  ].join("\n");
}
