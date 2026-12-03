/**
 * 知识层 B2（设计 §5.7"知识版本（原句）"）：每个主题一份 L3 知识，由当前成员的原句确定性生成（不调模型）。
 * 这里管生成（deriveVerbatim）、校验（checkCoverage）、早停与发布（publishKnowledge）、待重算的主题（knowledgeTodo）；
 * 排空循环里的 knowledgePass 在 work.ts，批量命令在 knowledge-build.ts。
 * 命名：代码里的"主题"一律叫 theme，和 topic.ts 的"话题"（会话切段）无关。
 */
import type { DatabaseSync } from "node:sqlite";

import { SCENES, duplicatePairs, type DeriveBody, type KnowledgePoint, type Projection, type Proposition, type Scene, type Theme } from "./l2.ts";
import type { PendingAppend, Store } from "./store.ts";

export interface VerbatimDraft {
  points: KnowledgePoint[];
  /** 全部有效成员的 { id → fp }，按 id 排序。 */
  basis: Record<string, string>;
  /** 去重分组用到的 duplicate 对，见 DeriveBody.groups。 */
  groups: string[];
  sessions: string[];
}

export interface CoverageCheck {
  ok: boolean;
  missing: string[];
}

const short = (id: string): string => id.slice(0, 8);

/** 一条条目的适用条件：trigger 原样（Proposition 里只有它是"什么时候适用"的字段）；空白不算条件。 */
export function conditionsOf(p: Pick<Proposition, "trigger">): string[] {
  return p.trigger !== undefined && p.trigger.trim() !== "" ? [p.trigger] : [];
}

// ---------- 生成（纯函数，零模型） ----------

/** 按 duplicate 对连通分组（并查集）；组内按 id 排序，组按最小 id 排序，结果不吃遍历顺序。 */
function duplicateGroups(members: Proposition[], pairs: readonly string[]): Proposition[][] {
  const parent = new Map(members.map((m) => [m.id, m.id]));
  const find = (id: string): string => {
    let root = id;
    while (parent.get(root) !== root) root = parent.get(root)!;
    return root;
  };
  for (const pair of pairs) {
    const [a, b] = pair.split("|");
    parent.set(find(a), find(b));
  }
  const groups = new Map<string, Proposition[]>();
  for (const m of members) groups.set(find(m.id), [...(groups.get(find(m.id)) ?? []), m]);
  return [...groups.values()].map((g) => g.sort((x, y) => (x.id < y.id ? -1 : 1))).sort((x, y) => (x[0].id < y[0].id ? -1 : 1));
}

/** 被引条目场景的并集，按 SCENES 的固定顺序；任一条目没有场景视为全阶段，整个要点就是 []。 */
function scenesOf(group: Proposition[]): Scene[] {
  if (group.some((p) => p.scenes.length === 0)) return [];
  const all = new Set(group.flatMap((p) => p.scenes));
  return SCENES.filter((s) => all.has(s));
}

/** 要点的范围：被引条目同属一个项目就是它；全局和项目混在一起取项目（更窄的那个，不把项目内的话说成全局通用）。 */
function scopeOf(group: Proposition[]): string | null {
  return group.map((p) => p.project_id).filter((id): id is string => id !== null).sort()[0] ?? null;
}

function pointOf(group: Proposition[], memberIds: ReadonlySet<string>): KnowledgePoint {
  const cites = group.map((p) => p.id);
  const representative = [...group].sort((a, b) => Number(b.confirmed) - Number(a.confirmed) || b.seq - a.seq)[0];
  const conflicts = [...new Set(group.flatMap((p) => p.conflicts))].filter((id) => memberIds.has(id) && !cites.includes(id)).sort();
  return {
    text: representative.text,
    cites,
    conditions: [...new Set(group.flatMap(conditionsOf))].sort(),
    scope: scopeOf(group),
    scenes: scenesOf(group),
    conflict: conflicts.length ? conflicts : null,
    confirmed: group.every((p) => p.confirmed),
  };
}

/**
 * 依赖的会话（B3 清除反查用）：成员的来源会话（记下它的会话、来源指针、追加证据、确认它的会话），
 * 加所有碰到成员的关系判定事件的会话，加本主题 member 事件的会话。
 */
function dependencySessions(theme: Theme, members: Proposition[], proj: Projection): string[] {
  const ids = new Set(theme.members);
  const sessions = new Set<string>(theme.member_sessions);
  for (const p of members) {
    for (const s of [p.session_id, p.source.session_id, p.confirmed_event?.session_id, ...p.extra_sources.map((x) => x.session_id)]) if (s) sessions.add(s);
  }
  for (const r of proj.relations) if (r.session_id && (ids.has(r.ids[0]) || ids.has(r.ids[1]))) sessions.add(r.session_id);
  return [...sessions].sort();
}

