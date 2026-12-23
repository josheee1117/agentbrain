/**
 * L2 合同（设计 §5.3、§9.1、§19.4）：L1 事件体、投影出的 Proposition，以及投影函数本身。
 * 这里是这些形状的唯一来源；未冻结的 facets、组合视图、projector version 见 §21 2026-10-10 切片 2 条目。
 */
import { createHash } from "node:crypto";

import { sanitize, secretKinds } from "./sanitize.ts";

export type PropKind = "rule" | "decision" | "pitfall" | "note";
export type EventKind = "remember" | "archive" | "reactivate" | "confirm" | "purge" | "evidence" | "verify" | "relate" | "unconfirm" | "tag" | "stage" | "curate" | "detail" | "revert" | "member" | "derive";
/** 本版本认识的事件种类。不在这里的种类不改任何条目，只计数（§12.6.1）。 */
const KNOWN_KINDS: ReadonlySet<string> = new Set<EventKind>(["remember", "archive", "reactivate", "confirm", "purge", "evidence", "verify", "relate", "unconfirm", "tag", "stage", "curate", "detail", "revert", "member", "derive"]);

/** 谁、在哪台机器上写的（§12.6.2）。不是身份认证：操作系统登录名和主机名。旧事件两项都是 null。 */
export interface Who {
  actor: string | null;
  machine: string | null;
}

export const KIND_LABEL: Record<PropKind, string> = { rule: "规则", decision: "决定", pitfall: "坑", note: "事实" };

/** §8.11.2：详情正文只给决定、事实、坑（规则必须一行说清）。 */
export const BODY_KINDS: readonly PropKind[] = ["decision", "note", "pitfall"];
export const BODY_MAX_CHARS = 40000;
export const ALTERNATIVES_MAX = 5;
export const ALTERNATIVE_FIELD_MAX_CHARS = 200;
export const ANCHORS_MAX = 5;
export type Host = "claude" | "codex" | "pi" | "opencode" | "agy";
/** 只表示条目还在不在用；可信程度另看 confirmed / confirmed_by（visibility.ts 的 trustOf）。候选区已去掉（§8.8）。 */
export type PropState = "active" | "archived" | "superseded";
/** 价值标准的标记（v3 第 1 阶段只打标记、不丢弃，交给审稿人）。 */
export type ValueFlag = "no_scenario" | "phase" | "findable" | "narrative" | "project_unresolved" | "body_dropped" | "alternatives_dropped" | "evidence_truncated";
/** 场景（§11.10）：规则按设计 / 开发 / 测试 / review 打标签，开工只加载当前场景的。封闭四值，空表示不分场景。 */
export const SCENES = ["design", "code", "test", "review"] as const;
export type Scene = (typeof SCENES)[number];

export interface SourcePointer {
  host: Host | null;
  session_id: string | null;
  transcript: string | null; // transcript 文件；ephemeral 会话为 null
  anchor: string | null; // 记忆时的定位点：pi entry id / claude uuid / codex ordinal
  summary: string; // 一句话：讨论了什么
  /** 主会话转记子代理汇报时，记录当时的主会话。 */
  relayed_by?: { host: Host; session_id: string | null } | null;
}

/** 切片 3：这条记忆从哪种依据抽出来（§8.2）。user_* 必须引用户原话，observed_failure 必须引工具输出。 */
export type Basis = "user_directive" | "user_confirmed" | "observed_failure" | "agent_inference";
export type Origin = "manual" | "extract" | "import" | "curate" | "auto";
/** 从外部知识库导入的出处（§21 2026-10-13 Pensieve 导入）：原文件路径与内容哈希，重导时据此判断是否变更。 */
export interface ImportRef {
  system: "pensieve";
  id: string;
  path: string;
  sha256: string;
  /** 同一内容在其他仓库的副本路径。 */
  also?: string[];
}
/** 抽取器判定的与已有记忆的关系（§9.4.4）。 */
export type RelationType = "new" | "duplicate" | "refines" | "conflicts" | "supersedes" | "unsure";
/** 谁让这条转正：用户、代码核验、跨会话印证、实盘采纳。旧数据缺字段按用户。 */
export type ConfirmedBy = "user" | "code" | "corroboration" | "adoption";

/**
 * transcript 里的证据坐标（§13.3）。quote 是逐字核对、过滤密钥之后实际算哈希的那段原话（§8.11.2），
 * 不变量 sha256(quote) === quote_sha256；旧事件只留哈希，投影出不带 quote 的引用。
 * said_at 是这段原话所在轮的时间，没有就缺省（不拿条目的 said_at 代替）。
 */
export interface EvidenceRef {
  anchor: string;
  role: "user" | "assistant" | "tool";
  quote_sha256: string;
  quote?: string;
  said_at?: string;
}

/** 讨论时否定掉的方案（§8.11.2）。evidence 指向本条 evidence[] 的下标；手写没有原话可指，缺省。 */
export interface Alternative {
  option: string;
  rejected_because: string;
  evidence?: number;
}

/** 代码证据：仓库内相对路径 + 行号，或一个 commit。quote 是核对过的原文片段（已脱敏，≤200 字）。 */
export type CodeRef =
  | { path: string; line_start: number; line_end: number; quote: string }
  | { commit: string; quote: string };

export interface ModelProvenance {
  model?: string;
  prompt_version?: string;
}

export interface ModelOutput {
  event_id: string;
  kind: "remember" | "evidence" | "relate" | "verify";
  model: string | null;
  prompt_version: string | null;
}

export interface RememberBody extends ModelProvenance {
  kind: PropKind;
  text: string;
  why?: string;
  source: SourcePointer;
  /** 子代理也要看。只对全局记忆有意义（§11.1）。 */
  for_workers?: boolean;
  /** 用户明确要求记的为 true。旧数据可缺，投影时缺字段按已确认。 */
  confirmed: boolean;
  /** 这条是对某条已有记忆的纠正。只有本条已确认时才会把目标标成 superseded。 */
  supersedes?: string;
  /** 以下为切片 3 自动沉淀的字段；手工 remember 缺省。 */
  origin?: Origin;
  basis?: Basis;
  trigger?: string;
  evidence?: EvidenceRef[];
  window_id?: string;
  relation?: { type: RelationType; target: string | null };
  /** 第 1 层没判定关系（§9.4.4 pending）。第 2 层 relate 判出确定关系即解除；判 unsure 后只有用户能解除（§21 2026-10-13）。 */
  unreconciled?: boolean;
  /** 导入条目的出处（origin=import）。 */
  import_ref?: ImportRef;
  /** 预计有效天数（抽取器可建议）；缺省按种类给默认值，见 expiry.ts。 */
  valid_days?: number;
  /** 证据原话的时间（抽取时取证据所在轮的时间）。重跑抽取不会改它，到期复审从这里起算。 */
  said_at?: string;
  /** 指导 agent 怎么干活的偏好（汇报方式、语气、工作流）。已确认的全局偏好每轮常驻注入（§21 2026-10-14 价值审计 C）。 */
  guidance?: boolean;
  /** 按需检索条目：保持已确认与可检索，但不进被动 brief 注入。 */
  on_demand?: boolean;
  /** 永久安全红线（红线档，§10.3）：豁免使用率衰减降级与超期归档，必须常驻（上限 15 条）。 */
  redline?: boolean;
  /** 场景标签（§11.10）：2026-12-01 起四种 kind 都能打。空/缺省表示不分场景。 */
  scenes?: Scene[];
  /** 旧版本（v3 候选区，§8.8 前）写下的候选标记。投影时忽略：条目照常是有效的未确认条目。 */
  candidate?: boolean;
  /** 旧版本 ab remember --direct 写下的标记（候选区去掉后不再写，也不再读）。 */
  direct?: boolean;
  /** ab curate 改写生成的新条目：哪次运行、改写的是哪条（--undo 在报告没落盘时从 L1 找回）。 */
  curate?: { run: string; of: string };
  /** 话题结束时一步式沉淀写的条目（§8.6）：哪次运行、哪个话题窗口、怎么触发的、窗口定位点起止、提示词版本、模型。ab work --undo 据 run 从 L1 找回。 */
  topic?: TopicProvenance;
  /** 抽取器给的价值字段与校验标记（v3 第 1 阶段只记录）。 */
  value?: { scenario?: string; durability?: "permanent" | "phase" | "exploration"; findable?: boolean; flags: ValueFlag[]; session_project?: string };
  /** 详情正文（§8.11.2）：决定、事实、坑能带，正文仍是一行标题。上限 BODY_MAX_CHARS，不截断。 */
  body?: string;
  /** 讨论时否定掉的方案（§8.11.2）：只有决定能带。 */
  alternatives?: Alternative[];
  /** 代码路径锚点（§9.7.7）：仓内相对路径或 <repo>:<relpath>，最多 ANCHORS_MAX 个。 */
  anchors?: string[];
  /** 写锚点时解析出的基准提交 SHA。 */
  anchor_head?: string;
}

/** detail 事件：给已有条目补上原来没有的详情（§8.11.2）。不换 id、不改确认状态和关联。 */
export interface DetailBody {
  body?: string;
  alternatives?: Alternative[];
}

export interface TopicProvenance {
  run: string;
  window_id: string;
  trigger: "idle" | "compact" | "session_end";
  /** 窗口起点（不含，上一个处理进度）与终点定位点：Claude 消息 uuid、Codex 行序号、Pi 条目 id。 */
  from: string | null;
  to: string;
  /** 话题太长拆开时为 "k/n"。 */
  part: string | null;
  /** 旧事件的系统提示与 worker note 联合哈希，只读原值。新事件写顶层字段。 */
  prompt_version?: string;
  /** 旧事件的宿主:模型@推理强度，新事件写顶层字段。 */
  model?: string;
  /** 模型给的价值类别 A/B/C。 */
  class: "A" | "B" | "C";
}

/** evidence 事件：给已有记忆追加一处来源（抽取判定为重复时）。 */
export interface EvidenceBody extends ModelProvenance {
  source: SourcePointer;
  basis: Basis;
  evidence: EvidenceRef[];
  window_id: string;
}

