/**
 * 归纳版知识与主题质量评测（docs/agentbrain/2026-12-01-knowledge-layer/plan-c.md 第 3 节）。
 * 只读正式库副本（Store 投影），不写库；输出都在 --out 目录，每步每条结果按 (步骤, 版本, 条目) 缓存成 JSONL，可断点续跑。
 *
 * 用法（--home 必须是库的副本，绝不能指向 ~/.agentbrain）：
 *   node --experimental-strip-types scripts/eval-knowledge.ts <子命令> --home <副本> --out <目录> [选项]
 * 子命令：
 *   sample [--seed 20261204]            分层抽 50 个主题 → sample.json
 *   export-baseline                     现有知识（原句版）→ variant-verbatim.json
 *   questions [--n 40]                  混元出题（24 跨条目 + 16 单条目）并固定 pick-title 的候选 → questions.json
 *   pick-title --variant <文件>         评委只看标题，在 5 个候选主题里选该打开的（替代 G4）
 * 公共选项：--judges a,b 两家评委模型（默认 workbuddy/kimi-k3.1-pro,grok/grok-4.7）
 *   answer --variant <文件>             答题模型只看该主题版本里的要点（截 600 字）→ answers-<variant>.jsonl
 *   judge-answers --variant <文件>      两家评委按关键点判答全
 *   judge-themes --variant <文件>       两家评委判 同一件事 / 标题覆盖 / 组间重复（T1 T2 T3）
 *   judge-faithful --variant <文件>     两家评委逐要点判忠实（S2）
 *   report --variants verbatim[,其他]   汇总 report.md / report.json
 * 版本文件形状：{ variant, themes: { <themeId>: { groups: [{ title, members, points: [{ text, cites, conditions, scope }] }] } } }
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { homedir } from "node:os";
import { parseArgs } from "node:util";

import { embed, loadEmbedConfig, readKey } from "../src/embed.ts";
import { themesOfHits } from "../src/knowledge-read.ts";
import { chatClient, failureDetail, parseJsonLoose, WorkFailure, type Chat } from "../src/llm.ts";
import { Store } from "../src/store.ts";

// ---------------------------------------------------------------- 常量

const BASE_URL = "http://127.0.0.1:3425/v1";
const KEY_SERVICE = "agentbrain-extract-magpie";
const TIMEOUT_MS = 120_000;
const MAX_ATTEMPTS = 3;
const CONCURRENCY = Number(process.env.EVAL_CONC ?? 6);
const CONTEXT_LIMIT = 600;

const MODELS = {
  asker: { name: "hunyuan", model: "workbuddy-ai/hy4std" },
  answerer: { name: "deepseek", model: "workbuddy/deepseek-v4.1-flash", extraBody: { reasoning_effort: "max" } as Record<string, unknown> },
} as const;
type ModelRef = { name: string; model: string; extraBody?: Record<string, unknown> };
const DEFAULT_JUDGES = "workbuddy/kimi-k3.1-pro,grok/grok-4.7";
/** 缓存键的参数版本：评委、出题口径变了就换，旧缓存不会被误用。 */
const PARAMS = "v2";

// ---------------------------------------------------------------- 参数

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    home: { type: "string" },
    out: { type: "string" },
    seed: { type: "string", default: "20261204" },
    n: { type: "string", default: "40" },
    variant: { type: "string" },
    variants: { type: "string" },
    judges: { type: "string", default: DEFAULT_JUDGES },
  },
});
const JUDGES: ModelRef[] = values.judges!.split(",").map((m) => m.trim()).filter(Boolean).map((model) => ({ model, name: model.split("/").pop()! }));
if (JUDGES.length !== 2) die("--judges 要正好两家，逗号分隔");
const [JA, JB] = [JUDGES[0]!.name, JUDGES[1]!.name];
const sub = positionals[0];
if (!sub) die("缺子命令：sample | export-baseline | questions | answer | judge-answers | judge-themes | judge-faithful | report");
const OUT = resolve(need(values.out, "--out"));
mkdirSync(OUT, { recursive: true });

function die(msg: string): never {
  console.error(msg);
  process.exit(2);
}
function need(v: string | undefined, name: string): string {
  if (!v) die(`缺 ${name}`);
  return v;
}
function homeDir(): string {
  const h = resolve(need(values.home, "--home"));
  const real = resolve(homedir(), ".agentbrain");
  if (h === real || h.startsWith(real + "/")) die("--home 不能是正式库 ~/.agentbrain，请用副本");
  return h;
}

// ---------------------------------------------------------------- 小工具