/** 原句知识：每个重复组一个要点（代表句取已确认优先、再取最新），其余成员各一个；要点按引用 id 排序，原句一个字不改。 */
export function deriveVerbatim(theme: Theme, proj: Projection): VerbatimDraft {
  const members = theme.members.map((id) => proj.props.get(id)!);
  const memberIds = new Set(theme.members);
  const groups = duplicatePairs(theme.members, proj.relations);
  return {
    points: duplicateGroups(members, groups).map((g) => pointOf(g, memberIds)),
    basis: Object.fromEntries(members.map((p) => [p.id, p.fp])),
    groups,
    sessions: dependencySessions(theme, members, proj),
  };
}

// ---------- 校验 ----------

/**
 * 机械校验：每个要点有引用、引用都是当前有效成员；每个有效成员至少被一个要点引用（条目不能整条丢掉，无条件的红线规则也一样）；
 * 每个成员的每条条件都出现在引用它的某个要点的 conditions 里（去重不能吞掉独有条件，条件挪到引用别的条目的要点上也不算）；
 * 成员之间的冲突要么同在一个要点的引用里，要么有引用该成员、conflict 里写着对方的要点（冲突双方都得留下）。
 * 原句方式下不会不过，C 单的归纳输出复用它拒收坏输出。
 */
export function checkCoverage(points: KnowledgePoint[], members: Proposition[]): CoverageCheck {
  const ids = new Set(members.map((m) => m.id));
  const missing: string[] = [];
  points.forEach((pt, i) => {
    if (!pt.cites.length) missing.push(`要点 ${i + 1} 没有引用`);
    for (const id of pt.cites) if (!ids.has(id)) missing.push(`要点 ${i + 1} 引用了不是当前成员的条目 ${short(id)}`);
  });
  for (const m of members) {
    if (!points.some((pt) => pt.cites.includes(m.id))) missing.push(`[${short(m.id)}] 没被任何要点引用`);
    for (const condition of conditionsOf(m)) {
      if (!points.some((pt) => pt.cites.includes(m.id) && pt.conditions.includes(condition))) missing.push(`[${short(m.id)}] 的条件没进引用它的要点: ${condition}`);
    }
    for (const other of m.conflicts.filter((id) => ids.has(id))) {
      if (!points.some((pt) => pt.cites.includes(m.id) && (pt.cites.includes(other) || pt.conflict?.includes(other)))) missing.push(`[${short(m.id)}] 和 [${short(other)}] 的冲突没留在引用它的要点里`);
    }
  }
  return { ok: missing.length === 0, missing };
}

// ---------- 早停与发布 ----------