/** verify 事件：ab work 按仓库真实代码核验一条未确认记忆的结果。只有带可核对代码证据的结论才写 L1。 */
export interface VerifyBody extends ModelProvenance {
  outcome: "verified" | "holds" | "contradicted";
  head: string;
  refs: CodeRef[];
  model: string;
}

/** confirm 事件体。用户确认为 {}；跨会话印证带 by 与会话列表。 */
export interface ConfirmBody {
  by?: ConfirmedBy;
  sessions?: string[];
  override_stale?: boolean;
}

/** archive 事件体。ab work 归档过期提议、或判定为重复后并入 into 时带 reason。用 reactivate 可撤销。 */
export interface ArchiveBody {
  reason?: "expired" | "duplicate" | "value-audit" | "curate" | "topic_undo";
  into?: string;
  /** 归档说明（value-audit 写不合格的原因）。 */
  note?: string;
}

/**
 * unconfirm 事件：撤销自动转正（跨会话印证、代码核验）。用于事后发现转正依据不成立，
 * 例如"用户原话"其实是父 agent 写给 worker 的派活提示（§21 2026-10-14 价值审计 B）。
 * 撤销后不再自动转正，也不再按"有用户原话"进每轮召回；只有用户 ab confirm 能再转正。用户确认过的条目不该写这个事件。
 */
export interface UnconfirmBody {
  reason: "worker_prompt";
  note?: string;
}

/**
 * 批量命令写的事件在 body 里带运行 id（格式 `<步骤>-<yyyyMMddHHmmss>-<4 位随机>`），整次运行可以用 revert 事件撤销（§5.7"批量运行与撤销"）。
 * 本单先用于 RelateBody、TagBody；成员、派生等后续事件的 body 也带同名字段，fold 按 body 通用判断，不按种类写死。
 */
export interface RunTagged {
  run?: string;
}

/** revert 事件：整次撤销一个运行 id 写下的全部事件。project_id、target_id 都为 null；只含运行 id 和理由，不含记忆正文。 */
export interface RevertBody {
  run: string;
  reason: string;
}

/** tag 事件：只改元数据标记，不改正文。scenes / anchors 整组替换，[] 清空；没给这个字段就不动。 */
export interface TagBody extends RunTagged {
  guidance?: boolean;
  on_demand?: boolean;
  redline?: boolean;
  scenes?: Scene[];
  anchors?: string[];
  anchor_head?: string;
}

/** relate 事件：ab work 关系判定第 2 层的结论（§9.4.4、§21 2026-10-13）。unsure 也写，表示判过、仍未定。 */
export interface RelateBody extends ModelProvenance, RunTagged {
  outcome: "duplicate" | "refines" | "supersedes" | "conflicts" | "unrelated" | "unsure";
  target: string | null;
  reason: string;
  model: string;
  /** 判定时主语条目的 relateInput 指纹；本单起写入，旧事件没有。 */
  input?: string;
  /**
   * 判定时展示给模型的候选条目 id（不含主语），按展示顺序。理由是模型对着这些候选写的自由文本，
   * 清除反查（purge-scope.ts）按它命中理由，不靠最后选中的目标或理由文字推断。单 49 起写入，旧事件没有。
   */
  shown?: string[];
  /** 只有批量结论是 duplicate / supersedes、写前单对复核过的才有：true = 复核维持，false = 复核改判（含复核失败降为 unsure）。 */
  confirmed_by_recheck?: boolean;
}

/**
 * member 事件（知识层 B1，§5.7"主题与成员"）：条目加入或退出一个主题。target_id = 条目 id；session_id 沿用写事件的会话（后台为 null）。
 * 成员关系不改条目本身，不进 fp、不改确认状态。归档、替代、合并、过期的条目投影时自动不算成员，不写 leave。
 * 命名：代码里的"主题"一律叫 theme，和 topic.ts 的"话题"（会话切段）无关。
 */
export interface MemberBody extends ModelProvenance, RunTagged {
  /** 主题 id：`th` 加 6 位十六进制，前缀和条目 id（十六进制）区分开，ab get 靠前缀分辨。空串 = 判过、不属于任何主题（只为记下 input，op 必须是 leave）。 */
  theme: string;
  op: "join" | "leave";
  /** 只在新建主题的那条 join 上出现。 */
  title?: string;
  /** 主题范围：项目或全局（null）。 */
  project_id: string | null;
  reason: string;
  model: string;
  prompt_version: string;
  /** 判定时条目的 relateInput，用来判断要不要重判。 */
  input: string;
  /** 为别的条目的判定顺带写的 join（邻居跟着入主题）：不代表本条自己判过归属，不更新 themed。 */
  peer?: true;
  /** 清除反查后留下的骨架：理由已抹、标题换成临时标题，主题和成员关系照常投影（设计 §5.7"清除反查"）。 */
  scrubbed?: true;
}

/**
 * 知识要点（B2，§5.7"知识版本"）：成员原句加它的适用条件，不改写。
 * 一个要点对应一组"已判 duplicate 的对"连通的成员，其余成员各一个要点。
 */
export interface KnowledgePoint {
  /** 成员原句（去重组的代表句：已确认优先，再取最新）。 */
  text: string;
  /** 引用的 L2 id（去重组的全部成员），排序。 */
  cites: string[];
  /** 适用条件：被引条目的 trigger，原样、去重、排序，一条都不能丢。 */
  conditions: string[];
  /** 范围：项目 id 或 null（全局）。 */
  scope: string | null;
  /** 被引条目场景的并集；任一被引条目没有场景就是 []（全阶段）。 */
  scenes: Scene[];
  /** 和哪些被引外的成员冲突（双方的要点都保留）；没有冲突为 null。 */
  conflict: string[] | null;
  /** 被引条目是否全部已确认。 */
  confirmed: boolean;
}

/** 总结的一句：rules 的正文，或 more 的提示（hint: true）；cites 是依据条目的 L2 id。 */
export interface SummaryLine {
  text: string;
  cites: string[];
  /** 没被 rules 概括的条目，只用一句短提示说它管什么。 */
  hint?: true;
}

/** derive 事件上的主题总结：句子，以及写它的模型和提示词版本（出处）。 */
export interface DeriveSummary {
  lines: SummaryLine[];
  by: { model: string; prompt_version: string };
}

/** 投影到主题的总结：再带上写总结那个事件的成员指纹快照，读的时候逐句核对还能不能用。 */
export interface ThemeSummary extends DeriveSummary {
  basis: Record<string, string>;
}

/**
 * derive 事件（B2，§5.7"知识版本"）：一个主题的一次知识生成或核对。target_id = null，project_id = 主题范围，session_id = null。
 * 命名：代码里的"主题"一律叫 theme，和 topic.ts 的"话题"无关。
 */
export interface DeriveBody extends RunTagged {
  theme: string;
  mode: "verbatim";
  /** null = 已核对、内容没变（早停）：只把 basis 更新到当前 fp，不出新版。 */
  points: KnowledgePoint[] | null;
  /**
   * 只有 points 为 null 的事件带（核对事件、只改标题的事件）：它指向的那一版 derive 事件的 id。
   * 版本被撤销或被清除后，指向它的这类事件不能和更早的版本拼起来（knowledgeOf）；要点、时间、钉回都来自版本本身。
   */
  of?: string;
  /** 生成时全部有效成员的 { L2 id → fp }。 */
  basis: Record<string, string>;
  /**
   * 去重分组用到的 duplicate 对（两端都是成员，"小id|大id"，排序）。重复关系不进 fp，
   * 只靠成员集合和 fp 发现不了"重复组变了"，所以和 basis 一起记下，对不上就标脏。
   */
  groups: string[];
  /** 依赖的会话：成员来源会话 ∪ 决定成员归属与关系的事件会话（B3 清除反查用），排序。 */
  sessions: string[];
  check: { ok: boolean; missing: string[] };
  /** `ab knowledge revert` 写的钉回事件：它把哪一版 derive 事件的要点原样钉回来。basis 取当时的现状，依据下次变化时照常标脏重算（单 41）。 */
  pinned?: string;
  /** 清除反查后留下的空骨架：要点、依据、依赖会话都已抹，points 为 [] 的版本和成员对不上，主题标脏后重算。 */
  scrubbed?: true;
  /**
   * 模型按当时全部成员重写的主题标题（≤40 字）；没有就沿用更早的标题。清除反查抹骨架时一并删掉。
   * 出新版时随版本带；只改标题（ab knowledge --retitle）时写 points 为 null、of 指向当前版本的事件，不复制要点。
   * 模型读着现标题写新标题，所以 sessions 里并入了现标题来源事件的 sessions（见 Theme.title_sessions）。
   */
  title?: string;
  /** 生成 title 的模型和提示词版本（title 的出处，复测和 ab status 的计数都靠它）。 */
  title_by?: { model: string; prompt_version: string };
  /** 本来要换标题，模型失败或解析不过，标题沿用（出新版时照常写原句新版；ab knowledge --retitle 写 points 为 null 的事件；ab status 的标题失败计数）。 */
  title_failed?: true;
  /**
   * 主题短总结（模型写的）：出新版时随版本带；ab knowledge --summarize 写 points 为 null、of 指向当前版本的事件。
   * 清除反查抹骨架时一并删掉。
   */
  summary?: DeriveSummary;
}

/** 主题当前知识：最近一次 points 非空的版本，加最近一次生成或核对记下的 basis 和 groups。 */
export interface ThemeKnowledge {
  event_id: string;
  seq: number;
  /** 这一版 derive 事件的时间（ab inbox 的"知识更新"按它算最近 N 天）。 */
  ts: string;
  points: KnowledgePoint[];
  /** 这一版是 ab knowledge revert 钉回来的（见 DeriveBody.pinned）。 */
  pinned: boolean;
  basis: Record<string, string>;
  groups: string[];
  /** 标题：当前版本链里最近一个带 title 且没被清除的版本的标题（钉回事件取它钉回的那一版）；没有为 null，主题标题用建主题时的。 */
  title: string | null;
  /** title 的出处（生成它的模型和提示词版本）；title 为 null 时也为 null。ab knowledge --retitle 靠它跳过已经用同一模型和提示词改过的主题。 */
  title_by: DeriveBody["title_by"] | null;
  /** 总结：当前版本自己的事件或 of 指向当前版本的最近一个带总结的事件；钉回版取被钉那一版；不往更早的版本找。没有为 null。 */
  summary: ThemeSummary | null;
  /** 写这份总结的 derive 事件 id（summary_checks.event_id 和按版本跳过抽查用）；没有总结为 null。 */
  summary_event_id: string | null;
}

