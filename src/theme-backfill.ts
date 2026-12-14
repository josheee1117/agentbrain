/**
 * 主题回填（`ab themes --backfill`，知识层 B1，设计 §5.7"主题与成员"）：数据线 M3 用它把存量条目归进主题。
 * 和 ab work 的主题判定共用候选、提示词、批大小和 planThemeAppends；区别：不等后台排空、可按项目和条数限制，
 * 每条 member 事件带运行 id，`ab revert <run>` 整次撤销；写报告 `<AB_HOME>/runs/<run>.json`。
 * 待判要求条目已判过关系：先跑 `ab relate --backfill` 或等后台排空把关系判完。
 * ab relate --backfill 判出的存量只在这里判，后台排空不碰（backgroundThemeTodo）。
 * 判之前把向量排空到没有积压，持租约期间模型和向量请求返回后都验租，失租立刻结束。
 */
import * as intake from "./intake.ts";
import type { Proposition } from "./l2.ts";
import { failureDetail, parseJsonLoose } from "./llm.ts";
import { FailureGate } from "./backfill-guard.ts";
import { resolveConcurrency, runOrdered } from "./ordered-pool.ts";
import { newRunId, runFile, saveRunReport } from "./runs.ts";
import { ISOLATED_MODEL, ISOLATED_VERDICT, THEME_BATCH, buildThemeItem, buildThemeMessages, obviouslyIsolated, parseThemes, planThemeAppends, relateWontCome, takeThemeBatch, themeTodo, themeVectors, themeViewChanged, type ThemeItem } from "./themes.ts";
import { resolveProjectId } from "./relate-backfill.ts";
import { LEASE_LOST_TEXT, LeaseLostError, holdsLease, syncVectorsToEnd, type WorkDeps } from "./work.ts";

/** 主题回填默认并发 2：同时在途的批看不到对方新建的主题，答案会因视图变化作废；并发 4 实测作废 20/60（33%），超过 30%，所以默认降到 2（设计 §21 当日条目）。 */
export const THEME_DEFAULT_CONCURRENCY = 2;

export interface ThemeBackfillOptions {
  /** 项目名；不给就是全库。 */
  project?: string;
  /** 一次最多处理多少条主语；不给就处理完。 */
  limit?: number;
  dryRun: boolean;
  /** 同时在途的模型请求数（1 到 8，默认 2）；提交仍按批次顺序。 */
  concurrency?: number;
  /** 逐条结论文件写到 `<home>/runs/<run>.json`。 */
  home: string;
}

export interface ThemeBackfillVerdictLog {
  subject: string;
  /** 判完后本条所属的主题。 */
  themes: string[];
  /** 这一条新建的主题（id 和标题）。 */
  created: { id: string; title: string }[];
}

export interface ThemeBackfillReport {
  run: string | null;
  /** 全库（或项目内）待判主语总数 */
  pending: number;
  /** 这一次要处理的主语数（受 --limit 限制） */
  selected: number;
  batches: number;
  /** dry-run 是预计的模型调用次数；真跑是实际次数 */
  calls: number;
  tokens: number;
  /** 已写下结论的主语数 */
  judged: number;
  /** 本次运行新建的主题数，以及它们现在的平均成员数、单成员主题数（应为 0）。 */
  themesCreated: number;
  avgMembers: number;
  singleMemberThemes: number;
  /** 本次判过的主语里，现在同时属于多个主题的条数。 */
  multiThemeEntries: number;
  joined: number;
  left: number;
  errors: number;
  problems: string[];
  busy?: boolean;
  file: string | null;
  verdicts: ThemeBackfillVerdictLog[];
  /** 本次的并发数和墙钟耗时（毫秒，按 deps.now 算）。 */
  concurrency: number;
  wallMs: number;
  /** 模型答了多少条主语，以及其中因"提交前视图变了"作废、留给后面重判的条数；同时在途的批互相看不到对方新建的主题，作废比例随并发升高。 */
  answered: number;
  invalidated: number;
}

type BackfillChat = Extract<WorkDeps["chat"], { chat: unknown }>;
type BatchVerdicts = ReturnType<typeof parseThemes>;

function emptyThemeBackfillReport(): ThemeBackfillReport {
  return {
    run: null, pending: 0, selected: 0, batches: 0, calls: 0, tokens: 0, judged: 0, themesCreated: 0, avgMembers: 0, singleMemberThemes: 0, multiThemeEntries: 0,
    joined: 0, left: 0, errors: 0, problems: [], file: null, verdicts: [], concurrency: 0, wallMs: 0, answered: 0, invalidated: 0,
  };
}

