/**
 * 关系回填（`ab relate --backfill`，知识层 A3，设计 §5.7"批量运行与撤销"、§9.4.5 2026-12-01 修订）：
 * 数据线 M2 用它把存量条目的关系判一遍。和 ab work 的第 2 层判定共用近邻规则、提示词、批大小和 applyVerdicts，
 * 区别有三：不看覆盖水位；只记关系、不改状态（duplicate 也只写 relate，不并入、不归档、不转正），所以撤销是精确的；
 * 每条 relate 事件带运行 id，`ab revert <run>` 整次撤销。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import * as intake from "./intake.ts";
import { failureDetail, parseJsonLoose } from "./llm.ts";
import type { RelateBody } from "./l2.ts";
import { applyVerdicts, buildRelateMessages, modelRelatedAmong, parseRelate, type RelateItem, type RelateOutcome } from "./relate.ts";
import { newRunId } from "./runs.ts";
import { RELATE_BATCH, relateTodo, type WorkDeps } from "./work.ts";

export interface BackfillOptions {
  /** 项目名；不给就是全库。 */
  project?: string;
  /** 一次最多处理多少条主语；不给就处理完。 */
  limit?: number;
  dryRun: boolean;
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
  errors: number;
  problems: string[];
  busy?: boolean;
  file: string | null;
  verdicts: BackfillVerdictLog[];
}

const emptyOutcomes = (): Record<RelateOutcome, number> => ({ duplicate: 0, refines: 0, supersedes: 0, conflicts: 0, unrelated: 0, unsure: 0 });

export function runFile(home: string, run: string): string {
  return join(home, "runs", `${run}.json`);
}

function saveRun(home: string, report: BackfillReport): void {
  mkdirSync(join(home, "runs"), { recursive: true });
  writeFileSync(runFile(home, report.run!), JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
}

type BackfillChat = Extract<WorkDeps["chat"], { chat: unknown }>;
type BatchVerdicts = ReturnType<typeof parseRelate>;

/** 问模型并校验一批；失败记进报告并返回 null，调用方停下（已写的批保留，下次接着判）。续租放这里，一批一续。 */
async function judgeBackfillBatch(deps: WorkDeps, chat: BackfillChat, holder: string, batch: RelateItem[], report: BackfillReport): Promise<{ verdicts: BatchVerdicts; model: string } | null> {
  let model = chat.model;
  try {
    const r = await chat.chat(buildRelateMessages(batch), { json: true });
    report.calls++;
    report.tokens += r.tokens;
    if (r.model) model = r.model;
    intake.spend(deps.store.workDb, deps.now(), 1, r.tokens);
    return { verdicts: parseRelate(parseJsonLoose(r.message.content), batch), model };
  } catch (e) {
    report.errors++;
    report.problems.push(`${batch.length} 条这一批没判（${batch.map((b) => b.prop.id.slice(0, 8)).join("、")}）: ${failureDetail(e)}`);
    return null;
  } finally {
    intake.renewLease(deps.store.workDb, holder, deps.now());
  }
}

/** 一条主语的结论落库：只留 relate 追加并带运行 id，改状态的一律丢掉；判的时候主语或目标被归档了就留到下次。 */
function commitBackfillSubject(store: WorkDeps["store"], item: RelateItem, vs: BatchVerdicts[number], model: string, run: string, report: BackfillReport): void {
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
  }, modelRelatedAmong(p, item.neighbors, store.project().relations));
  // 只记关系：并入、证据、转正、归档这些改状态的追加一律丢掉
  const relates = appends.filter((a) => a.kind === "relate").map((a) => ({ ...a, body: { ...(a.body as RelateBody), run } }));
  store.commit(relates, () => {});
  report.judged++;
  for (const a of relates) {
    const b = a.body as RelateBody;
    report.outcomes[b.outcome]++;
    report.verdicts.push({ subject: a.target_id!, target: b.target, outcome: b.outcome, reason: b.reason });
  }
}

export async function runRelateBackfill(deps: WorkDeps, opts: BackfillOptions): Promise<BackfillReport> {
  const { store } = deps;
  const report: BackfillReport = { run: null, pending: 0, selected: 0, batches: 0, calls: 0, tokens: 0, judged: 0, outcomes: emptyOutcomes(), errors: 0, problems: [], file: null, verdicts: [] };
  const projectId = opts.project === undefined ? undefined : store.listProjects().find((p) => p.name === opts.project)?.id;
  if (opts.project !== undefined && projectId === undefined) throw new Error(`库里没有项目 ${opts.project}`);

  // 先拿租约再算待判：和后台 ab work 互斥，避免同时判同一批
  const holder = opts.dryRun ? "dry-run" : intake.acquireLease(store.workDb, deps.now());
  if (!holder) return { ...report, busy: true };
  try {
    const chat = deps.chat;
    if (!opts.dryRun) {
      if ("error" in chat) throw new Error(`模型不可用：${chat.message}`);
      if (!deps.embedder) throw new Error("向量服务不可用，没法找近邻");
      await store.syncVectors(deps.embedder, deps.embedder.model!);
    }
    const todo = relateTodo(store, { projectId });
    const items = opts.limit === undefined ? todo : todo.slice(0, opts.limit);
    report.pending = todo.length;
    report.selected = items.length;
    report.batches = Math.ceil(items.length / RELATE_BATCH);
    if (opts.dryRun) {
      report.calls = report.batches;
      return report;
    }
    if (!items.length || "error" in chat) return report;

    const run = newRunId("relate", deps.now());
    report.run = run;
    report.file = runFile(opts.home, run);
    for (let i = 0; i < items.length; i += RELATE_BATCH) {
      const batch = items.slice(i, i + RELATE_BATCH);
      const judged = await judgeBackfillBatch(deps, chat, holder, batch, report);
      if (!judged) break;

      batch.forEach((item, k) => commitBackfillSubject(store, item, judged.verdicts[k], judged.model, run, report));
      saveRun(opts.home, report);
    }
    saveRun(opts.home, report);
    return report;
  } finally {
    if (!opts.dryRun) intake.releaseLease(store.workDb, holder);
  }
}

export function formatBackfill(r: BackfillReport, dryRun: boolean): string {
  if (r.busy) return "后台 ab work 正在跑，等它跑完再回填（ab status 看进度）。";
  if (dryRun) return `待判 ${r.pending} 条主语，这次处理 ${r.selected} 条，分 ${r.batches} 批，预计模型调用 ${r.calls} 次（dry-run，没调模型、没写库）。`;
  if (!r.run) return r.errors ? `没写入。问题：${r.problems.join("；")}` : "没有待判的条目。";
  const dist = Object.entries(r.outcomes).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`).join("，");
  return [
    `运行 ${r.run}：待判 ${r.pending} 条，这次处理 ${r.selected} 条，写下 ${r.judged} 条主语的结论（${dist || "无"}），模型调用 ${r.calls} 次，${r.tokens} token，出错 ${r.errors}`,
    `逐条结论：${r.file}`,
    `整次撤销：ab revert ${r.run}`,
    ...r.problems.map((p) => `问题：${p}`),
  ].join("\n");
}
