/**
 * 清除范围的反查（知识层 B3，设计 §5.7"清除反查"）：一个会话被清除时，哪些事件要抹、哪些要留骨架重写。
 * 只读：枚举在 Store.purgeSession 的写事务里调用，也供清除前预览、备份副本里找残留用。
 *
 * 事件分三种处置：
 * - 抹空（body 置 NULL）：会话自己写的事件、指向被清条目的事件，以及这些关系的另一端回写事件（互为主语和目标、理由相同）。
 * - 只抹理由（relate，其余字段留着，已有的关系结论不丢）：模型理由是对着被清条目写的，目标却是别的条目——
 *   判定时展示给模型的候选里有被清条目（relate.shown），或旧事件没有这个记录、被清条目在主语的向量近邻前 N 内（按近邻推断，保守）；
 *   这个会话以前的清除声明枚举过的 relate（恢复备份后重放清除时向量已经没了，按声明里的事件抹）。
 * - 留骨架（member 事件）：理由抹成空串，创建主题那条的标题换成固定的"已清除的主题"，会话列置空。
 *   范围是同一次判定的全部事件，按 themes.ts 的写入顺序识别（groupVerdicts）：同一主语自己的事件，随后是新建主题对应的 peer 事件。
 *   归属本身不是被清内容，主题和成员留着，下一次知识排空按剩余依据重算。
 * - 留骨架（derive 事件）：要点、依据、依赖会话清空，版本事件留成空版本（points 为 []），核对事件留着指向关系。
 *   空版本和成员集合对不上，主题标脏，后台下一次排空就重算。
 */
import type { DatabaseSync } from "node:sqlite";

import type { DeriveBody, MemberBody, RelateBody } from "./l2.ts";

/** 被抹掉的主题标题换成它；已有骨架里旧版留下的临时标题（从成员正文截的前 30 字）也规范成它。 */
export const PURGED_THEME_TITLE = "已清除的主题";

/** 旧 relate 事件没有记展示候选时，按"主语的近邻"推断被清条目有没有被展示过：规则和判定时选候选的同值（work.ts 的 RELATE_SIM、RELATE_TOP，有测试核对）。 */
export const LEGACY_NEIGHBOR_SIM = 0.7;
export const LEGACY_NEIGHBOR_TOP = 3;

/** 报告里要抹的一条关系判定：运行号加主语、目标、结论定位（运行报告的 verdicts 行）。 */
export interface RelateHit {
  run: string;
  subject: string;
  target: string | null;
  outcome: RelateBody["outcome"];
}

export interface PurgeScope {
  /** 这个会话记下的条目 id。 */
  props: string[];
  /** 本次要处理的所有事件 id（抹空 + 留骨架），按 seq 排序；含之前已抹过的会话自有事件，给清除声明留底。 */
  ids: string[];
  /** 还带正文、要抹空的事件 id。 */
  nullIds: string[];
  /** 还带正文、要换成骨架的事件；keepSession：只抹理由的 relate，作出判定的会话列保留（别的会话的清除还要靠它反查）。 */
  rewrites: { id: string; body: string; keepSession?: true }[];
  /** 被抹的关系判定里带运行号的：运行报告按它们定位要抹的理由行。 */
  relateHits: RelateHit[];
  /** 标题被抹或被规范成固定标题的主题（创建那条 join 被动过的）：运行报告按它们定位要换的标题。 */
  titleThemes: string[];
  /** 被动过归属或知识版本的主题（非空 id）：找文件残留时的线索。 */
  themes: string[];
  /** 其中旧事件没有展示候选、只能按近邻推断才抹掉的 relate 事件数。 */
  inferred: number;
  /** 旧版清除后历史信息划不清同题范围的 member 事件 id：没有处理，清除报告里列出、状态"部分"。 */
  unconfirmed: string[];
  /** 还没处理干净的事件数（抹空 + 重写）；0 表示清除过、后来也没有新增依赖。 */
  pending: number;
}

/** 旧事件推断用：subject 的向量近邻里有没有 cleared（都在 subject 的范围内）。向量查不全时返回 true（保守）。 */
export type NearCheck = (subject: string, cleared: readonly string[]) => boolean;