/** 问模型并校验一批；模型出错记进报告并返回 null，别的批照常（出错的留到下次）。一批一验租：被接管抛 LeaseLostError，旧进程什么都不再写。 */
async function judgeThemeBackfillBatch(deps: WorkDeps, chat: BackfillChat, holder: string, items: ThemeItem[], report: ThemeBackfillReport, gate: FailureGate): Promise<{ verdicts: BatchVerdicts; model: string } | null> {
  const db = deps.store.workDb;
  let model = chat.model;
  let verdicts: BatchVerdicts | null = null;
  let failure: unknown = null;
  // 调用数和 token 一个口径：发出一次记一次调用，收到用量后累计 token，再验租；只有模型请求和解析在 try 里，本地写库错误直接抛出
  report.calls++;
  intake.spend(db, deps.now(), 1, 0);
  let reply: Awaited<ReturnType<BackfillChat["chat"]>> | null = null;
  try {
    reply = await chat.chat(buildThemeMessages(items), { json: true });
  } catch (e) {
    failure = e;
  }
  if (reply) {
    report.tokens += reply.tokens;
    if (reply.model) model = reply.model;
    intake.spend(db, deps.now(), 0, reply.tokens);
    try {
      verdicts = parseThemes(parseJsonLoose(reply.message.content), items);
    } catch (e) {
      failure = e;
    }
  }
  // 失租优先于模型失败：旧进程的任何结论、任何后续写入都不再认
  if (!intake.renewLease(deps.store.workDb, holder, deps.now())) throw new LeaseLostError(LEASE_LOST_TEXT);
  if (verdicts) gate.succeeded();
  else gate.failed(failure);
  if (!verdicts) {
    report.errors++;
    report.problems.push(`${items.length} 条这一批没判（${items.map((b) => b.prop.id.slice(0, 8)).join("、")}）: ${failureDetail(failure)}`);
    return null;
  }
  return { verdicts, model };
}

/**
 * 一条主语的结论落库：member 事件全部带运行 id，事务里验租；判的时候本条被归档了就留到下次。
 * 同一批里更早的提交改了这条主语看得到的主题或归属：旧答案作废，返回 "deferred"，下一批用最新候选重判。
 */
function commitThemeSubject(deps: WorkDeps, holder: string, item: ThemeItem, verdict: BatchVerdicts[number], model: string, run: string, report: ThemeBackfillReport, created: Set<string>, judged: Set<string>): "done" | "deferred" {
  const { store } = deps;
  if (!verdict) {
    report.errors++;
    report.problems.push(`[${item.prop.id.slice(0, 8)}] 模型的回复里没有这一条的合格结论`);
    return "done";
  }
  const proj = store.project();
  if (themeViewChanged(store, proj, item)) return "deferred";
  const plan = planThemeAppends(proj, item, verdict, model, run);
  if (!plan) return "done";
  store.commit(plan.appends, (tx) => holdsLease(tx, holder, deps.now()));
  report.judged++;
  report.joined += plan.joined;
  report.left += plan.left;
  plan.created.forEach((id) => created.add(id));
  judged.add(item.prop.id);
  const after = store.project();
  report.verdicts.push({
    subject: item.prop.id,
    themes: after.props.get(item.prop.id)!.themes,
    created: plan.created.map((id) => ({ id, title: after.themes.get(id)!.title })),
  });
  return "done";
}

/** 新建主题的成员数统计，每批写完刷新，中途停下的报告也是对的。 */
function summarize(store: WorkDeps["store"], report: ThemeBackfillReport, created: ReadonlySet<string>, judged: ReadonlySet<string>): void {
  const proj = store.project();
  const sizes = [...created].map((id) => proj.themes.get(id)?.members.length ?? 0);
  report.themesCreated = sizes.length;
  report.avgMembers = sizes.length ? Math.round((sizes.reduce((a, b) => a + b, 0) / sizes.length) * 10) / 10 : 0;
  report.singleMemberThemes = sizes.filter((n) => n === 1).length;
  report.multiThemeEntries = [...judged].filter((id) => (proj.props.get(id)?.themes.length ?? 0) > 1).length;
}

