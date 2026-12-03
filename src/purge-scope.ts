/**
 * 清除范围的反查（知识层 B3，设计 §5.7"清除反查"）：一个会话被清除时，哪些事件要抹、哪些要留骨架重写。
 * 只读：枚举在 Store.purgeSession 的写事务里调用，也供清除前预览、备份副本里找残留用。
 *
 * 事件分三种处置：
 * - 抹空（body 置 NULL）：会话自己写的事件、指向被清条目的事件、关系的另一端同一段理由、
 *   模型理由里提到被清条目的 relate。关系另一端按"互为主语和目标且理由相同"找。
 * - 留骨架（member 事件）：理由抹成空串，创建主题那条的标题换成确定的临时标题，会话列置空。
 *   范围是会话自己写的、指向被清条目的、以及同一次判定（连续追加、同一段理由）写下的其余事件。
 *   归属本身不是被清内容，主题和成员留着，下一次知识排空按剩余依据重算。
 * - 留骨架（derive 事件）：要点、依据、依赖会话清空，版本事件留成空版本（points 为 []），核对事件留着指向关系。
 *   空版本和成员集合对不上，主题标脏，后台下一次排空就重算。
 */
import type { DatabaseSync } from "node:sqlite";

import type { DeriveBody, MemberBody, RelateBody } from "./l2.ts";

export interface PurgeScope {
  /** 这个会话记下的条目 id。 */
  props: string[];
  /** 本次要处理的所有事件 id（抹空 + 留骨架），按 seq 排序；含之前已抹过的会话自有事件，给清除声明留底。 */
  ids: string[];
  /** 还带正文、要抹空的事件 id。 */
  nullIds: string[];
  /** 还带正文、要换成骨架的事件。 */
  rewrites: { id: string; body: string }[];
  /** 清除涉及的条目（被清条目、被抹关系的两端、被动过的归属的条目）和主题：运行报告里按它们找要抹的字段。 */
  items: string[];
  themes: string[];
  /** 还没处理干净的事件数（抹空 + 重写）；0 表示清除过、后来也没有新增依赖。 */
  pending: number;
}

interface Row {
  id: string;
  seq: number;
  kind: string;
  session_id: string | null;
  target_id: string | null;
  body: string | null;
}

/** 没有可参考的剩余成员原句时的临时标题。 */
export const PURGED_THEME_TITLE = "已清除的主题";
const TEMP_TITLE_CHARS = 30;