interface Row {
  id: string;
  seq: number;
  kind: string;
  session_id: string | null;
  project_id: string | null;
  target_id: string | null;
  body: string | null;
}

interface MemberRow {
  row: Row;
  /** null = 正文已空（旧版清除置空的起点事件）：不知道主题、理由、是不是 peer。 */
  body: MemberBody | null;
}

/** 相邻两条 member 事件的关系：同一次判定、不是、历史信息不够划不清。 */
type Edge = "join" | "split" | "unknown";

const COLUMNS = "id, seq, kind, session_id, project_id, target_id, body";

/**
 * 一次判定的事件在 themes.ts 的 memberEvents 里一个事务连续追加：先是同一主语自己的事件（join / leave，同一运行号），
 * 随后是该题新建主题对应的 peer join（邻居跟着入主题，主题是主语那条带标题的 join 建的）。
 * 所以相邻两条属于同一次判定，当且仅当 seq 连续，并且：peer 紧跟在前一条后面（运行号一致、主题是本题新建的），
 * 或不是 peer 的事件和前一条不是 peer、同一主语、同一运行号。遇到新主语或从 peer 回到主语就是下一次判定。
 * 理由文字不参与划界：模型可以省略理由，相邻两题的理由也可能一模一样。
 * 起点事件正文已空（旧版清除置空）时，peer 与否、主题、运行号都不知道：按 target 能确定的就确定，其余记 unknown。
 */
function edgeBetween(prev: MemberRow, cur: MemberRow, next: MemberRow | undefined, group: GroupState): Edge {
  if (cur.row.seq !== prev.row.seq + 1) return "split";
  const p = prev.body;
  const c = cur.body;
  if (c?.peer === true) {
    if (group.runs.size > 0 && !group.runs.has(c.run)) return "split";
    if (!group.hasNull && !group.titled.has(c.theme)) return "split"; // 本题没有建这个主题，它不是跟着本题来的
    return "join";
  }
  if (c !== null) {
    if (p === null) return prev.row.target_id !== cur.row.target_id ? "split" : "unknown";
    if (p.peer === true) return "split";
    return prev.row.target_id === cur.row.target_id && p.run === c.run ? "join" : "split";
  }
  // 当前这条正文已空：同主语的自己的事件，或还欠着邻居的新建主题，或后面跟着本题新建主题的邻居，都能确定是本题
  if (p !== null && p.peer !== true && prev.row.target_id === cur.row.target_id) return "join";
  if (p === null && prev.row.target_id === cur.row.target_id) return "join";
  if (group.peersOwed > 0) return "join"; // 新建主题至少有一个邻居（chooseThemes），这条只可能是那个邻居
  if (next?.body?.peer === true) return group.titled.has(next.body.theme) ? "join" : "split"; // 后面的邻居属于本题新建的主题，这条夹在中间；否则这条自己是新一题的主语
  return "unknown";
}

/** 正在累计的一次判定：已知的运行号、它建的主题、还欠几个邻居、里面有没有正文已空的事件（有就看不全）。 */
interface GroupState {
  runs: Set<string | undefined>;
  titled: Set<string>;
  /** 带标题的创建事件之后还没看到邻居的主题数（正文已空的事件先抵一个）。 */
  peersOwed: number;
  hasNull: boolean;
}

/** 判定分组：每段是一次判定里确定在一起的事件；段与段之间要么确定分开（split），要么历史信息不够（unknown）。 */
interface Segment {
  rows: MemberRow[];
  /** 和上一段的关系；第一段没有。 */
  linkToPrev: Edge | null;
}

const freshGroup = (): GroupState => ({ runs: new Set(), titled: new Set(), peersOwed: 0, hasNull: false });

