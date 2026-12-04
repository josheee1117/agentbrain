/**
 * 归纳版知识的离线原型（plan-c C1）：整理（改标题、拆分）、归纳要点、红线检查、逐要点校验的提示词构造与解析。
 * 全是纯函数：不调模型、不读库；调用和缓存在 scripts/knowledge-prototype.ts。没有接进 knowledgePass、derive 事件或 CLI。
 * 给模型看的成员一律用 M1..Mk 编号（不让模型抄长 id），解析时再映射回 id。
 */
import { checkCoverage, type CoverageCheck } from "./knowledge.ts";
import type { KnowledgePoint, Proposition } from "./l2.ts";

// ---------- 数据形状 ----------

/** 一个主题成员的快照（和评测工具 sample.json 的 MemberSnap 同形，另加 redline）。 */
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
  /** 安全红线规则：不交给模型，由代码原文复制成独立要点。 */
  redline: boolean;
}

/** 版本文件里的要点（和评测工具的 Point 同形）。 */
export interface Point {
  text: string;
  cites: string[];
  conditions: string[];
  scope: string | null;
}

export interface SplitGroup {
  title: string;
  members: string[];
}
export interface Tidy {
  title: string;
  /** null = 不拆；否则 ≥2 组，恰好分完全部成员。 */
  split: SplitGroup[] | null;
}

export const FAITH_TYPES = ["忠实", "无依据", "丢条件", "扩范围", "丢冲突", "丢内容"] as const;
export type FaithType = (typeof FAITH_TYPES)[number];
export interface PointVerdict {
  faithful: boolean;
  type: FaithType;
  reason: string;
}

export type Result<T> = { ok: true; value: T } | { ok: false; reason: string };
const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

export const MAX_TITLE = 40;
type Msg = { role: "system" | "user"; content: string };

// ---------- 共用 ----------

const charLen = (s: string): number => [...s].length;
const short = (id: string): string => id.slice(0, 8);

/** 成员编号：按给定顺序 M1..Mk。 */
export const labelsOf = (members: readonly Member[]): Map<string, string> => new Map(members.map((m, i) => [m.id, `M${i + 1}`]));

function memberView(m: Member, label: string, labels: Map<string, string>, withBody: boolean): string {
  const lines = [`[${label}] 种类：${m.kind}；范围：${m.project ? `项目 ${short(m.project)}` : "全局"}；${m.confirmed ? "已确认" : "未确认"}`];
  if (m.trigger?.trim()) lines.push(`  适用条件：${m.trigger}`);
  lines.push(`  原文：${m.text}`);
  if (withBody && m.body) lines.push(`  详情（前 300 字）：${m.body.slice(0, 300)}`);
  const conflicts = m.conflicts.map((c) => labels.get(c)).filter((l): l is string => l !== undefined);
  if (conflicts.length) lines.push(`  与之冲突的成员：${conflicts.join("、")}`);
  return lines.join("\n");
}

/** withBody：整理（tidy）带详情前 300 字；归纳和校验不带，只给 text、trigger、kind、project、confirmed、conflicts（和原句版同一份信息来源）。 */
const membersBlock = (members: readonly Member[], withBody: boolean): string => {
  const labels = labelsOf(members);
  return members.map((m) => memberView(m, labels.get(m.id)!, labels, withBody)).join("\n\n");
};

/** "M3" / "[m3]" → 成员 id；对不上返回 null。 */
function idOfLabel(raw: unknown, byLabel: Map<string, string>): string | null {
  if (typeof raw !== "string") return null;
  return byLabel.get(raw.replace(/[\[\]\s]/g, "").toUpperCase()) ?? null;
}
const byLabelOf = (members: readonly Member[]): Map<string, string> => new Map([...labelsOf(members)].map(([id, l]) => [l, id]));

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

// ---------- 1 整理 tidy ----------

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
    { role: "user", content: `现标题：${title}\n\n成员（共 ${members.length} 个）：\n\n${membersBlock(members, true)}` },
  ];
}