/** 主题：一组讲同一件事的 L2 条目，是 L3 知识的身份。members = 已 join 未 leave 且当前 active 的条目，按 id 排序。 */
export interface Theme {
  id: string;
  project_id: string | null;
  title: string;
  members: string[];
  /** 建立这个主题的批量运行 id（创建那条 join 带的 run）；后台不替这类存量主题首次生成知识，留给 ab knowledge --build。 */
  run?: string;
  /** 写过本主题 member 事件的会话（含 leave），排序；清除反查要用。 */
  member_sessions: string[];
  knowledge: ThemeKnowledge | null;
  /** 上一版：当前版之前最近一个要点不同的版本（ab knowledge revert 钉回它；inbox 的增删要点数跟它比）。没有为 null。 */
  previous: { event_id: string; seq: number; ts: string; points: KnowledgePoint[]; sessions: string[] } | null;
  /**
   * 现在这个标题来源的 derive 事件的 sessions（标题来自建主题时的为空：建主题会话已在 member_sessions 里）。
   * 标题模型读着现标题写新标题，新事件要把它并进自己的 sessions，清除时才能追到后代标题。
   */
  title_sessions: string[];
  /** 没有知识（有成员时）、成员集合或任一成员 fp 和依据快照不同、重复分组变了；成员全空时只有残留的非空知识才算。 */
  dirty: boolean;
}

export interface ExtraSource {
  host: Host | null;
  session_id: string | null;
  basis: Basis;
  /** 追加证据也完整保存原话；旧事件只有哈希，投影出不带 quote 的引用（§8.11.2）。 */
  evidence: EvidenceRef[];
}

export interface Proposition {
  id: string;
  seq: number;
  ts: string;
  project_id: string | null; // null = 全局
  session_id: string | null;
  kind: PropKind;
  text: string;
  why?: string;
  source: SourcePointer;
  for_workers: boolean;
  confirmed: boolean;
  state: PropState;
  supersedes?: string;
  /** supersedes 来自第 2 层模型判定（relate 事件）而不是用户的明确纠正（remember 带的 supersedes）。
   *  这种替代只是建议：目标已确认时只进目标的 pending_corrections，不改它的状态（§9.4.5 2026-12-01 修订）。 */
  supersedes_by_relate: boolean;
  superseded_by?: string;
  /** 指向本条、仍 active 且未获用户确认的纠正，读路径必须标出（§9.2）。 */
  pending_corrections: string[];
  /**
   * 本条是未确认条目、被模型判成和某条已确认条目重复却没并入（absorb-new 不并已确认的）：有争议，不注入、不自动转正。
   * 派生值，fold 在关系定下来之后算，进 fp（它改变注入资格）。用户裁决过的一对不算（见 modelDuplicateIds）。
   */
  disputed_by_duplicate: boolean;
  superseded_draft: string | null;
  origin: Origin;
  basis?: Basis;
  trigger?: string;
  evidence: EvidenceRef[];
  unreconciled: boolean;
  /** 已确认时由谁确认；未确认为 null。 */
  confirmed_by: ConfirmedBy | null;
  /** 抽取判定为重复后追加的来源。 */
  extra_sources: ExtraSource[];
  model_outputs: ModelOutput[];
  /** 代码核验通过时的证据。 */
  code_evidence: { head: string; refs: CodeRef[] } | null;
  /** 代码与这条矛盾（未确认条目才会被核验）。 */
  stale: { head: string; refs: CodeRef[] } | null;
  expired: boolean;
  /** 预计有效天数；null = 用种类默认值。 */
  valid_days: number | null;
  said_at: string | null;
  /** 条目指纹：当前有效内容、状态和注入资格的规范化哈希（§5.7）。sha256 十六进制前 16 位。 */
  fp: string;
  /** 第 2 层关系判定最后一次以本条为主语的记录：input 是该事件记下的 relateInput，旧事件没记时为 null。
   *  整个字段为 null 表示第 2 层从没以本条为主语判过。run = 那条 relate 事件带的运行 id（ab relate --backfill 判的才有）。 */
  judged: { input: string | null; seq: number; run?: string } | null;
  /** 本条当前所属的主题 id（只算 active 的本条，按 id 排序）。 */
  themes: string[];
  /** 主题归属最后一次以本条为主语的判定：input 是当时的 relateInput，输入变了才重判（同 judged）。顺带写的 peer 事件不算。null = 没判过。 */
  themed: { input: string | null; seq: number } | null;
  /** 判定为重复、已并入的条目。 */
  merged_into: string | null;
  /** 当前与本条冲突的有效条目；两端都记录，只标记、不替代。 */
  conflicts: string[];
  import_ref: ImportRef | null;
  /** 详情正文；旧数据为 null（§8.11.2）。 */
  body: string | null;
  /** 否定掉的方案；旧数据为 []。 */
  alternatives: Alternative[];
  /** 指导 agent 干活方式的偏好（见 RememberBody.guidance、tag 事件）。 */
  guidance: boolean;
  /** 按需检索标记：true 时不进被动 brief，仍留在 search / get。 */
  on_demand: boolean;
  /** 永久安全红线（红线档，§10.3）：豁免衰减降级与归档。 */
  redline: boolean;
  /** 场景标签（§11.10）；旧数据缺字段为 []。 */
  scenes: Scene[];
  /** 代码路径锚点（§9.7.7）；旧数据缺字段为 []。 */
  anchors: string[];
  /** 代码锚点基准提交 SHA；没有为 null。 */
  anchor_head: string | null;
  /** 话题沉淀（§8.6）写入的条目：所属运行 id（ab work --undo 用）。 */
  topic_run?: string;
  /** 被 unconfirm 撤销过自动转正的原因；用户再确认后清空。 */
  demoted: UnconfirmBody["reason"] | null;
  value: RememberBody["value"] | null;
  /** 写入这条的操作者和机器（§12.6.2）。 */
  written_by: Who;
  /** 让这条转正的那条事件：谁、哪台机器、经哪个会话、何时。未确认为 null。 */
  confirmed_event: (Who & { session_id: string | null; ts: string }) | null;
}

export interface ConflictPair {
  ids: [string, string];
  ts: string;
}

/** 两条条目之间的一次关系判定（§5.7）。同一对只保留 seq 最新的那次。 */
export interface Relation {
  /** 字典序小的在前，与 judgePair 的 key 一致。 */
  ids: [string, string];
  /** 判定时的主语（方向）。 */
  from: string;
  to: string;
  outcome: RelationType | RelateBody["outcome"];
  /** 第 1 层（remember 事件带的 relation）、第 2 层（模型的 relate 事件）还是用户（ab relate，model 为 "user"）。
   *  一对的最新用户裁决之后，模型的判定不再改变这一对。 */
  source: "extract" | "relate" | "user";
  event_id: string;
  /** 该事件的 session_id（清除反查要用，见 §5.7"清除"）。 */
  session_id: string | null;
  seq: number;
  ts: string;
}

export interface Projection {
  props: Map<string, Proposition>;
  /** 全部主题（含当前没有 active 成员的）；读方要列成员时自己过滤空主题。 */
  themes: Map<string, Theme>;
  /** 全部关系对，每对只留最新一次判定（含 unrelated / unsure，读方自己筛）。按 ids 排序，两端都还在库里。 */
  relations: Relation[];
  conflict_pairs: ConflictPair[];
  /** 指向不存在/已清除目标的 meta-lifecycle 事件，fail-closed 跳过并计数（§14.2） */
  orphans: number;
  /** 被忽略的详情字段数：条目已有 body 或 alternatives 时 detail 不覆盖（§8.11.2，与 orphans 同类诊断）。 */
  detail_ignored: number;
  /** 本版本不认识的事件种类条数：不改任何条目（§12.6.1）。 */
  unknown: number;
  /** 被 revert 事件撤销、整条跳过的事件条数（诊断计数，§5.7"批量运行与撤销"）。 */
  reverted: number;
  ephemeral: number;
  purged: number;
  /** 没被撤销、没被清除的"改标题"事件（带 title_by 的版本，或 title_failed 的版本），ab status 数近 7 天。 */
  titling: { ts: string; failed: boolean }[];
}

export interface EventRow {
  seq: number;
  id: string;
  ts: string;
  kind: EventKind;
  project_id: string | null;
  session_id: string | null;
  ephemeral: number;
  target_id: string | null;
  body: string | null;
  actor?: string | null;
  machine?: string | null;
}

// ---------- 指纹（§5.7）：条目版本信号 fp 与关系判定输入 relateInput ----------

/**
 * 指纹用的规范化序列化：对象按键名排序，值为 undefined 的键整个去掉（与缺省同值）。
 * 不用 JSON.stringify 直接哈希，是因为它保留键的写入顺序，同一份内容在两处拼出来顺序不同就会得到两个指纹。
 */
function canonical(v: unknown): string {
  if (v === null || typeof v !== "object") return JSON.stringify(v ?? null);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).filter((k) => o[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(o[k])}`).join(",")}}`;
}

const sha16 = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex").slice(0, 16);

/**
 * 关系判定第 2 层实际读到的内容（relate.ts 的 line()）的指纹。relate 事件记下判定时主语的这份值，
 * 下一轮据此判断"内容变了没有、要不要重判"。
 * 和 fp 分开是必须的：fp 含 conflicts、pending_corrections、merged_into，而这些正是关系判定自己写出来的结果，
 * 拿 fp 当重判信号会让每条判完立刻又显示为脏。
 */