/** 算待判和这次要处理的主语数；不调模型、不写库。 */
function planThemes(store: WorkDeps["store"], opts: ThemeBackfillOptions, projectId: string | undefined): ThemeBackfillReport {
  const memo = new Map<string, boolean>();
  const proj = store.project();
  const todo = themeTodo(proj, projectId, (p) => relateWontCome(store, proj, p, memo));
  const report = emptyThemeBackfillReport();
  report.pending = todo.length;
  report.selected = opts.limit === undefined ? todo.length : Math.min(todo.length, opts.limit);
  report.batches = Math.ceil(report.selected / THEME_BATCH);
  return report;
}

/** 报告落盘（原子替换）；成功后才给出文件路径，没写过事件的运行没有报告也没有路径。 */
function persistReport(home: string, run: string, report: ThemeBackfillReport): void {
  saveRunReport(home, run, report);
  report.file = runFile(home, run);
}

/**
 * 同时发多批、按批次顺序提交。每批在发出时现读待判和上下文（已发出的主语不再选）；
 * 提交时若本条看得到的主题被更早的批改了，旧答案作废，条目回到待判，由后面发出的批用最新候选重判。
 * 某批模型出错只记 errors，别的批照常。失租（LeaseLostError）在这里收口：记进报告后照样汇总、落盘，
 * 已提交的批不能因为后面失租就没有报告、统计也对不上库；一条都没写就不留空报告。
 */
async function judgeAllThemeBatches(deps: WorkDeps, chat: BackfillChat, holder: string, opts: ThemeBackfillOptions, projectId: string | undefined, report: ThemeBackfillReport, startedAt: number): Promise<void> {
  const { store } = deps;
  const run = report.run!;
  const created = new Set<string>();
  const judged = new Set<string>();
  const attempted = new Set<string>();
  const gate = new FailureGate(report.concurrency);
  // 关系判定不会来的条目（孤立，或近邻都是后来者且已判过）也在这里判，含关系判定上线前的存量；一次回填共用一份判定缓存
  const memo = new Map<string, boolean>();
  const isolated = (p: Proposition) => relateWontCome(store, store.project(), p, memo);
  const next = () => {
    if (gate.stopped) return null; // 整体故障：不再发新批，没发的留在待判
    const proj = store.project();
    const room = Math.min(THEME_BATCH, report.selected - attempted.size);
    const batch = takeThemeBatch(themeTodo(proj, projectId, isolated).filter((p) => !attempted.has(p.id)), room);
    if (!batch.length) return null;
    batch.forEach((p) => attempted.add(p.id));
    const tv = themeVectors(store, proj);
    const built = batch.map((p) => buildThemeItem(store, proj, p, tv));
    // 明显孤立的单独成一批、不问模型（不计调用）；其余的放回待判，下一批再取
    const lone = built.filter(obviouslyIsolated);
    if (lone.length && lone.length < built.length) built.filter((item) => !obviouslyIsolated(item)).forEach((item) => attempted.delete(item.prop.id));
    if (lone.length) return async () => ({ items: lone, answered: { verdicts: lone.map(() => ISOLATED_VERDICT), model: ISOLATED_MODEL } });
    const items = built;
    return async () => ({ items, answered: await judgeThemeBackfillBatch(deps, chat, holder, items, report, gate) });
  };
  try {
    await runOrdered(report.concurrency, next, ({ items, answered }) => {
      if (!answered) return;
      items.forEach((item, k) => {
        if (answered.verdicts[k]) report.answered++; // 分母只算有合格结论的题，漏答不压低作废比例
        if (commitThemeSubject(deps, holder, item, answered.verdicts[k], answered.model, run, report, created, judged) === "deferred") {
          report.invalidated++;
          attempted.delete(item.prop.id);
        }
      });
      summarize(store, report, created, judged);
      report.wallMs = deps.now().getTime() - startedAt;
      if (report.judged) persistReport(opts.home, run, report);
    });
  } catch (e) {
    noteLeaseLost(report, e);
  } finally {
    if (gate.stopped) {
      report.errors++;
      report.problems.push(`${gate.stopped}，停发新批，没判的条目留在待判`);
    }
    summarize(store, report, created, judged);
    report.wallMs = deps.now().getTime() - startedAt;
    if (report.judged) persistReport(opts.home, run, report);
  }
}

/** 预演：算待判和这次要处理的主语数、预计调用次数；只读 store，不调模型、不写库。 */
export function planThemeBackfill(store: WorkDeps["store"], opts: ThemeBackfillOptions): ThemeBackfillReport {
  const report = planThemes(store, opts, resolveProjectId(store, opts.project));
  report.calls = report.batches;
  return report;
}