const readJson = <T>(p: string): T => JSON.parse(readFileSync(p, "utf8")) as T;
const writeJson = (p: string, v: unknown): void => writeFileSync(p, JSON.stringify(v, null, 2) + "\n");
const charLen = (s: string): number => [...s].length;
const short = (id: string): string => id.slice(0, 8);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** mulberry32：固定种子的伪随机，Fisher-Yates 洗牌可复现。 */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
function shuffled<T>(xs: readonly T[], seed: number): T[] {
  const a = [...xs];
  const r = rng(seed);
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

// ---------------------------------------------------------------- 数据形状

interface MemberSnap {
  id: string;
  text: string;
  trigger: string | null;
  kind: string;
  project: string | null;
  confirmed: boolean;
  conflicts: string[];
  conflictTexts: string[];
  body: string | null;
}
interface SampleTheme {
  id: string;
  title: string;
  project: string | null;
  members: string[];
  stratum: "2" | "3-4" | "5+";
}
interface SampleFile {
  seed: number;
  themes: SampleTheme[];
  extraForQuestions: SampleTheme[];
  members: Record<string, MemberSnap>;
}
interface Point {
  text: string;
  cites: string[];
  conditions: string[];
  scope: string | null;
}
interface Group {
  title: string;
  members: string[];
  points: Point[];
}
interface VariantFile {
  variant: string;
  themes: Record<string, { groups: Group[] }>;
  [k: string]: unknown;
}

function loadSample(): SampleFile {
  const p = join(OUT, "sample.json");
  if (!existsSync(p)) die("没有 sample.json，先跑 sample");
  return readJson<SampleFile>(p);
}
function loadVariant(): VariantFile {
  const v = readJson<VariantFile>(resolve(need(values.variant, "--variant")));
  if (!v.variant || typeof v.themes !== "object") die("版本文件形状不对：缺 variant 或 themes");
  return v;
}

/** 给模型看的成员原文。label 是 M1..Mk，避免让模型抄长 id。 */
function memberView(m: MemberSnap, label: string): string {
  const lines = [`[${label}] 种类：${m.kind}；范围：${m.project ? `项目 ${short(m.project)}` : "全局"}；${m.confirmed ? "已确认" : "未确认"}`];
  if (m.trigger) lines.push(`  适用条件：${m.trigger}`);
  lines.push(`  原文：${m.text}`);
  if (m.body) lines.push(`  详情（前 300 字）：${m.body}`);
  if (m.conflictTexts.length) lines.push(`  与之冲突的条目：${m.conflictTexts.map((t) => `「${t}」`).join("、")}`);
  return lines.join("\n");
}
const labelsFor = (ids: string[]): Map<string, string> => new Map(ids.map((id, i) => [id, `M${i + 1}`]));

// ---------------------------------------------------------------- 模型调用 + 缓存 + 统计

interface CacheLine<T = unknown> {
  key: string;
  ok: boolean;
  value?: T;
  error?: string;
  attempts: number;
  tokens: number;
  ms: number;
}
interface StepStat {
  calls: number;
  tokens: number;
  failed: number;
  hits: number;
}

const chats = new Map<string, Chat>();
function getChat(m: ModelRef): Chat {
  let c = chats.get(m.name);
  if (!c) {
    const key = readKey(KEY_SERVICE);
    if (typeof key !== "string") die(`读不到钥匙串 ${KEY_SERVICE}`);
    c = chatClient({ baseUrl: BASE_URL, model: m.model, keyService: "", ...(m.extraBody ? { extraBody: m.extraBody } : {}) }, key, TIMEOUT_MS);
    chats.set(m.name, c);
  }
  return c;
}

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
const semOf = (name: string): Sem => {
  let s = sems.get(name);
  if (!s) sems.set(name, (s = new Sem()));
  return s;
};

class Cache {
  readonly path: string;
  private map = new Map<string, CacheLine>();
  constructor(step: string) {
    this.path = join(OUT, `cache-${step}.jsonl`);
    if (existsSync(this.path)) {
      for (const l of readFileSync(this.path, "utf8").split("\n")) {
        if (!l.trim()) continue;
        try {
          const c = JSON.parse(l) as CacheLine;
          this.map.set(c.key, c); // 后写的覆盖先写的：失败后重跑成功就以成功为准
        } catch {
          /* 半行（中断时写了一半）丢掉，重跑补 */
        }
      }
    }
  }
  get(key: string): CacheLine | undefined {
    return this.map.get(key);
  }
  put(line: CacheLine): void {
    this.map.set(line.key, line);
    appendFileSync(this.path, JSON.stringify(line) + "\n");
  }
  all(): CacheLine[] {
    return [...this.map.values()];
  }
}

const stats = new Map<string, StepStat>();
const statOf = (step: string): StepStat => {
  let s = stats.get(step);
  if (!s) stats.set(step, (s = { calls: 0, tokens: 0, failed: 0, hits: 0 }));
  return s;
};

/**
 * 一次带缓存的 JSON 调用：已成功的直接用；调用失败、返回不是 JSON、validate 不过都算一次失败，最多 MAX_ATTEMPTS 次。
 * 仍失败写 ok:false（计入报告，下次重跑会再试），不抛。
 */
async function callJson<T>(
  cache: Cache,
  step: string,
  key: string,
  model: ModelRef,
  messages: { role: "system" | "user"; content: string }[],
  validate: (raw: unknown) => T | string,
): Promise<CacheLine<T>> {
  const hit = cache.get(key);
  const st = statOf(step);
  if (hit?.ok || (hit && !hit.ok && step === "questions")) {
    // 出题失败（超时）的主题不再重试，直接跳过换主题；其余步骤的失败重跑会再试
    st.hits++;
    return hit as CacheLine<T>;
  }
  const t0 = Date.now();
  let tokens = 0;
  let err = "";
  let attempts = 0;
  const chat = getChat(model);
  for (let i = 1; i <= MAX_ATTEMPTS; i++) {
    attempts = i;
    st.calls++;
    try {
      const r = await semOf(model.name).run(() => chat(messages.map((m) => ({ ...m })), { json: true }));
      tokens += r.tokens;
      const obj = parseJsonLoose(r.message.content);
      if (obj === null) {
        err = `返回不是 JSON：${String(r.message.content ?? "").replace(/\s+/g, " ").slice(0, 120)}`;
        continue;
      }
      const v = validate(obj);
      if (typeof v === "string" && v.startsWith("\u0000")) {
        err = `校验不过：${v.slice(1)}`;
        continue;
      }
      const line: CacheLine<T> = { key, ok: true, value: v as T, attempts, tokens, ms: Date.now() - t0 };
      st.tokens += tokens;
      cache.put(line);
      return line;
    } catch (e) {
      err = failureDetail(e);
      if (e instanceof WorkFailure && e.code === "http_429") await sleep(Math.min(e.retryAfterMs ?? 5000, 30_000));
      else await sleep(1000 * i);
    }
  }
  st.tokens += tokens;
  st.failed++;
  const line: CacheLine<T> = { key, ok: false, error: err, attempts, tokens, ms: Date.now() - t0 };
  cache.put(line);
  return line;
}
/** validate 里用：返回 bad(原因) 表示这次输出不合格，要重试。 */
const bad = (why: string): string => "\u0000" + why;
const isBad = (v: unknown): v is string => typeof v === "string" && v.startsWith("\u0000");

async function pool<T>(items: T[], f: (x: T) => Promise<void>): Promise<void> {
  // 每个模型自己有信号量；这里只管把所有任务放出去
  await Promise.all(items.map((x) => f(x)));
}

/** 一步结束：打印并追加 runs.jsonl（报告里的耗时表用）。 */
function finishStep(label: string, t0: number): void {
  const wall = Date.now() - t0;
  for (const [step, s] of stats) {
    const line = { at: new Date().toISOString(), label, step, wallMs: wall, ...s };
    appendFileSync(join(OUT, "runs.jsonl"), JSON.stringify(line) + "\n");
    console.log(`[${label}] ${step}: 调用 ${s.calls}，token ${s.tokens}，失败 ${s.failed}，命中缓存 ${s.hits}，耗时 ${(wall / 1000).toFixed(1)}s`);
  }
}

// ---------------------------------------------------------------- 读库

function openStore(): Store {
  const home = homeDir();
  return new Store(join(home, "store.db"), join(home, "index.db"));
}

function snapOf(proj: ReturnType<Store["project"]>, id: string): MemberSnap {
  const p = proj.props.get(id)!;
  return {
    id,
    text: p.text,
    trigger: p.trigger ?? null,
    kind: p.kind,
    project: p.project_id,
    confirmed: p.confirmed,
    conflicts: [...p.conflicts],
    conflictTexts: p.conflicts.map((c) => (proj.props.get(c)?.text ?? "").slice(0, 120)).filter(Boolean),
    body: p.body ? p.body.slice(0, 300) : null,
  };
}
const stratumOf = (n: number): SampleTheme["stratum"] => (n === 2 ? "2" : n <= 4 ? "3-4" : "5+");

// ---------------------------------------------------------------- 1 sample

function cmdSample(): void {
  const seed = Number(values.seed);
  const proj = openStore().project();
  const all = [...proj.themes.values()]
    .map((t) => ({ ...t, members: t.members.filter((m) => proj.props.has(m)) }))
    .filter((t) => t.members.length >= 2)
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const want: Record<SampleTheme["stratum"], number> = { "2": 20, "3-4": 15, "5+": 15 };
  const themes: SampleTheme[] = [];
  for (const s of ["2", "3-4", "5+"] as const) {
    const pool = all.filter((t) => stratumOf(t.members.length) === s);
    const pick = shuffled(pool, seed).slice(0, want[s]);
    if (pick.length < want[s]) console.warn(`层 ${s} 只有 ${pool.length} 个主题，不够 ${want[s]}`);
    for (const t of pick) themes.push({ id: t.id, title: t.title, project: t.project_id, members: t.members, stratum: s });
  }
  const members: Record<string, MemberSnap> = {};
  for (const t of themes) for (const m of t.members) members[m] = snapOf(proj, m);
  const out: SampleFile = { seed, themes, extraForQuestions: [], members };
  writeJson(join(OUT, "sample.json"), out);
  const by = (s: string) => themes.filter((t) => t.stratum === s).length;
  console.log(`sample.json：${themes.length} 个主题（2 个成员 ${by("2")}，3–4 个 ${by("3-4")}，5+ ${by("5+")}），成员 ${Object.keys(members).length} 条；候选池共 ${all.length} 个主题`);
}

// ---------------------------------------------------------------- 2 export-baseline

function cmdExportBaseline(): void {
  const sample = loadSample();
  const proj = openStore().project();
  const ids = new Set([...sample.themes, ...sample.extraForQuestions].map((t) => t.id));
  // questions 跑完后重跑本命令：把出题主题和 pick-title 的候选主题也带上
  if (existsSync(join(OUT, "questions.json"))) {
    const qf = loadQuestionsFile();
    for (const q of qf.questions) ids.add(q.themeId);
    for (const l of Object.values(qf.candidates)) for (const id of l) ids.add(id);
  }
  const themes: VariantFile["themes"] = {};
  const noKnowledge: string[] = [];
  for (const id of [...ids].sort()) {
    const t = proj.themes.get(id);
    if (!t) {
      console.warn(`主题 ${id} 不在副本里，跳过`);
      continue;
    }
    const members = t.members.filter((m) => proj.props.has(m));
    let points: Point[];
    if (t.knowledge && t.knowledge.points.length) {
      points = t.knowledge.points.map((p) => ({ text: p.text, cites: [...p.cites], conditions: [...p.conditions], scope: p.scope }));
    } else {
      noKnowledge.push(id);
      points = members.map((m) => {
        const p = proj.props.get(m)!;
        return { text: p.text, cites: [m], conditions: p.trigger?.trim() ? [p.trigger] : [], scope: p.project_id };
      });
    }
    themes[id] = { groups: [{ title: t.title, members, points }] };
  }
  const v: VariantFile = { variant: "verbatim", themes, noKnowledge };
  writeJson(join(OUT, "variant-verbatim.json"), v);
  // 补进 sample.json 里还没有快照的成员（extraForQuestions 的）
  const missing = Object.values(themes).flatMap((t) => t.groups.flatMap((g) => g.members)).filter((m) => !sample.members[m]);
  for (const m of missing) sample.members[m] = snapOf(proj, m);
  if (missing.length) writeJson(join(OUT, "sample.json"), sample);
  console.log(`variant-verbatim.json：${Object.keys(themes).length} 个主题，其中 ${noKnowledge.length} 个没有知识、用成员原句顶；新增快照 ${missing.length} 条`);
}

// ---------------------------------------------------------------- 3 questions

const ASK_COMMON = `你是出题人，给一个知识库的评测出题。下面是同一主题下的若干条记忆（成员原文）。
通用要求：问题要像真实工作中会问的话（"遇到 X 该怎么做"之类），不要在问题里点名或暗示"成员""条目""M1"；每个关键点是一句完整的、可独立核对的话，必须能在成员原文里找到，不要凭空添加；每个关键点用 cites 标出它出自哪些成员（用方括号里的编号，如 "M2"）。`;
const ASK_CROSS = `${ASK_COMMON}
任务：出 1 道必须综合至少 2 条成员才能答全的问题，并给出标准答案的 2–5 个关键点。关键点要分散在至少 2 条不同成员里，任何一条成员单独都答不全。
只输出 JSON：{"question":"...","keyPoints":[{"point":"...","cites":["M1","M3"]}]}`;
const ASK_SINGLE = `${ASK_COMMON}
任务：出 1 道只靠其中 1 条成员就能答全的问题，并给出标准答案的 1–3 个关键点。所有关键点都必须出自同一条成员（cites 只写这一个编号），问题要具体到那条成员讲的事，不要问需要综合多条才能答的泛问题。
只输出 JSON：{"question":"...","keyPoints":[{"point":"...","cites":["M2"]}]}`;

type QType = "cross" | "single";
interface Question {
  qid: string;
  themeId: string;
  type: QType;
  /** 出题模型（hy4std 超时太多时可换别家，每题记下来）。 */
  generator: string;
  question: string;
  keyPoints: { point: string; cites: string[] }[];
}
interface QuestionsFile {
  n: number;
  requested: { cross: number; single: number };
  failed: string[];
  questions: Question[];
  /** pick-title 的候选：每题 5 个主题 id（出题主题 + 检索出的 4 个其他主题），顺序固定，所有版本共用。 */
  candidates: Record<string, string[]>;
  candidateInfo: { retrieval: string; padded: number };
}

const TYPE_ORDER: QType[] = ["cross", "single"];
function loadQuestionsFile(): QuestionsFile {
  const p = join(OUT, "questions.json");
  if (!existsSync(p)) die("没有 questions.json，先跑 questions");
  return readJson<QuestionsFile>(p);
}
const loadQuestions = (): Question[] => loadQuestionsFile().questions;

async function cmdQuestions(): Promise<void> {
  const sample = loadSample();
  const n = Number(values.n);
  const nCross = Math.round((n * 24) / 40);
  const nSingle = n - nCross;
  const seed = Number(values.seed);
  const store = openStore();
  const proj = store.project();
  const inSample = new Set(sample.themes.map((t) => t.id));
  const primary = sample.themes.filter((t) => t.members.length >= 3);
  const extraPool = shuffled(
    [...proj.themes.values()]
      .map((t) => ({ ...t, members: t.members.filter((m) => proj.props.has(m)) }))
      .filter((t) => t.members.length >= 3 && !inSample.has(t.id))
      .sort((a, b) => (a.id < b.id ? -1 : 1)),
    seed + 1,
  ).map((t): SampleTheme => ({ id: t.id, title: t.title, project: t.project_id, members: t.members, stratum: stratumOf(t.members.length) }));
  const candidates: SampleTheme[] = [...primary, ...extraPool];
  const cache = new Cache("questions");
  const failed: string[] = [];
  const t0 = Date.now();

  async function gen(t: SampleTheme, type: QType, prev: Question | null): Promise<Question | null> {
    for (const m of t.members) if (!sample.members[m]) sample.members[m] = snapOf(proj, m);
    const labels = labelsFor(t.members);
    const rev = new Map([...labels].map(([id, l]) => [l, id]));
    const memberText = t.members.map((id) => memberView(sample.members[id]!, labels.get(id)!)).join("\n\n");
    const avoid = prev ? `\n\n已经出过这道题，请换一个不同的成员、问不同的事：${prev.question}` : "";
    const line = await callJson<Question>(
      cache,
      "questions",
      `questions|${PARAMS}|${type}|${t.id}`,
      MODELS.asker,
      [
        { role: "system", content: type === "cross" ? ASK_CROSS : ASK_SINGLE },
        { role: "user", content: `成员原文：\n\n${memberText}${avoid}` },
      ],
      (raw) => {
        const o = raw as { question?: unknown; keyPoints?: unknown };
        if (typeof o.question !== "string" || !o.question.trim()) return bad("缺 question");
        const [lo, hi] = type === "cross" ? [2, 5] : [1, 3];
        if (!Array.isArray(o.keyPoints) || o.keyPoints.length < lo || o.keyPoints.length > hi) return bad(`keyPoints 要 ${lo}–${hi} 个`);
        const kps: Question["keyPoints"] = [];
        for (const k of o.keyPoints as { point?: unknown; cites?: unknown }[]) {
          if (typeof k?.point !== "string" || !k.point.trim()) return bad("关键点缺 point");
          if (!Array.isArray(k.cites) || !k.cites.length) return bad("关键点缺 cites");
          const ids: string[] = [];
          for (const c of k.cites) {
            const id = rev.get(String(c).replace(/[\[\]\s]/g, ""));
            if (!id) return bad(`cites 里的 ${String(c)} 不属于该主题`);
            if (!ids.includes(id)) ids.push(id);
          }
          kps.push({ point: k.point.trim(), cites: ids });
        }
        const distinct = new Set(kps.flatMap((k) => k.cites));
        if (type === "cross") {
          if (distinct.size < 2) return bad("只引用了 1 个成员");
          // 任何单个成员都不能覆盖全部关键点，否则一条成员就答全了
          for (const id of distinct) if (kps.every((k) => k.cites.includes(id))) return bad(`成员 ${labels.get(id)} 单条就覆盖全部关键点`);
        } else if (distinct.size !== 1) return bad("单条目题的关键点必须出自同一个成员");
        if (/M\d|成员|条目/.test(o.question)) return bad("问题里带了成员编号或成员/条目字样");
        return { qid: `${type === "cross" ? "x" : "s"}-${short(t.id)}`, themeId: t.id, type, generator: MODELS.asker.model, question: o.question.trim(), keyPoints: kps };
      },
    );
    if (!line.ok) {
      failed.push(`${type}|${t.id}`);
      return null;
    }
    return line.value!;
  }

  // 跨条目：按候选顺序取，失败的换下一个
  const cross: Question[] = [];
  const crossTried = new Set<string>();
  let cur = 0;
  while (cross.length < nCross && cur < candidates.length) {
    const batch = candidates.slice(cur, cur + (nCross - cross.length));
    cur += batch.length;
    for (const t of batch) crossTried.add(t.id);
    const res = await Promise.all(batch.map((t) => gen(t, "cross", null)));
    for (const q of res) if (q) cross.push(q);
  }
  // 单条目：一半落在已有跨条目题的主题上（每主题最多 2 题），另一半用没试过的新主题
  const byId = new Map(candidates.map((t) => [t.id, t]));
  const reuse = cross.slice(0, Math.floor(nSingle / 2));
  const single: Question[] = [];
  const singleQueue: { t: SampleTheme; prev: Question | null }[] = [
    ...reuse.map((q) => ({ t: byId.get(q.themeId)!, prev: q })),
    ...cross.slice(reuse.length).map((q) => ({ t: byId.get(q.themeId)!, prev: q })), // 后备：再不够才用
  ];
  const fresh = candidates.filter((t) => !crossTried.has(t.id));
  let used = 0;
  let fcur = 0;
  let freshUsed = 0;
  const wantFresh = nSingle - reuse.length;
  // 先跑 reuse 部分
  {
    const res = await Promise.all(reuse.map((q) => gen(byId.get(q.themeId)!, "single", q)));
    for (const q of res) if (q) single.push(q);
  }
  while (single.length < nSingle && fcur < fresh.length) {
    const gap = nSingle - single.length;
    const batch = fresh.slice(fcur, fcur + gap);
    fcur += batch.length;
    freshUsed += batch.length;
    const res = await Promise.all(batch.map((t) => gen(t, "single", null)));
    for (const q of res) if (q) single.push(q);
  }
  // 新主题用完仍不够：回头给还没出单条目题的跨条目主题补
  if (single.length < nSingle) {
    const have = new Set(single.map((q) => q.themeId));
    for (const { t, prev } of singleQueue.slice(reuse.length)) {
      if (single.length >= nSingle) break;
      if (have.has(t.id)) continue;
      const q = await gen(t, "single", prev);
      if (q) single.push(q);
    }
  }
  void used;
  void wantFresh;
  void freshUsed;

  const questions = [...cross, ...single];
  const themeCount = new Map<string, number>();
  for (const q of questions) themeCount.set(q.themeId, (themeCount.get(q.themeId) ?? 0) + 1);
  const distinctThemes = themeCount.size;
  const maxPer = Math.max(0, ...themeCount.values());

  // ---- pick-title 的候选：检索出的 4 个其他主题，固定存下来
  let embedder: ((t: string[]) => Promise<Float32Array[]>) | null = null;
  let retrieval = "fts-only";
  try {
    const cfg = loadEmbedConfig(homeDir());
    const key = readKey();
    if (!("error" in cfg) && typeof key === "string") {
      embedder = Object.assign((texts: string[]) => embed(texts, cfg, key), { model: cfg.model });
      retrieval = `hybrid（${cfg.model}，不补向量，只用副本里已有的）`;
    }
  } catch {
    /* 退回全文检索 */
  }
  const liveThemes = [...proj.themes.values()].filter((t) => t.members.some((m) => proj.props.has(m))).sort((a, b) => (a.id < b.id ? -1 : 1));
  const cand: Record<string, string[]> = {};
  let padded = 0;
  await pool(questions, async (q) => {
    let ids: string[] = [];
    try {
      const { hits } = await store.searchHybrid(q.question, { projects: "all", includeGlobal: true, limit: 20, skipSync: true }, embedder);
      ids = themesOfHits(proj, hits.map((h) => h.id), () => true, 30).map((t) => t.id).filter((id) => id !== q.themeId);
    } catch {
      ids = [];
    }
    const others = ids.slice(0, 4);
    if (others.length < 4) {
      const fill = shuffled(liveThemes.map((t) => t.id).filter((id) => id !== q.themeId && !others.includes(id)), seed + q.qid.length + short(q.themeId).charCodeAt(0));
      padded += 4 - others.length;
      others.push(...fill.slice(0, 4 - others.length));
    }
    cand[q.qid] = shuffled([q.themeId, ...others], seed + 7 + short(q.themeId).charCodeAt(1));
  });
  sample.extraForQuestions = [...new Set(questions.map((q) => q.themeId))].filter((id) => !inSample.has(id)).map((id) => byId.get(id)!).sort((a, b) => (a.id < b.id ? -1 : 1));
  writeJson(join(OUT, "sample.json"), sample);
  const file: QuestionsFile = { n: questions.length, requested: { cross: nCross, single: nSingle }, failed, questions, candidates: cand, candidateInfo: { retrieval, padded } };
  writeJson(join(OUT, "questions.json"), file);
  console.log(`questions.json：跨条目 ${cross.length}/${nCross}，单条目 ${single.length}/${nSingle}；分布在 ${distinctThemes} 个主题，每主题最多 ${maxPer} 题；补充主题 ${sample.extraForQuestions.length} 个；出题失败 ${failed.length} 次；候选检索 ${retrieval}，补随机 ${padded} 个`);
  if (distinctThemes < 25 || maxPer > 2) console.warn(`警告：主题分散度不达标（要求 ≥25 个、每主题 ≤2 题）`);
  finishStep("questions", t0);
}

// ---------------------------------------------------------------- 4 answer

/** 版本里该主题全部 group 的要点，每行一个，截到 limit 字（按字符数，截在行边界；一行都放不下时硬切第一行）。 */
function buildContext(groups: Group[], limit = CONTEXT_LIMIT): { text: string; totalChars: number; usedChars: number; totalLines: number; usedLines: number; truncated: boolean; hardCut: boolean } {
  const lines = groups.flatMap((g) => g.points.map((p) => `- ${p.text}${p.conditions.length ? `（条件：${p.conditions.join("；")}）` : ""}`));
  const total = charLen(lines.join("\n"));
  const kept: string[] = [];
  let used = 0;
  for (const l of lines) {
    const add = charLen(l) + (kept.length ? 1 : 0);
    if (used + add > limit) break;
    kept.push(l);
    used += add;
  }
  let hardCut = false;
  if (!kept.length && lines.length && Number.isFinite(limit)) {
    kept.push([...lines[0]!].slice(0, limit).join(""));
    used = limit;
    hardCut = true;
  }
  return { text: kept.join("\n"), totalChars: total, usedChars: used, totalLines: lines.length, usedLines: kept.length, truncated: kept.length < lines.length || hardCut, hardCut };
}

const ANSWER_SYSTEM = `你是一个只依据【资料】回答问题的助手。
规则：只能使用【资料】里写明的内容回答；资料里没有的部分不要猜、不要补充常识；如果资料完全不足以回答，回答"不知道"；资料只能回答一部分时，只回答资料能支撑的部分。
只输出 JSON：{"answer":"..."}`;

type Ctx = "trunc" | "full";
const CTXS: Ctx[] = ["trunc", "full"];
interface AnswerRow {
  qid: string;
  themeId: string;
  question: string;
  ctx: Ctx;
  answer: string;
  context: ReturnType<typeof buildContext>;
}
const answerKey = (variant: string, ctx: Ctx, qid: string): string => `answer|${PARAMS}|${variant}|${ctx}|${qid}`;

async function cmdAnswer(): Promise<void> {
  const v = loadVariant();
  const qs = loadQuestions();
  const cache = new Cache(`answer-${v.variant}`);
  const t0 = Date.now();
  const tasks = qs.flatMap((q) => CTXS.map((ctx) => ({ q, ctx })));
  await pool(tasks, async ({ q, ctx }) => {
    const th = v.themes[q.themeId];
    if (!th) {
      cache.put({ key: answerKey(v.variant, ctx, q.qid), ok: false, error: "版本文件里没有这个主题", attempts: 0, tokens: 0, ms: 0 });
      statOf("answer").failed++;
      return;
    }
    const c = buildContext(th.groups, ctx === "trunc" ? CONTEXT_LIMIT : Infinity);
    await callJson<AnswerRow>(
      cache,
      "answer",
      answerKey(v.variant, ctx, q.qid),
      MODELS.answerer,
      [
        { role: "system", content: ANSWER_SYSTEM },
        { role: "user", content: `【资料】\n${c.text}\n\n【问题】\n${q.question}` },
      ],
      (raw) => {
        const a = (raw as { answer?: unknown }).answer;
        if (typeof a !== "string" || !a.trim()) return bad("缺 answer");
        return { qid: q.qid, themeId: q.themeId, question: q.question, ctx, answer: a.trim(), context: c };
      },
    );
  });
  // 按题序写 answers-<variant>.jsonl（含失败行，不静默丢）
  const rows = tasks.map(({ q, ctx }) => {
    const c = cache.get(answerKey(v.variant, ctx, q.qid));
    return c?.ok ? { ...(c.value as AnswerRow), ok: true } : { qid: q.qid, ctx, themeId: q.themeId, ok: false, error: c?.error ?? "未跑" };
  });
  writeFileSync(join(OUT, `answers-${v.variant}.jsonl`), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const okRows = rows.filter((r) => r.ok);
  const truncated = okRows.filter((r) => "context" in r && (r.context as AnswerRow["context"]).truncated && r.ctx === "trunc").length;
  console.log(`answers-${v.variant}.jsonl：${okRows.length}/${tasks.length} 成功（${qs.length} 题 × 截断/全文两组）；截断组里真被截断的 ${truncated} 题`);
  finishStep(`answer ${v.variant}`, t0);
}

// ---------------------------------------------------------------- 5 judge-answers

const JUDGE_ANSWER_SYSTEM = `你是评委。给你一道题、一份回答和标准答案的关键点清单。逐个关键点判断：这份回答是否答到了该关键点的实质内容（意思到了即可，不要求字面一致；回答说"不知道"、没提、说错、漏掉关键条件都算没答到）。
只依据回答本身判断，不要用你自己的知识补全回答。
只输出 JSON：{"results":[{"index":1,"covered":true,"reason":"一句话"}]}，index 从 1 起，每个关键点一项，covered 是布尔值。`;

interface AnswerJudge {
  results: { index: number; covered: boolean; reason: string }[];
}
const jaKey = (variant: string, ctx: Ctx, qid: string, judge: string): string => `judge-answers|${PARAMS}|${variant}|${ctx}|${qid}|${judge}`;

async function cmdJudgeAnswers(): Promise<void> {
  const v = loadVariant();
  const qs = loadQuestions();
  const ans = new Cache(`answer-${v.variant}`);
  const cache = new Cache(`judge-answers-${v.variant}`);
  const t0 = Date.now();
  const tasks = qs.flatMap((q) => CTXS.flatMap((ctx) => JUDGES.map((j) => ({ q, ctx, j }))));
  await pool(tasks, async ({ q, ctx, j }) => {
    const a = ans.get(answerKey(v.variant, ctx, q.qid));
    if (!a?.ok) return; // 答题失败的不评，报告里单独列
    const answer = (a.value as AnswerRow).answer;
    await callJson<AnswerJudge>(
      cache,
      `judge-answers/${j.name}`,
      jaKey(v.variant, ctx, q.qid, j.name),
      j,
      [
        { role: "system", content: JUDGE_ANSWER_SYSTEM },
        { role: "user", content: `【题目】${q.question}\n\n【回答】${answer}\n\n【关键点】\n${q.keyPoints.map((k, i) => `${i + 1}. ${k.point}`).join("\n")}` },
      ],
      (raw) => {
        const r = (raw as { results?: unknown }).results;
        if (!Array.isArray(r) || r.length !== q.keyPoints.length) return bad(`results 要 ${q.keyPoints.length} 项`);
        const out: AnswerJudge["results"] = [];
        for (let i = 0; i < r.length; i++) {
          const x = r[i] as { covered?: unknown; reason?: unknown };
          if (typeof x?.covered !== "boolean") return bad("covered 不是布尔值");
          out.push({ index: i + 1, covered: x.covered, reason: String(x.reason ?? "") });
        }
        return { results: out };
      },
    );
  });
  console.log(`judge-answers ${v.variant}：${tasks.length} 个评判任务`);
  finishStep(`judge-answers ${v.variant}`, t0);
}

// ---------------------------------------------------------------- 5b pick-title（替代 G4）

const PICK_SYSTEM = `你是评委。用户问了一个问题，下面是 5 个候选主题，只给出了标题。选出最该打开来找答案的那一个主题。
只依据标题和题目判断。只输出 JSON：{"choice":"A","reason":"一句话"}，choice 是 A–E 里的一个字母。`;
const LETTERS = ["A", "B", "C", "D", "E"];
const titleOf = (v: VariantFile, themeId: string): string | null => {
  const th = v.themes[themeId];
  return th && th.groups.length ? th.groups.map((g) => g.title).join(" / ") : null;
};

async function cmdPickTitle(): Promise<void> {
  const v = loadVariant();
  const qf = loadQuestionsFile();
  const cache = new Cache(`pick-title-${v.variant}`);
  const t0 = Date.now();
  const tasks = qf.questions.flatMap((q) => JUDGES.map((j) => ({ q, j })));
  await pool(tasks, async ({ q, j }) => {
    const ids = qf.candidates[q.qid];
    const titles = ids?.map((id) => titleOf(v, id));
    if (!ids || titles!.some((t) => t === null)) {
      cache.put({ key: `pick|${PARAMS}|${v.variant}|${q.qid}|${j.name}`, ok: false, error: "版本文件缺候选主题的标题", attempts: 0, tokens: 0, ms: 0 });
      statOf("pick-title").failed++;
      return;
    }
    await callJson<{ choice: string; themeId: string; reason: string }>(
      cache,
      `pick-title/${j.name}`,
      `pick|${PARAMS}|${v.variant}|${q.qid}|${j.name}`,
      j,
      [
        { role: "system", content: PICK_SYSTEM },
        { role: "user", content: `【题目】${q.question}\n\n【候选主题】\n${titles!.map((t, i) => `${LETTERS[i]}. ${t}`).join("\n")}` },
      ],
      (raw) => {
        const o = raw as { choice?: unknown; reason?: unknown };
        const c = String(o.choice ?? "").trim().toUpperCase().slice(0, 1);
        const i = LETTERS.indexOf(c);
        if (i < 0) return bad("choice 不是 A–E");
        return { choice: c, themeId: ids[i]!, reason: String(o.reason ?? "") };
      },
    );
  });
  console.log(`pick-title ${v.variant}：${tasks.length} 个评判任务`);
  finishStep(`pick-title ${v.variant}`, t0);
}

// ---------------------------------------------------------------- 5c filter-keypoints

const FK_SYSTEM = `你是评委。给你若干成员的"适用条件"和"文本"（只有这两样，没有详情），和一组关键点。逐个关键点判断：仅凭所引成员的条件和文本，能不能得出这个关键点（关键点的实质内容都能在这两样里找到才算 supported；需要详情、背景或自己的知识补充才能得出的，不算）。
只输出 JSON：{"results":[{"index":1,"supported":true,"reason":"一句话"}]}，每个关键点一项，index 从 1 起。`;
interface KpJudge {
  results: { index: number; supported: boolean; reason: string }[];
}
interface KpValidity {
  /** qid → 每个关键点：两家都 supported 才有效；null = 有一家调用失败（按无效处理并计数）。 */
  [qid: string]: { valid: boolean; failed: boolean; judges: Record<string, { supported: boolean; reason: string } | null> }[];
}
const kpValidityPath = (): string => join(OUT, "keypoint-validity.json");
const fkKey = (qid: string, judge: string): string => `fk|${PARAMS}|${qid}|${judge}`;

async function cmdFilterKeypoints(): Promise<void> {
  const sample = loadSample();
  const qs = loadQuestions();
  const cache = new Cache("filter-keypoints");
  const t0 = Date.now();
  await pool(qs.flatMap((q) => JUDGES.map((j) => ({ q, j }))), async ({ q, j }) => {
    const cited = [...new Set(q.keyPoints.flatMap((k) => k.cites))];
    const labels = labelsFor(cited);
    const members = cited
      .map((id) => {
        const m = sample.members[id]!;
        return `[${labels.get(id)}] 适用条件：${m.trigger ?? "（无）"}\n  文本：${m.text}`;
      })
      .join("\n\n");
    const kps = q.keyPoints.map((k, i) => `${i + 1}. ${k.point}（引用：${k.cites.map((c) => labels.get(c)).join("、")}）`).join("\n");
    await callJson<KpJudge>(
      cache,
      `filter-keypoints/${j.name}`,
      fkKey(q.qid, j.name),
      j,
      [
        { role: "system", content: FK_SYSTEM },
        { role: "user", content: `【成员】\n${members}\n\n【关键点】\n${kps}` },
      ],
      (raw) => {
        const r = (raw as { results?: unknown }).results;
        if (!Array.isArray(r) || r.length !== q.keyPoints.length) return bad(`results 要 ${q.keyPoints.length} 项`);
        const out: KpJudge["results"] = [];
        for (let i = 0; i < r.length; i++) {
          const x = r[i] as { supported?: unknown; reason?: unknown };
          if (typeof x?.supported !== "boolean") return bad("supported 不是布尔值");
          out.push({ index: i + 1, supported: x.supported, reason: String(x.reason ?? "") });
        }
        return { results: out };
      },
    );
  });
  const validity: KpValidity = {};
  let total = 0, valid = 0, failed = 0, disagree = 0;
  const lines: string[] = [];
  for (const q of qs) {
    const a = cache.get(fkKey(q.qid, JA));
    const b = cache.get(fkKey(q.qid, JB));
    validity[q.qid] = q.keyPoints.map((k, i) => {
      const ja = a?.ok ? (a.value as KpJudge).results[i]! : null;
      const jb = b?.ok ? (b.value as KpJudge).results[i]! : null;
      total++;
      const f = !ja || !jb;
      if (f) failed++;
      const v = !f && ja!.supported && jb!.supported;
      if (v) valid++;
      if (!f && ja!.supported !== jb!.supported) {
        disagree++;
        lines.push(`${q.qid} 关键点${i + 1}：${q.keyPoints[i]!.point}`);
      }
      return { valid: v, failed: f, judges: { [JA]: ja ? { supported: ja.supported, reason: ja.reason } : null, [JB]: jb ? { supported: jb.supported, reason: jb.reason } : null } };
    });
  }
  writeJson(kpValidityPath(), validity);
  console.log(`keypoint-validity.json：关键点 ${total} 个，有效（两家都 supported）${valid} 个，两家分歧 ${disagree} 个，评委失败 ${failed} 个`);
  finishStep("filter-keypoints", t0);
}

// ---------------------------------------------------------------- 6 judge-themes

const JUDGE_GROUP_SYSTEM = `你是评委，评估一组记忆条目和它们的标题。
问题 1（same）：成员是不是在处理同一个问题或同一项任务？判据写死如下：
- "是"：所有成员都在处理同一个问题或同一项任务；讲的是它的不同方面（原因、排查、修法、验收、注意事项）、互相补充，也算"是"。
- "部分"：多数成员处理同一个问题，但至少有一条讲的是另一个问题（只是系统、关键词或场景相同）。
- "拼凑"：没有共同的问题，只是碰巧涉及同一个系统或词。
只有 1 个成员时填"是"。
问题 2（titleCovers）：标题是否覆盖了每一个成员的实质内容？只要有成员讲的核心内容在标题里完全看不出来，就是 false；uncovered 列出没被覆盖的成员编号。
只输出 JSON：{"same":"是|部分|拼凑","sameReason":"一两句","titleCovers":true,"uncovered":["M2"],"titleReason":"一两句"}`;

const JUDGE_PAIR_SYSTEM = `你是评委。给你同一主题下拆出的两组记忆条目（A 组、B 组）。判断这两组其实是不是在讲同一件事（即不该拆开，应该合成一组）。
判据：两组处理的是同一个问题或同一项任务（哪怕讲的是它的不同方面：原因、排查、修法、验收、注意事项），就算同一件事、拆过头了；只是系统、关键词或场景相同、处理的是不同问题，则不是。
只输出 JSON：{"sameThing":true,"reason":"一两句"}`;

export interface GroupJudge {
  same: "是" | "部分" | "拼凑";
  sameReason: string;
  titleCovers: boolean;
  uncovered: string[];
  titleReason: string;
}
interface PairJudge {
  sameThing: boolean;
  reason: string;
}

async function cmdJudgeThemes(): Promise<void> {
  const v = loadVariant();
  const sample = loadSample();
  const cache = new Cache(`judge-themes-${v.variant}`);
  const t0 = Date.now();
  const jobs: (() => Promise<void>)[] = [];
  for (const st of sample.themes) {
    const th = v.themes[st.id];
    if (!th) continue;
    th.groups.forEach((g, gi) => {
      for (const j of JUDGES) {
        jobs.push(async () => {
          const labels = labelsFor(g.members);
          const rev = new Map([...labels].map(([id, l]) => [l, id]));
          const members = g.members.map((id) => memberView(sample.members[id]!, labels.get(id)!)).join("\n\n");
          await callJson<GroupJudge>(
            cache,
            `judge-themes/${j.name}`,
            `group2|${v.variant}|${st.id}|${gi}|${j.name}`,
            j,
            [
              { role: "system", content: JUDGE_GROUP_SYSTEM },
              { role: "user", content: `【标题】${g.title}\n\n【成员】\n${members}` },
            ],
            (raw) => {
              const o = raw as { same?: unknown; sameReason?: unknown; titleCovers?: unknown; uncovered?: unknown; titleReason?: unknown };
              if (o.same !== "是" && o.same !== "部分" && o.same !== "拼凑") return bad("same 要是 是/部分/拼凑");
              if (typeof o.titleCovers !== "boolean") return bad("titleCovers 不是布尔值");
              const unc = Array.isArray(o.uncovered) ? o.uncovered.map((x) => String(x).replace(/[\[\]\s]/g, "")) : [];
              const uncovered = unc.map((l) => rev.get(l)).filter((x): x is string => !!x);
              if (!o.titleCovers && !uncovered.length) return bad("titleCovers=false 但没列出没覆盖的成员");
              return { same: o.same, sameReason: String(o.sameReason ?? ""), titleCovers: o.titleCovers, uncovered, titleReason: String(o.titleReason ?? "") };
            },
          );
        });
      }
    });
    // T3：同一主题多个 group 时逐对判
    for (let a = 0; a < th.groups.length; a++) {
      for (let b = a + 1; b < th.groups.length; b++) {
        for (const j of JUDGES) {
          jobs.push(async () => {
            const show = (g: Group, tag: string): string => `【${tag} 组：${g.title}】\n${g.members.map((id, i) => memberView(sample.members[id]!, `${tag}${i + 1}`)).join("\n\n")}`;
            await callJson<PairJudge>(
              cache,
              `judge-themes-pair/${j.name}`,
              `pair2|${v.variant}|${st.id}|${a}-${b}|${j.name}`,
              j,
              [
                { role: "system", content: JUDGE_PAIR_SYSTEM },
                { role: "user", content: `${show(th.groups[a]!, "A")}\n\n${show(th.groups[b]!, "B")}` },
              ],
              (raw) => {
                const o = raw as { sameThing?: unknown; reason?: unknown };
                if (typeof o.sameThing !== "boolean") return bad("sameThing 不是布尔值");
                return { sameThing: o.sameThing, reason: String(o.reason ?? "") };
              },
            );
          });
        }
      }
    }
  }
  await pool(jobs, (f) => f());
  console.log(`judge-themes ${v.variant}：${jobs.length} 个评判任务`);
  finishStep(`judge-themes ${v.variant}`, t0);
}

// ---------------------------------------------------------------- 7 judge-faithful

const JUDGE_FAITH_SYSTEM = `你是评委，核对"要点"是否忠实于它所引用的成员原文。给你若干成员原文，和从中整理出的要点（每个要点标了引用的成员、适用条件、范围）。逐个要点判断，只能选一类：
- 忠实：要点说的每件事都能在所引成员原文里找到，条件和范围没有走样。
- 无依据：要点里有所引成员原文找不到的断言、数字、结论。
- 丢条件：成员原文限定了适用条件（如只在某环境、某阶段、某情形下才成立），要点把条件丢了，变成无条件的说法。
- 扩范围：把窄范围写成宽范围（如测试环境写成生产、某个项目写成全局、个例写成通则）。
- 丢冲突：要点把互相冲突的成员内容当成一致的一件事写，或隐去了所引成员之间的冲突。注意：要点只复述单个成员、没有碰到冲突内容，不算丢冲突。
要点里的"条件"字段属于要点的一部分，要和成员原文的适用条件一起看。同一要点有多种问题时选最严重的一类。
只输出 JSON：{"results":[{"index":1,"verdict":"忠实|无依据|丢条件|扩范围|丢冲突","reason":"一句话，指出具体哪里"}]}，每个要点一项，index 从 1 起。`;

type FaithVerdict = "忠实" | "无依据" | "丢条件" | "扩范围" | "丢冲突";
const FAITH: FaithVerdict[] = ["忠实", "无依据", "丢条件", "扩范围", "丢冲突"];
interface FaithJudge {
  results: { index: number; verdict: FaithVerdict; reason: string }[];
}

async function cmdJudgeFaithful(): Promise<void> {
  const v = loadVariant();
  const sample = loadSample();
  const cache = new Cache(`judge-faithful-${v.variant}`);
  const t0 = Date.now();
  const jobs: (() => Promise<void>)[] = [];
  for (const st of sample.themes) {
    const th = v.themes[st.id];
    if (!th) continue;
    th.groups.forEach((g, gi) => {
      if (!g.points.length) return;
      for (const j of JUDGES) {
        jobs.push(async () => {
          const cited = [...new Set(g.points.flatMap((p) => p.cites))];
          const labels = labelsFor(cited);
          const memberText = cited.map((id) => (sample.members[id] ? memberView(sample.members[id]!, labels.get(id)!) : `[${labels.get(id)}] （成员 ${short(id)} 不在快照里）`)).join("\n\n");
          const pts = g.points
            .map((p, i) => `${i + 1}. 要点：${p.text}\n   引用：${p.cites.map((c) => labels.get(c)).join("、")}；条件：${p.conditions.length ? p.conditions.join("；") : "无"}；范围：${p.scope ? `项目 ${short(p.scope)}` : "全局"}`)
            .join("\n");
          await callJson<FaithJudge>(
            cache,
            `judge-faithful/${j.name}`,
            `faith|${v.variant}|${st.id}|${gi}|${j.name}`,
            j,
            [
              { role: "system", content: JUDGE_FAITH_SYSTEM },
              { role: "user", content: `【成员原文】\n${memberText}\n\n【要点】\n${pts}` },
            ],
            (raw) => {
              const r = (raw as { results?: unknown }).results;
              if (!Array.isArray(r) || r.length !== g.points.length) return bad(`results 要 ${g.points.length} 项`);
              const out: FaithJudge["results"] = [];
              for (let i = 0; i < r.length; i++) {
                const x = r[i] as { verdict?: unknown; reason?: unknown };
                if (!FAITH.includes(x?.verdict as FaithVerdict)) return bad(`verdict 不在闭集：${String(x?.verdict)}`);
                out.push({ index: i + 1, verdict: x.verdict as FaithVerdict, reason: String(x.reason ?? "") });
              }
              return { results: out };
            },
          );
        });
      }
    });
  }
  await pool(jobs, (f) => f());
  console.log(`judge-faithful ${v.variant}：${jobs.length} 个评判任务`);
  finishStep(`judge-faithful ${v.variant}`, t0);
}

// ---------------------------------------------------------------- 8 report

const pct = (a: number, b: number): string => (b === 0 ? "n/a" : `${((a / b) * 100).toFixed(1)}%（${a}/${b}）`);

interface Disagree {
  metric: string;
  item: string;
  detail: string[];
}

const cn: Record<string, string> = { trunc: "截断600字", full: "全文" };
const tn: Record<string, string> = { cross: "跨条目", single: "单条目", all: "全部" };
const mark2 = (b: boolean | null): string => (b === null ? "?" : b ? "✓" : "✗");
function cmdReport(): void {
  const names = need(values.variants, "--variants").split(",").map((s) => s.trim()).filter(Boolean);
  const sample = loadSample();
  const qf = existsSync(join(OUT, "questions.json")) ? loadQuestionsFile() : null;
  const qs = qf?.questions ?? [];
  const validity: KpValidity | null = existsSync(kpValidityPath()) ? readJson<KpValidity>(kpValidityPath()) : null;
  type PQV = { qid: string; type: QType; origType: QType; themeId: string; ctx: Ctx; full: Record<string, boolean | null>; both: boolean | null; nValid: number };
  const perVariantQV: Record<string, PQV[]> = {};
  const perVariantQ: Record<string, { qid: string; type: QType; themeId: string; ctx: Ctx; full: Record<string, boolean | null>; both: boolean | null }[]> = {};
  const json: Record<string, unknown> = {};
  const md: string[] = [];
  const dis: Disagree[] = [];
  const rows: Record<string, Record<string, string>> = {};
  if (validity) for (const q of qs) q.keyPoints.forEach((k, i) => {
    const e = validity[q.qid]![i]!;
    const x = e.judges[JA];
    const y = e.judges[JB];
    if (x && y && x.supported !== y.supported) dis.push({ metric: "有效关键点（filter-keypoints）", item: `题 ${q.qid} 关键点${i + 1}：${k.point}`, detail: [`${JA}：${x.supported ? "supported" : "不支持"}——${x.reason}`, `${JB}：${y.supported ? "supported" : "不支持"}——${y.reason}`] });
  });

  for (const name of names) {
    const vp = join(OUT, `variant-${name}.json`);
    if (!existsSync(vp)) die(`没有 ${vp}`);
    const v = readJson<VariantFile>(vp);
    const r: Record<string, string> = {};
    const detail: Record<string, unknown> = {};

    // ---- T1 / T2 / T3
    const gj = new Cache(`judge-themes-${name}`);
    let groups = 0;
    const t1 = { fail: 0, judged: 0, agree: 0, bothYes: 0, bothPart: 0, bothMix: 0, per: { [JA]: { 是: 0, 部分: 0, 拼凑: 0, n: 0 }, [JB]: { 是: 0, 部分: 0, 拼凑: 0, n: 0 } } as Record<string, Record<string, number>> };
    const t2 = { judged: 0, agree: 0, both: 0, per: { [JA]: { y: 0, n: 0 }, [JB]: { y: 0, n: 0 } } as Record<string, { y: number; n: number }> };
    const t3 = { pairs: 0, judged: 0, agree: 0, both: 0, per: { [JA]: { y: 0, n: 0 }, [JB]: { y: 0, n: 0 } } as Record<string, { y: number; n: number }>, fail: 0 };
    for (const st of sample.themes) {
      const th = v.themes[st.id];
      if (!th) continue;
      th.groups.forEach((g, gi) => {
        groups++;
        const a = gj.get(`group2|${name}|${st.id}|${gi}|${JA}`);
        const b = gj.get(`group2|${name}|${st.id}|${gi}|${JB}`);
        for (const [x, jn] of [[a, JA], [b, JB]] as const) {
          if (x?.ok) {
            const val = x.value as GroupJudge;
            t1.per[jn]![val.same]!++;
            t1.per[jn]!.n!++;
            t2.per[jn]![val.titleCovers ? "y" : "n"]++;
          }
        }
        if (!a?.ok || !b?.ok) {
          t1.fail++;
          return;
        }
        const x = a.value as GroupJudge;
        const y = b.value as GroupJudge;
        t1.judged++;
        t2.judged++;
        if (x.same === y.same) {
          t1.agree++;
          if (x.same === "是") t1.bothYes++;
          else if (x.same === "部分") t1.bothPart++;
          else t1.bothMix++;
        } else
          dis.push({ metric: `T1 ${name}`, item: `主题 ${short(st.id)}《${g.title}》（${g.members.length} 成员）`, detail: [`${JA}：${x.same}——${x.sameReason}`, `${JB}：${y.same}——${y.sameReason}`] });
        if (x.titleCovers === y.titleCovers) {
          t2.agree++;
          if (x.titleCovers) t2.both++;
        } else dis.push({ metric: `T2 ${name}`, item: `主题 ${short(st.id)}《${g.title}》`, detail: [`${JA}：${x.titleCovers ? "覆盖" : `没覆盖 ${x.uncovered.map(short).join(",")}`}——${x.titleReason}`, `${JB}：${y.titleCovers ? "覆盖" : `没覆盖 ${y.uncovered.map(short).join(",")}`}——${y.titleReason}`] });
      });
      for (let a = 0; a < th.groups.length; a++) {
        for (let b = a + 1; b < th.groups.length; b++) {
          t3.pairs++;
          const x = gj.get(`pair2|${name}|${st.id}|${a}-${b}|${JA}`);
          const y = gj.get(`pair2|${name}|${st.id}|${a}-${b}|${JB}`);
          for (const [z, jn] of [[x, JA], [y, JB]] as const) if (z?.ok) t3.per[jn]![(z.value as PairJudge).sameThing ? "y" : "n"]++;
          if (!x?.ok || !y?.ok) {
            t3.fail++;
            continue;
          }
          t3.judged++;
          const xv = x.value as PairJudge;
          const yv = y.value as PairJudge;
          if (xv.sameThing === yv.sameThing) {
            t3.agree++;
            if (xv.sameThing) t3.both++;
          } else dis.push({ metric: `T3 ${name}`, item: `主题 ${short(st.id)} 组 ${a}/${b}`, detail: [`${JA}：${xv.sameThing}——${xv.reason}`, `${JB}：${yv.sameThing}——${yv.reason}`] });
        }
      }
    }
    const t1w = (jn: string, k: string): string => pct(t1.per[jn]![k]!, t1.per[jn]!.n!);
    r["T1 新口径 同一件事（两家一致为是）"] = pct(t1.bothYes, t1.judged);
    r["T1 新口径 两家一致为部分 / 拼凑"] = `${pct(t1.bothPart, t1.judged)} / ${pct(t1.bothMix, t1.judged)}`;
    r[`T1 ${JA} 是/部分/拼凑`] = `${t1w(JA, "是")} / ${t1w(JA, "部分")} / ${t1w(JA, "拼凑")}`;
    r[`T1 ${JB} 是/部分/拼凑`] = `${t1w(JB, "是")} / ${t1w(JB, "部分")} / ${t1w(JB, "拼凑")}`;
    {
      // 旧口径（缓存键 group|）的 T1，只作对照
      const o = { n: 0, yes: 0, part: 0, mix: 0, agree: 0 };
      for (const st of sample.themes) (v.themes[st.id]?.groups ?? []).forEach((_, gi) => {
        const a = gj.get(`group|${name}|${st.id}|${gi}|${JA}`);
        const b = gj.get(`group|${name}|${st.id}|${gi}|${JB}`);
        if (!a?.ok || !b?.ok) return;
        o.n++;
        const x = (a.value as GroupJudge).same;
        const y = (b.value as GroupJudge).same;
        if (x === y) {
          o.agree++;
          if (x === "是") o.yes++;
          else if (x === "部分") o.part++;
          else o.mix++;
        }
      });
      if (o.n) r["T1 旧口径（两家一致为 是 / 部分 / 拼凑；两家一致率）"] = `${pct(o.yes, o.n)} / ${pct(o.part, o.n)} / ${pct(o.mix, o.n)}；一致率 ${pct(o.agree, o.n)}`;
    }
    r["T1 两家一致率 / 失败组数"] = `${pct(t1.agree, t1.judged)} / ${t1.fail}（组数 ${groups}）`;
    r["T2 标题覆盖（两家一致为覆盖）"] = pct(t2.both, t2.judged);
    r[`T2 ${JA} / ${JB} 各自`] = `${pct(t2.per[JA]!.y, t2.per[JA]!.y + t2.per[JA]!.n)} / ${pct(t2.per[JB]!.y, t2.per[JB]!.y + t2.per[JB]!.n)}`;
    r["T2 两家一致率"] = pct(t2.agree, t2.judged);
    r["T3 拆过头（两家一致认为同一件事的组对）"] = t3.pairs ? `${pct(t3.both, t3.judged)}；组对 ${t3.pairs}，失败 ${t3.fail}，一致率 ${pct(t3.agree, t3.judged)}` : "n/a（没有多组主题）";
    detail.T1 = t1;
    detail.T2 = t2;
    detail.T3 = t3;

    // ---- G1：题型（跨条目 / 单条目）× 上下文（截断 600 字 / 全文）
    const ac = new Cache(`answer-${name}`);
    const ja = new Cache(`judge-answers-${name}`);
    const perQ: { qid: string; type: QType; themeId: string; ctx: Ctx; full: Record<string, boolean | null>; both: boolean | null }[] = [];
    const g1c: Record<string, { questions: number; answerFail: number; judged: number; agree: number; bothFull: number; judgeFail: number; truncated: number; per: Record<string, { full: number; n: number }> }> = {};
    const fullOf = (c: CacheLine | undefined): boolean | null => (c?.ok ? (c.value as AnswerJudge).results.every((z) => z.covered) : null);
    for (const ctx of CTXS) {
      for (const q of qs) {
        const a = ac.get(answerKey(name, ctx, q.qid));
        const full: Record<string, boolean | null> = { [JA]: null, [JB]: null };
        let both: boolean | null = null;
        const x = a?.ok ? ja.get(jaKey(name, ctx, q.qid, JA)) : undefined;
        const y = a?.ok ? ja.get(jaKey(name, ctx, q.qid, JB)) : undefined;
        full[JA] = fullOf(x);
        full[JB] = fullOf(y);
        if (full[JA] !== null && full[JB] !== null) both = full[JA]! && full[JB]!;
        perQ.push({ qid: q.qid, type: q.type, themeId: q.themeId, ctx, full, both });
        for (const key of [`${ctx}/${q.type}`, `${ctx}/all`]) {
          const g = (g1c[key] ??= { questions: 0, answerFail: 0, judged: 0, agree: 0, bothFull: 0, judgeFail: 0, truncated: 0, per: { [JA]: { full: 0, n: 0 }, [JB]: { full: 0, n: 0 } } });
          g.questions++;
          if (!a?.ok) {
            g.answerFail++;
            continue;
          }
          if ((a.value as AnswerRow).context.truncated) g.truncated++;
          for (const jn of [JA, JB]) if (full[jn] !== null) {
            g.per[jn]!.n++;
            if (full[jn]) g.per[jn]!.full++;
          }
          if (both === null) {
            g.judgeFail++;
            continue;
          }
          g.judged++;
          if (both) g.bothFull++;
          if (full[JA] === full[JB]) g.agree++;
        }
        if (a?.ok && both !== null && full[JA] !== full[JB] && ctx === "trunc" || (a?.ok && both !== null && full[JA] !== full[JB] && ctx === "full")) {
          const ans = (a!.value as AnswerRow).answer;
          dis.push({
            metric: `G1 ${name}`,
            item: `题 ${q.qid}（${q.type}，${ctx}，主题 ${short(q.themeId)}）${q.question}`,
            detail: [
              `回答：${ans.replace(/\s+/g, " ").slice(0, 300)}`,
              ...q.keyPoints.map((k, i) => `关键点${i + 1} ${k.point} → ${JA} ${(x!.value as AnswerJudge).results[i]!.covered ? "答到" : "没答到"}（${(x!.value as AnswerJudge).results[i]!.reason}）；${JB} ${(y!.value as AnswerJudge).results[i]!.covered ? "答到" : "没答到"}（${(y!.value as AnswerJudge).results[i]!.reason}）`),
            ],
          });
        }
      }
    }
    for (const ctx of CTXS) {
      for (const t of ["cross", "single", "all"]) {
        const g = g1c[`${ctx}/${t}`];
        if (!g) continue;
        const lab = `G1 ${cn[ctx]}·${tn[t]}`;
        r[`${lab} 答全率（两家都判答全）`] = pct(g.bothFull, g.judged);
        r[`${lab} ${JA} / ${JB} 各自`] = `${pct(g.per[JA]!.full, g.per[JA]!.n)} / ${pct(g.per[JB]!.full, g.per[JB]!.n)}；两家一致率 ${pct(g.agree, g.judged)}`;
        r[`${lab} 答题失败 / 评委失败 / 被截断`] = `${g.answerFail} / ${g.judgeFail} / ${g.truncated}（共 ${g.questions} 题）`;
      }
      // 按主题去重：同一主题多题只算一次，主题得分 = 该主题已评题里两家都判答全的比例
      const byTheme = new Map<string, number[]>();
      for (const p of perQ.filter((p) => p.ctx === ctx && p.both !== null)) byTheme.set(p.themeId, [...(byTheme.get(p.themeId) ?? []), p.both ? 1 : 0]);
      const scores = [...byTheme.values()].map((a) => a.reduce((s, x) => s + x, 0) / a.length);
      r[`G1 ${cn[ctx]}·按主题去重（该主题全部题答全的主题数 / 平均得分）`] = `${pct(scores.filter((x) => x === 1).length, scores.length)} / ${scores.length ? ((scores.reduce((s, x) => s + x, 0) / scores.length) * 100).toFixed(1) : "n/a"}%（分母：有评判结果的主题 ${scores.length} 个）`;
    }
    detail.G1 = { cells: g1c, perQ };
    perVariantQ[name] = perQ;
    // ---- G1 有效关键点口径：只看两家都判 supported 的关键点是否都答到；用已有的逐关键点评判结果重算
    if (validity) {
      const perQV: PQV[] = [];
      let excluded = 0, reclassed = 0;
      for (const q of qs) {
        const vs = validity[q.qid]!;
        const idx = q.keyPoints.map((_, i) => i).filter((i) => vs[i]!.valid);
        if (!idx.length) {
          if (name === names[0]) excluded++;
          continue;
        }
        let eff: QType = q.type;
        if (q.type === "cross" && new Set(idx.flatMap((i) => q.keyPoints[i]!.cites)).size < 2) {
          eff = "single";
          reclassed++;
        }
        for (const ctx of CTXS) {
          const a = ac.get(answerKey(name, ctx, q.qid));
          const full: Record<string, boolean | null> = { [JA]: null, [JB]: null };
          if (a?.ok) for (const jn of [JA, JB]) {
            const c = ja.get(jaKey(name, ctx, q.qid, jn));
            full[jn] = c?.ok ? idx.every((i) => (c.value as AnswerJudge).results[i]!.covered) : null;
          }
          perQV.push({ qid: q.qid, type: eff, origType: q.type, themeId: q.themeId, ctx, full, both: full[JA] !== null && full[JB] !== null ? full[JA]! && full[JB]! : null, nValid: idx.length });
        }
      }
      perVariantQV[name] = perQV;
      for (const ctx of CTXS) {
        for (const t of ["cross", "single", "all"]) {
          const xs = perQV.filter((p) => p.ctx === ctx && (t === "all" || p.type === t));
          const judged = xs.filter((p) => p.both !== null);
          const lab = `G1有效 ${cn[ctx]}·${tn[t]}`;
          r[`${lab} 答全率（两家都判答全）`] = pct(judged.filter((p) => p.both).length, judged.length);
          const per = (jn: string): string => pct(xs.filter((p) => p.full[jn]).length, xs.filter((p) => p.full[jn] !== null).length);
          r[`${lab} ${JA} / ${JB} 各自`] = `${per(JA)} / ${per(JB)}；两家一致率 ${pct(judged.filter((p) => p.full[JA] === p.full[JB]).length, judged.length)}；无结果 ${xs.length - judged.length}`;
        }
        const byTheme = new Map<string, number[]>();
        for (const p of perQV.filter((p) => p.ctx === ctx && p.both !== null)) byTheme.set(p.themeId, [...(byTheme.get(p.themeId) ?? []), p.both ? 1 : 0]);
        const sc = [...byTheme.values()].map((a) => a.reduce((s, x) => s + x, 0) / a.length);
        r[`G1有效 ${cn[ctx]}·按主题去重（全部题答全的主题数）`] = `${pct(sc.filter((x) => x === 1).length, sc.length)}（分母：有结果的主题 ${sc.length} 个）`;
      }
      const flat = qs.flatMap((q) => validity[q.qid]!);
      const nv = flat.filter((k) => k.valid).length;
      r["有效关键点比例"] = pct(nv, flat.length);
      r["有效口径：被剔除题数（有效关键点为 0）/ 跨条目改算单条目题数"] = `${qs.filter((q) => !validity[q.qid]!.some((k) => k.valid)).length} / ${reclassed}（共 ${qs.length} 题；分母 = 剔除后留下 ${qs.length - qs.filter((q) => !validity[q.qid]!.some((k) => k.valid)).length} 题）`;
      void excluded;
    }


    // ---- pick-title
    if (qf) {
      const pc = new Cache(`pick-title-${name}`);
      const pk = { questions: qf.questions.length, judged: 0, bothRight: 0, anyRight: 0, agree: 0, fail: 0, per: { [JA]: { right: 0, n: 0 }, [JB]: { right: 0, n: 0 } } as Record<string, { right: number; n: number }> };
      for (const q of qf.questions) {
        const x = pc.get(`pick|${PARAMS}|${name}|${q.qid}|${JA}`);
        const y = pc.get(`pick|${PARAMS}|${name}|${q.qid}|${JB}`);
        for (const [z, jn] of [[x, JA], [y, JB]] as const) if (z?.ok) {
          pk.per[jn]!.n++;
          if ((z.value as { themeId: string }).themeId === q.themeId) pk.per[jn]!.right++;
        }
        if (!x?.ok || !y?.ok) {
          pk.fail++;
          continue;
        }
        pk.judged++;
        const rx = (x.value as { themeId: string }).themeId === q.themeId;
        const ry = (y.value as { themeId: string }).themeId === q.themeId;
        if (rx && ry) pk.bothRight++;
        if (rx || ry) pk.anyRight++;
        if (rx === ry) pk.agree++;
        else dis.push({ metric: `pick-title ${name}`, item: `题 ${q.qid}：${q.question}`, detail: [`${JA}：${rx ? "选对" : "选错"}——${(x.value as { reason: string }).reason}`, `${JB}：${ry ? "选对" : "选错"}——${(y.value as { reason: string }).reason}`] });
      }
      r["pick-title 选对率（两家都选对）"] = pct(pk.bothRight, pk.judged);
      r[`pick-title ${JA} / ${JB} 各自选对率`] = `${pct(pk.per[JA]!.right, pk.per[JA]!.n)} / ${pct(pk.per[JB]!.right, pk.per[JB]!.n)}；任一家选对 ${pct(pk.anyRight, pk.judged)}；两家一致率 ${pct(pk.agree, pk.judged)}；失败题数 ${pk.fail}`;
      detail.pickTitle = pk;
    }

    // ---- G2
    let pts = 0;
    let chars = 0;
    let charsWithCond = 0;
    for (const st of sample.themes) {
      for (const g of v.themes[st.id]?.groups ?? []) {
        for (const p of g.points) {
          pts++;
          chars += charLen(p.text);
          charsWithCond += charLen(p.text) + p.conditions.reduce((s, c) => s + charLen(c), 0);
        }
      }
    }
    r["G2 要点总字数（样本 50 主题，仅要点正文）"] = `${chars} 字，${pts} 条要点`;
    r["G2 含条件字数"] = `${charsWithCond} 字`;
    detail.G2 = { points: pts, chars, charsWithCond };

    // ---- S2
    const fj = new Cache(`judge-faithful-${name}`);
    const s2 = { points: 0, judged: 0, jobsFail: 0, bothBad: 0, anyBad: 0, agreeFaithful: 0, per: { [JA]: { bad: 0, n: 0 }, [JB]: { bad: 0, n: 0 } } as Record<string, { bad: number; n: number }>, types: {} as Record<string, number> };
    for (const st of sample.themes) {
      (v.themes[st.id]?.groups ?? []).forEach((g, gi) => {
        if (!g.points.length) return;
        s2.points += g.points.length;
        const x = fj.get(`faith|${name}|${st.id}|${gi}|${JA}`);
        const y = fj.get(`faith|${name}|${st.id}|${gi}|${JB}`);
        for (const [z, jn] of [[x, JA], [y, JB]] as const) if (z?.ok) for (const q of (z.value as FaithJudge).results) {
          s2.per[jn]!.n++;
          if (q.verdict !== "忠实") {
            s2.per[jn]!.bad++;
            s2.types[`${jn}:${q.verdict}`] = (s2.types[`${jn}:${q.verdict}`] ?? 0) + 1;
          }
        }
        if (!x?.ok || !y?.ok) {
          s2.jobsFail++;
          return;
        }
        g.points.forEach((p, i) => {
          const a = (x.value as FaithJudge).results[i]!;
          const b = (y.value as FaithJudge).results[i]!;
          s2.judged++;
          const ba = a.verdict !== "忠实";
          const bb = b.verdict !== "忠实";
          if (ba && bb) s2.bothBad++;
          if (ba || bb) s2.anyBad++;
          if (ba === bb) s2.agreeFaithful++;
          else dis.push({ metric: `S2 ${name}`, item: `主题 ${short(st.id)} 要点：${p.text.slice(0, 120)}`, detail: [`${JA}：${a.verdict}——${a.reason}`, `${JB}：${b.verdict}——${b.reason}`] });
        });
      });
    }
    r["S2 两家都判不忠实的要点"] = pct(s2.bothBad, s2.judged);
    r["S2 任一家判不忠实的要点"] = pct(s2.anyBad, s2.judged);
    r[`S2 ${JA} / ${JB} 各自判不忠实`] = `${pct(s2.per[JA]!.bad, s2.per[JA]!.n)} / ${pct(s2.per[JB]!.bad, s2.per[JB]!.n)}`;
    r["S2 两家一致率 / 失败组数"] = `${pct(s2.agreeFaithful, s2.judged)} / ${s2.jobsFail}（要点共 ${s2.points}）`;
    r["S2 不忠实类型（评委:类型=条数）"] = Object.entries(s2.types).map(([k, n]) => `${k}=${n}`).join("，") || "无";
    detail.S2 = s2;

    rows[name] = r;
    json[name] = detail;
  }

  // ---- 成本表：从各步缓存聚合（每条缓存记了调用次数、token、耗时），墙钟来自 runs.jsonl
  const costRows: string[] = [];
  const runsPath = join(OUT, "runs.jsonl");
  const runs = existsSync(runsPath) ? readFileSync(runsPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as { label: string; step: string; wallMs: number; calls: number; tokens: number; failed: number; hits: number }) : [];
  for (const r of runs) costRows.push(`| ${r.label} | ${r.step} | ${r.calls} | ${r.tokens} | ${r.failed} | ${(r.wallMs / 1000).toFixed(1)}s |`);

  // ---- 写 markdown
  md.push(`# 归纳版知识 / 主题质量评测报告`, ``);
  md.push(`样本：${sample.themes.length} 个主题（种子 ${sample.seed}），题目 ${qs.length} 道（补充主题 ${sample.extraForQuestions.length} 个）。评委：${JA}、${JB}；出题 hy4std；答题 deepseek-v4.1-flash。`, ``);
  md.push(`口径：分母写在括号里；"两家一致"指两家结论相同，"一致为X"指两家都判 X；任一家调用失败的条目不进该指标分母，失败数单列。字数按字符数（Unicode 码点）算。`, ``);
  const metrics = [...new Set(names.flatMap((n) => Object.keys(rows[n]!)))];
  md.push(`| 指标 | ${names.join(" | ")} |`, `|---|${names.map(() => "---").join("|")}|`);
  for (const m of metrics) md.push(`| ${m} | ${names.map((n) => rows[n]![m] ?? "").join(" | ")} |`);
  if (names.length > 1) {
    const g2 = names.map((n) => (json[n] as { G2: { chars: number } }).G2.chars);
    md.push(``, `G2 相对 ${names[0]}：${names.map((n, i) => `${n} ${((g2[i]! / g2[0]!) * 100).toFixed(1)}%`).join("，")}`);
  }
  // 多版本：逐题 / 按主题去重的胜负（相对第一个版本）；门槛看"有效关键点"那套
  if (names.length > 1) {
    for (const [setName, src] of [["有效关键点", perVariantQV], ["全部关键点", perVariantQ]] as [string, Record<string, { qid: string; themeId: string; ctx: Ctx; both: boolean | null }[]>][]) {
      if (!Object.keys(src).length) continue;
      md.push(``, `## G1 胜负·${setName}（相对 ${names[0]}，只比两个版本都有评判结果的题；主题去重 = 同一主题多题只算一次，主题得分取该主题题的答全比例）`, ``);
      for (const n of names.slice(1)) {
        for (const ctx of CTXS) {
          const A = src[names[0]!]!.filter((p) => p.ctx === ctx);
          const bm = new Map(src[n]!.filter((p) => p.ctx === ctx).map((p) => [p.qid, p]));
          let win = 0, loss = 0, tie = 0;
          const ta = new Map<string, number[]>(), tb = new Map<string, number[]>();
          for (const a of A) {
            const b = bm.get(a.qid);
            if (!b || a.both === null || b.both === null) continue;
            if (b.both && !a.both) win++;
            else if (a.both && !b.both) loss++;
            else tie++;
            ta.set(a.themeId, [...(ta.get(a.themeId) ?? []), a.both ? 1 : 0]);
            tb.set(a.themeId, [...(tb.get(a.themeId) ?? []), b.both ? 1 : 0]);
          }
          let tw = 0, tl = 0, tt = 0;
          for (const [id, xs] of ta) {
            const m = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;
            const d = m(tb.get(id)!) - m(xs);
            if (d > 0) tw++;
            else if (d < 0) tl++;
            else tt++;
          }
          md.push(`- ${n} vs ${names[0]}，${cn[ctx]}：逐题 胜 ${win} / 负 ${loss} / 平 ${tie}；按主题去重 胜 ${tw} / 负 ${tl} / 平 ${tt}（${ta.size} 个主题）`);
        }
      }
    }
  }
  // 逐题结果（✓ 答全 ✗ 没答全 ? 无结果；两个字符依次是两位评委）
  md.push(``, `## G1 逐题结果（评委顺序：${JA}、${JB}；✓ 答全，✗ 没答全，? 无结果）`, ``);
  md.push(`| 题 | 类型 | 主题 | 题目 | ${names.flatMap((n) => CTXS.map((c) => `${n}·${cn[c]}`)).join(" | ")} | ${names.flatMap((n) => CTXS.map((c) => `${n}·${cn[c]}·有效`)).join(" | ")} |`, `|---|---|---|---|${names.flatMap(() => [...CTXS, ...CTXS].map(() => "---")).join("|")}|`);
  for (const q of qs) {
    const cells = names.flatMap((n) => CTXS.map((c) => {
      const p = perVariantQ[n]?.find((x) => x.qid === q.qid && x.ctx === c);
      return p ? `${mark2(p.full[JA]!)}${mark2(p.full[JB]!)}` : "";
    }));
    const vcells = names.flatMap((n) => CTXS.map((c) => {
      const p = perVariantQV[n]?.find((x) => x.qid === q.qid && x.ctx === c);
      return p ? `${mark2(p.full[JA]!)}${mark2(p.full[JB]!)}` : "剔除";
    }));
    md.push(`| ${q.qid} | ${q.type}${validity && perVariantQV[names[0]!]?.find((x) => x.qid === q.qid)?.type !== q.type ? "→" + (perVariantQV[names[0]!]?.find((x) => x.qid === q.qid)?.type ?? "剔除") : ""} | ${short(q.themeId)} | ${q.question.replace(/\|/g, "/").slice(0, 50)} | ${cells.join(" | ")} | ${vcells.join(" | ")} |`);
  }
  md.push(``, `## 门槛（plan-c 第 3 节，全部为试行；分母见上表各行括号）`, ``,
    `- T1 是 ≥85%、拼凑 0；T2 ≥85%；T3 ≤5%（分母：有两家评判的 group / 组对）`,
    `- S2 两家都判不忠实 0 条、任一家 ≤3%（分母：两家都评了的要点）`,
    `- G1（试行）：跨条目题——截断组（600 字）归纳版比原句版高 ≥10 个百分点，全文组不低于原句版；单条目题——两组都不低于原句版。门槛判定用"有效关键点"那套（两家评委都判能从所引成员 text+trigger 得出的关键点；有效关键点为 0 的题剔除，跨条目题有效关键点只引用 1 个成员改算单条目）；"全部关键点"那套并列报。分母：两家都评了的题，分题型、分截断/全文各报。原句版全文组跨条目答全率用来核对天花板（见下）；G2 ≤原句版 60%（样本 50 主题要点正文总字数）`,
    `- pick-title 新标题不比旧标题差（分母：两家都评了的题，每题 5 个候选）`, ``);
  if (qf) {
    const gens = new Map<string, number>();
    for (const q of qf.questions) gens.set(q.generator ?? "?", (gens.get(q.generator ?? "?") ?? 0) + 1);
    md.push(``, `出题模型：${[...gens].map(([g, n]) => `${g} ${n} 题`).join("，")}`);
  }
  md.push(``, `原句版全文组跨条目答全率（天花板核对）：全部关键点口径 ${names.map((n) => `${n} ${rows[n]!["G1 全文·跨条目 答全率（两家都判答全）"]}`).join("；")}；有效关键点口径 ${names.map((n) => `${n} ${rows[n]!["G1有效 全文·跨条目 答全率（两家都判答全）"] ?? "n/a"}`).join("；")}`);
  if (qf) md.push(``, `出题跳过的主题（超时/失败，未重试，已换主题）：${qf.failed.length ? qf.failed.map((x) => x.replace(/^(cross|single)\|th/, "$1 ")).join("，") : "无"}`);
  md.push(``, `## 调用成本`, ``, `| 步骤 | 评委/模型 | 调用次数（含重试） | token | 失败 | 本次运行耗时 |`, `|---|---|---|---|---|---|`, ...costRows);
  md.push(``, `## 两家评委不一致的条目（供主会话裁决）`, ``);
  if (!dis.length) md.push(`无。`);
  const byMetric = new Map<string, Disagree[]>();
  for (const d of dis) byMetric.set(d.metric, [...(byMetric.get(d.metric) ?? []), d]);
  for (const [m, list] of byMetric) {
    md.push(`### ${m}（${list.length} 条）`, ``);
    for (const d of list) md.push(`- ${d.item}`, ...d.detail.map((x) => `  - ${x}`));
    md.push(``);
  }
  // 评委 / 答题 / 出题失败明细
  const failLines: string[] = [];
  for (const f of ["questions", ...names.flatMap((n) => [`answer-${n}`, `judge-answers-${n}`, `judge-themes-${n}`, `judge-faithful-${n}`, `pick-title-${n}`])]) {
    const p = join(OUT, `cache-${f}.jsonl`);
    if (!existsSync(p)) continue;
    for (const c of new Cache(f).all()) if (!c.ok) failLines.push(`- ${f} ${c.key}：${c.error}`);
  }
  md.push(`## 失败的调用（重试 3 次后仍失败）`, ``, ...(failLines.length ? failLines : ["无。"]), ``);
  writeFileSync(join(OUT, "report.md"), md.join("\n"));
  writeJson(join(OUT, "report.json"), { variants: names, sample: { seed: sample.seed, themes: sample.themes.length, questions: qs.length }, rows, detail: json, disagreements: dis, failures: failLines, runs });
  console.log(`report.md / report.json 已写入 ${OUT}（不一致 ${dis.length} 条，失败调用 ${failLines.length} 条）`);
}

// ---------------------------------------------------------------- 入口

const T0 = Date.now();
switch (sub) {
  case "sample":
    cmdSample();
    break;
  case "export-baseline":
    cmdExportBaseline();
    break;
  case "questions":
    await cmdQuestions();
    break;
  case "answer":
    await cmdAnswer();
    break;
  case "judge-answers":
    await cmdJudgeAnswers();
    break;
  case "filter-keypoints":
    await cmdFilterKeypoints();
    break;
  case "pick-title":
    await cmdPickTitle();
    break;
  case "judge-themes":
    await cmdJudgeThemes();
    break;
  case "judge-faithful":
    await cmdJudgeFaithful();
    break;
  case "report":
    cmdReport();
    break;
  default:
    die(`未知子命令 ${sub}`);
}
void T0;
void basename;