export function relateInput(p: Pick<Proposition, "kind" | "text" | "why" | "trigger" | "body" | "alternatives">): string {
  return sha16(canonical({
    kind: p.kind,
    text: p.text,
    why: p.why,
    trigger: p.trigger,
    body: p.body ?? undefined,
    alternatives: p.alternatives?.length ? p.alternatives : undefined,
  }));
}

/**
 * 条目指纹（§5.7）：当前有效内容、状态和注入资格的规范化哈希。知识层拿它判断"依据变了没有"，
 * 因为 seq 是创建序号，纠正、改标签、确认、归档都不变。
 * 不进：seq / ts / id、来源与证据（source、evidence、extra_sources、model_outputs、code_evidence）、
 * 使用统计（prop_usage / inject_log 不在事件流里）、said_at 与 valid_days（到期的结果已由 expired 表示）、
 * written_by / confirmed_event、anchor_head、import_ref、value、topic_run（都改不了这条说什么、对谁生效）。
 * unreconciled 要进：第 2 层判出确定关系就把它清成 false，visibility.ts 的 recallable 和 lifecycle 的自动转正
 * 前提都跟着放开，是注入资格变化。它只是不能进 relateInput（那会无限重判），和进不进 fp 是两件事。
 * 字符串数组排序后再进：conflicts、pending_corrections 的顺序取决于事件先后，不是内容差异。
 */
function fingerprint(p: Proposition): string {
  return sha16(canonical({
    kind: p.kind,
    project_id: p.project_id,
    text: p.text,
    why: p.why,
    trigger: p.trigger,
    body: p.body ?? undefined,
    alternatives: p.alternatives.length ? p.alternatives : undefined,
    anchors: [...p.anchors].sort(),
    scenes: [...p.scenes].sort(),
    for_workers: p.for_workers,
    on_demand: p.on_demand,
    redline: p.redline,
    guidance: p.guidance,
    state: p.state,
    expired: p.expired,
    merged_into: p.merged_into,
    // 本条纠正了谁、谁纠正了本条、是否被更新的草稿顶掉：visibility.ts 的 recallable 三处都看，都是注入资格
    supersedes: p.supersedes,
    superseded_by: p.superseded_by,
    superseded_draft: p.superseded_draft,
    confirmed: p.confirmed,
    confirmed_by: p.confirmed_by,
    demoted: p.demoted,
    unreconciled: p.unreconciled,
    // 因模型重复而有争议：recallable 与自动转正都看它，是注入资格；只在为真时进，别的条目的 fp 不因此全变
    disputed_by_duplicate: p.disputed_by_duplicate || undefined,
    stale: p.stale !== null,
    pending_corrections: [...p.pending_corrections].sort(),
    conflicts: [...p.conflicts].sort(),
  }));
}

export const pairKey = (a: string, b: string): string => JSON.stringify(a < b ? [a, b] : [b, a]);

/**
 * 批量运行 id 的格式（runs.ts 的 newRunId 生成）：`<步骤>-<14 位本机时间>-<4 位十六进制>`。
 * ab revert 和 fold 只认这个格式：curate 改写、话题撤销早就在 body 顶层用 `run`（curate-<ISO>-<pid>、topic-<ISO>-<hex>），
 * 它们各有自己的撤销命令，不能被 revert 事件整条跳过。
 */
const BATCH_RUN_ID = /^[a-z]+-\d{14}-[0-9a-f]{4}$/;
export const isBatchRunId = (run: string): boolean => BATCH_RUN_ID.test(run);

/** 未清除的 revert 事件撤销的运行 id → 那条 revert 事件的 seq；不是批量运行格式的 id 不收。不支持"撤销的撤销"：revert 事件自己带的 run 不会让别的 revert 失效。 */
function revertedRunsOf(rows: EventRow[]): Map<string, number> {
  const runs = new Map<string, number>();
  for (const r of rows) {
    if (r.kind !== "revert" || r.body === null || r.ephemeral) continue;
    const run = (JSON.parse(r.body) as Partial<RevertBody>).run;
    if (typeof run === "string" && isBatchRunId(run) && !runs.has(run)) runs.set(run, r.seq);
  }
  return runs;
}

/** 事件 body 顶层的 run 在撤销集合里就整条跳过，返回撤销它的 revert 事件的 seq；先用子串粗筛，免得为每条事件都解析一遍 JSON。 */
function revertSeqOf(body: string | null, runs: ReadonlyMap<string, number>): number | undefined {
  if (runs.size === 0 || body === null || !body.includes('"run"')) return undefined;
  const run = (JSON.parse(body) as RunTagged).run;
  return typeof run === "string" ? runs.get(run) : undefined;
}

/**
 * 未确认条目被模型判成和已确认条目重复、却没并入（absorb-new 不并已确认的，只记关系等用户在收件箱裁决）：
 * 它有争议，不注入、不自动转正。只看"未确认主语（relation.from）对已确认目标（relation.to）"这个方向：
 * 反过来（已确认条目判未确认条目为重复）不压对方，否则全局草稿会因某个项目的已确认条目而在所有项目都不可召回。
 * 用户裁决过的一对关系来源是 user，不在这里。
 * `codeConfirmed`：刚由代码核验自动转正的条目；它们作主语时按未确认算（有争议就撤回转正），作目标时仍按已确认算。
 * `retired`：已被用户显式纠正替代、状态还没推导出来的条目；两端沾上它的重复关系都不算。
 */
export function modelDuplicateIds(
  props: ReadonlyMap<string, Proposition>,
  relations: readonly Relation[],
  codeConfirmed: ReadonlySet<string> = new Set(),
  retired: ReadonlySet<string> = new Set(),
): Set<string> {
  const out = new Set<string>();
  for (const rel of relations) {
    if (rel.outcome !== "duplicate" || rel.source === "user") continue;
    const subject = props.get(rel.from);
    const target = props.get(rel.to);
    if (!subject || !target || subject.state !== "active" || target.state !== "active") continue;
    if (retired.has(subject.id) || retired.has(target.id)) continue;
    if ((!subject.confirmed || (codeConfirmed.has(subject.id) && subject.confirmed_by === "code")) && target.confirmed) out.add(subject.id);
  }
  return out;
}

/** 主题成员关系的原始状态：join 加、leave 删，按 seq；条目是否 active 要等状态定下来再看。 */
interface MemberState {
  joined: Map<string, Set<string>>;
  themeMeta: Map<string, { project_id: string | null; title: string; run?: string }>;
  sessions: Map<string, Set<string>>;
  /** 创建（或任何一条 member 事件）被 ab revert 跳过的主题 → 撤销它的 revert 事件的 seq。 */
  revertedThemes: Map<string, number>;
  /** 条目 → 它在这个 seq 之前的"判过归属"作废：本条的判定引用了已撤销的主题，那次判定对着的主题不在了。 */
  staleBefore: Map<string, number>;
  /** 条目 → 最近一条引用了不存在主题的自己的事件（seq、input）：紧随其后的同次判定事件也要标过期。 */
  staleVerdict: Map<string, { seq: number; input: string }>;
}

/**
 * 应用一条 member 事件（B1）：只有"带标题的创建 join"能建立主题。
 * 引用不存在主题的事件（它的创建 join 被 ab revert 撤销了）整条不认：不凭空建出无标题主题，也不把本条记成已判，本条回到待判。
 */
function applyMemberEvent(state: MemberState, target: Proposition, seq: number, sessionId: string | null, b: MemberBody): void {
  const known = state.themeMeta.has(b.theme);
  // 同一次判定的事件在一个事务里连续追加：紧跟在失效事件后面、同一主语同一指纹的事件属于同一次判定
  const stale = state.staleVerdict.get(target.id);
  const continuesStale = stale !== undefined && b.peer !== true && stale.seq + 1 === seq && stale.input === b.input;
  if (b.theme !== "" && !known && !(b.op === "join" && b.title)) {
    // 本条自己的判定引用了不存在的主题（它的创建 join 被 ab revert 撤销，或创建者被清除、创建事件已抹空）：
    // 同一次判定里指向别的主题的 join / leave 仍会生效，但整次判定是对着那个主题答的，之前的"判过归属"一律作废，条目回到待判。
    // 撤销：以 revert 事件的 seq 为界（之后的新判定 seq 更大，不受影响）；清除：以本次判定最后一条事件为界，后面还有同次判定的事件就顺延
    if (b.peer !== true) {
      const revertedAt = state.revertedThemes.get(b.theme);
      const before = revertedAt !== undefined ? revertedAt : seq + 1;
      state.staleBefore.set(target.id, Math.max(state.staleBefore.get(target.id) ?? -1, before));
      if (revertedAt === undefined && typeof b.input === "string") state.staleVerdict.set(target.id, { seq, input: b.input });
    }
    return;
  }
  if (continuesStale) {
    state.staleBefore.set(target.id, Math.max(state.staleBefore.get(target.id) ?? -1, seq + 1));
    state.staleVerdict.set(target.id, { seq, input: stale.input });
  }
  // peer（邻居跟着入主题）不代表本条自己判过归属，只有本条作主语的判定才更新 themed
  if (b.peer !== true && typeof b.input === "string" && (target.themed?.seq ?? -1) < seq) target.themed = { input: b.input, seq };
  // 空主题 id 只是"判过、不属于任何主题"的记号
  if (b.theme === "") return;
  if (!known) state.themeMeta.set(b.theme, { project_id: b.project_id, title: b.title!, ...(typeof b.run === "string" ? { run: b.run } : {}) });
  if (sessionId !== null) state.sessions.set(b.theme, (state.sessions.get(b.theme) ?? new Set<string>()).add(sessionId));
  const set = state.joined.get(target.id) ?? new Set<string>();
  if (b.op === "join") set.add(b.theme);
  else set.delete(b.theme);
  state.joined.set(target.id, set);
}