/** 失租记进报告、让调用方照常汇总落盘；别的错误原样抛出。 */
function noteLeaseLost(report: ThemeBackfillReport, e: unknown): void {
  if (!(e instanceof LeaseLostError)) throw e;
  report.errors++;
  report.problems.push(e.message);
}

/** 持租约期间做的事：向量排空到没有积压，算待判，逐批判。失租都收进报告，不往外抛。 */
async function backfillUnderLease(deps: WorkDeps, holder: string, opts: ThemeBackfillOptions, projectId: string | undefined, concurrency: number, report: ThemeBackfillReport, startedAt: number): Promise<void> {
  const chat = deps.chat;
  if ("error" in chat) throw new Error(`模型不可用：${chat.message}`);
  if (!deps.embedder) throw new Error("向量服务不可用，没法找近邻");
  // 向量没排空就判，缺向量的条目会被记成"没有近邻"的孤立，之后补齐了也不再待判：排到没有积压再开始
  try {
    const vectors = await syncVectorsToEnd(deps, deps.embedder, holder, (text) => {
      report.errors++;
      report.problems.push(text);
    });
    if (vectors !== "ready") return;
  } catch (e) {
    noteLeaseLost(report, e);
    return;
  }

  const plan = planThemes(deps.store, opts, projectId);
  Object.assign(report, { pending: plan.pending, selected: plan.selected, batches: plan.batches });
  if (!report.selected) return;

  report.run = newRunId("themes", deps.now());
  report.concurrency = concurrency;
  await judgeAllThemeBatches(deps, chat, holder, opts, projectId, report, startedAt);
}

export async function runThemeBackfill(deps: WorkDeps, opts: ThemeBackfillOptions): Promise<ThemeBackfillReport> {
  const startedAt = deps.now().getTime(); // 耗时从入口算起，含取租约、向量同步和规划
  const { store } = deps;
  const concurrency = resolveConcurrency(opts.concurrency, THEME_DEFAULT_CONCURRENCY);
  if (opts.dryRun) return planThemeBackfill(store, opts);
  const projectId = resolveProjectId(store, opts.project);

  // 先拿租约再算待判：和后台 ab work 互斥，避免同时判同一批
  const holder = intake.acquireLease(store.workDb, deps.now());
  if (!holder) return { ...emptyThemeBackfillReport(), busy: true };
  const report = emptyThemeBackfillReport();
  try {
    await backfillUnderLease(deps, holder, opts, projectId, concurrency, report, startedAt);
    report.wallMs = deps.now().getTime() - startedAt;
    return report;
  } finally {
    intake.releaseLease(store.workDb, holder);
    deps.afterRelease?.();
  }
}

export function formatThemeBackfill(r: ThemeBackfillReport, dryRun: boolean): string {
  if (r.busy) return "后台 ab work 正在跑，等它跑完再回填（ab status 看进度）。";
  if (dryRun) return `待判 ${r.pending} 条，这次处理 ${r.selected} 条，分 ${r.batches} 批，预计模型调用 ${r.calls} 次（dry-run，没调模型、没写库）。`;
  if (!r.run && r.errors) return [`没判：出错 ${r.errors}，没写任何事件，没有可撤销的运行。`, ...r.problems.map((p) => `问题：${p}`)].join("\n");
  if (!r.run) return "没有待判的条目（待判要求条目已判过关系：先 ab relate --backfill）。";
  return [
    `运行 ${r.run}：待判 ${r.pending} 条，这次处理 ${r.selected} 条，写下 ${r.judged} 条的归属（新建主题 ${r.themesCreated} 个，平均成员 ${r.avgMembers}，单成员主题 ${r.singleMemberThemes}，进多个主题的 ${r.multiThemeEntries} 条，join ${r.joined}、leave ${r.left}），模型调用 ${r.calls} 次，${r.tokens} token，出错 ${r.errors}，并发 ${r.concurrency}，耗时 ${Math.round(r.wallMs / 1000)} 秒，答案因视图变化作废 ${r.invalidated}/${r.answered}`,
    ...(r.judged ? [...(r.file ? [`逐条结论：${r.file}`] : []), `整次撤销：ab revert ${r.run}`] : ["本次没写任何事件，没有可撤销的运行。"]),
    ...r.problems.map((p) => `问题：${p}`),
  ].join("\n");
}