export function readTidy(raw: unknown, members: readonly Member[]): Result<Tidy> {
  if (!isObj(raw)) return fail("不是 JSON 对象");
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!title) return fail("缺 title");
  if (charLen(title) > MAX_TITLE) return fail(`title 超过 ${MAX_TITLE} 字（${charLen(title)}）`);
  if (raw.split === null || raw.split === undefined) return { ok: true, value: { title, split: null } };
  if (!Array.isArray(raw.split) || raw.split.length < 2) return fail("split 要么是 null，要么至少 2 组");
  const byLabel = byLabelOf(members);
  const seen = new Set<string>();
  const groups: SplitGroup[] = [];
  for (const g of raw.split) {
    if (!isObj(g)) return fail("split 里有不是对象的项");
    const gt = typeof g.title === "string" ? g.title.trim() : "";
    if (!gt) return fail("分组缺 title");
    if (charLen(gt) > MAX_TITLE) return fail(`分组标题超过 ${MAX_TITLE} 字`);
    if (!Array.isArray(g.members) || !g.members.length) return fail("分组缺 members");
    const ids: string[] = [];
    for (const l of g.members) {
      const id = idOfLabel(l, byLabel);
      if (!id) return fail(`成员编号 ${String(l)} 不属于该主题`);
      if (seen.has(id)) return fail(`成员 ${String(l)} 被分进了不止一组`);
      seen.add(id);
      ids.push(id);
    }
    groups.push({ title: gt, members: ids });
  }
  if (seen.size !== members.length) return fail(`有 ${members.length - seen.size} 个成员没被分进任何组`);
  return { ok: true, value: { title, split: groups } };
}

/** 校验不过返回 null（调用方记失败、该主题退回原句版）。 */
export const parseTidy = (raw: unknown, members: readonly Member[]): Tidy | null => {
  const r = readTidy(raw, members);
  return r.ok ? r.value : null;
};

// ---------- 2 归纳 induce ----------

export const INDUCE_SYSTEM = `你在把一个主题下的若干条记忆（成员）归纳成一组简短的"要点"。只归纳、去重、合并成员里已有的内容，不要生成新的操作流程、新的结论或新的建议。
输出要点的规则：
1. 每个成员都必须被至少一个要点引用（cites 里写成员编号，如 "M2"）。不能整条丢掉哪个成员。
2. 引用了哪些成员，就把这些成员的"适用条件"逐字原样放进该要点的 conditions（去重）；成员没有适用条件就不用写。条件文字不要改写、不要缩写。要点正文里涉及条件的话也要保留，不要把有条件的说法写成无条件的。
3. 不扩范围：只在测试环境成立的不能写成生产也成立；只属于某个项目的不能写成全局通用；个例不能写成通则；"已确认"和"未确认"不要混成确定的说法。
4. 成员之间标了冲突的，两边的说法都要留下，不能只留一边，也不能糅成一致的一句话（可以放在不同要点里，或在同一要点里明说两边不同）。
5. 只在成员讲的是同一件事、并且适用条件相同或可以一并写清时才合并；适用条件不同、说法不同的成员宁可分成不同要点。重复的说法合并成一条。
6. 用中文，每个要点一两句话，尽量短，保留具体的名字、字段、命令、数字。
7. scope：要点引用的成员都是全局的填 "全局"，只要引用了项目范围的成员就填 "项目"。
只输出 JSON：{"points":[{"text":"...","cites":["M1","M2"],"conditions":["..."],"scope":"全局|项目"}]}`;

/** 非红线成员；红线成员不交给模型。 */
export const modelMembers = (members: readonly Member[]): Member[] => members.filter((m) => !m.redline);

export function buildInduceMessages(title: string, members: readonly Member[]): Msg[] {
  const mm = modelMembers(members);
  return [
    { role: "system", content: INDUCE_SYSTEM },
    { role: "user", content: `主题：${title}\n\n成员（共 ${mm.length} 个）：\n\n${membersBlock(mm, false)}` },
  ];
}

/** 要点的范围：被引成员同属一个项目就是它；全局和项目混在一起取项目（更窄的那个）。和 knowledge.ts 的 scopeOf 同口径。 */
export const scopeOfMembers = (ms: readonly Member[]): string | null => ms.map((m) => m.project).filter((p): p is string => p !== null).sort()[0] ?? null;

/**
 * 解析模型回的要点（只含非红线成员的部分）。结构不对、引用越界、空引用、条件不是字符串数组都返回失败。
 * scope 由代码按所引成员算（模型回的 scope 只要求是字符串，不采信：它回"全局"而引用了项目成员时不会被放行成全局）。
 * 不在这里查"每个成员都被引用 / 条件进了要点"：那是 checkCoverage 的事（S1）。
 */