/** 从最终状态生成双向成员列表：只算 active 的条目，归档、替代、合并、过期的自动不在，恢复后自动回来，不靠 leave 事件。 */
function memberLists(props: Map<string, Proposition>, state: MemberState): Map<string, Theme> {
  for (const [entry, before] of state.staleBefore) {
    const p = props.get(entry)!;
    if (p.themed && p.themed.seq < before) p.themed = null;
  }
  const themes = new Map<string, Theme>();
  for (const [id, meta] of state.themeMeta) {
    themes.set(id, { id, ...meta, members: [], member_sessions: [...(state.sessions.get(id) ?? [])].sort(), knowledge: null, previous: null, title_sessions: [], dirty: false });
  }
  for (const [entry, set] of state.joined) {
    const p = props.get(entry)!;
    if (p.state !== "active") continue;
    p.themes = [...set].sort();
    for (const id of p.themes) themes.get(id)!.members.push(entry);
  }
  for (const t of themes.values()) t.members.sort();
  return themes;
}

/** 每个条目作为一端的 duplicate 关系：fold 末尾建一次，标脏时按成员查，不用对每个主题扫全部关系。 */
type DuplicateIndex = ReadonlyMap<string, Relation[]>;

function duplicateIndex(relations: readonly Relation[]): DuplicateIndex {
  const index = new Map<string, Relation[]>();
  for (const r of relations) {
    if (r.outcome !== "duplicate") continue;
    for (const id of r.ids) {
      let list = index.get(id);
      if (!list) index.set(id, (list = []));
      list.push(r);
    }
  }
  return index;
}

function duplicatePairsIn(memberIds: readonly string[], index: DuplicateIndex): string[] {
  const inside = new Set(memberIds);
  const pairs: string[] = [];
  for (const id of memberIds) {
    for (const r of index.get(id) ?? []) if (r.ids[0] === id && inside.has(r.ids[1])) pairs.push(`${r.ids[0]}|${r.ids[1]}`);
  }
  return pairs.sort();
}

/** 主题成员之间已判 duplicate 的对（"小id|大id"，排序）：原句知识的去重分组依据。 */
export function duplicatePairs(memberIds: readonly string[], relations: readonly Relation[]): string[] {
  return duplicatePairsIn(memberIds, duplicateIndex(relations));
}

/**
 * 一个主题的知识：最近一次 points 非空的版本；basis 和 groups 取"指向这一版的"最近一次核对（核对事件把它们更新到当时的现状），没有就用版本自己的。
 * 核对事件只认 of 指向本版本的：新版被 ab revert 跳过后，指向被撤版本的核对事件说的是别的成员集合，拼到旧版上会把新成员静默丢掉还不标脏。
 */
interface DeriveRow { id: string; seq: number; ts: string; body: DeriveBody }

/**
 * 第 i 个版本的标题：从它往前找最近一个带 title、没被清除的事件。同一版本上，指向它的只改标题事件（of）比版本自己的标题新；
 * 钉回版没有自己的标题时取它钉回的那一版的标题（那一版再往前找），所以钉回"没标题的上一版"能把标题一起退回去，而不是被更晚的版本的标题顶着。
 * 返回标题、出处，以及提供它的那个事件的 sessions（标题模型读着现标题写新标题，新事件的依赖要并进去）。
 */
interface TitleHit { title: string; by: DeriveBody["title_by"] | null; sessions: string[] }

function titleOf(versions: DeriveRow[], i: number, index: ReadonlyMap<string, number>, retitles: ReadonlyMap<string, DeriveRow>): TitleHit | null {
  const titled = (r: DeriveRow): TitleHit | null => (typeof r.body.title === "string" && r.body.title !== "" ? { title: r.body.title, by: r.body.title_by ?? null, sessions: r.body.sessions } : null);
  for (let k = i; k >= 0; k--) {
    const row = versions[k];
    if (row.body.scrubbed === true) continue;
    const hit = (retitles.has(row.id) ? titled(retitles.get(row.id)!) : null) ?? titled(row);
    if (hit) return hit;
    const source = row.body.pinned === undefined ? undefined : index.get(row.body.pinned);
    if (source !== undefined && source < k) return titleOf(versions, source, index, retitles);
  }
  return null;
}

/** 总结只认这一版：自己的事件，或 of 指向本版本的最近一个带总结的事件；钉回版取被钉那一版，不往更早版本找（和标题不同）。 */
function summaryOf(versions: DeriveRow[], i: number, index: ReadonlyMap<string, number>, summaries: ReadonlyMap<string, DeriveRow>): { summary: ThemeSummary; event_id: string } | null {
  const row = versions[i];
  if (!row || row.body.scrubbed === true) return null;
  const hit = (r: DeriveRow | undefined): { summary: ThemeSummary; event_id: string } | null =>
    r?.body.summary !== undefined ? { summary: { lines: r.body.summary.lines, by: r.body.summary.by, basis: r.body.basis }, event_id: r.id } : null;
  const direct = hit(summaries.get(row.id)) ?? hit(row);
  if (direct) return direct;
  const source = row.body.pinned === undefined ? undefined : index.get(row.body.pinned);
  if (source !== undefined && source < i) return summaryOf(versions, source, index, summaries);
  return null;
}

function knowledgeOf(all: DeriveRow[]): { knowledge: ThemeKnowledge; previous: Theme["previous"]; title_sessions: string[] } | null {
  // 有效事件：钉回事件指向的源版本已被撤销（不在前面的有效事件里）就跳过它，和核对事件的 of 对称
  const ids = new Set<string>();
  const events = all.filter((e) => {
    if (e.body.pinned !== undefined && !ids.has(e.body.pinned)) return false;
    ids.add(e.id);
    return true;
  });
  const versions = events.filter((e) => e.body.points !== null);
  const version = versions[versions.length - 1];
  if (!version) return null;
  // 核对事件和只改标题的事件都是 points 为 null、of 指向某一版；被清除抹成骨架的不算（骨架的 basis 是空的，会把没变的主题标脏）
  const checks = events.filter((e) => e.body.points === null && e.body.of !== undefined && e.body.scrubbed !== true);
  const check = [...checks].reverse().find((e) => e.seq > version.seq && e.body.of === version.id);
  const retitles = new Map<string, DeriveRow>();
  for (const e of checks) if (typeof e.body.title === "string" && e.body.title !== "") retitles.set(e.body.of!, e); // 同一版上最近的带标题事件
  const summaries = new Map<string, DeriveRow>();
  for (const e of checks) if (e.body.summary !== undefined) summaries.set(e.body.of!, e); // 同一版上最近的带总结事件
  const current = check ?? version;
  const now = JSON.stringify(version.body.points);
  const versionIndex = new Map(versions.map((e, i) => [e.id, i]));
  // 上一版不取清除留下的空骨架和 0 要点版：钉回它们会把有成员的主题钉成 0 要点
  const before = [...versions.slice(0, -1)].reverse().find((e) => e.body.scrubbed !== true && e.body.points!.length > 0 && JSON.stringify(e.body.points) !== now);
  const titled = titleOf(versions, versions.length - 1, versionIndex, retitles);
  const summary = summaryOf(versions, versions.length - 1, versionIndex, summaries);
  return {
    knowledge: { event_id: version.id, seq: version.seq, ts: version.ts, pinned: version.body.pinned !== undefined, points: version.body.points!, basis: current.body.basis, groups: current.body.groups, title: titled?.title ?? null, title_by: titled?.by ?? null, summary: summary?.summary ?? null, summary_event_id: summary?.event_id ?? null },
    previous: before
      ? { event_id: before.id, seq: before.seq, ts: before.ts, points: before.body.points!, sessions: before.body.sessions }
      : null,
    title_sessions: titled?.sessions ?? [],
  };
}

/** 标脏（§5.7"标脏"）：确定性，零模型。成员全空的主题只在还留着非空知识时才算脏（要写一版空知识清掉）。 */
function isDirty(t: Theme, props: ReadonlyMap<string, Proposition>, duplicates: DuplicateIndex): boolean {
  const k = t.knowledge;
  if (!t.members.length) return k !== null && k.points.length > 0;
  if (!k) return true;
  const sameMembers = Object.keys(k.basis).length === t.members.length && t.members.every((id) => k.basis[id] === props.get(id)!.fp);
  if (!sameMembers) return true;
  const groups = duplicatePairsIn(t.members, duplicates);
  return groups.length !== k.groups.length || groups.some((g, i) => g !== k.groups[i]);
}

/** 用户确认过的纠正（ab correct --confirmed、导入）：旧条目照旧等用户，不用看确认来源。 */
function userConfirmedCorrection(p: Proposition): boolean {
  return p.confirmed && p.confirmed_by === "user";
}

/** ab correct 写下的更正直接替代旧条目的条件（设计 2026-12-23 第 3 条）：旧条目不是用户确认的、也不是红线。 */
function directlySuperseded(p: Proposition, target: Proposition): boolean {
  return p.origin === "manual" && !p.supersedes_by_relate && target.confirmed_by !== "user" && !target.redline;
}

/** 旧条目要不要为一条替代建议问用户：只有用户本人确认过的才问（代码核验、印证、采纳都不算）。 */
function anAskableTarget(target: Proposition): boolean {
  return target.confirmed && target.confirmed_by === "user";
}

/** 一对关系有了确定的裁决：原先在 `other` 一端挂着这一对的 unsure 解开；那是它最后一条未解关系，就解除它的"关系未判定"。 */
function releaseOtherEnd(openUnsure: Map<string, Set<string>>, props: ReadonlyMap<string, Proposition>, other: string, decidedFrom: string): void {
  const open = openUnsure.get(other);
  if (!open?.delete(decidedFrom) || open.size) return;
  const p = props.get(other);
  if (p) p.unreconciled = false;
}

