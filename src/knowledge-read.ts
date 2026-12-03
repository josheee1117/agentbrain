/**
 * 知识层读路径（单 41，设计 §5.7"读路径"）：ab search 先列的主题、ab inbox 的"知识更新"。都是对投影的纯读，不写库。
 * brief 的逐要点资格在 brief.ts（要用同一份条目资格判断）。
 */
import type { KnowledgePoint, Projection, Scene, Theme } from "./l2.ts";

export const SEARCH_MAX_THEMES = 5;
export const KNOWLEDGE_UPDATE_DAYS = 7;
export const KNOWLEDGE_UPDATE_MAX_ITEMS = 10;

type InScope = (projectId: string | null) => boolean;

/** 主题是否还算数：成员都失效（归档、退出、被清除）的主题不出现。 */
const live = (t: Theme): boolean => t.members.length > 0;

/** 命中条目所在的主题：按命中成员数多的在前，同数按 id；范围外的、成员全失效的不列。 */
export function themesOfHits(proj: Projection, hitIds: readonly string[], inScope: InScope, max = SEARCH_MAX_THEMES): Theme[] {
  const count = new Map<string, number>();
  for (const id of hitIds) for (const themeId of proj.props.get(id)?.themes ?? []) count.set(themeId, (count.get(themeId) ?? 0) + 1);
  return [...count.entries()]
    .map(([id, n]) => ({ theme: proj.themes.get(id)!, n }))
    .filter(({ theme }) => theme && live(theme) && inScope(theme.project_id))
    .sort((a, b) => b.n - a.n || (a.theme.id < b.theme.id ? -1 : 1))
    .slice(0, max)
    .map((x) => x.theme);
}

/**
 * --scene：范围内有匹配要点的主题，带匹配的要点数。逐要点按读时的引用条目判：全部还是 active、全部在范围内（全局主题不能把别的项目的要点带进来）、
 * 引用条目的实时场景并集含所给场景；任一引用条目没有场景，整个要点就是全阶段（和 knowledge.ts 的 scenesOf 同一规则），不算进具体场景。
 */
export function themesOfScenes(proj: Projection, scenes: readonly Scene[], inScope: InScope): { theme: Theme; points: number }[] {
  const qualifies = (p: KnowledgePoint): boolean => {
    const cites = p.cites.map((id) => proj.props.get(id));
    return cites.length > 0 && cites.every((c) => c !== undefined && c.state === "active" && inScope(c.project_id)) && cites.every((c) => c!.scenes.length > 0) && cites.some((c) => c!.scenes.some((s) => scenes.includes(s)));
  };
  return [...proj.themes.values()]
    .filter((t) => live(t) && inScope(t.project_id) && t.knowledge)
    .map((theme) => ({ theme, points: theme.knowledge!.points.filter(qualifies).length }))
    .filter((x) => x.points > 0)
    .sort((a, b) => (a.theme.id < b.theme.id ? -1 : 1));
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