function groupVerdicts(rows: MemberRow[]): Segment[] {
  const segments: Segment[] = [];
  let group = freshGroup();
  const peerSeen = new Set<string>();
  rows.forEach((r, i) => {
    const edge: Edge = i === 0 ? "split" : edgeBetween(rows[i - 1], r, rows[i + 1], group);
    if (edge === "split") {
      group = freshGroup();
      peerSeen.clear();
      segments.push({ rows: [r], linkToPrev: i === 0 ? null : "split" });
    } else if (edge === "unknown") segments.push({ rows: [r], linkToPrev: "unknown" });
    else segments[segments.length - 1].rows.push(r);
    if (r.body === null) {
      group.hasNull = true;
      group.peersOwed = Math.max(0, group.peersOwed - 1);
    } else {
      group.runs.add(r.body.run);
      if (r.body.title !== undefined && !group.titled.has(r.body.theme)) {
        group.titled.add(r.body.theme);
        group.peersOwed++;
      }
      if (r.body.peer === true && group.titled.has(r.body.theme) && !peerSeen.has(r.body.theme)) {
        peerSeen.add(r.body.theme);
        group.peersOwed = Math.max(0, group.peersOwed - 1);
      }
    }
  });
  return segments;
}

export function purgeScope(db: DatabaseSync, sessionId: string, near?: NearCheck): PurgeScope {
  const propRows = db.prepare("SELECT id, project_id FROM events WHERE session_id=? AND kind='remember' ORDER BY seq").all(sessionId) as { id: string; project_id: string | null }[];
  const props = propRows.map((r) => r.id);
  const propSet = new Set(props);
  const base = db
    .prepare(`SELECT ${COLUMNS} FROM events WHERE kind!='purge' AND (session_id=?1 OR target_id IN (SELECT id FROM events WHERE session_id=?1 AND kind='remember')) ORDER BY seq`)
    .all(sessionId) as unknown as Row[];
  const baseIds = new Set(base.map((r) => r.id));
  // 这个会话之前的清除声明枚举过的事件：旧版清除置空了其中的起点事件，补清要把它们也当起点
  const declared = new Set<string>();
  const declarations = db.prepare("SELECT body FROM events WHERE kind='purge' AND body IS NOT NULL AND json_extract(body,'$.range.session_id')=?").all(sessionId) as { body: string }[];
  for (const d of declarations) for (const id of (JSON.parse(d.body) as { enumerated?: string[] }).enumerated ?? []) declared.add(id);
  const purgeDeclared = declarations.length > 0;
  const layer = db.prepare(`SELECT ${COLUMNS} FROM events WHERE kind IN ('relate','member','derive') ORDER BY seq`).all() as unknown as Row[];

  const nullIds = new Set(base.filter((r) => r.body !== null && r.kind !== "member").map((r) => r.id));
  const themes = new Set<string>();
  const titleThemes = new Set<string>();
  const relates = collectRelates(layer, { baseIds, propSet, propRows, declared, alreadyPurged: purgeDeclared, near }, nullIds);
  const members = collectMembers(layer, { baseIds, declared, propSet, nullIds, themes, titleThemes });
  const { rewrites: scrubbedMembers, unconfirmed } = members;
  const scrubbedDerives = collectDerives(layer, sessionId, propSet, themes);

  const rewriteList = [...scrubbedMembers, ...scrubbedDerives, ...relates.scrubs];
  const touched = new Set([...base.map((r) => r.id), ...nullIds, ...rewriteList.map((r) => r.id)]);
  const order = new Map(layer.map((r) => [r.id, r.seq]));
  for (const r of base) order.set(r.id, r.seq);
  return {
    props,
    ids: [...touched].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0)),
    nullIds: [...nullIds],
    rewrites: rewriteList,
    relateHits: relates.hits,
    titleThemes: [...titleThemes].sort(),
    themes: [...themes].sort(),
    inferred: relates.inferred,
    unconfirmed,
    pending: nullIds.size + rewriteList.length,
  };
}

// ---------- 关系：按展示候选反查理由 ----------

interface RelateCtx {
  baseIds: ReadonlySet<string>;
  propSet: ReadonlySet<string>;
  propRows: { id: string; project_id: string | null }[];
  /** 这个会话以前的清除声明枚举过的事件。 */
  declared: ReadonlySet<string>;
  /** 以前声明过清除：向量里已经没有被清条目，旧事件不再按近邻推断，按声明里的事件抹。 */
  alreadyPurged: boolean;
  near: NearCheck | undefined;
}

interface RelateOut {
  hits: RelateHit[];
  inferred: number;
  /** 只抹理由的 relate。 */
  scrubs: { id: string; body: string; keepSession: true }[];
}

type ParsedRelate = { row: Row; body: RelateBody };