/** 确定性投影：同一事件序列必然产生同一结果；不调用任何外部状态。 */
export function fold(rows: EventRow[]): Projection {
  const props = new Map<string, Proposition>();
  const pairs = new Map<string, Relation>();
  const judgePair = (from: string, to: string | null, outcome: RelationType | RelateBody["outcome"], source: Relation["source"], r: EventRow) => {
    if (!to || from === to) return;
    const ids: [string, string] = from < to ? [from, to] : [to, from];
    const key = pairKey(from, to);
    // 用户裁决过的一对，模型之后的判定不覆盖
    if (pairs.get(key)?.source === "user" && source !== "user") return;
    if ((pairs.get(key)?.seq ?? -1) < r.seq) pairs.set(key, { ids, from, to, outcome, source, event_id: r.id, session_id: r.session_id, seq: r.seq, ts: r.ts });
  };
  let orphans = 0;
  let detail_ignored = 0;
  let unknown = 0;
  let reverted = 0;
  let ephemeral = 0;
  let purged = 0;
  /** 已清除的记忆：之后再指向它的事件算已清除，不算损坏（§19.1：合法 purge 不当成 unknown parent）。 */
  const purgedIds = new Set<string>();
  /** 代码核验自动转正的条目：关系定下来之后再查争议，有争议的撤回转正（核验事实 code_evidence 照常留着）。 */
  const codeConfirmed = new Map<string, true>();
  const revertedRuns = revertedRunsOf(rows);
  const members: MemberState = { joined: new Map(), themeMeta: new Map(), sessions: new Map(), revertedThemes: new Map(), staleBefore: new Map(), staleVerdict: new Map() };
  /** 本条模型判过、还没定下来的 unsure 对：只要还有，同题的确定关系就不能解除"关系未判定"。 */
  const openUnsure = new Map<string, Set<string>>();
  const derives = new Map<string, DeriveRow[]>();
  for (const r of rows) {
    if (r.kind === "purge") continue;
    if (!KNOWN_KINDS.has(r.kind)) {
      unknown++; // 更新版本写下的事件：fail-closed，不猜它的含义
      continue;
    }
    const who: Who = { actor: r.actor ?? null, machine: r.machine ?? null };
    const by = { ...who, session_id: r.session_id, ts: r.ts };
    if (r.body === null) {
      purged++;
      if (r.kind === "remember") purgedIds.add(r.id);
      continue;
    }
    if (r.ephemeral) {
      ephemeral++;
      continue; // §9.5：记录但默认不投影
    }
    if (r.kind === "revert") continue; // 已汇总成撤销集合，本身不改任何条目
    const revertedAt = revertSeqOf(r.body, revertedRuns);
    if (revertedAt !== undefined) {
      reverted++;
      if (r.kind === "member") {
        const theme = (JSON.parse(r.body) as MemberBody).theme;
        members.revertedThemes.set(theme, Math.max(members.revertedThemes.get(theme) ?? -1, revertedAt));
      }
      continue;
    }
    if (r.kind === "derive") {
      // 知识版本挂在主题上，不指向条目：先收下，主题和成员都定下来之后再算 knowledge 与 dirty
      const b = JSON.parse(r.body) as DeriveBody;
      let list = derives.get(b.theme);
      if (!list) derives.set(b.theme, (list = []));
      list.push({ id: r.id, seq: r.seq, ts: r.ts, body: b });
      continue;
    }
    if (r.kind === "remember") {
      const b = JSON.parse(r.body) as RememberBody;
      const relationSupersedes = !b.supersedes && b.relation?.type === "supersedes" && b.relation.target ? b.relation.target : undefined;
      props.set(r.id, {
        id: r.id,
        seq: r.seq,
        ts: r.ts,
        project_id: r.project_id,
        session_id: r.session_id,
        kind: b.kind,
        text: b.text,
        why: b.why,
        source: b.source,
        for_workers: b.for_workers === true,
        confirmed: b.confirmed !== false,
        state: "active",
        supersedes: b.supersedes ?? relationSupersedes,
        supersedes_by_relate: relationSupersedes !== undefined,
        pending_corrections: [],
        disputed_by_duplicate: false,
        superseded_draft: null,
        origin: b.origin ?? "manual",
        basis: b.basis,
        trigger: b.trigger,
        evidence: b.evidence ?? [],
        unreconciled: b.unreconciled === true,
        confirmed_by: b.confirmed !== false ? "user" : null,
        extra_sources: [],
        model_outputs: b.origin === "extract" || b.origin === "curate" || b.origin === "auto" || b.topic || b.model !== undefined || b.prompt_version !== undefined
          ? [{ event_id: r.id, kind: "remember", model: b.model ?? b.topic?.model ?? null, prompt_version: b.prompt_version ?? b.topic?.prompt_version ?? null }]
          : [],
        code_evidence: null,
        stale: null,
        expired: false,
        valid_days: typeof b.valid_days === "number" ? b.valid_days : null,
        said_at: typeof b.said_at === "string" ? b.said_at : null,
        fp: "", // 末尾统一算（替代循环、草稿退场、冲突回填之后）
        judged: null,
        themes: [],
        themed: null,
        merged_into: null,
        conflicts: [],
        import_ref: b.import_ref ?? null,
        body: typeof b.body === "string" ? b.body : null,
        alternatives: Array.isArray(b.alternatives) ? b.alternatives : [],
        ...(typeof b.topic?.run === "string" ? { topic_run: b.topic.run } : {}),
        guidance: b.guidance === true,
        on_demand: b.on_demand === true,
        redline: b.redline === true,
        scenes: Array.isArray(b.scenes) ? b.scenes : [],
        anchors: Array.isArray(b.anchors) ? b.anchors : [],
        anchor_head: typeof b.anchor_head === "string" ? b.anchor_head : null,
        demoted: null,
        value: b.value ?? null,
        written_by: who,
        confirmed_event: b.confirmed !== false ? by : null,
      });
      if (b.relation) judgePair(r.id, b.relation.target, b.relation.type, "extract", r);
      continue;
    }
    const target = r.target_id ? props.get(r.target_id) : undefined;
    if (!target) {
      // 目标已清除算已清除；找不到目标才是 unknown parent。两种都 fail-closed 跳过
      if (r.target_id && purgedIds.has(r.target_id)) purged++;
      else orphans++;
      continue;
    }
    if (r.kind === "evidence" || r.kind === "relate" || r.kind === "verify") {
      const b = JSON.parse(r.body) as ModelProvenance;
      if (b.model !== "user") {
        target.model_outputs.push({ event_id: r.id, kind: r.kind, model: b.model ?? null, prompt_version: b.prompt_version ?? null });
      }
    }
    if (r.kind === "detail") {
      const b = JSON.parse(r.body) as DetailBody;
      // fail-closed：只补原来没有的字段，不覆盖已有内容
      if (typeof b.body === "string") {
        if (target.body === null) target.body = b.body;
        else detail_ignored++;
      }
      if (Array.isArray(b.alternatives) && b.alternatives.length) {
        if (!target.alternatives.length) target.alternatives = b.alternatives;
        else detail_ignored++;
      }
      continue;
    }
    if (r.kind === "confirm") {
      const b = JSON.parse(r.body) as ConfirmBody;
      if (!target.confirmed || (b.by ?? "user") === "user") {
        target.confirmed_by = b.by ?? "user"; // 用户确认覆盖自动转正的来源
        target.confirmed_event = by;
      }
      target.confirmed = true;
      if ((b.by ?? "user") === "user") target.unreconciled = false; // §9.4.4：只有用户能解除
      if ((b.by ?? "user") === "user") target.demoted = null;
      if ((b.by ?? "user") === "user" && b.override_stale === true) target.stale = null;
      if (target.demoted) {
        // 撤销过的条目不再自动转正（旧版本写下的事件按顺序重放时也一样）
        if (target.confirmed_by !== "user") {
          target.confirmed = false;
          target.confirmed_by = null;
          target.confirmed_event = null;
        }
      }
      continue;
    }
    if (r.kind === "unconfirm") {
      const b = JSON.parse(r.body) as UnconfirmBody;
      if (target.confirmed_by === "user") continue; // 用户确认过的不动：只能进复核清单
      target.confirmed = false;
      target.confirmed_by = null;
      target.confirmed_event = null;
      target.code_evidence = null;
      target.demoted = b.reason;
      continue;
    }
    // 旧版本的候选区事件（§8.8 前）：照常重放，不改状态
    if (r.kind === "stage" || r.kind === "curate") continue;
    if (r.kind === "tag") {
      const b = JSON.parse(r.body) as TagBody;
      if (typeof b.guidance === "boolean") target.guidance = b.guidance;
      if (typeof b.on_demand === "boolean") target.on_demand = b.on_demand;
      if (typeof b.redline === "boolean") target.redline = b.redline;
      // 按字段是否出现更新：没给 scenes 不动，给 [] 才清空
      if (Array.isArray(b.scenes)) target.scenes = b.scenes;
      if (Array.isArray(b.anchors)) {
        target.anchors = b.anchors;
        target.anchor_head = b.anchors.length ? (typeof b.anchor_head === "string" ? b.anchor_head : target.anchor_head) : null;
      }
      continue;
    }
    if (r.kind === "evidence") {
      const b = JSON.parse(r.body) as EvidenceBody;
      target.extra_sources.push({
        host: b.source.host,
        session_id: b.source.session_id,
        basis: b.basis,
        evidence: b.evidence,
      });
      continue;
    }
    if (r.kind === "verify") {
      const b = JSON.parse(r.body) as VerifyBody;
      if (b.outcome === "verified" || b.outcome === "holds") {
        target.stale = null;
        if (target.demoted) continue;
        target.code_evidence = { head: b.head, refs: b.refs };
        if (b.outcome === "holds") continue; // 核心还成立但细节变了/代码已照它修好：只清标记记位置，不转正
        if ((target.kind !== "pitfall" && target.kind !== "note") || target.state !== "active" || target.supersedes || target.unreconciled) continue;
        if (!target.confirmed) {
          target.confirmed_by = "code";
          target.confirmed_event = by;
          codeConfirmed.set(target.id, true);
        }
        target.confirmed = true;
      } else {
        target.stale = { head: b.head, refs: b.refs };
      }
      continue;
    }
    if (r.kind === "relate") {
      const b = JSON.parse(r.body) as RelateBody;
      const byUser = b.model === "user";
      // judged 只记模型判过：用户的 ab relate 没有 input，不能让主语被当成"判过且内容变了"
      if (!byUser && (target.judged?.seq ?? -1) < r.seq) target.judged = { input: typeof b.input === "string" ? b.input : null, seq: r.seq, ...(typeof b.run === "string" ? { run: b.run } : {}) };
      // 第 2 层判出了确定关系才解除"关系未判定"；unsure 照旧，之后只有用户能解除。
      // 同一题里另有一对没定下来（复核失败降的 unsure 带着目标写下）时，这一题的确定关系不算把它判完
      if (b.target) {
        const open = openUnsure.get(target.id) ?? new Set<string>();
        if (!byUser && b.outcome === "unsure") {
          // 这一对已被用户裁决的，模型之后的 unsure 不生效（judgePair 也不收），不能再挂成"没定下来"
          if (pairs.get(pairKey(target.id, b.target))?.source !== "user") open.add(b.target);
        } else {
          open.delete(b.target);
          // 一对只有一个生效的关系：从另一端裁决（或模型改判）时，另一端挂着的这一对也解开；
          // 那是它最后一条未解关系时，同一步解除它的"关系未判定"（只发这一次反向裁决就够，用户显式确认的语义不变）
          releaseOtherEnd(openUnsure, props, b.target, target.id);
        }
        openUnsure.set(target.id, open);
      }
      if (b.outcome !== "unsure" && !openUnsure.get(target.id)?.size) target.unreconciled = false;
      // 时间演进替代：补充第 2 层判出的 supersedes，由后续统一替代循环标记 superseded_draft 或 pending_corrections；
      // 用户已裁决过的一对不收模型的建议
      if (b.outcome === "supersedes" && b.target && !target.supersedes && !byUser && pairs.get(pairKey(target.id, b.target))?.source !== "user") {
        target.supersedes = b.target;
        target.supersedes_by_relate = true;
      }
      // 冲突只标记，不写 supersedes；另一端的判定也只更新同一对。
      judgePair(target.id, b.target, b.outcome, byUser ? "user" : "relate", r);
      continue;
    }
    if (r.kind === "member") {
      applyMemberEvent(members, target, r.seq, r.session_id, JSON.parse(r.body) as MemberBody);
      continue;
    }
    // 走到这里的只剩 archive 和 reactivate；其他种类上面都已处理或计入 unknown
    target.state = r.kind === "archive" ? "archived" : "active";
    const ab = r.kind === "archive" ? (JSON.parse(r.body) as ArchiveBody) : null;
    target.expired = ab?.reason === "expired";
    target.merged_into = ab?.reason === "duplicate" ? (ab.into ?? null) : null;
  }
  // 替代只认这一对的最新判定：模型建议的替代之后被重判成别的关系、或被用户裁决过，建议作废；
  // 创建时写下的替代（收口提炼、ab correct）被用户标成共存或细化，同样作废
  for (const p of props.values()) {
    if (!p.supersedes) continue;
    const last = pairs.get(pairKey(p.id, p.supersedes));
    const keep = p.supersedes_by_relate
      ? (last?.source === "relate" || last?.source === "extract") && last.outcome === "supersedes" && last.from === p.id
      : !(last?.source === "user" && (last.outcome === "unrelated" || last.outcome === "refines"));
    if (keep) continue;
    p.supersedes = undefined;
    p.supersedes_by_relate = false;
  }
  // 两端都还在库里才算一对（清除掉的目标不留残骸）；按 ids 排序，不吃 Map 的遍历顺序。
  const relations = [...pairs.values()]
    .filter((rel) => props.has(rel.ids[0]) && props.has(rel.ids[1]))
    .sort((a, b) => (a.ids[0] === b.ids[0] ? (a.ids[1] < b.ids[1] ? -1 : 1) : a.ids[0] < b.ids[0] ? -1 : 1));
  // 有争议的代码确认在 supersedes 推导之前撤回：下面的待确认纠正、草稿退场都读撤回后的 confirmed。
  // 代码核验刚转正的条目作主语时按未确认算，有争议就撤回转正（核验事实 code_evidence 照常留着）。
  // 这次折叠里马上会被显式纠正替代的目标不能再当"已确认的重复目标"去撤回别人的代码确认。
  const retiring = new Set<string>();
  for (const p of props.values()) {
    if (p.state !== "active" || !p.supersedes || p.supersedes_by_relate) continue;
    const t = props.get(p.supersedes);
    if (t && (userConfirmedCorrection(p) || directlySuperseded(p, t))) retiring.add(t.id);
  }
  for (const id of modelDuplicateIds(props, relations, new Set(codeConfirmed.keys()), retiring)) {
    const p = props.get(id)!;
    if (p.confirmed_by !== "code" || !codeConfirmed.has(id)) continue;
    p.confirmed = false;
    p.confirmed_by = null;
    p.confirmed_event = null;
  }
  // 同一题建议替代多个目标：p.supersedes 只能存一个，其余的从 pairs 逐对推导。
  // 模型判出来的替代只是建议、不改旧条目状态：只有用户本人确认过的目标挂待确认纠正，没确认过的不打扰用户。
  for (const rel of pairs.values()) {
    if (rel.outcome !== "supersedes" || rel.source !== "relate") continue;
    const from = props.get(rel.from);
    const to = props.get(rel.to);
    if (!from || !to || from.state !== "active" || from.supersedes === rel.to || !anAskableTarget(to) || to.pending_corrections.includes(from.id)) continue;
    to.pending_corrections.push(from.id);
  }
  // 替代生效的口径（设计 2026-12-23 第 3 条）：
  // - ab correct 写下的更正（origin manual、不是模型第 2 层判的）：旧条目不是用户确认的、不是红线，就直接变 superseded，不等新条目被确认；
  // - 用户本人确认过的旧条目照旧等用户确认（§8.4"待确认的纠正不走自动转正"）；
  // - 模型建议的替代（supersedes_by_relate）永远不改旧条目状态，只给用户本人确认过的目标挂待确认纠正；
  // - 旧条目不是用户本人确认的，就不进待确认纠正（ab inbox 和 ab status 不再打扰用户）。
  for (const p of props.values()) {
    if (!p.supersedes || p.state !== "active") continue;
    const target = props.get(p.supersedes);
    if (p.supersedes_by_relate) {
      if (target && anAskableTarget(target)) target.pending_corrections.push(p.id);
      continue;
    }
    if (userConfirmedCorrection(p)) {
      if (!target) {
        if (!purgedIds.has(p.supersedes)) orphans++;
        continue;
      }
      target.state = "superseded";
      target.superseded_by = p.id;
      continue;
    }
    if (!target) continue;
    if (directlySuperseded(p, target)) {
      target.state = "superseded";
      target.superseded_by = p.id;
      continue;
    }
    if (anAskableTarget(target)) target.pending_corrections.push(p.id);
  }
  // 争议标记用最终的状态和确认再算一遍，和 visibility.modelDuplicatesOfConfirmed 同口径
  for (const id of modelDuplicateIds(props, relations)) props.get(id)!.disputed_by_duplicate = true;
  // 有更新标记（设计 2026-12-23 第 3 条修订）：旧条目有效、不是用户确认的，有同范围的有效新条目，
  // 这一对最新判定是模型判的 supersedes，就在旧条目上挂最新新条目的编号。新条目是否确认、旧条目是代码核对还是
  // 印证/采纳转正、是不是同一题里的第二个目标都一样；多条取最新。跨范围不挂（旧条目在别的范围可能仍成立）。
  const markUpdated = (oldId: string, newId: string): void => {
    const old = props.get(oldId), neu = props.get(newId);
    if (!old || !neu || old.state !== "active" || neu.state !== "active" || old.project_id !== neu.project_id) return;
    if (old.confirmed && (old.confirmed_by === null || old.confirmed_by === "user")) return;
    const previous = old.superseded_draft ? props.get(old.superseded_draft) : undefined;
    if (!previous || neu.seq > previous.seq) old.superseded_draft = neu.id;
  };
  for (const rel of relations) {
    if (rel.outcome !== "supersedes" || rel.source === "user") continue;
    markUpdated(rel.to, rel.from);
  }
  // 显式写在 remember.supersedes 上的旧草稿退场（手动更正/导入/收口）：保持原来的同范围草稿退场条件。
  for (const p of props.values()) {
    if (p.state !== "active" || p.confirmed || !p.supersedes || p.supersedes_by_relate) continue;
    const target = props.get(p.supersedes);
    if (target?.state !== "active" || target.confirmed || target.origin !== "extract" || target.project_id !== p.project_id) continue;
    const last = pairs.get(pairKey(p.id, target.id));
    if (last && !(last.outcome === "supersedes" && last.from === p.id)) continue;
    markUpdated(target.id, p.id);
  }
  const conflict_pairs: ConflictPair[] = [];
  for (const rel of relations) {
    if (rel.outcome !== "conflicts") continue;
    const a = props.get(rel.ids[0])!, b = props.get(rel.ids[1])!;
    if (a.state !== "active" || b.state !== "active") continue;
    a.conflicts.push(b.id);
    b.conflicts.push(a.id);
    conflict_pairs.push({ ids: rel.ids, ts: rel.ts });
  }
  const themes = memberLists(props, members);
  const duplicates = duplicateIndex(relations);
  // 指纹最后算：pending_corrections、superseded_by、superseded_draft、conflicts 都是上面几轮才定下来的
  for (const p of props.values()) p.fp = fingerprint(p);
  for (const t of themes.values()) {
    const k = knowledgeOf(derives.get(t.id) ?? []);
    t.knowledge = k?.knowledge ?? null;
    t.previous = k?.previous ?? null;
    t.title_sessions = k?.title_sessions ?? [];
    if (k?.knowledge.title) t.title = k.knowledge.title;
    t.dirty = isDirty(t, props, duplicates);
  }
  const titling = [...derives.values()].flat().filter((e) => e.body.scrubbed !== true && e.body.pinned === undefined && (e.body.title_by !== undefined || e.body.title_failed === true)).map((e) => ({ ts: e.ts, failed: e.body.title_failed === true }));
  return { props, themes, relations, conflict_pairs, orphans, detail_ignored, unknown, reverted, ephemeral, purged, titling };
}