export function purgeScope(db: DatabaseSync, sessionId: string): PurgeScope {
  const props = (db.prepare("SELECT id FROM events WHERE session_id=? AND kind='remember' ORDER BY seq").all(sessionId) as { id: string }[]).map((r) => r.id);
  const propSet = new Set(props);
  const base = db
    .prepare("SELECT id, seq, kind, session_id, target_id, body FROM events WHERE kind!='purge' AND (session_id=?1 OR target_id IN (SELECT id FROM events WHERE session_id=?1 AND kind='remember')) ORDER BY seq")
    .all(sessionId) as unknown as Row[];
  const baseIds = new Set(base.map((r) => r.id));
  const layer = (db.prepare("SELECT id, seq, kind, session_id, target_id, body FROM events WHERE kind IN ('relate','member','derive') AND body IS NOT NULL ORDER BY seq").all() as unknown as Row[]);
  const parsed = <T>(rows: Row[], kind: string): { row: Row; body: T }[] => rows.filter((r) => r.kind === kind).map((row) => ({ row, body: JSON.parse(row.body!) as T }));

  const relates = parsed<RelateBody>(layer, "relate");
  const members = parsed<MemberBody>(layer, "member");
  const derives = parsed<DeriveBody>(layer, "derive");

  const nullIds = new Set(base.filter((r) => r.body !== null && r.kind !== "member").map((r) => r.id));
  const items = new Set(props);
  const themes = new Set<string>();

  // 关系：被清条目是另一端的判定，理由是对着被清条目写的；每个被抹的判定，另一端同一段理由的回写事件一并抹
  const erased = relates.filter((r) => baseIds.has(r.row.id) || (r.body.target !== null && propSet.has(r.body.target)));
  const byPair = new Map<string, { row: Row; body: RelateBody }[]>();
  for (const r of relates) byPair.set(`${r.row.target_id}>${r.body.target}`, [...(byPair.get(`${r.row.target_id}>${r.body.target}`) ?? []), r]);
  for (const r of erased) {
    nullIds.add(r.row.id);
    for (const end of [r.row.target_id, r.body.target]) if (end) items.add(end);
    for (const back of byPair.get(`${r.body.target}>${r.row.target_id}`) ?? []) {
      if (back.body.reason === r.body.reason) {
        nullIds.add(back.row.id);
        items.add(back.row.target_id!);
      }
    }
  }

  // 归属：这个会话写的、指向被清条目的先定；同一次判定写下的其余 member 事件（另一端、邻居、别的主题的 join / leave）跟着处理。
  // 一次判定的事件在同一个写事务里连续追加（own 在前、peer 在后），理由相同：按"seq 连续且理由相同"分组，
  // 不按理由字符串在全库里匹配——理由是通用短句时不能牵连别的判定
  const rewrites = new Map<string, MemberBody>();
  const raw = members.filter((m) => m.body.scrubbed !== true);
  const verdictOf = new Map<string, number>();
  raw.forEach((m, i) => {
    const prev = raw[i - 1];
    const same = prev !== undefined && prev.row.seq + 1 === m.row.seq && prev.body.reason === m.body.reason && m.body.reason !== "";
    verdictOf.set(m.row.id, same ? verdictOf.get(prev.row.id)! : i);
  });
  const hitVerdicts = new Set(raw.filter((m) => baseIds.has(m.row.id)).map((m) => verdictOf.get(m.row.id)!));
  for (const m of raw) {
    if (!hitVerdicts.has(verdictOf.get(m.row.id)!)) continue;
    themes.add(m.body.theme);
    items.add(m.row.target_id!);
    if (m.row.target_id && propSet.has(m.row.target_id)) nullIds.add(m.row.id);
    else rewrites.set(m.row.id, m.body);
  }

  const memberTargets = new Map<string, Set<string>>();
  for (const m of members) memberTargets.set(m.body.theme, (memberTargets.get(m.body.theme) ?? new Set<string>()).add(m.row.target_id!));
  const tempTitle = (theme: string): string => {
    const alive = [...(memberTargets.get(theme) ?? [])].filter((id) => !propSet.has(id));
    const first = db.prepare("SELECT body FROM events WHERE kind='remember' AND body IS NOT NULL AND id IN (SELECT value FROM json_each(?)) ORDER BY seq LIMIT 1").get(JSON.stringify(alive)) as { body: string } | undefined;
    const text = first ? (JSON.parse(first.body) as { text: string }).text : "";
    return text ? [...text].slice(0, TEMP_TITLE_CHARS).join("") : PURGED_THEME_TITLE;
  };
  const scrubbedMembers = [...rewrites].map(([id, b]): { id: string; body: string } => {
    const body: MemberBody = { ...b, reason: "", scrubbed: true };
    if (b.title !== undefined) body.title = tempTitle(b.theme);
    return { id, body: JSON.stringify(body) };
  });

  // 知识版本：依赖这个会话、引用被清条目、依据里有被清条目的；指向被抹版本的核对事件跟着抹
  const hit = (b: DeriveBody): boolean =>
    b.sessions.includes(sessionId) || (b.points ?? []).some((p) => p.cites.some((c) => propSet.has(c))) || Object.keys(b.basis).some((id) => propSet.has(id));
  const derived = new Map<string, DeriveBody>();
  for (const d of derives) if (d.body.scrubbed !== true && hit(d.body)) derived.set(d.row.id, d.body);
  for (const d of derives) if (d.body.scrubbed !== true && d.body.of !== undefined && derived.has(d.body.of)) derived.set(d.row.id, d.body);
  const scrubbedDerives = [...derived].map(([id, b]): { id: string; body: string } => {
    themes.add(b.theme);
    const body: DeriveBody = { theme: b.theme, mode: b.mode, points: b.points === null ? null : [], basis: {}, groups: [], sessions: [], check: { ok: true, missing: [] }, scrubbed: true };
    if (b.of !== undefined) body.of = b.of;
    if (b.run !== undefined) body.run = b.run;
    return { id, body: JSON.stringify(body) };
  });

  const rewriteList = [...scrubbedMembers, ...scrubbedDerives];
  const touched = new Set([...base.map((r) => r.id), ...nullIds, ...rewriteList.map((r) => r.id)]);
  const order = new Map([...base, ...layer].map((r) => [r.id, r.seq]));
  return {
    props,
    ids: [...touched].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0)),
    nullIds: [...nullIds],
    rewrites: rewriteList,
    items: [...items].sort(),
    themes: [...themes].sort(),
    pending: nullIds.size + rewriteList.length,
  };
}
