/** ab brief（设计 §7.1）：开工时注入的全局规则 + 当前项目的坑与规则。只拼文本，不写 stdout、不退出进程。 */
import type { Store } from "./store.ts";
import { visibleThemes } from "./knowledge.ts";
import { SCENES, type KnowledgePoint, type PropKind, type Projection, type Proposition, type Scene, type Theme } from "./l2.ts";
import { isRegistryHome, loadRegistry, resolveProject } from "./registry.ts";
import { active, disputed, short, stalePrefix, TRUST_LABEL } from "./present.ts";
import { staleBlocked, staleWarning, trustOf } from "./visibility.ts";
import { reviewList } from "./expiry.ts";
import { BriefError, briefInboxBlock } from "./inbox.ts";

export { BriefError };

export const BRIEF_MAX_CHARS = 2000;
/** 场景段的硬上限（用户确认规则全列 + 其余条目补位 + 触发器）。 */
export const BRIEF_SCENE_MAX_CHARS = 7000;
/** 场景段里其余条目（非用户确认的规则与坑）沿用原来的字数预算。 */
export const BRIEF_SCENE_REST_MAX_CHARS = 3000;
/** 其余条目每个场景被动注入的条数上限（Progressive Disclosure）。 */
export const BRIEF_SCENE_MAX_RULES = 8;
export const BRIEF_WORKER_GLOBAL_MAX_RULES = 8;
/** 每个项目在一个阶段里最多给这么多字的规则全文；放不下的在按需触发器行留一句线索。 */
const STAGE_PROJECT_RULES_MAX_CHARS = 1000;
/** 按需线索的字数上限：要写到不打开也知道讲什么。 */
const CUE_MAX_CHARS = 40;

const SCENE_LABEL: Record<Scene, string> = { design: "设计", code: "开发", test: "测试", review: "review" };
/** 场景段标题与“放不下”提示的预留字符（只在有场景规则时从通用段预算里扣）。 */
const SCENE_OVERHEAD_RESERVE = 80;
/** 规则段落较多时至少保留的基础字符预算，避免高信号待拍板展开把规则段挤死。 */
const MIN_RULES_BUDGET = 400;

// ---------- brief ----------

function counts(list: Proposition[]): string {
  const n = (k: PropKind) => list.filter((p) => p.kind === k).length;
  return `${n("pitfall")}/${n("rule")}/${n("decision")}`;
}

/** 一个进 brief 的知识要点：全部引用都合格（单 41，plan §8 读路径）。 */
interface PointRow {
  theme: Theme;
  point: KnowledgePoint;
  /** 引用的条目（读时的当前状态，资格和标记都按它们算）。 */
  cites: Proposition[];
  redline: boolean;
  seq: number;
}

/**
 * 要点行头是引用条目的 8 位短 ID：采纳记录（inject_log、答复末尾的"记忆：… (短ID)"）只认条目短 ID，行头写主题 id 会让采纳恒为 0、
 * 后台把常驻记忆降成按需。多个引用写第一条的短 ID，其余短 ID 跟在行尾；行尾再附主题 id 保留下钻入口。
 */
function pointLine(r: PointRow): string {
  const trusts = [...new Set(r.cites.filter((c) => c.confirmed_by && c.confirmed_by !== "user").map((c) => TRUST_LABEL[c.confirmed_by!]))];
  const trust = trusts.length ? `（${trusts.join("、")}）` : "";
  const conds = r.point.conditions.length ? `（条件：${r.point.conditions.map((c) => c.replace(/\s+/g, " ").trim()).join("；")}）` : "";
  const stale = r.cites.find((c) => staleWarning(c));
  const marks = [...new Set(r.cites.map((c) => disputed(c)))].join("");
  const others = r.cites.slice(1).map((c) => `[${short(c.id)}]`);
  const also = others.length ? `（另见 ${others.join(" ")}）` : "";
  return `- [${short(r.cites[0].id)}] ${stale ? stalePrefix(stale) : ""}${r.point.text.split(/\n+/).map((s) => s.trim()).filter(Boolean).join(" / ")}${conds}${trust}${marks}${also}（主题 ${r.theme.id}）\n`;
}