/**
 * 哪些 relate 要处理：会话自己的、指向被清条目的整条抹空（写进 nullIds）；
 * 展示候选里有被清条目的、旧事件按近邻推断的、以前声明枚举过的，以及它们另一端的回写，只抹理由（结论和目标留着）。
 */
function collectRelates(layer: Row[], ctx: RelateCtx, nullIds: Set<string>): RelateOut {
  const parsed: ParsedRelate[] = layer.filter((r) => r.kind === "relate" && r.body !== null).map((row) => ({ row, body: JSON.parse(row.body!) as RelateBody }));
  const whole = (r: ParsedRelate): boolean => ctx.baseIds.has(r.row.id) || (r.body.target !== null && ctx.propSet.has(r.body.target));
  const shownHit = (r: ParsedRelate): boolean => (r.body.shown ?? []).some((id) => ctx.propSet.has(id)) || ctx.declared.has(r.row.id);
  const inferred = (r: ParsedRelate): boolean => {
    if (r.body.shown !== undefined || ctx.alreadyPurged || !ctx.near || !r.row.target_id) return false;
    // 被清条目在主语的范围内（项目加全局）才可能被展示
    const visible = ctx.propRows.filter((p) => p.project_id === null || p.project_id === r.row.project_id).map((p) => p.id);
    return visible.length > 0 && ctx.near(r.row.target_id, visible);
  };
  const byPair = new Map<string, ParsedRelate[]>();
  for (const r of parsed) byPair.set(`${r.row.target_id}>${r.body.target}`, [...(byPair.get(`${r.row.target_id}>${r.body.target}`) ?? []), r]);

  const out: RelateOut = { hits: [], inferred: 0, scrubs: [] };
  const done = new Set<string>();
  const hit = (r: ParsedRelate) => {
    if (r.body.run !== undefined && r.row.target_id) out.hits.push({ run: r.body.run, subject: r.row.target_id, target: r.body.target, outcome: r.body.outcome });
  };
  const eraseWhole = (r: ParsedRelate) => {
    if (done.has(r.row.id)) return;
    done.add(r.row.id);
    nullIds.add(r.row.id);
    hit(r);
  };
  const eraseReason = (r: ParsedRelate, byInference: boolean) => {
    if (done.has(r.row.id) || r.body.reason === "") return;
    done.add(r.row.id);
    if (byInference) out.inferred++;
    out.scrubs.push({ id: r.row.id, body: JSON.stringify({ ...r.body, reason: "" }), keepSession: true });
    hit(r);
  };
  // 旧事件（没有展示候选）的另一端回写：互为主语和目标、理由相同
  const backs = (r: ParsedRelate): ParsedRelate[] => (byPair.get(`${r.body.target}>${r.row.target_id}`) ?? []).filter((b) => b.body.shown === undefined && b.body.reason === r.body.reason);
  for (const r of parsed) {
    if (whole(r)) {
      eraseWhole(r);
      for (const b of backs(r)) if (whole(b)) eraseWhole(b);
      else eraseReason(b, false);
    } else if (shownHit(r)) {
      eraseReason(r, false);
      for (const b of backs(r)) eraseReason(b, false);
    } else if (inferred(r)) {
      eraseReason(r, true);
      for (const b of backs(r)) eraseReason(b, true);
    }
  }
  return out;
}

// ---------- 归属：同一次判定的事件留骨架 ----------

interface MemberCtx {
  baseIds: ReadonlySet<string>;
  declared: ReadonlySet<string>;
  propSet: ReadonlySet<string>;
  nullIds: Set<string>;
  themes: Set<string>;
  titleThemes: Set<string>;
}

