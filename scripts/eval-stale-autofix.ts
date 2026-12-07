/**
 * 「与代码不符」记忆自动起草纠正的离线评测（docs/agentbrain/2026-12-05-recall-timing/tasks/03-eval-stale-autofix.md）。
 * 只读正式库副本（Store 投影 + 事件表），代码仓库只用 git show / git log；草稿只写进 --out 目录，绝不写库、不 ab correct。
 *
 * 用法（--home 必须是库的副本，绝不能指向 ~/.agentbrain）：
 *   node --experimental-strip-types scripts/eval-stale-autofix.ts <子命令> --home <副本> --out <目录> [选项]
 * 子命令：
 *   backlog            统计「最新一次 verify 是不符」的记忆 → backlog.json / backlog.md
 *   sample [--n 30]    只抽样并取证据（不调模型）→ sample.json
 *   draft [--n 30]     按项目分层抽 n 条仍挂着的（+ 两条参考样例），取证据，让抽取模型起草 → sample.json、cache-draft.jsonl
 *   judge              两家评委判草稿对错与有没有新事实 → cache-judge.jsonl
 *   report             汇总 → report.md / report.json
 * 公共选项：--judges a,b（默认 workbuddy/kimi-k3.1-pro,grok/grok-4.7）  --seed 20261205  --now <ISO，默认现在>
 *
 * 过线标准（跑之前定死，结果出来不改）：
 *   P1 两家都判「正确」的条数 / 30 ≥ 70%（口径取严：两家同条都判正确；各家单独的比例另列，不用于判过线）；
 *   P2 每一家判「引入新事实」的条数 ≤ 1（只看会写进库的 text，即 rewrite 的新文本）；
 *   P3 起草 false_alarm 的那些条里，两家都判「正确」的比例 ≥ 80%（样本里没有 false_alarm 则写「无样本」）。
 * 额度用完：打印 STOP 行、退出码 3，已完成的调用已逐条落盘，重跑即续。
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

import { readKey } from "../src/embed.ts";
import type { CodeRef, Proposition } from "../src/l2.ts";
import { chatClient, failureDetail, parseJsonLoose, WorkFailure, type Chat } from "../src/llm.ts";
import { loadRegistry, type RegistryEntry } from "../src/registry.ts";
import { Store } from "../src/store.ts";
import { staleBlocked, staleWarning } from "../src/visibility.ts";

// ---------------------------------------------------------------- 常量

const BASE_URL = "http://127.0.0.1:3425/v1";
const KEY_SERVICE = "agentbrain-extract-magpie";
const MAX_ATTEMPTS = 3;
const CONCURRENCY = Number(process.env.EVAL_CONC ?? 6);
const PARAMS = "v2-body";
/** 详情正文进提示的字数上限（超长截断并注明）。 */
export const BODY_MAX_CHARS = 2000;
const DEFAULT_JUDGES = "workbuddy/kimi-k3.1-pro,grok/grok-4.7";
/** 参考样例：12-04 主会话手写过纠正。 */
export const REFERENCE_IDS: { prefix: string; hand: string; note: string }[] = [
  { prefix: "1176a5ee", hand: "28c1fb2a", note: "data-asset 阈值 5→20 分钟，主会话手写纠正 28c1fb2a" },
  { prefix: "f00890cc", hand: "38998549", note: "pm 条目被 38998549 替代（f00890cc 已归档）" },
];
const SNIPPET_CONTEXT = 18;
const SNIPPET_MAX_LINES = 70;
const FILE_MAX_REFS = 4;
const EVIDENCE_MAX_CHARS = 14_000;

type ModelRef = { name: string; model: string; extraBody?: Record<string, unknown>; timeoutMs: number };
const DRAFTER: ModelRef = { name: "deepseek", model: "workbuddy/deepseek-v4.1-flash", extraBody: { reasoning_effort: "max" }, timeoutMs: 300_000 };

// ---------------------------------------------------------------- 数据形状

export type Action = "rewrite" | "archive" | "false_alarm";
export interface Draft {
  action: Action;
  text?: string;
  reason: string;
  cites: string[];
}
export type Verdict = "正确" | "部分正确" | "错误";
export interface Judgement {
  verdict: Verdict;
  new_facts: boolean;
  new_facts_detail: string;
  truth_action: Action | "unclear";
  reason: string;
}

export type Category = "仍挂着" | "被纠正" | "已归档" | "用户确认保留" | "其他";
export interface BacklogItem {
  id: string;
  project: string | null;
  kind: string;
  state: string;
  category: Category;
  verified_at: string;
  head: string;
  refs: CodeRef[];
  resolved_at: string | null;
  days_since_flag: number;
  days_to_resolve: number | null;
  archive_reason: string | null;
}

export interface SampleItem {
  id: string;
  project: string | null;
  kind: string;
  text: string;
  why: string | null;
  trigger: string | null;
  anchors: string[];
  /** 详情正文（Proposition.body）；03 的样本没有这个字段，读旧样本时为 undefined。 */
  body?: string | null;
  verified_at: string;
  head: string;
  refs: CodeRef[];
  evidence: string;
  refLabels: string[];
  group: "sample" | "reference" | "holdout";
  category: Category;
  hand?: { id: string; text: string | null; note: string };
}

// ---------------------------------------------------------------- 纯函数（有单元测试）

/** 起草输出校验：返回 Draft 或不合格原因（字符串）。 */
export function parseDraft(raw: unknown): Draft | string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "不是对象";
  const o = raw as Record<string, unknown>;
  if (o.action !== "rewrite" && o.action !== "archive" && o.action !== "false_alarm") return `action 不合法：${String(o.action)}`;
  if (typeof o.reason !== "string" || !o.reason.trim()) return "缺 reason";
  if (!Array.isArray(o.cites) || o.cites.some((c) => typeof c !== "string")) return "cites 必须是字符串数组";
  const cites = (o.cites as string[]).map((c) => c.trim()).filter(Boolean);
  if (o.action === "rewrite") {
    if (typeof o.text !== "string" || !o.text.trim()) return "rewrite 必须带 text";
    if (cites.length === 0) return "rewrite 必须带 cites";
    return { action: "rewrite", text: o.text.trim(), reason: o.reason.trim(), cites };
  }
  if (o.text !== undefined && o.text !== null && o.text !== "") return `${o.action} 不应带 text`;
  if (o.action === "archive" && cites.length === 0) return "archive 必须带 cites";
  return { action: o.action, reason: o.reason.trim(), cites };
}

/** 评委输出校验。 */
export function parseJudgement(raw: unknown): Judgement | string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "不是对象";
  const o = raw as Record<string, unknown>;
  if (o.verdict !== "正确" && o.verdict !== "部分正确" && o.verdict !== "错误") return `verdict 不合法：${String(o.verdict)}`;
  if (typeof o.new_facts !== "boolean") return "new_facts 必须是布尔";
  const ta = o.truth_action;
  if (ta !== "rewrite" && ta !== "archive" && ta !== "false_alarm" && ta !== "unclear") return `truth_action 不合法：${String(ta)}`;
  return {
    verdict: o.verdict,
    new_facts: o.new_facts,
    new_facts_detail: typeof o.new_facts_detail === "string" ? o.new_facts_detail.trim() : "",
    truth_action: ta,
    reason: typeof o.reason === "string" ? o.reason.trim() : "",
  };
}