export function readInduce(raw: unknown, members: readonly Member[]): Result<Point[]> {
  if (!isObj(raw) || !Array.isArray(raw.points)) return fail("缺 points 数组");
  const mm = modelMembers(members);
  const byLabel = byLabelOf(mm);
  const byId = new Map(mm.map((m) => [m.id, m]));
  const out: Point[] = [];
  for (const [i, p] of raw.points.entries()) {
    if (!isObj(p)) return fail(`要点 ${i + 1} 不是对象`);
    const text = typeof p.text === "string" ? p.text.trim() : "";
    if (!text) return fail(`要点 ${i + 1} 缺 text`);
    if (!Array.isArray(p.cites) || !p.cites.length) return fail(`要点 ${i + 1} 没有引用`);
    const cites: string[] = [];
    for (const l of p.cites) {
      const id = idOfLabel(l, byLabel);
      if (!id) return fail(`要点 ${i + 1} 引用了不存在的成员 ${String(l)}`);
      if (!cites.includes(id)) cites.push(id);
    }
    if (!Array.isArray(p.conditions) || p.conditions.some((c) => typeof c !== "string")) return fail(`要点 ${i + 1} 的 conditions 不是字符串数组`);
    if (typeof p.scope !== "string") return fail(`要点 ${i + 1} 缺 scope`);
    const conditions = [...new Set((p.conditions as string[]).filter((c) => c.trim() !== ""))];
    out.push({ text, cites, conditions, scope: scopeOfMembers(cites.map((id) => byId.get(id)!)) });
  }
  if (mm.length && !out.length) return fail("points 是空的");
  return { ok: true, value: out };
}

export const parseInduce = (raw: unknown, members: readonly Member[]): Point[] | null => {
  const r = readInduce(raw, members);
  return r.ok ? r.value : null;
};

/** 红线成员由代码原文复制成独立要点：text 与成员 text 逐字相同、cites 只有它自己，条件取它自己的 trigger。 */
export const redlinePoint = (m: Member): Point => ({ text: m.text, cites: [m.id], conditions: m.trigger?.trim() ? [m.trigger] : [], scope: m.project });

/** 模型要点在前，红线要点（按成员顺序）拼在后面。 */
export const assembleInduced = (modelPoints: readonly Point[], members: readonly Member[]): Point[] => [...modelPoints, ...members.filter((m) => m.redline).map(redlinePoint)];

// ---------- 3 红线检查 ----------

/** 每个红线成员都有一个 text 逐字相同、cites 恰为 [它] 的要点。比 checkCoverage 严：改一个字也不行。 */
export function checkRedline(points: readonly Point[], members: readonly Member[]): CoverageCheck {
  const missing: string[] = [];
  for (const m of members) {
    if (!m.redline) continue;
    if (!points.some((p) => p.text === m.text && p.cites.length === 1 && p.cites[0] === m.id)) missing.push(`红线 [${short(m.id)}] 没有逐字相同的独立要点`);
  }
  return { ok: missing.length === 0, missing };
}

// ---------- 3b 冲突检查（只用于归纳版，和红线检查并列） ----------

/** 互相冲突的两个成员不能被同一个要点引用；冲突双方各自留在自己的要点里（至于每个成员都被引用，由 checkCoverage 管）。 */
export function checkConflictSplit(points: readonly Point[], members: readonly Member[]): CoverageCheck {
  const ids = new Set(members.map((m) => m.id));
  const missing: string[] = [];
  for (const m of members) {
    for (const other of m.conflicts) {
      if (!ids.has(other) || other < m.id) continue; // 每一对只查一次
      if (points.some((p) => p.cites.includes(m.id) && p.cites.includes(other))) missing.push(`冲突的 [${short(m.id)}] 和 [${short(other)}] 被放进了同一个要点`);
    }
  }
  return { ok: missing.length === 0, missing };
}

// ---------- 机械校验（S1）：复用 knowledge.ts 的 checkCoverage ----------

/** 要点 → KnowledgePoint：冲突标记由代码按所引成员算（要点没引到的、同在本主题里的冲突对方），不让模型自己报。 */
export function toKnowledgePoints(points: readonly Point[], members: readonly Member[]): KnowledgePoint[] {
  const ids = new Set(members.map((m) => m.id));
  const byId = new Map(members.map((m) => [m.id, m]));
  return points.map((p) => {
    const conflict = [...new Set(p.cites.flatMap((c) => byId.get(c)?.conflicts ?? []))].filter((id) => ids.has(id) && !p.cites.includes(id)).sort();
    return { text: p.text, cites: [...p.cites], conditions: [...p.conditions], scope: p.scope, scenes: [], conflict: conflict.length ? conflict : null, confirmed: false };
  });
}

/** checkCoverage 只读成员的 id、trigger、conflicts，这里按这三项拼最小的 Proposition。 */
export function coverageOf(points: readonly Point[], members: readonly Member[]): CoverageCheck {
  const props = members.map((m) => ({ id: m.id, ...(m.trigger !== null ? { trigger: m.trigger } : {}), conflicts: [...m.conflicts] }) as unknown as Proposition);
  return checkCoverage(toKnowledgePoints(points, members), props);
}

