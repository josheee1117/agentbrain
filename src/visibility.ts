/**
 * 谁能看到一条记忆（§8.8）：状态只说还在不在用，可信程度单独看。
 * 搜索、近邻、每轮召回都从这里取规则，不在各处各写一份。
 */
import type { PropKind, Projection, Proposition } from "./l2.ts";

export type Trust = "user" | "code" | "corroboration" | "adoption" | "unconfirmed";

export const RECALL_KINDS: readonly PropKind[] = ["pitfall", "rule", "decision"];

export function trustOf(p: Proposition): Trust {
  return p.confirmed ? (p.confirmed_by ?? "user") : "unconfirmed";
}

/** 搜索和近邻：有效的都能看到，未确认的照样列出、带标记。 */
export function searchable(p: Proposition): boolean {
  return p.state === "active";
}

/** 有冲突、有待确认纠正、关系未判定、与代码不符，或本身是纠正：这类未确认条目有争议，不主动注入。 */
function disputedUnconfirmed(p: Proposition): boolean {
  return p.unreconciled || !!p.stale || p.conflicts.length > 0 || !!p.supersedes || p.pending_corrections.length > 0;
}

export function staleBlocked(p: Proposition): boolean {
  return !!p.stale && (!p.confirmed || p.confirmed_by === "code");
}

export function staleWarning(p: Pick<Proposition, "stale" | "confirmed" | "confirmed_by">): boolean {
  return !!p.stale && p.confirmed && p.confirmed_by !== "code";
}

/** 能占保底位的纠正：已确认、替代过旧条目，且自己没有争议。模型建议的替代没有用户的纠正意图，不算。 */
export function isConfirmedCorrection(p: Proposition): boolean {
  return p.confirmed && !!p.supersedes && !p.supersedes_by_relate && !p.pending_corrections.length && !p.conflicts.length && !p.stale;
}

/**
 * 未确认条目被模型判成和已确认条目重复、却没并入（absorb-new 不并已确认的，只记关系等用户在收件箱裁决）：
 * 它有争议，不注入、不自动转正。用户裁决过的一对关系来源是 user，不在这里。
 */
export function modelDuplicatesOfConfirmed(proj: Pick<Projection, "props" | "relations">): Set<string> {
  const out = new Set<string>();
  for (const rel of proj.relations) {
    if (rel.outcome !== "duplicate" || rel.source === "user") continue;
    const a = proj.props.get(rel.ids[0]);
    const b = proj.props.get(rel.ids[1]);
    if (!a || !b || a.state !== "active" || b.state !== "active" || a.confirmed === b.confirmed) continue;
    out.add(a.confirmed ? b.id : a.id);
  }
  return out;
}

/**
 * 每轮召回的资格（不含项目范围，范围由 recall 按当前目录判）。
 * 主会话：坑、规则、决定，已确认的都行；未确认的只要没争议（§21 2026-10-14 放宽 D3）。
 * 子代理（worker）：未确认的只放有用户原话的规则或决定，撤销过自动转正的不放（D3 原规矩）。
 */
export function recallable(p: Proposition, worker: boolean, modelDuplicates: ReadonlySet<string>): boolean {
  if (p.state !== "active") return false;
  if (p.superseded_draft) return false;
  if (staleBlocked(p)) return false;
  if (isConfirmedCorrection(p)) return true;
  if (!RECALL_KINDS.includes(p.kind)) return false;
  if (p.confirmed) return true;
  if (disputedUnconfirmed(p) || modelDuplicates.has(p.id)) return false;
  if (!worker) return true;
  return (
    (p.kind === "rule" || p.kind === "decision") &&
    (p.basis === "user_directive" || p.basis === "user_confirmed") &&
    p.evidence.some((e) => e.role === "user") &&
    !p.demoted
  );
}
