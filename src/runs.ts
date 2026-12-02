/**
 * 批量运行与撤销（设计 §5.7"批量运行与撤销"）：批量命令写的事件 body 带运行 id，
 * `ab revert <run>` 追加一条 revert 事件，fold 之后整批跳过那次运行写的事件。
 * 这里管运行 id 的生成、按运行统计库里的事件、以及追加 revert。
 */
import { createHash } from "node:crypto";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { isBatchRunId, type RevertBody } from "./l2.ts";
import type { Store } from "./store.ts";

export interface RunSummary {
  run: string;
  /** 这次运行写的事件按种类计数（不含 revert 事件自己）。 */
  kinds: Record<string, number>;
  events: number;
  /** 涉及多少条目：remember 算它自己，derive 算主题，其余种类算 target_id。 */
  entries: number;
  first: string;
  last: string;
  reverted: boolean;
}

/** `<步骤>-<yyyyMMddHHmmss>-<4 位随机>`，时间用本机时区。 */
export function newRunId(step: string, now: Date): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  const stamp = `${now.getFullYear()}${p(now.getMonth() + 1)}${p(now.getDate())}${p(now.getHours())}${p(now.getMinutes())}${p(now.getSeconds())}`;
  const rand = createHash("sha256").update(`${process.pid}|${Math.random()}`).digest("hex").slice(0, 4);
  return `${step}-${stamp}-${rand}`;
}

/** 回填运行的逐条结论文件，只是抽查用的报告；"判过"以库里的事件为准。 */
export function runFile(home: string, run: string): string {
  return join(home, "runs", `${run}.json`);
}

/** 先写同目录临时文件再 rename：中途崩溃不会留下截断的报告。 */
export function saveRunReport(home: string, run: string, report: object): void {
  mkdirSync(join(home, "runs"), { recursive: true });
  const file = runFile(home, run);
  const tmp = `${file}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, file);
}

interface RunRow {
  run: string;
  kind: string;
  entry: string | null;
  ts: string;
}

/** 库里出现过的运行，按首条事件时间排序；已清除（body 为 null）的事件不算。 */
export function listRuns(store: Store): RunSummary[] {
  // derive 事件不指向条目（target_id 为 null）：它改的是主题，所以按主题计"涉及多少"
  const rows = store.workDb
    .prepare(
      `SELECT json_extract(body,'$.run') AS run, kind, CASE WHEN kind='remember' THEN id WHEN kind='derive' THEN json_extract(body,'$.theme') ELSE target_id END AS entry, ts
       FROM events WHERE body IS NOT NULL AND kind!='revert' AND json_type(body,'$.run')='text' ORDER BY seq`,
    )
    .all() as unknown as RunRow[];
  const revertedRuns = new Set(
    (store.workDb.prepare("SELECT json_extract(body,'$.run') AS run FROM events WHERE kind='revert' AND body IS NOT NULL AND ephemeral=0").all() as { run: string }[]).map((r) => r.run),
  );
  const byRun = new Map<string, { kinds: Record<string, number>; entries: Set<string>; first: string; last: string; events: number }>();
  for (const r of rows) {
    if (!isBatchRunId(r.run)) continue; // curate 改写、话题撤销的顶层 run 不是批量运行
    const agg = byRun.get(r.run) ?? { kinds: {}, entries: new Set<string>(), first: r.ts, last: r.ts, events: 0 };
    agg.kinds[r.kind] = (agg.kinds[r.kind] ?? 0) + 1;
    if (r.entry) agg.entries.add(r.entry);
    agg.last = r.ts;
    agg.events++;
    byRun.set(r.run, agg);
  }
  return [...byRun.entries()]
    .map(([run, a]) => ({ run, kinds: a.kinds, events: a.events, entries: a.entries.size, first: a.first, last: a.last, reverted: revertedRuns.has(run) }))
    .sort((a, b) => (a.first < b.first ? -1 : a.first > b.first ? 1 : a.run < b.run ? -1 : 1));
}

/** 撤销前先看这次运行写了什么；运行不存在或已撤销时抛错（不支持撤销的撤销，想重来就重跑得到新运行 id）。 */
export function findRevertable(store: Store, run: string): RunSummary {
  if (!isBatchRunId(run)) {
    throw new Error(`${run} 不是批量运行 id（<步骤>-<14 位时间>-<4 位十六进制>）；curate 改写用 ab curate --undo <run>，话题沉淀用 ab work --undo <run>`);
  }
  const found = listRuns(store).find((r) => r.run === run);
  if (!found) throw new Error(`库里没有运行 ${run} 写下的事件（ab revert --list 看有哪些运行）`);
  if (found.reverted) throw new Error(`运行 ${run} 已经撤销过；不支持撤销的撤销，想重来请重跑得到新运行 id`);
  return found;
}

/** 追加一条 revert 事件，返回事件 id。 */
export function revertRun(store: Store, run: string, reason: string): string {
  findRevertable(store, run);
  const body: RevertBody = { run, reason };
  return store.commit([{ kind: "revert", project_id: null, session_id: null, target_id: null, body }], () => {})[0];
}

/** 一行文字：写了多少条、按种类计数、涉及多少条目。 */
export function describeRun(r: RunSummary): string {
  const kinds = Object.entries(r.kinds).map(([k, n]) => `${k} ${n}`).join("，");
  const unit = Object.keys(r.kinds).every((k) => k === "derive") ? "主题" : "条目"; // 知识版本改的是主题，不指向条目
  return `${r.run}：${r.events} 条事件（${kinds}），涉及 ${r.entries} ${unit}，${r.first} ~ ${r.last}${r.reverted ? "，已撤销" : ""}`;
}