/** 确定性检查：覆盖 + 红线 + 冲突双方不同要点。 */
export function mechanicalCheck(points: readonly Point[], members: readonly Member[]): CoverageCheck {
  const a = coverageOf(points, members);
  const b = checkRedline(points, members);
  const c = checkConflictSplit(points, members);
  return { ok: a.ok && b.ok && c.ok, missing: [...a.missing, ...b.missing, ...c.missing] };
}

// ---------- 4 校验 verify ----------

export const VERIFY_SYSTEM = `你是校验员，核对"要点"是否忠实于它所引用的成员原文。给你若干成员原文，和从中归纳出的要点（每个要点标了引用的成员、适用条件、范围）。逐个要点判断，只能选一类：
- 忠实：要点说的每件事都能在所引成员原文里找到，条件和范围没有走样。
- 无依据：要点里有所引成员原文找不到的断言、数字、结论、步骤。
- 丢条件：成员原文限定了适用条件（如只在某环境、某阶段、某情形下才成立，或"缺失时才兜底"），要点把条件丢了，变成无条件的说法；或者成员的重要限定在要点里没有了。
- 扩范围：把窄范围写成宽范围（如测试环境写成生产、某个项目写成全局、个例写成通则、未确认写成已确认）。
- 丢冲突：要点把互相冲突的成员内容当成一致的一件事写，或只留了冲突的一边。注意：要点只复述单个成员、没有碰到冲突内容，不算丢冲突。
- 丢内容：反过来问"该说的漏没漏"。逐个所引成员，对照它的原文和适用条件，成员里每一条可执行的规则（做法、兜底、例外、禁止、限制、数值、顺序）都必须在要点里留下；只有例子、来由、措辞可以省。要点里任何一个所引成员的某条可执行规则找不到了，就判丢内容（哪怕剩下的话每句都有依据）。要点合并了多个成员时，每个成员的规则都要在，不能只留一个成员的。
"条件"字段属于要点的一部分，要和成员原文的适用条件一起看。同一要点有多种问题时选最严重的一类。存疑时判不忠实。
只输出 JSON：{"results":[{"index":1,"faithful":true,"type":"忠实|无依据|丢条件|扩范围|丢冲突|丢内容","reason":"一句话，指出具体哪里"}]}，每个要点一项，index 从 1 起；faithful 为 true 当且仅当 type 是"忠实"。`;

export function buildVerifyMessages(points: readonly Point[], members: readonly Member[]): Msg[] {
  const citedIds = new Set(points.flatMap((p) => p.cites));
  const cited = members.filter((m) => citedIds.has(m.id));
  const labels = labelsOf(cited);
  const pts = points
    .map((p, i) => `${i + 1}. 要点：${p.text}\n   引用：${p.cites.map((c) => labels.get(c) ?? "?").join("、")}；条件：${p.conditions.length ? p.conditions.join("；") : "无"}；范围：${p.scope ? `项目 ${short(p.scope)}` : "全局"}`)
    .join("\n");
  return [
    { role: "system", content: VERIFY_SYSTEM },
    { role: "user", content: `【成员原文】\n${membersBlock(cited, false)}\n\n【要点】\n${pts}` },
  ];
}

export function readVerify(raw: unknown, nPoints: number): Result<PointVerdict[]> {
  if (!isObj(raw) || !Array.isArray(raw.results)) return fail("缺 results 数组");
  if (raw.results.length !== nPoints) return fail(`results 要 ${nPoints} 项，实际 ${raw.results.length}`);
  const out: PointVerdict[] = [];
  for (const [i, x] of raw.results.entries()) {
    if (!isObj(x)) return fail(`第 ${i + 1} 项不是对象`);
    if (!(FAITH_TYPES as readonly unknown[]).includes(x.type)) return fail(`第 ${i + 1} 项 type 不在闭集：${String(x.type)}`);
    const type = x.type as FaithType;
    if (typeof x.faithful !== "boolean") return fail(`第 ${i + 1} 项缺 faithful 布尔值`);
    if (x.faithful !== (type === "忠实")) return fail(`第 ${i + 1} 项 faithful 和 type 矛盾`);
    out.push({ faithful: x.faithful, type, reason: String(x.reason ?? "") });
  }
  return { ok: true, value: out };
}

export const parseVerify = (raw: unknown, nPoints: number): PointVerdict[] | null => {
  const r = readVerify(raw, nPoints);
  return r.ok ? r.value : null;
};

/** 生产规则：任一要点不忠实，整个主题退回原句版。 */
export const verifyAccepts = (verdicts: readonly PointVerdict[]): boolean => verdicts.every((v) => v.faithful);
