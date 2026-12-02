/**
 * 知识批量生成（`ab knowledge --build`，知识层 B2，设计 §5.7"知识版本（原句）"）：数据线 M4 用它给存量主题建原句知识。
 * 和后台排空共用 publishKnowledge，区别：处理全部脏主题（含后台不碰的存量主题）、可按项目和个数限制，
 * 写的 derive 事件带运行 id，`ab revert <run>` 整次撤销；写报告 `<AB_HOME>/runs/<run>.json`。
 * 零模型、零向量：只持 work 租约（和后台排空互斥），每个主题一个短事务，事务里验租。
 */
import * as intake from "./intake.ts";
import { knowledgeTodo, publishKnowledge, type KnowledgeOutcome, type KnowledgeResult } from "./knowledge.ts";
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
      const result = publishKnowledge(store, themeId, { fence: (tx) => holdsLease(tx, holder, deps.now()), run });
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
