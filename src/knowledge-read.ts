/**
 * 知识层读路径（单 41，设计 §5.7"读路径"）：ab search 先列的主题、ab inbox 的"知识更新"。都是对投影的纯读，不写库。
 * brief 的逐要点资格在 brief.ts（要用同一份条目资格判断）。
 */
import type { KnowledgePoint, Projection, Proposition, Theme } from "./l2.ts";
import { KIND_LABEL, short } from "./present.ts";
import { summaryView, THEME_OPEN_LINES, type SummaryViewItem } from "./summary.ts";
import { trustOf } from "./visibility.ts";

export const SEARCH_MAX_THEMES = 8;
export const SEARCH_THEME_LINES = 1;
export const SEARCH_THEME_CHARS = 100;
export const SEARCH_UNTHEMED_MAX = 4;
export const KNOWLEDGE_UPDATE_DAYS = 7;
export const KNOWLEDGE_UPDATE_MAX_ITEMS = 10;
/** 总结块开头的固定说明。 */
export const SUMMARY_DISCLAIMER = "总结是模型写的，方括号里是依据，拿不准就 ab get 打开";
export const SEARCH_THEME_HEADER = "主题和最贴的一条（总结是模型写的，方括号里是依据，拿不准就 ab get 打开；ab get <主题 id> 看更多）:";

type InScope = (projectId: string | null) => boolean;

/** 主题是否还算数：成员都失效（归档、退出、被清除）的主题不出现。 */
const live = (t: Theme): boolean => t.members.length > 0;

/** 命中条目所在的主题：按命中里排名最靠前的成员排序，同排名按 id；范围外的、成员全失效的不列。 */
export function themesOfHits(proj: Projection, hitIds: readonly string[], inScope: InScope, max = SEARCH_MAX_THEMES): Theme[] {
  const best = new Map<string, number>();
  hitIds.forEach((id, rank) => {
    for (const themeId of proj.props.get(id)?.themes ?? []) {
      const prev = best.get(themeId);
      if (prev === undefined || rank < prev) best.set(themeId, rank);
    }
  });
  return [...best.entries()]
    .map(([id, rank]) => ({ theme: proj.themes.get(id)!, rank }))
    .filter(({ theme }) => theme && live(theme) && inScope(theme.project_id))
    .sort((a, b) => a.rank - b.rank || (a.theme.id < b.theme.id ? -1 : 1))
    .slice(0, max)
    .map((x) => x.theme);
}

/** 总结行上的警示：依据条目里有冲突、待确认纠正、与代码不符或有更新时沿用现有标记。 */
function summaryItemMarks(cites: readonly string[], props: ReadonlyMap<string, Proposition>): string {
  const cited = cites.map((id) => props.get(id)).filter((p): p is Proposition => p !== undefined);
  const conflictIds = [...new Set(cited.flatMap((p) => p.conflicts))];
  const corrIds = [...new Set(cited.flatMap((p) => p.pending_corrections))];
  const updateIds = [...new Set(cited.flatMap((p) => p.superseded_draft && !cites.includes(p.superseded_draft) ? [p.superseded_draft] : []))];
  const stale = cited.some((p) => p.stale) ? "[与代码不符]" : "";
  const bits = [
    ...conflictIds.map((id) => `与 [${short(id)}] 冲突`),
    ...(corrIds.length ? [`有待确认的纠正 ${corrIds.map((id) => `[${short(id)}]`).join("")}`] : []),
    ...updateIds.map((id) => `有更新，以 [${short(id)}] 为准`),
  ];
  return `${stale}${bits.length ? `（${bits.join("；")}）` : ""}`;
}

/** 正文超过 max 字时截到 max 字并加省略号；只截正文。 */
function clipText(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? chars.slice(0, max).join("") + "…" : text;
}

/** 一句总结/提示/原句的单行显示：正文、警示、方括号依据编号；原句在句尾标「原句」。maxTextChars 只截正文，警示、依据编号和原句标照旧完整。 */
export function renderSummaryItem(item: SummaryViewItem, props: ReadonlyMap<string, Proposition>, prefix: string, maxTextChars?: number): string {
  const marks = summaryItemMarks(item.cites, props);
  const suffix = item.source === "原句" ? "（原句）" : "";
  const text = maxTextChars === undefined ? item.text : clipText(item.text, maxTextChars);
  return `${prefix}${text}${marks} [${item.cites.map(short).join(" ")}]${suffix}`;
}

export interface ThemeView {
  lines: string[];
  /** 打印了总结/提示句时要记 summary 的依据条目。 */
  summaryIds: string[];
  /** 打印了原句的条目 id（主题原句、失效句换回的原句、用户确认原句、--expand 成员原句）。 */
  originalIds: string[];
}