const sameList = (a: readonly unknown[], b: readonly unknown[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** 要点全等才算内容没变：原句、逐点引用、条件、范围、场景、冲突、确认状态（场景变了要出新版，设计 §5.7）。 */
function samePoints(a: KnowledgePoint[], b: KnowledgePoint[]): boolean {
  return a.length === b.length && a.every((x, i) => {
    const y = b[i];
    return x.text === y.text && x.scope === y.scope && x.confirmed === y.confirmed && sameList(x.cites, y.cites) && sameList(x.conditions, y.conditions)
      && sameList(x.scenes, y.scenes) && (x.conflict === null ? y.conflict === null : y.conflict !== null && sameList(x.conflict, y.conflict));
  });
}

export type KnowledgeOutcome = "version" | "check" | "rejected" | "clean";

export interface KnowledgeResult {
  outcome: KnowledgeOutcome;
  /** 当前知识的要点数（clean 和 rejected 为 0）。 */
  points: number;
  /** rejected 时的校验缺项。 */
  missing: string[];
}

/** 一个主题现在该写什么：不脏不写；没过校验不写；内容和上一版相同只写 points 为 null 的核对事件；否则写新版。 */
function planOne(proj: Projection, themeId: string, run: string | undefined): { append: PendingAppend | null; result: KnowledgeResult } {
  const theme = proj.themes.get(themeId);
  if (!theme || !theme.dirty) return { append: null, result: { outcome: "clean", points: 0, missing: [] } };
  const draft = deriveVerbatim(theme, proj);
  const check = checkCoverage(draft.points, theme.members.map((id) => proj.props.get(id)!));
  if (!check.ok) return { append: null, result: { outcome: "rejected", points: 0, missing: check.missing } };
  const unchanged = theme.knowledge !== null && samePoints(theme.knowledge.points, draft.points);
  const body: DeriveBody = {
    theme: themeId, mode: "verbatim", points: unchanged ? null : draft.points, basis: draft.basis, groups: draft.groups, sessions: draft.sessions, check,
    // 核对事件记下它核对的是哪一版：那一版之后被 ab revert 撤销时，这条核对不能挂到更早的版本上
    ...(unchanged ? { of: theme.knowledge!.event_id } : {}),
    ...(run ? { run } : {}),
  };
  return {
    append: { kind: "derive", project_id: theme.project_id, session_id: null, target_id: null, body },
    result: { outcome: unchanged ? "check" : "version", points: draft.points.length, missing: [] },
  };
}

/**
 * 给一个主题发布知识：在一个写事务里读最新投影、生成、和上一版比较、写事件，`fence` 在同一事务里验租（被接管抛错，整笔回滚）。
 * 生成和比较都在事务内，没有"生成期间依据又变了"的窗口——所以这里不需要写前再核 fp。
 * C 单接模型归纳后，模型调用在事务之外，必须改成写前再核成员 fp、对不上就丢弃重排。
 */
export function publishKnowledge(store: Store, themeId: string, opts: { fence: (tx: DatabaseSync) => void; run?: string }): KnowledgeResult {
  let result: KnowledgeResult = { outcome: "clean", points: 0, missing: [] };
  store.commitFrom((proj) => {
    const planned = planOne(proj, themeId, opts.run);
    result = planned.result;
    return planned.append ? [planned.append] : [];
  }, (tx) => opts.fence(tx));
  return result;
}

// ---------- 回退（单 41） ----------

/** ab knowledge revert 的结果：钉回的是哪一版、几个要点、和现在成员对不上的缺项（只提示，不拦：这是用户明确要的）。 */
export interface PinResult {
  event_id: string;
  points: number;
  missing: string[];
}

/**
 * 按主题回退：写一个 derive 事件，把上一版（Theme.previous）的要点原样钉回来，basis / groups 取当前现状。
 * 所以它和普通版本一样：成员或成员 fp 下次变化时标脏、后台自动重算，不做永久钉住。不新增事件种类。
 * 上一版引用了已经不是成员的条目（归档、退出、被清除）时拒绝：那样钉回来的要点指向不该再出现的条目。
 * 新成员没被上一版覆盖不拦，缺项写进 check 并返回给调用方说一声。
 */
export function pinPreviousKnowledge(store: Store, themeId: string, opts: { fence?: (tx: DatabaseSync) => void; run?: string } = {}): PinResult {
  let result: PinResult | null = null;
  store.commitFrom((proj) => {
    const theme = proj.themes.get(themeId);
    if (!theme) throw new Error(`找不到主题: ${themeId}`);
    if (!theme.previous) throw new Error(`主题 ${themeId} 没有可回退的上一版（只有一版，或各版要点都一样）`);
    const members = theme.members.map((id) => proj.props.get(id)!);
    const memberIds = new Set(theme.members);
    if (members.length > 0 && theme.previous.points.length === 0) throw new Error(`主题 ${themeId} 的上一版是 0 个要点的空版本，不能钉回；等后台按现在的成员重算`);
    const gone = [...new Set(theme.previous.points.flatMap((pt) => pt.cites))].filter((id) => !memberIds.has(id));
    if (gone.length) throw new Error(`上一版引用了已经不是成员的条目 ${gone.map(short).join("、")}，不能钉回；等后台按现在的成员重算`);
    const check = checkCoverage(theme.previous.points, members);
    const draft = deriveVerbatim(theme, proj);
    const body: DeriveBody = {
      theme: themeId, mode: "verbatim", points: theme.previous.points, basis: draft.basis, groups: draft.groups, check,
      // 钉回的要点来自旧版，旧版依赖的会话也要带上：清除反查靠它找到钉回版
      sessions: [...new Set([...draft.sessions, ...theme.previous.sessions])].sort(),
      pinned: theme.previous.event_id,
      ...(opts.run ? { run: opts.run } : {}),
    };
    result = { event_id: theme.previous.event_id, points: theme.previous.points.length, missing: check.missing };
    return [{ kind: "derive", project_id: theme.project_id, session_id: null, target_id: null, body }];
  }, (tx) => opts.fence?.(tx));
  return result!;
}

// ---------- 待重算 ----------

/** 全部脏主题，按 id 排序；`projectId` 只限本项目的主题（全局主题只在不限项目时出现）。 */
export function knowledgeTodo(proj: Projection, projectId?: string): Theme[] {
  return [...proj.themes.values()]
    .filter((t) => t.dirty && (projectId === undefined || t.project_id === projectId))
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}

/**
 * 后台排空要重算的主题：脏主题里去掉"批量运行建立、从没有过知识"的存量主题。
 * 存量留给 ab knowledge --build（M4）：它的版本带运行 id，可抽查、可整次撤销；后台写的版本没有运行 id，撤销不掉。
 */
export function backgroundKnowledgeTodo(proj: Projection): Theme[] {
  return knowledgeTodo(proj).filter((t) => !(t.knowledge === null && t.run !== undefined));
}