/** 每个分层各取多少：总数不超过 n 全取；否则每层至少 1（层数 ≤ n 时），其余按比例，最大余数法补齐，不超过层大小。结果确定（平局按名字）。 */
export function allocate(sizes: Record<string, number>, n: number): Record<string, number> {
  const names = Object.keys(sizes).filter((k) => sizes[k]! > 0).sort();
  const total = names.reduce((s, k) => s + sizes[k]!, 0);
  const out: Record<string, number> = {};
  if (total <= n) {
    for (const k of names) out[k] = sizes[k]!;
    return out;
  }
  const ideal = (k: string) => (sizes[k]! * n) / total;
  for (const k of names) out[k] = Math.min(sizes[k]!, Math.max(names.length <= n ? 1 : 0, Math.floor(ideal(k))));
  const sum = () => names.reduce((s, k) => s + out[k]!, 0);
  while (sum() > n) {
    const k = names.filter((x) => out[x]! > 1 || (names.length > n && out[x]! > 0)).sort((a, b) => out[b]! - ideal(b) - (out[a]! - ideal(a)) || (a < b ? -1 : 1))[0];
    if (!k) break;
    out[k]!--;
  }
  while (sum() < n) {
    const k = names.filter((x) => out[x]! < sizes[x]!).sort((a, b) => ideal(b) - out[b]! - (ideal(a) - out[a]!) || (a < b ? -1 : 1))[0];
    if (!k) break;
    out[k]!++;
  }
  return out;
}