/** 排一段的候选：要点和没被任何合格要点引用的条目放进同一个队列。 */
interface Candidate {
  redline: boolean;
  minScenes: number;
  seq: number;
  line: string;
  ids: string[];
}

/** 条目的单行候选（包含红线、场景数、序号，供统一排序）。 */
function rowCandidate(p: Proposition): Candidate {
  // §12.6.7 T1：不是用户确认的条目标出转正来源；没标的就是用户确认过的（见 TRUST_LEGEND）
  const trust = p.confirmed_by && p.confirmed_by !== "user" ? `（${TRUST_LABEL[p.confirmed_by]}）` : "";
  const line = `- [${short(p.id)}] ${stalePrefix(p)}${p.text.split(/\n+/).map((s) => s.trim()).filter(Boolean).join(" / ")}${trust}${disputed(p)}\n`;
  return { redline: p.redline, minScenes: p.scenes.length, seq: p.seq, line, ids: [p.id] };
}

const byCandidateOrder = (bySpecificity: boolean) => (a: Candidate, b: Candidate): number =>
  (Number(b.redline) - Number(a.redline)) || (bySpecificity ? (a.minScenes - b.minScenes) || (b.seq - a.seq) : b.seq - a.seq);

/**
 * 换行（含连续空白行）压成 " / "，不丢后半段。要点和条目合成一个候选队列，统一按红线 → （bySpecificity 时）最少场景数 → seq 排，
 * 再吃条数和字数预算：普通要点挤不掉红线规则；放不下的候选只计一次 hidden。
 * covered 是所有合格要点引用的条目：它们以要点出现，不再单独成行。
 */
function lines(list: Proposition[], kinds: PropKind[], budget: number, used: string[], maxItems = Infinity, bySpecificity = false, points: PointRow[] = [], covered: ReadonlySet<string> = new Set()): { text: string; hidden: number } {
  const rowCands = list
    .filter((p) => kinds.includes(p.kind) && !covered.has(p.id))
    .map(rowCandidate);
  const pointCands = points.map((r): Candidate => ({ redline: r.redline, minScenes: Math.min(...r.cites.map((c) => c.scenes.length)), seq: r.seq, line: pointLine(r), ids: r.cites.map((c) => c.id) }));
  const queue = [...pointCands, ...rowCands].sort(byCandidateOrder(bySpecificity));
  let text = "";
  let shown = 0;
  let hidden = 0;
  for (const c of queue) {
    if (shown >= maxItems || text.length + c.line.length > budget) { hidden++; continue; }
    text += c.line;
    shown++;
    used.push(...c.ids);
  }
  return { text, hidden };
}

/**
 * 知识要点（单 41）：逐要点按读时的引用条目当前状态判资格——引用都在本次 brief 能出现的条目里才进；
 * 混了合格与不合格依据的要点不进，其中合格的条目照常以原文出现。要点归到引用里最靠后（最具体）的一段，项目坑不会落到全局段下。
 * 返回每段的要点，和所有合格要点引用的条目（它们不再单独成行）。
 */
