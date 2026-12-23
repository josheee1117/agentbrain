/**
 * 关系回填（`ab relate --backfill`，知识层 A3，设计 §5.7"批量运行与撤销"、§9.4.5 2026-12-01 修订）：
 * 数据线 M2 用它把存量条目的关系判一遍。和 ab work 的第 2 层判定共用近邻规则、提示词、批大小和 applyVerdicts，
 * 区别有三：不看覆盖水位；只记关系、不改状态（duplicate 也只写 relate，不并入、不归档、不转正），所以撤销是精确的；
 * 每条 relate 事件带运行 id，`ab revert <run>` 整次撤销。
 */
import type { DatabaseSync } from "node:sqlite";

import * as intake from "./intake.ts";
import { failureDetail, parseJsonLoose } from "./llm.ts";
import type { RelateBody } from "./l2.ts";
import { applyVerdicts, buildRelateMessages, modelRelatedAmong, parseRelate, shownIds, type RelateItem, type RelateOutcome } from "./relate.ts";
import { FailureGate } from "./backfill-guard.ts";
import { resolveConcurrency, runOrdered } from "./ordered-pool.ts";
import { newRunId, runFile, saveRunReport } from "./runs.ts";
import { LEASE_LOST_TEXT, LeaseLostError, RELATE_BATCH, emptyRecheckStats, formatRecheck, holdsLease, recheckCostly, relateTodo, type RecheckStats, type WorkDeps } from "./work.ts";

/** 默认并发 2：真实模型对照（pm 单 39）并发 1/2/4/4 漏答（"回复里没有这一条的结论"）1/0/7/12 条，并发 4 漏答太多，默认降到 2。 */
export const RELATE_DEFAULT_CONCURRENCY = 2;