function collectMembers(layer: Row[], ctx: MemberCtx): { rewrites: { id: string; body: string }[]; unconfirmed: string[] } {
  const rows: MemberRow[] = layer.filter((r) => r.kind === "member").map((row) => ({ row, body: row.body === null ? null : (JSON.parse(row.body) as MemberBody) }));
  const rewrites = new Map<string, MemberBody>();
  const unconfirmed = new Set<string>();
  const skeleton = (b: MemberBody): MemberBody => ({ ...b, reason: "", scrubbed: true, ...(b.title !== undefined ? { title: PURGED_THEME_TITLE } : {}) });
  const touch = (m: MemberRow & { body: MemberBody }) => {
    if (m.body.theme !== "") ctx.themes.add(m.body.theme);
    // 邻居事件的主题都是这一次判定新建的：创建那条的正文已空时，主题标题的线索只剩它们
    if (m.body.title !== undefined || m.body.peer === true) ctx.titleThemes.add(m.body.theme);
  };

  // 旧版清除留下的临时标题（从成员正文截的前 30 字）：只要还是骨架里的非固定标题，一律规范
  for (const m of rows) {
    if (m.body?.scrubbed === true && m.body.title !== undefined && m.body.title !== PURGED_THEME_TITLE) {
      rewrites.set(m.row.id, { ...m.body, title: PURGED_THEME_TITLE });
      touch(m as MemberRow & { body: MemberBody });
    }
  }

  const segments = groupVerdicts(rows);
  // 一串靠 unknown 连起来的段：起点在其中一段时，这段是确定的，其余各段划不清
  const chains: Segment[][] = [];
  for (const seg of segments) {
    if (seg.linkToPrev === "unknown" && chains.length) chains[chains.length - 1].push(seg);
    else chains.push([seg]);
  }
  const isStart = (m: MemberRow): boolean => ctx.baseIds.has(m.row.id) || ctx.declared.has(m.row.id);
  const hitSegments = (chain: Segment[]) => chain.filter((seg) => seg.rows.some(isStart));
  for (const chain of chains) {
    const hit = hitSegments(chain);
    for (const seg of hit) {
      for (const m of seg.rows) {
        if (m.body === null) continue;
        touch(m as MemberRow & { body: MemberBody });
        if (m.body.scrubbed === true) continue;
        if (m.row.target_id && ctx.propSet.has(m.row.target_id)) ctx.nullIds.add(m.row.id);
        else rewrites.set(m.row.id, skeleton(m.body));
      }
    }
    // 和命中段靠 unknown 连着的其余段：可能是同一次判定，也可能不是，不动，列出来
    if (hit.length) for (const seg of chain) if (!hit.includes(seg)) for (const m of seg.rows) if (m.body !== null && m.body.scrubbed !== true) unconfirmed.add(m.row.id);
  }
  return { rewrites: [...rewrites].map(([id, b]) => ({ id, body: JSON.stringify(b) })), unconfirmed: [...unconfirmed].sort() };
}

// ---------- 知识版本 ----------

/** 知识版本：依赖这个会话、引用被清条目、依据里有被清条目的；指向被抹版本的核对事件跟着抹。 */
function collectDerives(layer: Row[], sessionId: string, propSet: ReadonlySet<string>, themes: Set<string>): { id: string; body: string }[] {
  const derives = layer.filter((r) => r.kind === "derive" && r.body !== null).map((row) => ({ row, body: JSON.parse(row.body!) as DeriveBody }));
  const hit = (b: DeriveBody): boolean =>
    b.sessions.includes(sessionId) || (b.points ?? []).some((p) => p.cites.some((c) => propSet.has(c))) || Object.keys(b.basis).some((id) => propSet.has(id));
  const derived = new Map<string, DeriveBody>();
  for (const d of derives) if (d.body.scrubbed !== true && hit(d.body)) derived.set(d.row.id, d.body);
  // 核对事件（of）和钉回事件（pinned）都从被抹版本派生：取不动点，钉回版再被核对、核对过的版本再被钉回也跟着抹
  for (let grew = true; grew;) {
    grew = false;
    for (const d of derives) {
      if (d.body.scrubbed === true || derived.has(d.row.id)) continue;
      if ((d.body.of !== undefined && derived.has(d.body.of)) || (d.body.pinned !== undefined && derived.has(d.body.pinned))) {
        derived.set(d.row.id, d.body);
        grew = true;
      }
    }
  }
  return [...derived].map(([id, b]): { id: string; body: string } => {
    themes.add(b.theme);
    const body: DeriveBody = { theme: b.theme, mode: b.mode, points: b.points === null ? null : [], basis: {}, groups: [], sessions: [], check: { ok: true, missing: [] }, scrubbed: true };
    if (b.of !== undefined) body.of = b.of;
    if (b.run !== undefined) body.run = b.run;
    return { id, body: JSON.stringify(body) };
  });
}