function eligiblePoints(proj: Projection, sectionOf: ReadonlyMap<string, number>, sectionCount: number): { pointsFor: PointRow[][]; covered: Set<string> } {
  const pointsFor: PointRow[][] = Array.from({ length: sectionCount }, () => []);
  const covered = new Set<string>();
  const seen = new Set<string>();
  for (const theme of visibleThemes(proj)) {
    for (const point of theme.knowledge?.points ?? []) {
      if (!point.cites.length || !point.cites.every((id) => sectionOf.has(id))) continue;
      for (const id of point.cites) covered.add(id);
      const key = `${point.cites.join(",")}|${point.text}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const cites = point.cites.map((id) => proj.props.get(id)!);
      pointsFor[Math.max(...point.cites.map((id) => sectionOf.get(id)!))].push({ theme, point, cites, redline: cites.some((c) => c.redline), seq: Math.max(...cites.map((c) => c.seq)) });
    }
  }
  return { pointsFor, covered };
}

const CLOSE = "\n</agentbrain>\n";

/** 用户确认过的规则：场景里必须送到的那一类。 */
export const isUserRule = (p: Proposition): boolean => p.kind === "rule" && trustOf(p) === "user";

/** pm 目录按场景列规则且没指明项目时末尾一行：各项目该场景没列出的条数（rows 已经是该场景要计数的条目）。 */
export function unlistedProjectsLine(rows: readonly Proposition[], projectNames: readonly { id: string; name: string }[], how: string): string {
  const per = projectNames.flatMap((proj) => {
    const n = rows.filter((p) => p.project_id === proj.id).length;
    return n ? [`${proj.name} ${n} 条`] : [];
  });
  return per.length ? `各项目自己的规则没列：${per.join("、")}；${how}` : "";
}

/** 场景段：先列用户确认的规则（不受 8 条上限），再用原 8 条 / 3000 字预算补其余条目；整段硬上限 7000 字，放不下的用户规则从 dropped 交回去写成线索。 */
function buildSceneSection(
  sceneRows: Proposition[],
  sceneTitle: string,
  scenes: Scene[],
  rawTrigger: string,
  points: PointRow[],
  used: string[],
): { text: string; note: string; dropped: Proposition[] } {
  const triggerCost = rawTrigger ? rawTrigger.length + 2 : 0;
  const hardBudget = Math.max(0, BRIEF_SCENE_MAX_CHARS - sceneTitle.length - 1 - triggerCost - SCENE_OVERHEAD_RESERVE);
  const userRules = sceneRows.filter(isUserRule);
  const userRuleIds = new Set(userRules.map((p) => p.id));
  const restRows = sceneRows.filter((p) => !userRuleIds.has(p.id));
  const scenePoints = points.filter((r) => !r.cites.some((c) => userRuleIds.has(c.id)));
  const sceneCovered = new Set(scenePoints.flatMap((r) => r.cites.map((c) => c.id)));
  let text = "";
  let usedLen = 0;
  const shown = new Set<string>();
  for (const c of userRules.map(rowCandidate).sort(byCandidateOrder(true))) {
    if (usedLen + c.line.length > hardBudget) continue;
    text += c.line;
    usedLen += c.line.length;
    c.ids.forEach((id) => shown.add(id));
  }
  used.push(...shown);
  const restBudget = Math.min(
    Math.max(0, BRIEF_SCENE_REST_MAX_CHARS - sceneTitle.length - 1 - SCENE_OVERHEAD_RESERVE - triggerCost),
    Math.max(0, hardBudget - usedLen),
  );
  const got = lines(restRows, ["rule", "pitfall"], restBudget, used, BRIEF_SCENE_MAX_RULES, true, scenePoints, sceneCovered);
  text += got.text;
  return {
    text: text ? sceneTitle + "\n" + text.trimEnd() : "",
    note: got.hidden ? `场景还有 ${got.hidden} 条放不下，用 ab search --scene ${scenes.join(",")} 查。` : "",
    dropped: userRules.filter((p) => !shown.has(p.id)),
  };
}

/** brief 的一个通用段：rows 是范围内该段的全部已确认候选，带场景的由场景段接走。 */
interface Section {
  title: string;
  rows: Proposition[];
  kinds: PropKind[];
  maxItems?: number;
}

/** 只在范围里有自动转正的条目时才多这一行（算进固定预算，所以尽量短；哪种来源出现了才解释哪种）。 */
export function trustLegend(rows: readonly Proposition[]): string | null {
  const code = rows.some((p) => p.confirmed_by === "code");
  const corr = rows.some((p) => p.confirmed_by === "corroboration");
  const adopt = rows.some((p) => p.confirmed_by === "adoption");
  if (!code && !corr && !adopt) return null;
  return `没标注的条目是用户确认过的${code ? "；标（代码核验）的由模型核对代码后转正，没有人确认过" : ""}${corr ? "；标（跨会话印证）的是用户在多个会话里说过" : ""}${adopt ? "；标（实盘采纳）的是多次检索或注入后被实际采纳转正" : ""}。`;
}

/**
 * 超出项目全文预算的用户规则（交给触发器行）。预算按规则原文算，不含编号和标记。通用规则写在阶段技能里，ab 这边只留项目规则，每个项目单独算预算；
 * 场景少的、新的优先给全文。全局规则和红线照给全文，不占预算。
 */
export function overflowStageRules(rows: readonly Proposition[]): Proposition[] {
  const room = new Map<string, number>();
  const overflow: Proposition[] = [];
  const projectRules = rows
    .filter((p) => isUserRule(p) && p.project_id !== null && !p.redline)
    .sort((a, b) => a.scenes.length - b.scenes.length || b.seq - a.seq);

  for (const p of projectRules) {
    const left = room.get(p.project_id!) ?? STAGE_PROJECT_RULES_MAX_CHARS;
    if (p.text.length > left) overflow.push(p);
    else room.set(p.project_id!, left - p.text.length);
  }
  return overflow;
}

/** 一条按需条目的线索：触发词，没有就用原句的第一句。 */
function cueOf(p: Proposition, trigger: string): string {
  const cleaned = trigger.replace(/\s+/g, " ").replace(/^当/, "").replace(/时[。.]?$/, "").trim();
  const chars = [...(cleaned || p.text.replace(/\s+/g, " ").trim().split(/[。！？!?]|\.(?=\s|$)/)[0])];
  return chars.length > CUE_MAX_CHARS ? chars.slice(0, CUE_MAX_CHARS).join("") + "…" : chars.join("");
}

/** 触发行里别的按需条目最多补到几条。 */
const SCENE_TRIGGER_FILL = 6;

/**
 * 当前范围的按需（on_demand）和放不下全文的场景条目拼成一行触发器。用户确认的规则排在前面、全列，没有触发词就用原句第一句当线索；
 * 其余只列带触发词的，补到 6 条。一条都没有时返回空串。
 */
export function buildSceneTriggerLine(onDemandInScope: readonly Proposition[], scenes: readonly Scene[]): string {
  const triggerOf = (p: Proposition): string => p.trigger ?? p.value?.scenario ?? "";
  const matched = onDemandInScope
    .filter((p) => p.scenes.some((s) => scenes.includes(s)))
    .sort((a, b) => (a.scenes.length - b.scenes.length) || (b.seq - a.seq));
  const userRules = matched.filter(isUserRule);
  const fill = matched.filter((p) => !isUserRule(p) && triggerOf(p)).slice(0, Math.max(0, SCENE_TRIGGER_FILL - userRules.length));
  const cues = [...userRules, ...fill].map((p) => `[${short(p.id)}] ${cueOf(p, triggerOf(p))}`);
  return cues.length ? `按需触发器（命中场景先 ab get <id>）：${cues.join("；")}。` : "";
}

/** 冲突汇总（§8.13.7）：只数与本次 brief 范围（全局 + 当前项目）有关的冲突对，
 *  报对数和最老天数，不查 inject_log（那是 ab status 的事，brief 每轮都跑，不为它多打数据库）。 */
export function conflictReminder(store: Store, projectName: string | undefined, now: Date = new Date()): string | null {
  const proj = store.project();
  if (!proj.conflict_pairs.length) return null;
  const pid = projectName ? store.listProjects().find((p) => p.name === projectName)?.id : undefined;
  const inScope = (id: string): boolean => {
    const p = proj.props.get(id);
    if (!p) return false;
    if (p.project_id === null) return true;
    return pid !== undefined && p.project_id === pid;
  };
  let n = 0;
  let oldest = 0;
  for (const pair of proj.conflict_pairs) {
    if (!pair.ids.some(inScope)) continue;
    n++;
    oldest = Math.max(oldest, Math.floor((now.getTime() - Date.parse(pair.ts)) / 86_400_000));
  }
  if (!n) return null;
  return `冲突 ${n} 对未解决（最老 ${oldest} 天）：ab get 看双方，ab archive 错的一条；ab inbox --kind conflict 看清单。`;
}

/** 到期复审汇总（§8.14）：只数与本次 brief 范围有关的到期未确认条目。
 *  用 ownClock（默认时钟，只看条目自身字段，不读 transcript 文件），brief 每轮都跑不能为它还文件。 */
export function expiryReminder(store: Store, projectName: string | undefined, now: Date = new Date()): string | null {
  const proj = store.project();
  const pid = projectName ? store.listProjects().find((p) => p.name === projectName)?.id : undefined;
  const inScope = (id: string): boolean => {
    const p = proj.props.get(id);
    if (!p) return false;
    if (p.project_id === null) return true;
    return pid !== undefined && p.project_id === pid;
  };
  const due = reviewList(proj.props.values(), store.used(), now).filter((d) => inScope(d.prop.id));
  if (!due.length) return null;
  const oldest = Math.max(...due.map((d) => d.overdueDays));
  return `到期未复审 ${due.length} 条（最老超期 ${oldest} 天）：ab review 看清单，ab confirm 留用，ab review --archive 归档。`;
}

export function staleReminder(store: Store, projectName: string | undefined, worker = false): string | null {
  const pid = projectName ? store.listProjects().find(p => p.name === projectName)?.id : undefined;
  const n = active(store).filter(p => staleWarning(p) && (p.project_id === null
    ? !worker || (p.for_workers && p.kind === "rule")
    : p.project_id === pid && (!worker || p.kind === "rule" || p.kind === "pitfall"))).length;
  return n ? `与代码不符 ${n} 条（待用户核实）：ab inbox --kind stale 看清单，ab verify <id> 重核，ab confirm <id> 保留。` : null;
}

function fitInboxBlock(inbox: string, cap: number): string | null {
  if (inbox.length <= cap) return inbox;
  const rows = inbox.split("\n");
  if (rows.length < 2) return null;
  const kept = [rows[0]];
  let len = rows[0].length;
  for (let i = 1; i < rows.length; i++) {
    if (len + 1 + rows[i].length > cap) break;
    kept.push(rows[i]);
    len += 1 + rows[i].length;
  }
  return kept.length > 1 ? kept.join("\n") : null;
}

/** 什么时候该先搜（§11.5 (i)，2026-10-16 用户批准）。算在固定部分里：超预算时先截条目，不截这行。主会话和子代理都给。 */
export const SEARCH_HINT = "遇到这几类情况先 ab search <关键词> 再动手：用户提到\"上次/之前/我们定过\"；要改不熟悉的模块或配置；报错看不出原因；要做设计取舍。看一条的来龙去脉用 ab get。";

/** 正文预算 = 上限减掉开头、各段标题、结尾提示。各段再按原比例（均分）分。 */
function contentBudgets(fixed: string[], titles: string[], cap = BRIEF_MAX_CHARS): number[] {
  const n = fixed.length + titles.length;
  const fixedLen =
    fixed.reduce((s, p) => s + p.length, 0) +
    titles.reduce((s, t) => s + t.length + 1, 0) +
    Math.max(0, n - 1) +
    CLOSE.length;
  const total = Math.max(0, cap - fixedLen);
  const each = titles.length ? Math.floor(total / titles.length) : 0;
  return titles.map(() => each);
}

/** used（可选）收集实际输出的条目 id，供到期复审记"最近被注入"。scenes 是 --scene 给的场景（§11.10）。 */
export function brief(store: Store, cwd: string, projectName: string | undefined, worker: boolean, used: string[] = [], scenes: Scene[] = []): string {
  const allActive = active(store).filter(p => !staleBlocked(p) && !p.superseded_draft);
  const all = allActive.filter((p) => !p.on_demand);
  const allOnDemand = allActive.filter((p) => p.on_demand && p.confirmed && !p.redline);
  const global = all.filter((p) => p.project_id === null);
  const pending: Proposition[] = [];

  const named = projectName ? loadRegistry().find((e) => e.name === projectName) : undefined;
  if (projectName && !named) throw new BriefError(`清单里没有项目: ${projectName}`);
  const here = resolveProject(cwd);
  const project = named ? { name: named.name } : here;
  const inPm = isRegistryHome(cwd);

  let head = "";
  const before: string[] = [];
  const after: string[] = [];
  const sections: Section[] = [];
  // 场景筛选前先定范围（§11.10）：这里放范围内所有被动条目（含未确认、带场景、全部种类，排除 on_demand）。
  // 索引行按它数，所以决定和事实也算；进不进 brief 由各段的 kinds 决定。
  let scopeAll: Proposition[] = [];
  let onDemandInScope: Proposition[] = [];
  let noteFor = (n: number) => `还有 ${n} 条放不下，用 ab search 查。`;
  // pm 目录且没指明项目：按场景列规则只给全局规则，项目规则一条不给，末尾列各项目条数（07 单）
  const sceneOnlyGlobal = inPm && !projectName && scenes.length > 0;
  let sceneScopeHint = "";

  if (worker) {
    if (sceneOnlyGlobal) {
      head = '<agentbrain scope="pm" worker>';
      const rules = global.filter((p) => p.kind === "rule" && p.for_workers);
      scopeAll = rules;
      onDemandInScope = allOnDemand.filter((p) => p.project_id === null && p.for_workers && p.kind === "rule");
      pending.push(...rules.filter((p) => !p.confirmed));
      sections.push({ title: "全局规则（子代理也要看）：", rows: rules.filter((p) => p.confirmed), kinds: ["rule"], maxItems: BRIEF_WORKER_GLOBAL_MAX_RULES });
    } else {
      if (!project) throw new BriefError("--worker 需要已登记项目：在项目目录里运行，或给出项目名");
      const pid = store.ensureProject(project.name);
      const mine = all.filter((p) => p.project_id === pid);
      head = `<agentbrain project="${project.name}" worker>`;
      const rules = global.filter((p) => p.kind === "rule" && p.for_workers);
      // 索引只数子代理看得见的：全局那侧只有 for_workers 规则会进子代理 brief（§11.10.2），全局坑不进
      scopeAll = [...rules, ...mine];
      onDemandInScope = allOnDemand.filter((p) => (p.project_id === null ? p.for_workers && p.kind === "rule" : p.project_id === pid));
      pending.push(...rules.filter((p) => !p.confirmed));
      pending.push(...mine.filter((p) => (p.kind === "pitfall" || p.kind === "rule") && !p.confirmed));
      sections.push(
        { title: "全局规则（子代理也要看）：", rows: rules.filter((p) => p.confirmed), kinds: ["rule"], maxItems: BRIEF_WORKER_GLOBAL_MAX_RULES },
        {
          title: `${project.name} 的坑与规则（最近在前；与现场证据冲突时信现场）：`,
          rows: mine.filter((p) => p.confirmed),
          kinds: ["pitfall", "rule"],
        },
      );
    }
  } else if (inPm && !projectName) {
    head = '<agentbrain scope="pm">';
    const idByName = new Map(store.listProjects().map((p) => [p.name, p.id]));
    const pmId = idByName.get("pm");
    const pm = sceneOnlyGlobal ? [] : all.filter((p) => p.project_id === pmId);
    scopeAll = [...global, ...pm];
    onDemandInScope = sceneOnlyGlobal ? allOnDemand.filter((p) => p.project_id === null) : allOnDemand.filter((p) => p.project_id === null || p.project_id === pmId);
    pending.push(...global.filter((p) => (p.kind === "rule" || p.kind === "pitfall") && !p.confirmed));
    sections.push({ title: "全局规则与坑（最近在前）：", rows: global.filter((p) => p.confirmed), kinds: ["rule", "pitfall"] });
    const pmRows = pm.filter((p) => p.confirmed && (p.kind === "rule" || p.kind === "pitfall"));
    if (pmRows.length) sections.push({ title: "pm 的坑与规则（最近在前）：", rows: pmRows, kinds: ["rule", "pitfall"] });
    // 概况只给主会话一个方向，一行列完、空项目不列，预算留给规则（2000 字上限里逐行列 17 个项目曾挤到只剩 4 条规则）。
    const overview = loadRegistry()
      .filter((e) => e.path)
      .flatMap((e) => {
        const mine = all.filter((x) => x.project_id === idByName.get(e.name));
        if (!sceneOnlyGlobal) pending.push(...mine.filter((x) => !x.confirmed));
        const counted = counts(mine.filter((x) => x.confirmed));
        return counted === "0/0/0" ? [] : [`${e.name} ${counted}`];
      });
    if (overview.length) after.push(`各项目概况（已确认的坑/规则/决定，全为 0 的不列）：${overview.join("、")}`);
    noteFor = (n) => `${pmRows.length ? "全局和 pm" : "全局"}还有 ${n} 条放不下，用 ab search --all 查。`;
  } else if (project) {
    const pid = store.ensureProject(project.name);
    const mine = all.filter((p) => p.project_id === pid);
    head = `<agentbrain project="${project.name}">`;
    scopeAll = [...global, ...mine];
    onDemandInScope = allOnDemand.filter((p) => p.project_id === null || p.project_id === pid);
    pending.push(...global.filter((p) => (p.kind === "rule" || p.kind === "pitfall") && !p.confirmed));
    pending.push(...mine.filter((p) => !p.confirmed));
    sections.push(
      { title: "全局规则与坑：", rows: global.filter((p) => p.confirmed), kinds: ["rule", "pitfall"] },
      {
        title: `${project.name} 的坑与规则（最近在前；与现场证据冲突时信现场）：`,
        rows: mine.filter((p) => p.confirmed),
        kinds: ["pitfall", "rule"],
      },
    );
    const decisions = mine.filter((p) => p.kind === "decision" && p.confirmed).length;
    const notes = mine.filter((p) => p.kind === "note" && p.confirmed).length;
    after.push(`决定 ${decisions} 条、事实 ${notes} 条：用 ab search 查，ab get 看当时的讨论。`);
  } else {
    head = '<agentbrain scope="unregistered">';
    scopeAll = global;
    onDemandInScope = allOnDemand.filter((p) => p.project_id === null);
    before.push("当前目录不是已登记项目，只给出全局记忆。");
    pending.push(...global.filter((p) => (p.kind === "rule" || p.kind === "pitfall") && !p.confirmed));
    sections.push({ title: "全局规则与坑：", rows: global.filter((p) => p.confirmed), kinds: ["rule", "pitfall"] });
  }

  if (sceneOnlyGlobal) {
    const rows = allActive.filter((p) => isUserRule(p) && p.scenes.some((s) => scenes.includes(s)));
    const workerFlag = worker ? "--worker " : "";
    sceneScopeHint = unlistedProjectsLine(rows, store.listProjects(), `用 ab brief <项目> ${workerFlag}--scene ${scenes.join(",")} 看`);
  }

  // 带场景的条目改走场景段，各通用段只留不分场景的（§11.10，2026-12-01 起坑也能带场景）
  const generalRows = (s: Section): Proposition[] => s.rows.filter((p) => !p.scenes.length);
  const sceneTitle = scenes.length ? `场景规则与坑（${scenes.map((s) => SCENE_LABEL[s]).join("、")}）：` : "";
  const allSceneRows = scenes.length
    ? sections.flatMap((s) => s.rows.filter((p) => s.kinds.includes(p.kind) && p.scenes.some((x) => scenes.includes(x))))
    : [];
  const overflow = overflowStageRules(allSceneRows);
  const sceneRows = allSceneRows.filter((p) => !overflow.includes(p));
  if (scenes.length) head = head.slice(0, -1) + ` scene="${scenes.join(",")}">`;
  else {
    // 没给场景时只多一行索引（同一范围、全部种类计数；0 条的场景不列）
    const indexed = scopeAll.filter((p) => p.confirmed);
    const per = SCENES.map((s) => [SCENE_LABEL[s], indexed.filter((p) => p.scenes.includes(s)).length] as const).filter(([, n]) => n > 0);
    if (per.length) before.push(`场景条目：${per.map(([label, n]) => `${label} ${n}`).join(" / ")} 条；进入该场景先 ab search --scene <场景>`);
  }

  const tails = [
    worker
      ? `你是被派活的子代理：不写记忆，后台会从会话里自动抽取。\n${SEARCH_HINT}`
      : `干活时不用记记忆，后台会从会话里自动抽取；只有用户明确要你记时才用 ab remember --confirmed。\n${SEARCH_HINT}`,
  ];
  const auto = pending.filter((p) => p.origin === "extract" || p.origin === "auto").length;
  if (pending.length && !worker)
    tails.push(
      auto
        ? `另有 ${pending.length} 条未确认（其中自动沉淀 ${auto} 条，ab search 可见）。用户明确说认可才执行 ab confirm <id>，不要自己确认。`
        : `另有 ${pending.length} 条 agent 自记未确认（ab search 可见）。用户明确说认可才执行 ab confirm <id>，不要自己确认。`,
    );

  const legend = trustLegend([...sections.flatMap((s) => generalRows(s).filter((p) => s.kinds.includes(p.kind))), ...sceneRows]);
  if (legend) before.push(legend);
  const candidates = sections.reduce((n, s) => n + generalRows(s).filter((p) => s.kinds.includes(p.kind)).length, 0);
  const noteReserve = candidates > 0 ? noteFor(candidates) : "";
  // 冲突提醒和到期摘要算进固定预算，跟 SEARCH_HINT 同级：超预算时先截条目，不截这行（§8.13.7、§8.14）。
  const conflict = conflictReminder(store, project?.name);
  if (conflict) tails.push(conflict);
  const expiry = expiryReminder(store, project?.name);
  if (expiry) tails.push(expiry);
  const stale = staleReminder(store, project?.name, worker);
  if (stale) tails.push(stale);
  // 场景段有单独预算；标题和提示的字符从通用段预算里扣，两段加起来不超总上限。
  const sceneReserve = sceneRows.length ? sceneTitle.length + 1 + SCENE_OVERHEAD_RESERVE : 0;
  const titles = sections.map((s) => s.title);
  const baseFixed = [head, ...before, ...after, ...(noteReserve ? [noteReserve] : []), ...(sceneScopeHint ? [sceneScopeHint] : []), ...tails];
  if (!worker) {
    const pmScope = inPm && !projectName;
    const inbox = briefInboxBlock(store, pmScope ? undefined : project?.name, pmScope);
    if (inbox) {
      const baseAvail = contentBudgets(baseFixed, titles, BRIEF_MAX_CHARS - sceneReserve).reduce((a, b) => a + b, 0);
      const minRules = sections.some((s) => generalRows(s).length > 0) ? Math.min(MIN_RULES_BUDGET, Math.floor(baseAvail / 2)) : 0;
      const inboxCap = Math.max(0, baseAvail - minRules - 1);
      const fitted = fitInboxBlock(inbox, inboxCap);
      if (fitted) tails.push(fitted);
    }
  }
  const budgets = contentBudgets(
    [head, ...before, ...after, ...(noteReserve ? [noteReserve] : []), ...(sceneScopeHint ? [sceneScopeHint] : []), ...tails],
    titles,
    BRIEF_MAX_CHARS - sceneReserve,
  );
  let hidden = 0;
  const body: string[] = [];
  const sectionOf = new Map<string, number>();
  sections.forEach((s, i) => generalRows(s).filter((p) => s.kinds.includes(p.kind)).forEach((p) => { if (!sectionOf.has(p.id)) sectionOf.set(p.id, i); }));
  sceneRows.forEach((p) => { if (!sectionOf.has(p.id)) sectionOf.set(p.id, sections.length); });
  const { pointsFor, covered } = eligiblePoints(store.project(), sectionOf, sections.length + 1);
  sections.forEach((s, i) => {
    const got = lines(generalRows(s), s.kinds, budgets[i] ?? 0, used, s.maxItems, false, pointsFor[i], covered);
    hidden += got.hidden;
    if (got.text) body.push(s.title + "\n" + got.text.trimEnd());
  });
  let sceneNote = "";
  let max = BRIEF_MAX_CHARS + (scenes.length ? BRIEF_SCENE_MAX_CHARS : 0);
  const cueRows = [...onDemandInScope, ...overflow];
  let sceneTrigger = scenes.length ? buildSceneTriggerLine(cueRows, scenes) : "";
  if (sceneRows.length) {
    const got = buildSceneSection(sceneRows, sceneTitle, scenes, sceneTrigger, pointsFor[sections.length], used);
    if (got.text) body.push(got.text);
    sceneNote = got.note;

    if (got.dropped.length) {
      sceneTrigger = buildSceneTriggerLine([...cueRows, ...got.dropped], scenes);
      max += sceneTrigger.length; // 线索不能被末尾截断吃掉
    }
  }
  const note = hidden ? noteFor(hidden) : "";
  const parts = [head, ...before, ...body, ...after, ...(note ? [note] : []), ...(sceneNote ? [sceneNote] : []), ...(sceneTrigger ? [sceneTrigger] : []), ...tails, ...(sceneScopeHint ? [sceneScopeHint] : [])];
  let out = parts.filter(Boolean).join("\n") + CLOSE;
  if (out.length > max) out = out.slice(0, max - 40) + "\n…已截断，用 ab search 查。\n</agentbrain>\n";
  // markUsed / inject_log 只记最终真出现的条目（硬截断兜底时可能丢掉尾部几条）
  const kept = used.filter((id) => out.includes(`[${short(id)}]`));
  used.length = 0;
  used.push(...kept);
  return out;
}