// ---------- 写入 L1 前的统一检查（§8.11.2：种类、长度、密钥只在入口查一次） ----------

function tooLong(what: string, n: number, max: number): never {
  throw new Error(`${what}太长：${n} 字，上限 ${max} 字`);
}

function scanSecret(what: string, text: string | undefined): void {
  if (text !== undefined && secretKinds(text).length) throw new Error(`${what}里含密钥，先删掉再记`);
}

/**
 * 校验否掉的方案（§8.11.2）：只有决定能带、最多 5 项、各字段 ≤200 字、不含密钥。
 * evidence 下标越界的项由 keepAlternatives 丢掉，不算错误。
 */
export function checkAlternatives(kind: PropKind, alternatives: Alternative[] | undefined): void {
  if (!alternatives?.length) return;
  if (kind !== "decision") throw new Error(`否掉的方案只能记在决定上，这是一条${KIND_LABEL[kind]}`);
  if (alternatives.length > ALTERNATIVES_MAX) throw new Error(`否掉的方案最多 ${ALTERNATIVES_MAX} 项，收到 ${alternatives.length} 项`);
  for (const a of alternatives) {
    if (!a.option?.trim() || !a.rejected_because?.trim()) throw new Error("否掉的方案要同时写方案和否掉的原因");
    scanSecret("否掉的方案", a.option);
    scanSecret("否掉的方案", a.rejected_because);
    // 脱敏可能变长，长度按脱敏后的结果判一次（与正文同一口径）
    if ([...sanitize(a.option).text].length > ALTERNATIVE_FIELD_MAX_CHARS || [...sanitize(a.rejected_because).text].length > ALTERNATIVE_FIELD_MAX_CHARS)
      throw new Error(`否掉的方案每项最多 ${ALTERNATIVE_FIELD_MAX_CHARS} 字`);
  }
}