/** ab get <主题>：标题、句子和依据编号（默认最多 THEME_OPEN_LINES 句，用户确认过的原句不截），末尾写还差几句；--expand 给全部句子和成员原句；allSentences 给全部句子但不加成员原句。 */
export function renderThemeView(theme: Theme, proj: Projection, opts: { scope: string; wrongProps?: ReadonlySet<string>; expand?: boolean; allSentences?: boolean }): ThemeView {
  const all = summaryView(theme, proj, opts.wrongProps);
  const isUserOriginal = (item: SummaryViewItem): boolean => {
    if (item.source !== "原句" || item.cites.length !== 1) return false;
    const p = proj.props.get(item.cites[0]);
    return p !== undefined && trustOf(p) === "user";
  };
  const userCount = all.filter(isUserOriginal).length;
  const cap = Math.max(THEME_OPEN_LINES, userCount);
  let room = Math.max(0, cap - userCount);
  const unbounded = opts.expand === true || opts.allSentences === true;
  const items = unbounded || all.length <= cap ? all : all.filter((item) => {
    if (isUserOriginal(item)) return true;
    if (room <= 0) return false;
    room--;
    return true;
  });
  const hidden = unbounded ? 0 : all.length - items.length;
  const lines = [`[${theme.id}] 主题（${opts.scope}）: ${theme.title}`];
  if (items.some((item) => item.source !== "原句")) lines.push(SUMMARY_DISCLAIMER);
  const summaryIds: string[] = [];
  const originalIds = new Set<string>();
  for (const item of items) {
    lines.push(renderSummaryItem(item, proj.props, "- "));
    if (item.source === "原句") for (const id of item.cites) originalIds.add(id);
    else summaryIds.push(...item.cites);
  }
  if (hidden > 0) lines.push(`还有 ${hidden} 句：ab get ${theme.id} --expand`);
  if (opts.expand) {
    lines.push(`成员原句（${theme.members.length} 条）:`);
    for (const id of theme.members) {
      const m = proj.props.get(id)!;
      lines.push(`  [${short(id)}] ${KIND_LABEL[m.kind]}: ${m.text}`);
      originalIds.add(id);
    }
  }
  return { lines, summaryIds, originalIds: [...originalIds] };
}

/** 主题一行：id、标题、要点数；标脏时标"更新中"（读的是上一版）。points 不给就取当前版全部要点数。 */
export function themeLine(theme: Theme, points?: number): string {
  const n = points ?? theme.knowledge?.points.length ?? 0;
  return `[${theme.id}] ${theme.title}（${n} 个要点${theme.dirty ? "，更新中" : ""}）`;
}

export interface KnowledgeUpdate {
  theme: string;
  title: string;
  ts: string;
  points: number;
  added: number;
  removed: number;
  /** 第一版（没有上一版可比）。 */
  created: boolean;
  /** 这一版是 ab knowledge revert 钉回来的。 */
  pinned: boolean;
}

const pointKey = (p: KnowledgePoint): string => `${p.cites.join(",")}|${p.text}|${p.conditions.join(";")}`;

/** 最近 days 天出了新版的主题：和上一版比增删了几个要点。只通知，不审批。 */
export function knowledgeUpdates(proj: Projection, now: Date, inScope: InScope, days = KNOWLEDGE_UPDATE_DAYS, max = KNOWLEDGE_UPDATE_MAX_ITEMS): KnowledgeUpdate[] {
  const since = now.getTime() - days * 86_400_000;
  return [...proj.themes.values()]
    .filter((t) => live(t) && inScope(t.project_id) && t.knowledge && t.knowledge.points.length > 0 && Date.parse(t.knowledge.ts) >= since)
    .map((t): KnowledgeUpdate => {
      const k = t.knowledge!;
      const before = new Set((t.previous?.points ?? []).map(pointKey));
      const after = new Set(k.points.map(pointKey));
      return {
        theme: t.id, title: t.title, ts: k.ts, points: k.points.length, created: t.previous === null, pinned: k.pinned,
        added: [...after].filter((x) => !before.has(x)).length,
        removed: [...before].filter((x) => !after.has(x)).length,
      };
    })
    .sort((a, b) => (a.ts < b.ts ? 1 : a.ts > b.ts ? -1 : a.theme < b.theme ? -1 : 1))
    .slice(0, max);
}

export function formatKnowledgeUpdates(updates: readonly KnowledgeUpdate[], days = KNOWLEDGE_UPDATE_DAYS): string {
  if (!updates.length) return "";
  const rows = updates.map((u) => `  [${u.theme}] ${u.title}：${u.created ? `新建，${u.points} 个要点` : `新增 ${u.added} 个要点、去掉 ${u.removed} 个要点（共 ${u.points} 个）`}${u.pinned ? "，已钉回上一版" : ""}`);
  return [`知识更新（最近 ${days} 天出了新版的主题，只通知，不用确认；ab get <主题 id> 看要点，不对用 ab knowledge revert <主题 id> 回退）：`, ...rows].join("\n");
}