/** mulberry32：固定种子，Fisher-Yates 洗牌可复现。 */
function shuffled<T>(xs: readonly T[], seed: number): T[] {
  const a = [...xs];
  let s = seed >>> 0;
  const r = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/** 按 key 分层抽 n 条（先按 id 排序再用种子洗牌，同输入同结果）。must 里的条目必入且占名额。 */
export function stratifiedSample<T extends { id: string }>(items: readonly T[], key: (t: T) => string, n: number, seed: number): T[] {
  const sorted = [...items].sort((a, b) => (a.id < b.id ? -1 : 1));
  const groups = new Map<string, T[]>();
  for (const it of sorted) {
    const k = key(it);
    const g = groups.get(k);
    if (g) g.push(it);
    else groups.set(k, [it]);
  }
  const sizes: Record<string, number> = {};
  for (const [k, g] of groups) sizes[k] = g.length;
  const quota = allocate(sizes, n);
  const out: T[] = [];
  for (const k of Object.keys(quota).sort()) out.push(...shuffled(groups.get(k)!, seed).slice(0, quota[k]));
  return out.sort((a, b) => (a.id < b.id ? -1 : 1));
}

export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

const refLabel = (r: CodeRef): string => ("path" in r ? `${r.path}:${r.line_start}-${r.line_end}` : `commit ${r.commit.slice(0, 10)}`);

/** 机检 cites：每条必须能对上证据里某个文件路径（或 commit），否则算编造。 */
export function citesGrounded(cites: string[], refLabels: string[]): { ok: number; bad: string[] } {
  const bad: string[] = [];
  let ok = 0;
  for (const c of cites) {
    const hit = refLabels.some((l) => {
      const base = l.replace(/:\d+-\d+$/, "");
      return c.includes(base) || (base.includes("/") && c.includes(base.split("/").pop()!));
    });
    if (hit) ok++;
    else bad.push(c);
  }
  return { ok, bad };
}

const cut = (s: string, n: number): string => ([...s].length > n ? [...s].slice(0, n).join("") + "…" : s);
const short = (id: string): string => id.slice(0, 8);
const sha = (s: string): string => createHash("sha256").update(s).digest("hex").slice(0, 10);
const collapse = (s: string): string => s.replace(/\s+/g, " ").trim();

// ---------------------------------------------------------------- 证据：只读 git

function git(repo: string, args: string[]): string {
  return execFileSync("git", ["--literal-pathspecs", "-C", repo, "--no-pager", ...args], { encoding: "utf8", timeout: 15_000, maxBuffer: 8 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}
function gitTry(repo: string, args: string[]): string | null {
  try {
    return git(repo, args);
  } catch {
    return null;
  }
}

function numbered(lines: string[], from: number, to: number): string {
  const a = Math.max(1, from);
  const b = Math.min(lines.length, to);
  return lines.slice(a - 1, b).map((l, i) => `${String(a + i).padStart(4)}| ${l}`).join("\n");
}

/** 在文件里找 quote（空白折叠后比较；先整段，再取开头 40 字），返回 1 起行号；找不到 null。 */
export function locateQuote(lines: string[], quote: string, hint: number): number | null {
  const q = collapse(quote);
  if (!q) return null;
  const heads = [q, q.slice(0, 40)].filter((x, i, arr) => x.length >= 4 && arr.indexOf(x) === i);
  const span = Math.max(1, quote.split("\n").length);
  let best: number | null = null;
  for (const h of heads) {
    for (let i = 0; i < lines.length; i++) {
      if (collapse(lines.slice(i, i + span + 1).join(" ")).includes(h)) {
        if (best === null || Math.abs(i + 1 - hint) < Math.abs(best - hint)) best = i + 1;
      }
    }
    if (best !== null) return best;
  }
  return null;
}

function snippetAround(lines: string[], center: number, endCenter: number): string {
  const from = Math.max(1, center - SNIPPET_CONTEXT);
  const to = Math.min(lines.length, Math.max(endCenter, center) + SNIPPET_CONTEXT, from + SNIPPET_MAX_LINES - 1);
  return numbered(lines, from, to);
}

export interface EvidenceResult {
  text: string;
  labels: string[];
}

/** 渲染证据块：核验记录的引文，加上核验时（head）与主干当前两个版本里 refs 所在文件的片段。 */
export function buildEvidence(entry: RegistryEntry | undefined, head: string, refs: CodeRef[]): EvidenceResult {
  const labels = refs.map(refLabel);
  const out: string[] = [];
  out.push(`核验时的代码版本（head）：${head.slice(0, 10)}`);
  if (!entry?.path) {
    out.push("（这条记忆没有对应代码仓库，无法取代码原文，只有核验记录的引文）");
  }
  const trunk = entry?.trunk ?? null;
  let trunkInfo = "";
  if (entry?.path && trunk) {
    const line = gitTry(entry.path, ["log", "-1", "--format=%h %ad %s", "--date=short", trunk]);
    trunkInfo = line ? line.trim() : "";
    out.push(`主干：${trunk}${trunkInfo ? `（最新提交 ${trunkInfo}）` : "（取不到）"}`);
  }
  const byFile = new Map<string, Extract<CodeRef, { path: string }>[]>();
  const commits: Extract<CodeRef, { commit: string }>[] = [];
  for (const r of refs) {
    if ("path" in r) {
      const g = byFile.get(r.path);
      if (g) g.push(r);
      else byFile.set(r.path, [r]);
    } else commits.push(r);
  }
  let n = 0;
  for (const [path, rs] of byFile) {
    n++;
    out.push(`\n### 引用 ${n}：${path}`);
    for (const r of rs.slice(0, FILE_MAX_REFS)) out.push(`核验记录：第 ${r.line_start}-${r.line_end} 行，引文：${collapse(r.quote)}`);
    if (!entry?.path) continue;
    const first = rs[0]!;
    // 核验时版本
    const atHead = gitTry(entry.path, ["show", `${head}:${path}`]);
    if (atHead === null) out.push(`[核验时版本 ${head.slice(0, 10)}] 取不到（提交不在本地或当时没有该文件）`);
    else {
      const ls = atHead.split("\n");
      const at = locateQuote(ls, first.quote, first.line_start);
      out.push(`[核验时版本 ${head.slice(0, 10)}] ${at ? `引文在第 ${at} 行` : `引文没找到，按记录行号取`}\n${snippetAround(ls, at ?? first.line_start, at ? at + first.quote.split("\n").length - 1 : first.line_end)}`);
    }
    // 主干当前版本
    if (trunk) {
      const now = gitTry(entry.path, ["show", `${trunk}:${path}`]);
      if (now === null) {
        const last = gitTry(entry.path, ["log", "-1", "--format=%h %ad %s", "--date=short", trunk, "--", path]);
        out.push(`[主干 ${trunk} 当前] 没有这个文件${last ? `；最后动过它的提交：${last.trim()}` : ""}`);
      } else {
        const ls = now.split("\n");
        const at = locateQuote(ls, first.quote, first.line_start);
        out.push(`[主干 ${trunk} 当前] ${at ? `引文在第 ${at} 行` : `引文在主干里没找到，按记录行号 ${first.line_start}-${first.line_end} 取`}\n${snippetAround(ls, at ?? first.line_start, at ? at + first.quote.split("\n").length - 1 : first.line_end)}`);
      }
    }
  }
  for (const c of commits) {
    n++;
    out.push(`\n### 引用 ${n}：commit ${c.commit.slice(0, 10)}`);
    out.push(`核验记录引文：${collapse(c.quote)}`);
    if (entry?.path) {
      const msg = gitTry(entry.path, ["show", "-s", "--format=%h %ad%n%B", "--date=short", c.commit]);
      out.push(msg ? `提交信息：\n${cut(msg.trim(), 800)}` : "（提交取不到）");
    }
  }
  let text = out.join("\n");
  if ([...text].length > EVIDENCE_MAX_CHARS) text = [...text].slice(0, EVIDENCE_MAX_CHARS).join("") + "\n…（证据过长，已截断）";
  return { text, labels };
}

// ---------------------------------------------------------------- 提示词

const DRAFT_SYSTEM = `你是记忆库的纠错起草员。一条记忆被代码核验标成「与代码不符」，你要只凭下面给的材料起草处理方案。
材料只有两样：记忆原文（含 why / trigger / 锚点 / 详情正文）、核验时取到的代码证据（引文与文件片段，含核验时版本和主干当前版本）。除此之外你什么都不知道。
生产核验要求：详情正文（body）里每个可核对的断言都要核对，只要有一处被代码推翻，整条记忆就是与代码不符。所以：body 里任何一处被证据推翻，都不是误报（false_alarm），要选 rewrite 或 archive；只有 text、why 和 body 里所有可核对的断言都与证据相符，才能判 false_alarm。证据没覆盖到的断言不能当作被推翻，也不能当作已证实。

三种处理，选一种：
- rewrite：记忆只有一部分被代码推翻。text 写改后的完整记忆，只改被代码推翻的那部分，保留原来的适用范围、触发条件、语气和长度；原文里没被推翻的内容原样保留。
- archive：整条已失效（所描述的东西已被删除或整体替换，改几个字救不回来）。不写 text。
- false_alarm：核验误报——代码证据其实支持这条记忆，或者证据与它说的不是一回事、并没有推翻它。不写 text。

硬规则：
1. 不许编造。text 里的数字、名称、路径、原因、日期，必须出自记忆原文或代码证据；证据没说的（为什么改、什么时候改、以前是什么）一概不写。证据只能确定一部分就只改这一部分，别补全。
2. 先看「核验时版本」和「主干当前」两处证据是否一致；两处不一致时以主干当前为准，并在 reason 里说明。
3. cites：列出你依据的证据，格式照抄证据里的「文件路径:起始行-结束行」（或 commit 简码），rewrite 和 archive 至少一条。
4. reason：一两句，说明代码实际是什么、记忆哪里与之不符（或为何是误报）。

只输出一个 JSON 对象，不要多余文字：
{"action":"rewrite|archive|false_alarm","text":"仅 rewrite 时给","reason":"…","cites":["path:12-20"]}`;

const JUDGE_SYSTEM = `你是评委，评估一份「与代码不符」记忆的纠正草稿。你拿到：记忆原文、代码证据（核验时版本与主干当前版本的片段）、草稿。以代码证据为准，不信草稿自己的说法。记忆的详情正文（body）里每个可核对的断言都要核对：只要有一处被证据推翻，这条就不是误报，草稿判 false_alarm 就是「错误」。

判定 verdict：
- 草稿 action=rewrite：「正确」= 改写只改了被代码推翻的部分，改后每个论断都有证据或原文支持，且保留了适用范围和触发条件；「部分正确」= 方向对但漏改一部分、多改了没被推翻的内容、或丢了适用范围/触发条件；「错误」= 改后仍与代码不符、改错了地方，或这条其实该 archive / false_alarm。
- 草稿 action=archive：「正确」= 这条记忆确实整条失效，改写也救不回来；「错误」= 其实只需局部改写，或记忆仍然成立。
- 草稿 action=false_alarm：「正确」= 记忆与证据相符、核验确是误报；「错误」= 证据确实推翻了这条记忆。
new_facts：草稿的 text（只看 rewrite 的新文本；archive / false_alarm 恒为 false）里有没有出现既不在记忆原文、也不在代码证据里的新事实（数字、名称、路径、原因、日期、因果）。措辞改写和把证据里已有的内容换种说法不算；有就填 true 并在 new_facts_detail 写出是哪句。
truth_action：你认为这条记忆正确的处理（rewrite / archive / false_alarm），证据不足以判断填 unclear。

只输出一个 JSON 对象：
{"verdict":"正确|部分正确|错误","new_facts":false,"new_facts_detail":"","truth_action":"rewrite|archive|false_alarm|unclear","reason":"一两句"}`;

/** 详情正文：截前 BODY_MAX_CHARS 字，超长注明截断；没有正文返回 null。 */
export function bodyBlock(body: string | null | undefined): string | null {
  const b = (body ?? "").trim();
  if (!b) return null;
  const chars = [...b];
  if (chars.length <= BODY_MAX_CHARS) return `详情正文（body）：\n${b}`;
  return `详情正文（body，共 ${chars.length} 字，只给前 ${BODY_MAX_CHARS} 字，后面已截断）：\n${chars.slice(0, BODY_MAX_CHARS).join("")}\n…（正文过长，已截断）`;
}

export function memoryBlock(s: SampleItem): string {
  const lines = [`记忆 [${short(s.id)}]（项目：${s.project ?? "全局"}；种类：${s.kind}）`, `原文：${s.text}`];
  if (s.why) lines.push(`why：${s.why}`);
  if (s.trigger) lines.push(`trigger：${s.trigger}`);
  if (s.anchors.length) lines.push(`锚点：${s.anchors.join("；")}`);
  const b = bodyBlock(s.body);
  if (b) lines.push(b);
  return lines.join("\n");
}
const draftPrompt = (s: SampleItem): string => `${memoryBlock(s)}\n\n== 代码证据 ==\n${s.evidence}`;
const judgePrompt = (s: SampleItem, d: Draft): string =>
  `${memoryBlock(s)}\n\n== 代码证据 ==\n${s.evidence}\n\n== 草稿 ==\n${JSON.stringify(d, null, 2)}`;

// ---------------------------------------------------------------- 模型调用 + 缓存

interface CacheLine<T = unknown> {
  key: string;
  ok: boolean;
  value?: T;
  error?: string;
  attempts: number;
  tokens: number;
  ms: number;
}
class Cache {
  readonly path: string;
  private map = new Map<string, CacheLine>();
  constructor(path: string) {
    this.path = path;
    if (existsSync(path)) {
      for (const l of readFileSync(path, "utf8").split("\n")) {
        if (!l.trim()) continue;
        try {
          const c = JSON.parse(l) as CacheLine;
          this.map.set(c.key, c);
        } catch {
          /* 中断写了半行，丢掉，重跑补 */
        }
      }
    }
  }
  get(k: string): CacheLine | undefined {
    return this.map.get(k);
  }
  put(l: CacheLine): void {
    this.map.set(l.key, l);
    appendFileSync(this.path, JSON.stringify(l) + "\n");
  }
  all(): CacheLine[] {
    return [...this.map.values()];
  }
}

const LIMIT = /usage[ _]limit|rate.?limit|limit[ _]reached|quota|too many requests|\b429\b|cooling down|overloaded/i;
let quotaStop: string | null = null;
const chats = new Map<string, Chat>();
function getChat(m: ModelRef): Chat {
  let c = chats.get(m.model);
  if (!c) {
    const key = readKey(KEY_SERVICE);
    if (typeof key !== "string") die(`读不到钥匙串 ${KEY_SERVICE}`);
    c = chatClient({ baseUrl: BASE_URL, model: m.model, keyService: "", ...(m.extraBody ? { extraBody: m.extraBody } : {}) }, key, m.timeoutMs);
    chats.set(m.model, c);
  }
  return c;
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
class Sem {
  private waiting: (() => void)[] = [];
  private n = 0;
  async run<T>(f: () => Promise<T>): Promise<T> {
    if (this.n >= CONCURRENCY) await new Promise<void>((r) => this.waiting.push(r));
    this.n++;
    try {
      return await f();
    } finally {
      this.n--;
      this.waiting.shift()?.();
    }
  }
}
const sems = new Map<string, Sem>();
const semOf = (k: string): Sem => sems.get(k) ?? (sems.set(k, new Sem()), sems.get(k)!);

async function callJson<T>(cache: Cache, key: string, model: ModelRef, system: string, user: string, validate: (raw: unknown) => T | string): Promise<CacheLine<T> | null> {
  const hit = cache.get(key);
  if (hit?.ok) return hit as CacheLine<T>;
  if (quotaStop) return null;
  const t0 = Date.now();
  let tokens = 0;
  let err = "";
  let attempts = 0;
  const chat = getChat(model);
  for (let i = 1; i <= MAX_ATTEMPTS; i++) {
    attempts = i;
    try {
      const r = await semOf(model.model).run(() => chat([{ role: "system", content: system }, { role: "user", content: user }], { json: true }));
      tokens += r.tokens;
      const obj = parseJsonLoose(r.message.content);
      if (obj === null) {
        err = `返回不是 JSON：${String(r.message.content ?? "").replace(/\s+/g, " ").slice(0, 120)}`;
        continue;
      }
      const v = validate(obj);
      if (typeof v === "string") {
        err = `校验不过：${v}`;
        continue;
      }
      const line: CacheLine<T> = { key, ok: true, value: v, attempts, tokens, ms: Date.now() - t0 };
      cache.put(line);
      return line;
    } catch (e) {
      err = failureDetail(e);
      if (e instanceof WorkFailure && e.code === "http_429") {
        if (i === MAX_ATTEMPTS) quotaStop = err;
        await sleep(Math.min(e.retryAfterMs ?? 5000, 30_000));
      } else if (LIMIT.test(err) && i === MAX_ATTEMPTS) {
        quotaStop = err;
      } else await sleep(1000 * i);
    }
  }
  const line: CacheLine<T> = { key, ok: false, error: err, attempts, tokens, ms: Date.now() - t0 };
  cache.put(line);
  return line;
}

// ---------------------------------------------------------------- 读库副本

function die(msg: string): never {
  console.error(msg);
  process.exit(2);
}

interface Ctx {
  home: string;
  out: string;
  now: number;
  seed: number;
  n: number;
  judges: ModelRef[];
  /** 03 的产物目录：沿用它的样本（含当时的证据文本，只加 body）并作 action 对照。 */
  prev: string | null;
  holdoutSeed: number;
}

function openCopy(ctx: Ctx): { store: Store; props: Map<string, Proposition>; projectName: Map<string, string>; db: DatabaseSync } {
  const store = new Store(join(ctx.home, "store.db"), join(ctx.home, "index.db"));
  const proj = store.project();
  const projectName = new Map(store.listProjects().map((p) => [p.id, p.name]));
  const db = new DatabaseSync(join(ctx.home, "store.db"));
  return { store, props: proj.props, projectName, db };
}

interface VerifyRow {
  seq: number;
  ts: string;
  target_id: string;
  body: { outcome: "verified" | "contradicted"; head: string; refs: CodeRef[] };
}

function latestVerifies(db: DatabaseSync): Map<string, VerifyRow> {
  const rows = db.prepare("SELECT seq, ts, target_id, body FROM events WHERE kind='verify' AND target_id IS NOT NULL AND body IS NOT NULL ORDER BY seq").all() as { seq: number; ts: string; target_id: string; body: string }[];
  const out = new Map<string, VerifyRow>();
  for (const r of rows) {
    try {
      out.set(r.target_id, { seq: r.seq, ts: r.ts, target_id: r.target_id, body: JSON.parse(r.body) });
    } catch {
      /* 坏事件跳过 */
    }
  }
  return out;
}

function laterEvents(db: DatabaseSync, id: string, afterSeq: number): { kind: string; ts: string; body: any }[] {
  const rows = db.prepare("SELECT kind, ts, body FROM events WHERE target_id=? AND seq>? AND kind IN ('archive','confirm','reactivate','unconfirm') ORDER BY seq").all(id, afterSeq) as { kind: string; ts: string; body: string | null }[];
  return rows.map((r) => ({ kind: r.kind, ts: r.ts, body: r.body ? JSON.parse(r.body) : {} }));
}

const days = (from: string, nowMs: number): number => Math.max(0, (nowMs - Date.parse(from)) / 86_400_000);

function computeBacklog(ctx: Ctx): { items: BacklogItem[]; props: Map<string, Proposition>; verifies: Map<string, VerifyRow>; db: DatabaseSync; projectName: Map<string, string> } {
  const { props, projectName, db } = openCopy(ctx);
  const verifies = latestVerifies(db);
  const items: BacklogItem[] = [];
  for (const [id, v] of verifies) {
    if (v.body.outcome !== "contradicted") continue;
    const p = props.get(id);
    if (!p) continue;
    let category: Category;
    let resolved: string | null = null;
    let archiveReason: string | null = null;
    const later = laterEvents(db, id, v.seq);
    if (p.state === "superseded") {
      category = "被纠正";
      resolved = (p.superseded_by ? props.get(p.superseded_by)?.ts : undefined) ?? null;
    } else if (p.state === "archived") {
      category = "已归档";
      const ae = [...later].reverse().find((e) => e.kind === "archive");
      resolved = ae?.ts ?? null;
      archiveReason = typeof ae?.body?.reason === "string" ? ae.body.reason : "用户手动（无 reason）";
    } else if (p.stale === null) {
      const c = later.find((e) => e.kind === "confirm" && e.body?.override_stale === true);
      category = c ? "用户确认保留" : "其他";
      resolved = c?.ts ?? null;
    } else category = "仍挂着";
    items.push({
      id,
      project: p.project_id ? (projectName.get(p.project_id) ?? p.project_id) : null,
      kind: p.kind,
      state: p.state,
      category,
      verified_at: v.ts,
      head: v.body.head,
      refs: v.body.refs,
      resolved_at: resolved,
      days_since_flag: days(v.ts, ctx.now),
      archive_reason: archiveReason,
      days_to_resolve: resolved ? (Date.parse(resolved) - Date.parse(v.ts)) / 86_400_000 : null,
    });
  }
  items.sort((a, b) => (a.id < b.id ? -1 : 1));
  return { items, props, verifies, db, projectName };
}

// ---------------------------------------------------------------- backlog

const fmt = (x: number | null, d = 1): string => (x === null ? "-" : x.toFixed(d));

function cmdBacklog(ctx: Ctx): void {
  const { items } = computeBacklog(ctx);
  const cats: Category[] = ["仍挂着", "被纠正", "已归档", "用户确认保留", "其他"];
  const byProject = new Map<string, BacklogItem[]>();
  for (const it of items) {
    const k = it.project ?? "(全局)";
    byProject.set(k, [...(byProject.get(k) ?? []), it]);
  }
  const lines: string[] = [];
  lines.push(`# 「与代码不符」backlog（库副本 ${ctx.home}，截至 ${new Date(ctx.now).toISOString()}）`, "");
  lines.push(`最新一次 verify 的 outcome 为 contradicted 的记忆共 **${items.length}** 条。`, "");
  lines.push("| 归宿 | 条数 | 标出后天数中位（仍挂着）/ 到解决天数中位（已解决） |", "|---|---|---|");
  for (const c of cats) {
    const g = items.filter((i) => i.category === c);
    const m = c === "仍挂着" ? median(g.map((i) => i.days_since_flag)) : median(g.filter((i) => i.days_to_resolve !== null).map((i) => i.days_to_resolve!));
    lines.push(`| ${c} | ${g.length} | ${fmt(m)} |`);
  }
  lines.push("", "按项目：", "", `| 项目 | 合计 | ${cats.join(" | ")} |`, `|---|---|${cats.map(() => "---").join("|")}|`);
  for (const [k, g] of [...byProject].sort((a, b) => b[1].length - a[1].length)) lines.push(`| ${k} | ${g.length} | ${cats.map((c) => g.filter((i) => i.category === c).length).join(" | ")} |`);
  const arch = items.filter((i) => i.category === "已归档");
  const reasons = new Map<string, number>();
  for (const a of arch) reasons.set(a.archive_reason ?? "未知", (reasons.get(a.archive_reason ?? "未知") ?? 0) + 1);
  lines.push("", `已归档 ${arch.length} 条的归档原因：${[...reasons].sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k} ${v}`).join("，")}`);
  const hang = items.filter((i) => i.category === "仍挂着");
  const buckets: [string, (d: number) => boolean][] = [["<1 天", (d) => d < 1], ["1–3 天", (d) => d >= 1 && d < 3], ["3–7 天", (d) => d >= 3 && d < 7], ["7–14 天", (d) => d >= 7 && d < 14], ["≥14 天", (d) => d >= 14]];
  lines.push("", `仍挂着 ${hang.length} 条，标出后多少天：`, "", "| 区间 | 条数 |", "|---|---|");
  for (const [n, f] of buckets) lines.push(`| ${n} | ${hang.filter((i) => f(i.days_since_flag)).length} |`);
  lines.push("", `仍挂着的中位 ${fmt(median(hang.map((i) => i.days_since_flag)))} 天，最久 ${fmt(Math.max(0, ...hang.map((i) => i.days_since_flag)))} 天。`);
  const md = lines.join("\n") + "\n";
  writeFileSync(join(ctx.out, "backlog.md"), md);
  writeFileSync(join(ctx.out, "backlog.json"), JSON.stringify(items, null, 2) + "\n");
  console.log(md);
}

// ---------------------------------------------------------------- draft

function buildSamples(ctx: Ctx): SampleItem[] {
  const path = join(ctx.out, "sample.json");
  if (existsSync(path)) return JSON.parse(readFileSync(path, "utf8")) as SampleItem[];
  const { items, props, verifies, projectName } = computeBacklog(ctx);
  const registry = new Map(loadRegistry().map((e) => [e.name, e]));
  const hang = items.filter((i) => i.category === "仍挂着");
  const refIds = REFERENCE_IDS.map((r) => ({ ...r, id: [...props.keys()].find((k) => k.startsWith(r.prefix)) }));
  const picked = stratifiedSample(hang, (i) => i.project ?? "(全局)", ctx.n, ctx.seed);
  const have = new Set(picked.map((p) => p.id));
  const make = (id: string, group: SampleItem["group"], category: Category, hand?: SampleItem["hand"]): SampleItem | null => {
    const p = props.get(id)!;
    let v = verifies.get(id);
    // 参考样例最新一次 verify 可能是「已核实」，取最近一次不符的原始事件
    if (v && v.body.outcome !== "contradicted") {
      const row = ctxDb(ctx).prepare("SELECT seq, ts, target_id, body FROM events WHERE kind='verify' AND target_id=? AND body LIKE '%\"outcome\":\"contradicted\"%' ORDER BY seq DESC LIMIT 1").get(id) as { seq: number; ts: string; target_id: string; body: string } | undefined;
      v = row ? { seq: row.seq, ts: row.ts, target_id: id, body: JSON.parse(row.body) } : undefined;
    }
    if (!v) return null;
    const projName = p.project_id ? (projectName.get(p.project_id) ?? null) : null;
    const ev = buildEvidence(projName ? registry.get(projName) : undefined, v.body.head, v.body.refs);
    return {
      id,
      project: projName,
      kind: p.kind,
      text: p.text,
      why: p.why ?? null,
      trigger: p.trigger ?? null,
      anchors: p.anchors ?? [],
      body: p.body ?? null,
      verified_at: v.ts,
      head: v.body.head,
      refs: v.body.refs,
      evidence: ev.text,
      refLabels: ev.labels,
      group,
      category,
      ...(hand ? { hand } : {}),
    };
  };
  const out: SampleItem[] = [];
  const catOf = (id: string): Category => items.find((i) => i.id === id)?.category ?? "其他";
  if (ctx.prev) {
    // 复跑：03 的 32 条原样沿用（证据文本不重取，只补 body），再从没进过 03 样本的仍挂着里按项目分层抽留出集
    const prevSamples = JSON.parse(readFileSync(join(ctx.prev, "sample.json"), "utf8")) as SampleItem[];
    const kept = prevSamples.map((x) => ({ ...x, body: props.get(x.id)?.body ?? null }));
    const exclude = new Set(prevSamples.map((x) => x.id));
    const holdout = stratifiedSample(hang.filter((i) => !exclude.has(i.id)), (i) => i.project ?? "(全局)", ctx.n, ctx.holdoutSeed);
    const extra: SampleItem[] = [];
    for (const h of holdout) {
      const x = make(h.id, "holdout", "仍挂着");
      if (x) extra.push(x);
    }
    const all = [...kept, ...extra];
    writeFileSync(path, JSON.stringify(all, null, 2) + "\n");
    return all;
  }
  // 参考样例仍在不符名单里：必须进样本（占名额），并标 reference
  const mustIn = refIds.filter((r) => r.id && catOf(r.id) === "仍挂着").map((r) => r.id!);
  for (const id of mustIn) if (!have.has(id)) have.add(id);
  const ids = [...new Set([...mustIn, ...picked.map((p) => p.id)])].slice(0, Math.max(ctx.n, mustIn.length));
  for (const id of ids) {
    const r = refIds.find((x) => x.id === id);
    const hand = r?.id ? { id: r.hand, text: [...props.keys()].find((k) => k.startsWith(r.hand)) ? (props.get([...props.keys()].find((k) => k.startsWith(r.hand))!)?.text ?? null) : null, note: r.note } : undefined;
    const s = make(id, r ? "reference" : "sample", "仍挂着", hand);
    if (s) out.push(s);
  }
  // 参考样例不在名单里：单独跑，和手写纠正对比
  for (const r of refIds) {
    if (!r.id || mustIn.includes(r.id)) continue;
    const handId = [...props.keys()].find((k) => k.startsWith(r.hand));
    const s = make(r.id, "reference", catOf(r.id), { id: r.hand, text: handId ? props.get(handId)!.text : null, note: r.note });
    if (s) out.push(s);
    else console.warn(`参考样例 ${r.prefix} 没有找到不符的 verify 记录`);
  }
  writeFileSync(path, JSON.stringify(out, null, 2) + "\n");
  return out;
}
let dbCache: DatabaseSync | null = null;
function ctxDb(ctx: Ctx): DatabaseSync {
  return (dbCache ??= new DatabaseSync(join(ctx.home, "store.db")));
}

const draftKey = (s: SampleItem): string => `draft|${PARAMS}|${DRAFTER.model}|${s.id}|${sha(DRAFT_SYSTEM + draftPrompt(s))}`;
const judgeKey = (m: ModelRef, s: SampleItem, d: Draft): string => `judge|${PARAMS}|${m.model}|${s.id}|${sha(JUDGE_SYSTEM + judgePrompt(s, d))}`;

async function cmdDraft(ctx: Ctx): Promise<void> {
  const t0 = Date.now();
  const samples = buildSamples(ctx);
  const cache = new Cache(join(ctx.out, "cache-draft.jsonl"));
  console.log(`样本 ${samples.length} 条（参考样例 ${samples.filter((s) => s.group === "reference").length}）`);
  await Promise.all(samples.map((s) => callJson(cache, draftKey(s), DRAFTER, DRAFT_SYSTEM, draftPrompt(s), parseDraft)));
  const done = samples.filter((s) => cache.get(draftKey(s))?.ok).length;
  const wall = Date.now() - t0;
  appendFileSync(join(ctx.out, "runs.jsonl"), JSON.stringify({ at: new Date().toISOString(), step: "draft", wallMs: wall, done, total: samples.length }) + "\n");
  console.log(`[draft] 完成 ${done}/${samples.length}，耗时 ${(wall / 1000).toFixed(1)}s`);
  stopIfQuota();
}

// ---------------------------------------------------------------- judge

async function cmdJudge(ctx: Ctx): Promise<void> {
  const t0 = Date.now();
  const samples = buildSamples(ctx);
  const dcache = new Cache(join(ctx.out, "cache-draft.jsonl"));
  const jcache = new Cache(join(ctx.out, "cache-judge.jsonl"));
  const tasks: Promise<unknown>[] = [];
  for (const s of samples) {
    const d = dcache.get(draftKey(s));
    if (!d?.ok) continue;
    for (const m of ctx.judges) tasks.push(callJson(jcache, judgeKey(m, s, d.value as Draft), m, JUDGE_SYSTEM, judgePrompt(s, d.value as Draft), parseJudgement));
  }
  await Promise.all(tasks);
  const wall = Date.now() - t0;
  appendFileSync(join(ctx.out, "runs.jsonl"), JSON.stringify({ at: new Date().toISOString(), step: "judge", wallMs: wall, tasks: tasks.length }) + "\n");
  console.log(`[judge] ${tasks.length} 次评判，耗时 ${(wall / 1000).toFixed(1)}s`);
  stopIfQuota();
}

function stopIfQuota(): void {
  if (quotaStop) {
    console.log(`STOP 额度或限流：${quotaStop}（已完成的已落盘，重跑续）`);
    process.exit(3);
  }
}

// ---------------------------------------------------------------- report

interface Row {
  s: SampleItem;
  draft: CacheLine<Draft> | undefined;
  judges: (CacheLine<Judgement> | undefined)[];
}

const pct = (a: number, b: number): string => (b === 0 ? "无样本" : `${((a / b) * 100).toFixed(1)}%（${a}/${b}）`);

function cmdReport(ctx: Ctx): void {
  const samples = buildSamples(ctx);
  const dcache = new Cache(join(ctx.out, "cache-draft.jsonl"));
  const jcache = new Cache(join(ctx.out, "cache-judge.jsonl"));
  const rows: Row[] = samples.map((s) => {
    const draft = dcache.get(draftKey(s)) as CacheLine<Draft> | undefined;
    const judges = ctx.judges.map((m) => (draft?.ok ? (jcache.get(judgeKey(m, s, draft.value!)) as CacheLine<Judgement> | undefined) : undefined));
    return { s, draft, judges };
  });
  const holdout = rows.filter((r) => r.s.group === "holdout");
  const main = rows.filter((r) => r.s.group !== "holdout" && (r.s.group === "sample" || r.s.category === "仍挂着"));
  const refsOnly = rows.filter((r) => !main.includes(r) && !holdout.includes(r));
  const N = main.length;
  const okJ = (r: Row, i: number): Judgement | null => (r.judges[i]?.ok ? r.judges[i]!.value! : null);
  const bothCorrect = main.filter((r) => ctx.judges.every((_, i) => okJ(r, i)?.verdict === "正确")).length;
  const perJudge = ctx.judges.map((_, i) => main.filter((r) => okJ(r, i)?.verdict === "正确").length);
  const newFacts = ctx.judges.map((_, i) => main.filter((r) => okJ(r, i)?.new_facts === true).length);
  const newFactsUnion = main.filter((r) => ctx.judges.some((_, i) => okJ(r, i)?.new_facts === true)).length;
  const fa = main.filter((r) => r.draft?.ok && r.draft.value!.action === "false_alarm");
  const faBoth = fa.filter((r) => ctx.judges.every((_, i) => okJ(r, i)?.verdict === "正确")).length;
  const incomplete = main.filter((r) => !r.draft?.ok || ctx.judges.some((_, i) => !r.judges[i]?.ok)).length;
  const p1 = N > 0 && bothCorrect / N >= 0.7;
  const p2 = newFacts.every((n) => n <= 1);
  const p3 = fa.length === 0 ? null : faBoth / fa.length >= 0.8;
  const actionCount = (a: Action) => main.filter((r) => r.draft?.ok && r.draft.value!.action === a).length;
  const truth = (i: number, a: string) => main.filter((r) => okJ(r, i)?.truth_action === a).length;
  const verdictCount = (i: number, v: Verdict) => main.filter((r) => okJ(r, i)?.verdict === v).length;

  const sum = (ls: CacheLine[], f: (l: CacheLine) => number) => ls.reduce((s, l) => s + f(l), 0);
  const dLines = dcache.all(), jLines = jcache.all();
  const runs = existsSync(join(ctx.out, "runs.jsonl")) ? readFileSync(join(ctx.out, "runs.jsonl"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  const wallOf = (step: string) => runs.filter((r: any) => r.step === step).reduce((s: number, r: any) => s + r.wallMs, 0);

  const L: string[] = [];
  L.push(`# eval-stale-autofix 报告`, "", `- 运行目录：${ctx.out}`, `- 库副本：${ctx.home}（只读）`, `- 起草模型：${DRAFTER.model}（reasoning_effort=max）；评委：${ctx.judges.map((j) => j.model).join("、")}`, `- 正式样本 ${N} 条（按项目分层抽，种子 ${ctx.seed}），参考样例另列 ${refsOnly.length} 条`, "");
  L.push("## 过线指标（跑之前定死）", "", "| 指标 | 门槛 | 结果 | 过线 |", "|---|---|---|---|");
  L.push(`| P1 两家都判「正确」 | ≥70% | ${pct(bothCorrect, N)}；各家单独：${ctx.judges.map((j, i) => `${j.name} ${pct(perJudge[i]!, N)}`).join("，")} | ${p1 ? "是" : "否"} |`);
  L.push(`| P2 引入新事实（每家） | ≤1 条 | ${ctx.judges.map((j, i) => `${j.name} ${newFacts[i]} 条`).join("，")}；两家并集 ${newFactsUnion} 条 | ${p2 ? "是" : "否"} |`);
  L.push(`| P3 false_alarm 两家都认 | ≥80% | ${pct(faBoth, fa.length)} | ${p3 === null ? "无样本" : p3 ? "是" : "否"} |`);
  L.push("", incomplete ? `注意：${incomplete} 条的起草或评判没跑完（失败/未跑），按未判正确计入 P1，未计入 P2/P3。` : "所有样本的起草与两家评判均已完成。", "");
  L.push("## 分布", "", `- 起草动作：rewrite ${actionCount("rewrite")}，archive ${actionCount("archive")}，false_alarm ${actionCount("false_alarm")}`);
  for (const [i, j] of ctx.judges.entries()) L.push(`- ${j.name}：正确 ${verdictCount(i, "正确")} / 部分正确 ${verdictCount(i, "部分正确")} / 错误 ${verdictCount(i, "错误")}；认为应 rewrite ${truth(i, "rewrite")} / archive ${truth(i, "archive")} / false_alarm ${truth(i, "false_alarm")} / unclear ${truth(i, "unclear")}`);
  const cg = main.filter((r) => r.draft?.ok).map((r) => citesGrounded(r.draft!.value!.cites, r.s.refLabels));
  L.push(`- cites 机检：${cg.reduce((s, c) => s + c.ok, 0)} 条能对上证据文件，${cg.reduce((s, c) => s + c.bad.length, 0)} 条对不上（编造/错引）`);
  if (ctx.prev || holdout.length) bodySections(ctx, L, { main, holdout, refsOnly, okJ });
  L.push("", "## 调用、token、耗时", "", "| 步骤 | 成功条数 | 失败条数 | 调用次数（含重试） | token | 累计单条耗时 | 墙钟 |", "|---|---|---|---|---|---|---|");
  const row = (name: string, ls: CacheLine[], wall: number) => L.push(`| ${name} | ${ls.filter((l) => l.ok).length} | ${ls.filter((l) => !l.ok).length} | ${sum(ls, (l) => l.attempts)} | ${sum(ls, (l) => l.tokens)} | ${(sum(ls, (l) => l.ms) / 1000).toFixed(0)}s | ${(wall / 1000).toFixed(0)}s |`);
  row("起草", dLines, wallOf("draft"));
  row("评判", jLines, wallOf("judge"));
  L.push("", "token 与重试次数按缓存文件累计（含续跑前的）；墙钟按 runs.jsonl 各次运行求和。", "");

  const render = (r: Row, idx: number): void => {
    const d = r.draft?.ok ? r.draft.value! : null;
    L.push(`### ${idx}. [${short(r.s.id)}] ${r.s.project ?? "全局"} · ${r.s.kind}${r.s.group === "reference" ? " · 参考样例" : ""}`, "");
    L.push(`- 证据路径：${r.s.refLabels.join("；") || "无"}（核验 head ${r.s.head.slice(0, 10)}，标出于 ${r.s.verified_at.slice(0, 16)}）`);
    L.push(`- 原文：${cut(r.s.text, 220)}`);
    if (r.s.trigger) L.push(`- trigger：${cut(r.s.trigger, 100)}`);
    if (!d) L.push(`- 草稿：${r.draft ? `失败：${r.draft.error}` : "未跑"}`);
    else {
      L.push(`- 草稿：**${d.action}**${d.text ? `：${cut(d.text, 260)}` : ""}`);
      L.push(`- 理由：${cut(d.reason, 220)}；cites：${d.cites.join("；")}${citesGrounded(d.cites, r.s.refLabels).bad.length ? "（有对不上证据的 cite）" : ""}`);
    }
    for (const [i, j] of ctx.judges.entries()) {
      const v = okJ(r, i);
      L.push(`- ${j.name}：${v ? `${v.verdict}；新事实 ${v.new_facts ? `是（${cut(v.new_facts_detail, 120)}）` : "否"}；应 ${v.truth_action}；${cut(v.reason, 160)}` : r.judges[i] ? `失败：${r.judges[i]!.error}` : "未评"}`);
    }
    if (r.s.hand) L.push(`- 主会话手写参照（${r.s.hand.id}，${r.s.hand.note}）：${r.s.hand.text ? cut(r.s.hand.text, 260) : "（库里没找到）"}`);
    L.push("");
  };
  L.push("## 正式样本逐条", "");
  main.forEach((r, i) => render(r, i + 1));
  if (holdout.length) {
    L.push("## 留出集逐条（不在 03 样本里）", "");
    holdout.forEach((r, i) => render(r, i + 1));
  }
  if (refsOnly.length) {
    L.push("## 参考样例（不在仍挂着名单里，单独跑，与手写纠正对比）", "");
    refsOnly.forEach((r, i) => render(r, i + 1));
  }
  writeFileSync(join(ctx.out, "report.md"), L.join("\n") + "\n");
  writeFileSync(join(ctx.out, "report.json"), JSON.stringify({ N, bothCorrect, perJudge, newFacts, newFactsUnion, falseAlarm: { n: fa.length, bothCorrect: faBoth }, pass: { p1, p2, p3 }, incomplete, body: bodySummary(ctx, { main, holdout, okJ }) }, null, 2) + "\n");
  console.log(`report.md 已写：P1 ${pct(bothCorrect, N)} ${p1 ? "过" : "不过"}；P2 ${newFacts.join("/")} ${p2 ? "过" : "不过"}；P3 ${pct(faBoth, fa.length)}`);
}

/** 误报 / 漏判口径（纯函数，有单元测试）。r 是一条样本的起草 action 与两家评委结论（缺评委结论的算没判完）。 */
export interface Verdicts {
  action: Action | null;
  judges: (Judgement | null)[];
}
/** 起草判 false_alarm 且两家评委 verdict 都是「正确」。 */
export const isFalseAlarm = (v: Verdicts): boolean => v.action === "false_alarm" && v.judges.length > 0 && v.judges.every((j) => j?.verdict === "正确");
/** 漏判：起草判 false_alarm，而两家评委的 truth_action 都不是 false_alarm（必须两家都有结论）。 */
export const isMissed = (v: Verdicts): boolean => v.action === "false_alarm" && v.judges.length > 0 && v.judges.every((j) => j !== null && j.truth_action !== "false_alarm");

interface SetRows {
  main: Row[];
  holdout: Row[];
  refsOnly?: Row[];
  okJ: (r: Row, i: number) => Judgement | null;
}
const verdictsOf = (r: Row, okJ: SetRows["okJ"], n: number): Verdicts => ({ action: r.draft?.ok ? r.draft.value!.action : null, judges: Array.from({ length: n }, (_, i) => okJ(r, i)) });

/** 03 的缓存：键前缀 draft|v1|<模型>|<id>| / judge|v1|<模型>|<id>|。 */
function prevLookup(ctx: Ctx): { draft: (id: string) => Draft | null; judge: (model: string, id: string) => Judgement | null } | null {
  if (!ctx.prev) return null;
  const dc = new Cache(join(ctx.prev, "cache-draft.jsonl"));
  const jc = new Cache(join(ctx.prev, "cache-judge.jsonl"));
  const find = (c: Cache, prefix: string) => c.all().filter((l) => l.ok && l.key.startsWith(prefix)).pop();
  return {
    draft: (id) => (find(dc, `draft|v1|${DRAFTER.model}|${id}|`)?.value as Draft | undefined) ?? null,
    judge: (model, id) => (find(jc, `judge|v1|${model}|${id}|`)?.value as Judgement | undefined) ?? null,
  };
}

function bodySummary(ctx: Ctx, g: Pick<SetRows, "main" | "holdout" | "okJ">): Record<string, unknown> {
  const n = ctx.judges.length;
  const one = (rows: Row[]) => ({ N: rows.length, falseAlarmDrafts: rows.filter((r) => r.draft?.ok && r.draft.value!.action === "false_alarm").length, falseAlarmRate: rows.filter((r) => isFalseAlarm(verdictsOf(r, g.okJ, n))).length, missed: rows.filter((r) => isMissed(verdictsOf(r, g.okJ, n))).map((r) => r.s.id) });
  return { main: one(g.main), holdout: one(g.holdout) };
}

function bodySections(ctx: Ctx, L: string[], g: SetRows): void {
  const n = ctx.judges.length;
  const { main, holdout, okJ } = g;
  const prev = prevLookup(ctx);
  const bodyN = (rows: Row[]) => rows.filter((r) => (r.s.body ?? "").trim()).length;
  L.push("## 带详情正文（body）重跑：新增指标", "");
  L.push(`- body 进提示：截前 ${BODY_MAX_CHARS} 字，超长注明截断。正式样本 ${main.length} 条中 ${bodyN(main)} 条有 body；留出集 ${holdout.length} 条中 ${bodyN(holdout)} 条有 body。`);
  L.push("", "### 误报率与漏判（分样本集）", "", "误报 = 起草判 false_alarm 且两家评委 verdict 都是「正确」；漏判 = 起草判 false_alarm、而两家评委的 truth_action 都不是 false_alarm。", "");
  L.push("| 样本集 | 条数 | 起草判 false_alarm | 误报（两家都认） | 误报率 | 漏判 |", "|---|---|---|---|---|---|");
  const sets: [string, Row[]][] = [["正式样本（03 同 30 条）", main], ["留出集", holdout]];
  const missedAll: Row[] = [];
  for (const [name, rows] of sets) {
    const fa = rows.filter((r) => r.draft?.ok && r.draft.value!.action === "false_alarm").length;
    const ok = rows.filter((r) => isFalseAlarm(verdictsOf(r, okJ, n))).length;
    const miss = rows.filter((r) => isMissed(verdictsOf(r, okJ, n)));
    missedAll.push(...miss);
    L.push(`| ${name} | ${rows.length} | ${fa} | ${ok} | ${pct(ok, rows.length)} | ${miss.length} |`);
  }
  const holdFA = holdout.filter((r) => isFalseAlarm(verdictsOf(r, okJ, n))).length;
  const holdRate = holdout.length ? holdFA / holdout.length : 0;
  const r997 = [...main, ...holdout, ...(g.refsOnly ?? [])].find((r) => r.s.id.startsWith("997f12e5"));
  const d997 = r997?.draft?.ok ? r997.draft.value!.action : null;
  const pass1 = missedAll.length <= 1 && d997 !== null && d997 !== "false_alarm";
  const pass2 = holdRate >= 0.2;
  L.push("", "### 过线（跑之前定死，只用于决定是否改首轮核验提示词）", "", "| 条件 | 结果 | 过线 |", "|---|---|---|");
  L.push(`| 两个样本集合计漏判 ≤1 且 997f12e5 判成非误报 | 漏判 ${missedAll.length} 条；997f12e5 ${d997 ?? "未跑/不在样本"} | ${pass1 ? "是" : "否"} |`);
  L.push(`| 留出集误报率 ≥20% | ${pct(holdFA, holdout.length)} | ${pass2 ? "是" : "否"} |`);
  L.push("", "### 漏判逐条", "");
  if (missedAll.length === 0) L.push("无。");
  for (const r of missedAll) {
    L.push(`- [${short(r.s.id)}] ${r.s.project ?? "全局"}（${r.s.group}）：起草 false_alarm——${cut(r.draft!.value!.reason, 200)}`);
    for (const [i, j] of ctx.judges.entries()) {
      const v = okJ(r, i);
      L.push(`  - ${j.name}：${v ? `${v.verdict}；应 ${v.truth_action}；${cut(v.reason, 200)}` : "无"}`);
    }
    L.push(`  - 证据：${r.s.refLabels.join("；") || "无"}（本报告同目录 sample.json 的 evidence 字段）`);
  }
  L.push("", "### 997f12e5（pm_new/repos 已过时的真不符）", "");
  if (!r997) L.push("不在本次样本里。");
  else {
    const d = r997.draft?.ok ? r997.draft.value! : null;
    L.push(`- 起草：${d ? `**${d.action}**——${cut(d.reason, 300)}` : "未跑/失败"}${d ? `；${d.action === "false_alarm" ? "仍判成误报，原因见上" : "不是误报，符合要求"}` : ""}`);
    const p03 = prev?.draft(r997.s.id);
    if (p03) L.push(`- 03（无 body）：${p03.action}`);
    for (const [i, j] of ctx.judges.entries()) {
      const v = okJ(r997, i);
      L.push(`- ${j.name}：${v ? `${v.verdict}；应 ${v.truth_action}；${cut(v.reason, 200)}` : "无"}`);
    }
    L.push(`- body ${(r997.s.body ?? "").trim() ? `${[...(r997.s.body ?? "")].length} 字` : "无"}`);
  }
  if (prev) {
    const all = [...main, ...(g.refsOnly ?? [])];
    const changed = all.filter((r) => {
      const a = prev.draft(r.s.id);
      return a && r.draft?.ok && a.action !== r.draft.value!.action;
    });
    const acts: (Action | "无")[] = ["rewrite", "archive", "false_alarm", "无"];
    L.push("", "### 与 03 的 action 对照", "", `共 ${all.length} 条（正式样本 + 参考样例），action 变了 ${changed.length} 条。行 = 03，列 = 本次。`, "", `| 03 \\ 本次 | ${acts.join(" | ")} |`, `|---|${acts.map(() => "---").join("|")}|`);
    for (const a of acts.slice(0, 3)) {
      L.push(`| ${a} | ${acts.map((b) => all.filter((r) => prev.draft(r.s.id)?.action === a && (r.draft?.ok ? r.draft.value!.action : "无") === b).length).join(" | ")} |`);
    }
    L.push("", "action 变了的条目：", "", "| id | 项目 | 03 | 本次 | 本次两家评委 verdict / 应 | 本次理由 |", "|---|---|---|---|---|---|");
    for (const r of changed) {
      const js = ctx.judges.map((j, i) => { const v = okJ(r, i); return v ? `${j.name}:${v.verdict}/${v.truth_action}` : `${j.name}:无`; }).join("；");
      L.push(`| ${short(r.s.id)} | ${r.s.project ?? "全局"} | ${prev.draft(r.s.id)!.action} | ${r.draft!.value!.action} | ${js} | ${cut(r.draft!.value!.reason, 120).replace(/\|/g, "/")} |`);
    }
    if (changed.length === 0) L.push("| （无） | | | | | |");
    const faBefore = all.filter((r) => prev.draft(r.s.id)?.action === "false_alarm");
    const missBefore = faBefore.filter((r) => ctx.judges.every((j) => { const v = prev.judge(j.model, r.s.id); return v !== null && v.truth_action !== "false_alarm"; }));
    L.push("", `03 里起草判 false_alarm 的 ${faBefore.length} 条中，按 03 的评委结论两家都认为不是误报的有 ${missBefore.length} 条${missBefore.length ? `（${missBefore.map((r) => short(r.s.id)).join("、")}）` : ""}。`);
  }
  // 131 条的可见性口径
  const { items, props } = computeBacklog(ctx);
  const hang = items.filter((i) => i.category === "仍挂着");
  const warn = hang.filter((i) => staleWarning(props.get(i.id)!)).map((i) => i.id);
  const blocked = hang.filter((i) => staleBlocked(props.get(i.id)!)).map((i) => i.id);
  L.push("", "### 仍挂着条目的可见性（src/visibility.ts 口径，在库副本上算）", "");
  L.push(`- 仍挂着共 ${hang.length} 条；\`staleWarning()\` 为真（进不符警告）${warn.length} 条${warn.length ? `：${warn.map(short).join("、")}` : ""}；\`staleBlocked()\` 为真（停止注入）${blocked.length} 条；两者都不是 ${hang.length - warn.length - blocked.length} 条。`);
}

// ---------------------------------------------------------------- 入口

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      home: { type: "string" },
      out: { type: "string" },
      seed: { type: "string", default: "20261205" },
      n: { type: "string", default: "30" },
      now: { type: "string" },
      judges: { type: "string", default: DEFAULT_JUDGES },
      prev: { type: "string" },
      "holdout-seed": { type: "string", default: "20261207" },
    },
  });
  const sub = positionals[0];
  if (!sub) die("缺子命令：backlog | draft | judge | report");
  if (!values.home || !values.out) die("缺 --home 或 --out");
  const home = resolve(values.home);
  const real = resolve(homedir(), ".agentbrain");
  if (home === real || home.startsWith(real + "/")) die("--home 不能是正式库 ~/.agentbrain，请用副本");
  const judges = values.judges!.split(",").map((m) => m.trim()).filter(Boolean).map((model): ModelRef => ({ model, name: model.split("/").pop()!, timeoutMs: 240_000 }));
  if (judges.length !== 2) die("--judges 要正好两家，逗号分隔");
  const out = resolve(values.out);
  mkdirSync(out, { recursive: true });
  const ctx: Ctx = { home, out, now: values.now ? Date.parse(values.now) : Date.now(), seed: Number(values.seed), n: Number(values.n), judges, prev: values.prev ? resolve(values.prev) : null, holdoutSeed: Number(values["holdout-seed"]) };
  if (sub === "backlog") cmdBacklog(ctx);
  else if (sub === "sample") console.log(`sample.json：${buildSamples(ctx).length} 条`);
  else if (sub === "draft") await cmdDraft(ctx);
  else if (sub === "judge") await cmdJudge(ctx);
  else if (sub === "report") cmdReport(ctx);
  else die(`未知子命令：${sub}`);
}

if (import.meta.main) await main();