/** 详情是否一致（§8.11.3）：正文只 trim 后比原文，内部换行和缩进都算内容；否掉的方案整项比。 */
export function sameBody(a?: string | null, b?: string | null): boolean {
  return (a ?? "").trim() === (b ?? "").trim();
}

export function sameAlternatives(a?: Alternative[] | null, b?: Alternative[] | null): boolean {
  return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
}

/** 丢掉下标越界的方案（§8.11.2：引用的原话不存在就丢掉这一项，不丢整条）；没有剩下的返回 undefined。 */
export function keepAlternatives(alternatives: Alternative[] | undefined, evidenceCount: number): Alternative[] | undefined {
  const kept = alternatives?.filter((a) => a.evidence === undefined || (a.evidence >= 0 && a.evidence < evidenceCount));
  return kept?.length ? kept : undefined;
}

/**
 * 写入口的最后一个字段：先查密钥，再脱敏，再按脱敏后的长度查上限（只查一次）。
 * 检查在前：含密钥的正文整条拒掉（CLI 报错、导入丢字段、抽取丢字段并记 flag），不是偷偷打码。
 */
export function checkBodyField(kind: PropKind, body: string | undefined): string | undefined {
  if (body === undefined) return undefined;
  if (!BODY_KINDS.includes(kind)) throw new Error(`${KIND_LABEL[kind]}必须一行说清，不能带正文（正文只能给决定、事实、坑）`);
  scanSecret("正文", body);
  const clean = sanitize(body).text;
  if ([...clean].length > BODY_MAX_CHARS) tooLong("正文", [...clean].length, BODY_MAX_CHARS);
  return clean;
}

export function parseAnchor(anchor: string): { repo: string | null; path: string } {
  const idx = anchor.indexOf(":");
  return idx < 0 ? { repo: null, path: anchor } : { repo: anchor.slice(0, idx), path: anchor.slice(idx + 1) };
}

export function normalizeAnchor(raw: string): string {
  if (typeof raw !== "string" || /[\0\r\n]/.test(raw)) throw new Error(`无效的代码锚点: ${String(raw)}`);
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("代码锚点不能为空");
  if (secretKinds(raw).length > 0 || secretKinds(trimmed).length > 0) throw new Error("代码锚点里含密钥，先删掉再记");
  if (trimmed.startsWith("-") || trimmed.startsWith(":")) throw new Error(`代码锚点不能以 ${trimmed[0]} 开头: ${trimmed}`);
  if (trimmed.endsWith("/") || trimmed.endsWith("\\")) throw new Error(`代码锚点不能是目录路径: ${trimmed}`);
  if (/^[A-Za-z]:[/\\]/.test(trimmed)) throw new Error(`代码锚点不能是 Windows 盘符路径: ${trimmed}`);

  let repo: string | null = null;
  let relRaw = trimmed;
  const colon = trimmed.indexOf(":");
  if (colon >= 0) {
    repo = trimmed.slice(0, colon);
    relRaw = trimmed.slice(colon + 1);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(repo)) throw new Error(`跨仓锚点的项目名非法: ${repo}`);
    if (!relRaw.trim()) throw new Error(`跨仓锚点缺少相对路径: ${trimmed}`);
    if (relRaw.includes(":")) throw new Error(`代码锚点相对路径不能包含冒号: ${trimmed}`);
  }
  if (relRaw.startsWith("/") || relRaw.startsWith("\\")) throw new Error(`代码锚点必须是相对路径: ${trimmed}`);
  if (relRaw.startsWith("-")) throw new Error(`代码锚点相对路径不能以 - 开头: ${trimmed}`);
  if (relRaw.endsWith("/") || relRaw.endsWith("\\")) throw new Error(`代码锚点不能是目录路径: ${trimmed}`);

  const rawSegs = relRaw.split(/[\\/]+/);
  if (rawSegs.some((seg) => seg === ".." || seg === ".git")) throw new Error(`代码锚点不允许包含 .. 或 .git: ${trimmed}`);
  const segs = rawSegs.filter((seg) => seg !== "" && seg !== ".");
  if (!segs.length) throw new Error(`代码锚点路径为空: ${trimmed}`);
  const cleanPath = segs.join("/");
  if (cleanPath.startsWith("-")) throw new Error(`代码锚点相对路径不能以 - 开头: ${trimmed}`);
  return repo !== null ? `${repo}:${cleanPath}` : cleanPath;
}

export function checkAnchors(anchors: string[] | undefined): string[] | undefined {
  if (anchors === undefined) return undefined;
  if (!Array.isArray(anchors)) throw new Error("anchors 必须是字符串数组");
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of anchors) {
    const clean = normalizeAnchor(raw);
    if (!seen.has(clean)) {
      seen.add(clean);
      out.push(clean);
    }
  }
  if (out.length > ANCHORS_MAX) throw new Error(`代码锚点最多 ${ANCHORS_MAX} 个，收到 ${out.length} 个`);
  return out;
}

export function checkAnchorHead(head: string | undefined): void {
  if (head === undefined) return;
  if (typeof head !== "string" || !/^[0-9a-f]{7,40}$/.test(head)) {
    throw new Error(`无效的 anchor_head: ${String(head)}`);
  }
}

/** 写 remember 事件前的检查：种类、长度、密钥、脱敏。违反的抛错，调用方（CLI）报错退出；通过时就地换成脱敏后的字段。 */
export function checkRememberBody(b: RememberBody): void {
  if (b.redline !== undefined && typeof b.redline !== "boolean") throw new Error("redline 必须是布尔值");
  if (b.redline === true && b.on_demand === true) throw new Error("安全红线（redline）必须常驻，不能同时标成按需（on_demand）");
  const body = checkBodyField(b.kind, b.body);
  if (body !== undefined) b.body = body;
  checkAlternatives(b.kind, b.alternatives);
  if (b.anchors !== undefined) {
    const checked = checkAnchors(b.anchors);
    b.anchors = checked?.length ? checked : undefined;
  }
  checkAnchorHead(b.anchor_head);
  scanSecret("正文", b.text);
  scanSecret("背景", b.why);
  for (const e of b.evidence ?? []) scanSecret("原话", e.quote);
  // evidence 下标越界的方案在这里丢掉（导入、抽取、手写都不再各自判断），通过的换成脱敏后的文字
  b.alternatives = keepAlternatives(b.alternatives, b.evidence?.length ?? 0)?.map((a) => ({
    ...a,
    option: sanitize(a.option).text,
    rejected_because: sanitize(a.rejected_because).text,
  }));
}

/** 写 tag 事件前的检查与规范化（anchors=[] 为合法清空操作）。 */
export function checkTagBody(b: TagBody): void {
  if (b.guidance !== undefined && typeof b.guidance !== "boolean") throw new Error("guidance 必须是布尔值");
  if (b.on_demand !== undefined && typeof b.on_demand !== "boolean") throw new Error("on_demand 必须是布尔值");
  if (b.redline !== undefined && typeof b.redline !== "boolean") throw new Error("redline 必须是布尔值");
  if (b.redline === true && b.on_demand === true) throw new Error("安全红线（redline）必须常驻，不能同时标成按需（on_demand）");
  if (b.scenes !== undefined) {
    if (!Array.isArray(b.scenes) || b.scenes.some((s) => !(SCENES as readonly string[]).includes(s))) {
      throw new Error(`scenes 必须是 ${SCENES.join("|")} 的数组`);
    }
  }
  if (b.anchors !== undefined) b.anchors = checkAnchors(b.anchors);
  checkAnchorHead(b.anchor_head);
}

/** 写 detail 事件前的检查与脱敏。目标种类和原话条数由调用方从投影里取。 */
export function checkDetailBody(kind: PropKind, b: DetailBody, evidenceCount: number): void {
  const body = checkBodyField(kind, b.body);
  if (body !== undefined) b.body = body;
  checkAlternatives(kind, b.alternatives);
  b.alternatives = keepAlternatives(b.alternatives, evidenceCount)?.map((a) => ({
    ...a,
    option: sanitize(a.option).text,
    rejected_because: sanitize(a.rejected_because).text,
  }));
}