export interface BackfillOptions {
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

export interface BackfillVerdictLog {
  subject: string;
  target: string | null;
  outcome: RelateOutcome;
  reason: string;
}

export interface BackfillReport {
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
  outcomes: Record<RelateOutcome, number>;
  /** duplicate / supersedes 的单对复核；复核的调用和 token 已计入上面的 calls、tokens。 */
  recheck: RecheckStats;
  errors: number;
  problems: string[];
  busy?: boolean;
  file: string | null;
  verdicts: BackfillVerdictLog[];
  /** 本次的并发数和墙钟耗时（毫秒，按 deps.now 算）；迁移前后对比耗时用。 */
  concurrency: number;
  wallMs: number;
}

const emptyOutcomes = (): Record<RelateOutcome, number> => ({ duplicate: 0, refines: 0, supersedes: 0, conflicts: 0, unrelated: 0, unsure: 0 });

type BackfillChat = Extract<WorkDeps["chat"], { chat: unknown }>;
type BatchVerdicts = ReturnType<typeof parseRelate>;

/** 问模型并校验一批；模型出错记进报告并返回 null，别的批照常。回来后验租：被接管抛 LeaseLostError，旧进程什么都不再写。 */
async function judgeBackfillBatch(deps: WorkDeps, chat: BackfillChat, holder: string, batch: RelateItem[], report: BackfillReport, gate: FailureGate): Promise<{ verdicts: BatchVerdicts; model: string } | null> {
  const db = deps.store.workDb;
  let model = chat.model;
  let verdicts: BatchVerdicts | null = null;
  let failure: unknown = null;
  // 调用数和 token 一个口径：发出一次记一次调用，收到用量后累计 token，再验租；只有模型请求和解析在 try 里，本地写库错误直接抛出
  report.calls++;
  intake.spend(db, deps.now(), 1, 0);
  let reply: Awaited<ReturnType<BackfillChat["chat"]>> | null = null;
  try {
    reply = await chat.chat(buildRelateMessages(batch), { json: true });
  } catch (e) {
    failure = e;
  }
  if (reply) {
    report.tokens += reply.tokens;
    if (reply.model) model = reply.model;
    intake.spend(db, deps.now(), 0, reply.tokens);
    try {
      verdicts = parseRelate(parseJsonLoose(reply.message.content), batch);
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
    report.problems.push(`${batch.length} 条这一批没判（${batch.map((b) => b.prop.id.slice(0, 8)).join("、")}）: ${failureDetail(failure)}`);
    return null;
  }
  return { verdicts, model };
}

/**
 * 一批的"问"：批量判定加 duplicate / supersedes 的单对复核，都在发出时刻起一路问完。
 * 复核的计数先记在本批自己的 stats 里再并入报告：并发时共用一份会让"前后差值"混进别的批。
 * 复核期间被接管抛 LeaseLostError，这一批一条都不写。
 */
type RelateAnswer = { status: "ok"; verdicts: BatchVerdicts; model: string } | { status: "skip" };
const SKIP: RelateAnswer = { status: "skip" };

async function askRelateBatch(deps: WorkDeps, chat: BackfillChat, holder: string, batch: RelateItem[], report: BackfillReport, gate: FailureGate): Promise<RelateAnswer> {
  const judged = await judgeBackfillBatch(deps, chat, holder, batch, report, gate);
  if (!judged) return SKIP;

  const mine = emptyRecheckStats();
  try {
    const outcome = await recheckCostly(deps, chat, holder, batch, judged.verdicts, mine, (text) => report.problems.push(text), gate);
    if (outcome.decision === "continue") return { status: "ok", verdicts: outcome.verdicts, model: judged.model };
    // 放弃本批：问题已记，计一次本批错误，后批照常；停止后批：错误由批池收尾时按停发原因记，这里不重复计
    if (outcome.decision === "abandon-batch") report.errors++;
    return SKIP;
  } finally {
    report.calls += mine.asked;
    report.tokens += mine.tokens;
    for (const k of Object.keys(mine) as (keyof RecheckStats)[]) report.recheck[k] += mine[k];
  }
}

/** 一条主语的结论落库：只留 relate 追加并带运行 id，改状态的一律丢掉；判的时候主语或目标被归档了就留到下次。 */
function commitBackfillSubject(store: WorkDeps["store"], fence: (tx: DatabaseSync) => void, item: RelateItem, vs: BatchVerdicts[number], model: string, run: string, report: BackfillReport): void {
  if (!vs) {
    report.errors++;
    report.problems.push(`[${item.prop.id.slice(0, 8)}] 模型的回复里没有这一条的结论`);
    return;
  }
  const props = store.project().props;
  const p = props.get(item.prop.id);
  if (!p || p.state !== "active") return;
  const live = vs.filter((v) => !v.target || props.get(v.target.id)?.state === "active");
  if (!live.length) return;
  const { appends } = applyVerdicts(p, live.map((v) => ({ ...v, target: v.target ? props.get(v.target.id)! : null })), model, {
    mode: "absorb-new",
    corroborate: () => null,
  }, modelRelatedAmong(p, item.neighbors, store.project().relations), shownIds(item), store.project().relations);
  // 只记关系：并入、证据、转正、归档这些改状态的追加一律丢掉
  const relates = appends.filter((a) => a.kind === "relate").map((a) => ({ ...a, body: { ...(a.body as RelateBody), run } }));
  store.commit(relates, fence);
  report.judged++;
  for (const a of relates) {
    const b = a.body as RelateBody;
    report.outcomes[b.outcome]++;
    report.verdicts.push({ subject: a.target_id!, target: b.target, outcome: b.outcome, reason: b.reason });
  }
}

export function emptyBackfillReport(): BackfillReport {
  return { run: null, pending: 0, selected: 0, batches: 0, calls: 0, tokens: 0, judged: 0, outcomes: emptyOutcomes(), recheck: emptyRecheckStats(), errors: 0, problems: [], file: null, verdicts: [], concurrency: 0, wallMs: 0 };
}

/** 项目名换项目 id；不给就是全库，库里没有这个名字就报错。 */
export function resolveProjectId(store: WorkDeps["store"], name: string | undefined): string | undefined {
  if (name === undefined) return undefined;
  const found = store.listProjects().find((p) => p.name === name);
  if (!found) throw new Error(`库里没有项目 ${name}`);
  return found.id;
}

/** 算待判和这次要处理的主语；不调模型、不写库。 */
function planRelate(store: WorkDeps["store"], opts: BackfillOptions, projectId: string | undefined): { report: BackfillReport; items: RelateItem[] } {
  const todo = relateTodo(store, { projectId });
  const items = opts.limit === undefined ? todo : todo.slice(0, opts.limit);
  const report = emptyBackfillReport();
  report.pending = todo.length;
  report.selected = items.length;
  report.batches = Math.ceil(items.length / RELATE_BATCH);
  return { report, items };
}

/** 同时发多批、按批次顺序提交；每批写完存一次报告。某批模型出错只记 errors，别的批照常，出错的留到下次；失租抛 LeaseLostError。 */
async function judgeAllBatches(deps: WorkDeps, chat: BackfillChat, holder: string, items: RelateItem[], opts: BackfillOptions, report: BackfillReport, startedAt: number): Promise<void> {
  const run = report.run!;
  const batches: RelateItem[][] = [];
  for (let i = 0; i < items.length; i += RELATE_BATCH) batches.push(items.slice(i, i + RELATE_BATCH));
  const fence = (tx: DatabaseSync) => holdsLease(tx, holder, deps.now());
  const gate = new FailureGate(report.concurrency);
  let sent = 0;
  const next = () => {
    if (gate.stopped) return null; // 整体故障：不再发新批，没发的留在待判
    const batch = batches[sent];
    if (!batch) return null;
    sent++;
    return async () => ({ batch, answer: await askRelateBatch(deps, chat, holder, batch, report, gate) });
  };
  await runOrdered(report.concurrency, next, ({ batch, answer }) => {
    if (answer.status === "skip") return;
    batch.forEach((item, k) => commitBackfillSubject(deps.store, fence, item, answer.verdicts[k], answer.model, run, report));
    report.wallMs = deps.now().getTime() - startedAt;
    saveRunReport(opts.home, run, report);
  });
  if (gate.stopped) {
    report.errors++;
    report.problems.push(`${gate.stopped}，停发新批，没发的 ${batches.length - sent} 批留在待判`);
  }
}

export async function runRelateBackfill(deps: WorkDeps, opts: BackfillOptions): Promise<BackfillReport> {
  const startedAt = deps.now().getTime(); // 耗时从入口算起，含取租约、向量同步和规划
  const { store } = deps;
  const concurrency = resolveConcurrency(opts.concurrency, RELATE_DEFAULT_CONCURRENCY);
  const projectId = resolveProjectId(store, opts.project);
  if (opts.dryRun) {
    const { report } = planRelate(store, opts, projectId);
    report.calls = report.batches;
    return report;
  }

  // 先拿租约再算待判：和后台 ab work 互斥，避免同时判同一批
  const holder = intake.acquireLease(store.workDb, deps.now());
  if (!holder) return { ...emptyBackfillReport(), busy: true };
  try {
    const chat = deps.chat;
    if ("error" in chat) throw new Error(`模型不可用：${chat.message}`);
    if (!deps.embedder) throw new Error("向量服务不可用，没法找近邻");
    await store.syncVectors(deps.embedder, deps.embedder.model!);

    const { report, items } = planRelate(store, opts, projectId);
    if (!items.length) {
      report.wallMs = deps.now().getTime() - startedAt;
      return report;
    }

    report.run = newRunId("relate", deps.now());
    report.file = runFile(opts.home, report.run);
    report.concurrency = concurrency;
    try {
      await judgeAllBatches(deps, chat, holder, items, opts, report, startedAt);
    } catch (e) {
      if (!(e instanceof LeaseLostError)) throw e;
      report.errors++;
      report.problems.push(e.message);
    }
    report.wallMs = deps.now().getTime() - startedAt;
    if (report.judged) saveRunReport(opts.home, report.run, report); // 出错或失租停下的也把已写的批和问题记进报告；一条都没写就不留空报告
    return report;
  } finally {
    intake.releaseLease(store.workDb, holder);
    deps.afterRelease?.();
  }
}

export function formatBackfill(r: BackfillReport, dryRun: boolean): string {
  if (r.busy) return "后台 ab work 正在跑，等它跑完再回填（ab status 看进度）。";
  if (dryRun) return `待判 ${r.pending} 条主语，这次处理 ${r.selected} 条，分 ${r.batches} 批，预计模型调用 ${r.calls} 次，不含 duplicate / supersedes 的单对复核（dry-run，没调模型、没写库）。`;
  if (!r.run) return "没有待判的条目。";
  const dist = Object.entries(r.outcomes).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`).join("，");
  return [
    `运行 ${r.run}：待判 ${r.pending} 条，这次处理 ${r.selected} 条，写下 ${r.judged} 条主语的结论（${dist || "无"}），模型调用 ${r.calls} 次，${r.tokens} token，出错 ${r.errors}，并发 ${r.concurrency}，耗时 ${Math.round(r.wallMs / 1000)} 秒`,
    ...(r.recheck.asked ? [`关系复核（duplicate / supersedes 写前单对再问）: ${formatRecheck(r.recheck)}，其中复核调用失败 ${r.recheck.failed} 次，复核花 ${r.recheck.tokens} token（占总数 ${r.tokens > 0 ? Math.round((r.recheck.tokens / r.tokens) * 100) : 0}%）`] : []),
    ...(r.judged ? [`逐条结论：${r.file}`, `整次撤销：ab revert ${r.run}`] : ["本次没写任何事件，没有可撤销的运行。"]),
    ...r.problems.map((p) => `问题：${p}`),
  ].join("\n");
}
