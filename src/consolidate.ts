/**
 * 改主题标题的提示词与解析（plan-c C1 评测过的整理 tidy 那一份，原样使用，不改提示词）。
 * 纯函数：不调模型、不读库；调用在 retitle.ts。提示词里仍有 split 一项，上线只取 title，split 忽略（拆分评测后不上线）。
 * 给模型看的成员一律用 M1..Mk 编号，不让模型抄长 id。
 */
import type { Proposition } from "./l2.ts";

/** 一个主题成员的快照。 */
export interface Member {
  id: string;
  text: string;
  trigger: string | null;
  kind: string;
  /** 项目 id；null = 全局。 */
  project: string | null;
  confirmed: boolean;
  /** 冲突对方的成员 id（只有同在本主题里的才会给模型看）。 */
  conflicts: string[];
  /** 详情前 300 字。 */
  body: string | null;
}

export type Result<T> = { ok: true; value: T } | { ok: false; reason: string };
const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

export const MAX_TITLE = 40;
type Msg = { role: "system" | "user"; content: string };

const charLen = (s: string): number => [...s].length;
const short = (id: string): string => id.slice(0, 8);

export function memberOf(p: Proposition): Member {
  return {
    id: p.id, text: p.text, trigger: p.trigger ?? null, kind: p.kind, project: p.project_id, confirmed: p.confirmed, conflicts: [...p.conflicts],
    body: p.body ? p.body.slice(0, 300) : null,
  };
}

/** 成员编号：按给定顺序 M1..Mk。 */
const labelsOf = (members: readonly Member[]): Map<string, string> => new Map(members.map((m, i) => [m.id, `M${i + 1}`]));

function memberView(m: Member, label: string, labels: Map<string, string>): string {
  const lines = [`[${label}] 种类：${m.kind}；范围：${m.project ? `项目 ${short(m.project)}` : "全局"}；${m.confirmed ? "已确认" : "未确认"}`];
  if (m.trigger?.trim()) lines.push(`  适用条件：${m.trigger}`);
  lines.push(`  原文：${m.text}`);
  if (m.body) lines.push(`  详情（前 300 字）：${m.body.slice(0, 300)}`);
  const conflicts = m.conflicts.map((c) => labels.get(c)).filter((l): l is string => l !== undefined);
  if (conflicts.length) lines.push(`  与之冲突的成员：${conflicts.join("、")}`);
  return lines.join("\n");
}

const membersBlock = (members: readonly Member[]): string => {
  const labels = labelsOf(members);
  return members.map((m) => memberView(m, labels.get(m.id)!, labels)).join("\n\n");
};

export const TIDY_SYSTEM = `你在整理一个记忆库里的"主题"。一个主题是若干条记忆（成员）放在一起，现在有一个标题。你要做两件事：
1. title：给整个主题写一个标题，不超过 ${MAX_TITLE} 个字（超了会被拒收）。标题要覆盖每一个成员的实质，不能只概括第一条或最显眼的一条；写出具体对象和结论，不要"若干问题""相关事项"这类空话。
2. split：判断成员是不是在处理同一个问题或同一项任务。
   - "同一件事" = 成员都在处理同一个问题或同一项任务。讲同一问题的不同方面（原因、排查、修法、验收、注意事项）、互相补充的，都算同一件事，split 填 null。
   - 只有至少一条成员讲的是另一个问题（只是系统、关键词或场景相同，处理的并不是同一个问题）时才拆：按问题分组，拆成至少 2 组，每组给一个不超过 ${MAX_TITLE} 字的标题，每个成员必须恰好属于一组，不能漏、不能重复。
   - 不要为了拆而拆。只有 1 个成员时 split 必须是 null。
   - 即使要拆，title 也要给：它是对整个主题（全部成员）的标题。
只输出 JSON：{"title":"...","split":null}，或 {"title":"...","split":[{"title":"...","members":["M1","M3"]},{"title":"...","members":["M2"]}]}`;

export function buildTidyMessages(title: string, members: readonly Member[]): Msg[] {
  return [
    { role: "system", content: TIDY_SYSTEM },
    { role: "user", content: `现标题：${title}\n\n成员（共 ${members.length} 个）：\n\n${membersBlock(members)}` },
  ];
}

/** 只取 title：非空、≤MAX_TITLE 字；split 不看（它不合法也不影响 title）。 */
export function readTitle(raw: unknown): Result<string> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return fail("不是 JSON 对象");
  const t = (raw as Record<string, unknown>).title;
  const title = typeof t === "string" ? t.trim() : "";
  if (!title) return fail("缺 title");
  if (charLen(title) > MAX_TITLE) return fail(`title 超过 ${MAX_TITLE} 字（${charLen(title)}）`);
  return { ok: true, value: title };
}
