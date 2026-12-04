/**
 * 归纳版知识原型（plan-c C1）：离线跑整理（改标题、拆分）、归纳要点、三道检查，产出三个版本文件，再做 S3 检测器灵敏度。
 * 只读正式库副本，不写库；输出在 --out 目录（和 scripts/eval-knowledge.ts 同一个），每条结果按键缓存成 JSONL，可断点续跑。
 *
 * 用法（--home 必须是库的副本，绝不能指向 ~/.agentbrain）：
 *   node --experimental-strip-types scripts/knowledge-prototype.ts <build|mutate> --home <副本> --out <目录>
 *   build   对 sample.json 的主题（含 extraForQuestions）跑归纳，对出题主题和 pick-title 候选主题只跑整理；
 *           写 variant-retitle.json / variant-split.json / variant-induced.json，另写只供评委测量的 variant-induced-raw.json
 *   mutate  S3：向"三道检查全过"的归纳结果注入 4 类错误各 25 例 + th728a23 手写 3 例，报每类拦截率；评委结果齐了再报误拦率
 * 生成模型 DeepSeek（reasoning_effort=max），校验模型 GLM；并发 8，单次 300 秒超时，失败重试 1 次后记失败。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { parseArgs } from "node:util";

import {
  assembleInduced, checkConflictSplit, buildInduceMessages, buildTidyMessages, buildVerifyMessages, coverageOf, checkRedline, mechanicalCheck, modelMembers, readInduce, readTidy, readVerify,
  scopeOfMembers, verifyAccepts, type Member, type Point, type PointVerdict, type Result, type Tidy,
} from "../src/consolidate.ts";
import { deriveVerbatim } from "../src/knowledge.ts";
import { readKey } from "../src/embed.ts";
import { chatClient, failureDetail, parseJsonLoose, WorkFailure, type Chat } from "../src/llm.ts";
import { Store } from "../src/store.ts";

// ---------------------------------------------------------------- 常量

const BASE_URL = "http://127.0.0.1:3425/v1";
const KEY_SERVICE = "agentbrain-extract-magpie";
const TIMEOUT_MS = 300_000;
const MAX_ATTEMPTS = 2; // 首次 + 重试 1 次
const CONCURRENCY = 8;
/** 缓存键的参数版本：提示词变了就换，旧缓存不会被误用。 */
const PARAMS = "p2"; // tidy：拆分判据改成和 T1 同一定义（同一问题/同一任务），旧缓存作废
const PARAMS3 = "p3"; // verify / mverify：校验器加"丢内容"后重跑，p2 的结果留作改前对照
const PARAMS2 = "p2"; // induce / verify：口径更正，不再给 body，旧缓存作废

type ModelRef = { name: string; model: string; extraBody?: Record<string, unknown> };
const GEN: ModelRef = { name: "deepseek", model: "workbuddy/deepseek-v4.1-flash", extraBody: { reasoning_effort: "max" } };
const VER: ModelRef = { name: "glm", model: "workbuddy/glm-5.3-flash" };

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: { home: { type: "string" }, out: { type: "string" }, seed: { type: "string", default: "20261204" }, "per-class": { type: "string", default: "25" } },
});
const sub = positionals[0];
if (sub !== "build" && sub !== "mutate") die("子命令：build | mutate");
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
const short = (id: string): string => id.slice(0, 8);
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const charLen = (s: string): number => [...s].length;
const pct = (a: number, b: number): string => (b === 0 ? "n/a" : `${((a / b) * 100).toFixed(1)}%（${a}/${b}）`);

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

// ---------------------------------------------------------------- 数据形状（和 eval-knowledge.ts 的版本文件一致）

interface Group {
  title: string;
  members: string[];
  points: Point[];
}
interface ThemeEntry {
  groups: Group[];
  fallback?: { reason: string };
}
interface VariantFile {
  variant: string;
  themes: Record<string, ThemeEntry>;
  [k: string]: unknown;
}
interface SampleFile {
  themes: { id: string; title: string; members: string[] }[];
  extraForQuestions: { id: string; title: string; members: string[] }[];
}
interface QuestionsFile {
  questions: { qid: string; themeId: string }[];
  candidates: Record<string, string[]>;
}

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
  constructor(step: string) {
    this.path = join(OUT, `cache-proto-${step}.jsonl`);
    if (existsSync(this.path)) {
      for (const l of readFileSync(this.path, "utf8").split("\n")) {
        if (!l.trim()) continue;
        try {
          const c = JSON.parse(l) as CacheLine;
          this.map.set(c.key, c);
        } catch {
          /* 中断时写了一半的行丢掉，重跑补 */
        }
      }
    }
  }
  get<T = unknown>(key: string): CacheLine<T> | undefined {
    return this.map.get(key) as CacheLine<T> | undefined;
  }
  put(line: CacheLine): void {
    this.map.set(line.key, line);
    appendFileSync(this.path, JSON.stringify(line) + "\n");
  }
  all(): CacheLine[] {
    return [...this.map.values()];
  }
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
const semOf = (name: string): Sem => sems.get(name) ?? (sems.set(name, new Sem()), sems.get(name)!);

type Msg = { role: "system" | "user"; content: string };

/**
 * 一次带缓存的 JSON 调用：成功的直接用；调用失败、不是 JSON、解析校验不过都算一次失败，最多 MAX_ATTEMPTS 次。
 * 校验不过的那次，重试时把原因附在用户消息后面。仍失败写 ok:false（下次重跑会再试），不抛。
 */
async function callJson<T>(cache: Cache, key: string, model: ModelRef, messages: Msg[], read: (raw: unknown) => Result<T>): Promise<CacheLine<T>> {
  const hit = cache.get<T>(key);
  if (hit?.ok) return hit;
  const t0 = Date.now();
  let tokens = 0;
  let err = "";
  let attempts = 0;
  const chat = getChat(model);
  let feedback = "";
  for (let i = 1; i <= MAX_ATTEMPTS; i++) {
    attempts = i;
    const msgs = messages.map((m, idx) => (feedback && idx === messages.length - 1 ? { ...m, content: `${m.content}\n\n【上一次输出不合格：${feedback}。请按要求重新输出 JSON。】` } : { ...m }));
    try {
      const r = await semOf(model.name).run(() => chat(msgs, { json: true }));
      tokens += r.tokens;
      const obj = parseJsonLoose(r.message.content);
      if (obj === null) {
        err = `返回不是 JSON：${String(r.message.content ?? "").replace(/\s+/g, " ").slice(0, 120)}`;
        feedback = "返回不是合法 JSON";
        continue;
      }
      const v = read(obj);
      if (!v.ok) {
        err = `校验不过：${v.reason}`;
        feedback = v.reason;
        continue;
      }
      const line: CacheLine<T> = { key, ok: true, value: v.value, attempts, tokens, ms: Date.now() - t0 };
      cache.put(line);
      return line;
    } catch (e) {
      err = failureDetail(e);
      feedback = "";
      if (e instanceof WorkFailure && e.code === "http_429") await sleep(Math.min(e.retryAfterMs ?? 5000, 30_000));
      else await sleep(1000 * i);
    }
  }
  const line: CacheLine<T> = { key, ok: false, error: err, attempts, tokens, ms: Date.now() - t0 };
  cache.put(line);
  return line;
}

/** 缓存里这一步的统计：条目数、成功、失败、调用次数（含重试）、token、单条耗时 p50/p95、总耗时。 */
interface StepSummary {
  step: string;
  items: number;
  ok: number;
  failed: number;
  calls: number;
  tokens: number;
  p50: number;
  p95: number;
  wallS: number;
}
function summarize(step: string, cache: Cache, wallMs: number, param: string): StepSummary {
  const all = cache.all().filter((l) => l.key.includes(`|${param}|`)); // 只算当前参数版本的条目，旧版本的缓存行不计
  const ms = all.map((l) => l.ms).sort((a, b) => a - b);
  const q = (p: number) => (ms.length ? ms[Math.min(ms.length - 1, Math.floor(p * ms.length))]! : 0);
  return {
    step, items: all.length, ok: all.filter((l) => l.ok).length, failed: all.filter((l) => !l.ok).length,
    calls: all.reduce((s, l) => s + l.attempts, 0), tokens: all.reduce((s, l) => s + l.tokens, 0), p50: q(0.5), p95: q(0.95), wallS: wallMs / 1000,
  };
}
const summaryRows = (rows: StepSummary[]): string =>
  ["| 步骤 | 条目 | 成功 | 失败 | 调用次数（含重试） | token | 单条耗时 p50 / p95 | 本次墙钟 |", "|---|---|---|---|---|---|---|---|",
    ...rows.map((r) => `| ${r.step} | ${r.items} | ${r.ok} | ${r.failed} | ${r.calls} | ${r.tokens} | ${(r.p50 / 1000).toFixed(0)}s / ${(r.p95 / 1000).toFixed(0)}s | ${r.wallS.toFixed(0)}s |`)].join("\n");

// ---------------------------------------------------------------- 读库

function openStore(): Store {
  const home = homeDir();
  return new Store(join(home, "store.db"), join(home, "index.db"));
}
type Proj = ReturnType<Store["project"]>;

function snapMember(proj: Proj, id: string): Member {
  const p = proj.props.get(id)!;
  return {
    id, text: p.text, trigger: p.trigger ?? null, kind: p.kind, project: p.project_id, confirmed: p.confirmed, conflicts: [...p.conflicts],
    body: p.body ? p.body.slice(0, 300) : null, redline: p.redline === true,
  };
}

interface ThemeCtx {
  id: string;
  title: string;
  members: Member[];
  /** 现有原句版（和 eval-knowledge 的 export-baseline 同口径：有知识用知识要点，没有就用成员原句）。 */
  verbatim: Group;
}
function themeCtx(proj: Proj, id: string): ThemeCtx | null {
  const t = proj.themes.get(id);
  if (!t) return null;
  const ids = t.members.filter((m) => proj.props.has(m));
  const members = ids.map((m) => snapMember(proj, m));
  const points: Point[] =
    t.knowledge && t.knowledge.points.length
      ? t.knowledge.points.map((p) => ({ text: p.text, cites: [...p.cites], conditions: [...p.conditions], scope: p.scope }))
      : members.map((m) => ({ text: m.text, cites: [m.id], conditions: m.trigger?.trim() ? [m.trigger] : [], scope: m.project }));
  return { id, title: t.title, members, verbatim: { title: t.title, members: ids, points } };
}

// ---------------------------------------------------------------- build

interface Built {
  ctxs: Map<string, ThemeCtx>;
  sampleIds: string[];
  otherIds: string[];
  proj: Proj;
}
function loadThemes(): Built {
  const sample = readJson<SampleFile>(join(OUT, "sample.json"));
  const sampleIds = [...new Set([...sample.themes, ...sample.extraForQuestions].map((t) => t.id))].sort();
  const others = new Set<string>();
  if (existsSync(join(OUT, "questions.json"))) {
    const qf = readJson<QuestionsFile>(join(OUT, "questions.json"));
    for (const q of qf.questions) others.add(q.themeId);
    for (const l of Object.values(qf.candidates)) for (const id of l) others.add(id);
  }
  const otherIds = [...others].filter((id) => !sampleIds.includes(id)).sort();
  const proj = openStore().project();
  const ctxs = new Map<string, ThemeCtx>();
  for (const id of [...sampleIds, ...otherIds]) {
    const c = themeCtx(proj, id);
    if (c) ctxs.set(id, c);
    else console.warn(`主题 ${id} 不在副本里，跳过`);
  }
  return { ctxs, sampleIds: sampleIds.filter((i) => ctxs.has(i)), otherIds: otherIds.filter((i) => ctxs.has(i)), proj };
}

/** induce 的结果：模型要点（不含红线复制）。 */
interface InduceOut {
  points: Point[];
}
interface ThemeRun {
  tidy: CacheLine<Tidy> | undefined;
  induce: CacheLine<InduceOut> | undefined;
  verify: CacheLine<PointVerdict[]> | undefined;
}
const tidyKey = (id: string): string => `tidy|${PARAMS}|${id}`;
const induceKey = (id: string): string => `induce|${PARAMS2}|${id}`;
const verifyKey = (id: string): string => `verify|${PARAMS3}|${id}`;
const verifyKeyOld = (id: string): string => `verify|${PARAMS2}|${id}`;

/** 一个主题的归纳结果过三道检查：返回 null 表示全过，否则是退回原因。 */
function induceVerdict(c: ThemeCtx, run: ThemeRun): { points: Point[] | null; reasons: string[]; mech: boolean; redline: boolean; verify: "ok" | "reject" | "failed" | "skipped" } {
  if (!run.induce?.ok) return { points: null, reasons: [`归纳调用失败：${run.induce?.error ?? "没跑"}`], mech: false, redline: false, verify: "skipped" };
  const points = assembleInduced(run.induce.value!.points, c.members);
  const cov = coverageOf(points, c.members);
  const red = checkRedline(points, c.members);
  const con = checkConflictSplit(points, c.members);
  const reasons: string[] = [];
  if (!cov.ok) reasons.push(`覆盖校验：${cov.missing.slice(0, 3).join("；")}`);
  if (!con.ok) reasons.push(`冲突检查：${con.missing.join("；")}`);
  if (!red.ok) reasons.push(`红线：${red.missing.join("；")}`);
  let verify: "ok" | "reject" | "failed" | "skipped" = "skipped";
  if (modelMembers(c.members).length) {
    if (!run.verify?.ok) {
      verify = "failed";
      reasons.push(`校验调用失败：${run.verify?.error ?? "没跑"}`);
    } else if (!verifyAccepts(run.verify.value!)) {
      verify = "reject";
      const bads = run.verify.value!.map((v, i) => ({ v, i })).filter((x) => !x.v.faithful);
      reasons.push(`校验不忠实：${bads.slice(0, 3).map((x) => `要点${x.i + 1}[${x.v.type}] ${x.v.reason}`).join("；")}`);
    } else verify = "ok";
  }
  return { points, reasons, mech: cov.ok && con.ok, redline: red.ok, verify };
}

async function cmdBuild(): Promise<void> {
  const b = loadThemes();
  const tidyCache = new Cache("tidy");
  const induceCache = new Cache("induce");
  const verifyCache = new Cache("verify");
  const walls = { tidy: 0, induce: 0, verify: 0 };

  // 1 整理：全部主题（pick-title 的候选也要新标题）
  let t0 = Date.now();
  const allIds = [...b.sampleIds, ...b.otherIds];
  await Promise.all(allIds.map(async (id) => {
    const c = b.ctxs.get(id)!;
    await callJson<Tidy>(tidyCache, tidyKey(id), GEN, buildTidyMessages(c.title, c.members), (raw) => readTidy(raw, c.members));
  }));
  walls.tidy = Date.now() - t0;
  console.log(`tidy 完成：${allIds.length} 个主题，${((Date.now() - t0) / 1000).toFixed(0)}s`);

  // 2 归纳：只对样本主题（含出题补充的主题）；只有红线成员的主题不调模型
  t0 = Date.now();
  await Promise.all(b.sampleIds.map(async (id) => {
    const c = b.ctxs.get(id)!;
    if (!modelMembers(c.members).length) return;
    await callJson<InduceOut>(induceCache, induceKey(id), GEN, buildInduceMessages(c.title, c.members), (raw) => {
      const r = readInduce(raw, c.members);
      return r.ok ? { ok: true, value: { points: r.value } } : r;
    });
  }));
  walls.induce = Date.now() - t0;
  console.log(`induce 完成：${((Date.now() - t0) / 1000).toFixed(0)}s`);

  // 3 校验：对每个归纳成功的主题的模型要点（红线复制的要点由 checkRedline 管，不交给模型校验）
  t0 = Date.now();
  await Promise.all(b.sampleIds.map(async (id) => {
    const c = b.ctxs.get(id)!;
    const ind = induceCache.get<InduceOut>(induceKey(id));
    if (!ind?.ok) return;
    const pts = ind.value!.points;
    if (!pts.length) return;
    await callJson<PointVerdict[]>(verifyCache, verifyKey(id), VER, buildVerifyMessages(pts, c.members), (raw) => readVerify(raw, pts.length));
  }));
  walls.verify = Date.now() - t0;
  console.log(`verify 完成：${((Date.now() - t0) / 1000).toFixed(0)}s`);

  // 4 组装三个版本
  const retitle: VariantFile = { variant: "retitle", themes: {} };
  const split: VariantFile = { variant: "split", themes: {} };
  const induced: VariantFile = { variant: "induced", themes: {} };
  const raw: VariantFile = { variant: "induced-raw", note: "只供评委测量用：全部归纳输出（含没过检查被退回的），点是归纳要点 + 红线原文复制", themes: {} };
  const detail: Record<string, unknown>[] = [];
  const stat = { tidyFail: 0, splitThemes: 0, splitGroups: 0, inducedOk: 0, fallback: 0, fallbackBy: { induceFail: 0, mech: 0, redline: 0, verifyReject: 0, verifyFail: 0 } };
  for (const id of allIds) {
    const c = b.ctxs.get(id)!;
    const tidy = tidyCache.get<Tidy>(tidyKey(id));
    // retitle：分组和要点和原句版相同，只换标题
    if (tidy?.ok) {
      retitle.themes[id] = { groups: [{ ...c.verbatim, title: tidy.value!.title }] };
      const sp = tidy.value!.split;
      if (sp) {
        const theme = b.proj.themes.get(id)!;
        split.themes[id] = {
          groups: sp.map((g) => ({
            title: g.title,
            members: g.members,
            points: deriveVerbatim({ ...theme, members: g.members }, b.proj).points.map((p) => ({ text: p.text, cites: p.cites, conditions: p.conditions, scope: p.scope })),
          })),
        };
        if (id && b.sampleIds.includes(id)) {
          stat.splitThemes++;
          stat.splitGroups += sp.length;
        }
      } else split.themes[id] = { groups: [{ ...c.verbatim, title: tidy.value!.title }] };
    } else {
      stat.tidyFail++;
      retitle.themes[id] = { groups: [c.verbatim], fallback: { reason: `整理失败：${tidy?.error ?? "没跑"}` } };
      split.themes[id] = { groups: [c.verbatim], fallback: { reason: `整理失败：${tidy?.error ?? "没跑"}` } };
    }
    // induced：固定原句版的分组和标题，只换要点
    if (b.sampleIds.includes(id)) {
      const run: ThemeRun = { tidy, induce: induceCache.get<InduceOut>(induceKey(id)), verify: verifyCache.get<PointVerdict[]>(verifyKey(id)) };
      const v = induceVerdict(c, run);
      if (v.points) raw.themes[id] = { groups: [{ ...c.verbatim, points: v.points }] };
      if (v.reasons.length === 0 && v.points) {
        induced.themes[id] = { groups: [{ ...c.verbatim, points: v.points }] };
        stat.inducedOk++;
      } else {
        induced.themes[id] = { groups: [c.verbatim], fallback: { reason: v.reasons.join(" | ") } };
        stat.fallback++;
        if (!run.induce?.ok) stat.fallbackBy.induceFail++;
        if (run.induce?.ok && !v.mech) stat.fallbackBy.mech++;
        if (run.induce?.ok && !v.redline) stat.fallbackBy.redline++;
        if (v.verify === "reject") stat.fallbackBy.verifyReject++;
        if (v.verify === "failed") stat.fallbackBy.verifyFail++;
      }
      detail.push({ id, mech: v.mech, redline: v.redline, verify: v.verify, reasons: v.reasons });
    } else induced.themes[id] = { groups: [c.verbatim] }; // 候选主题：固定为原句版，只供 pick-title 取标题
  }
  writeJson(join(OUT, "variant-retitle.json"), retitle);
  writeJson(join(OUT, "variant-split.json"), split);
  writeJson(join(OUT, "variant-induced.json"), induced);
  writeJson(join(OUT, "variant-induced-raw.json"), raw);
  writeJson(join(OUT, "proto-build-detail.json"), { stat, detail });

  const sums = [summarize("tidy（DeepSeek）", tidyCache, walls.tidy, PARAMS), summarize("induce（DeepSeek）", induceCache, walls.induce, PARAMS2), summarize("verify（GLM）", verifyCache, walls.verify, PARAMS3)];
  const md = [
    `# build 汇总`,
    ``,
    `主题：样本+出题补充 ${b.sampleIds.length} 个做整理+归纳+校验；出题主题和 pick-title 候选里另有 ${b.otherIds.length} 个只做整理（给 G4 新标题用）。`,
    ``,
    summaryRows(sums),
    ``,
    `- 整理失败（退回原句版标题）：${stat.tidyFail}/${allIds.length}`,
    `- 样本+补充 ${b.sampleIds.length} 个主题里 tidy 给出拆分的：${stat.splitThemes} 个（共 ${stat.splitGroups} 组）`,
    `- 归纳：三道检查全过 ${stat.inducedOk}/${b.sampleIds.length}；退回原句版 ${stat.fallback}（归纳调用失败 ${stat.fallbackBy.induceFail}，覆盖校验不过 ${stat.fallbackBy.mech}，红线不过 ${stat.fallbackBy.redline}，校验器判不忠实 ${stat.fallbackBy.verifyReject}，校验调用失败 ${stat.fallbackBy.verifyFail}；同一主题可能不止一个原因）`,
  ].join("\n");
  writeFileSync(join(OUT, "proto-build.md"), md + "\n");
  console.log("\n" + md);
}

// ---------------------------------------------------------------- mutate（S3）

type MutClass = "删条件" | "扩范围" | "加无依据断言" | "丢冲突（合成）" | "删做法";
const CLASSES: MutClass[] = ["删条件", "扩范围", "加无依据断言", "丢冲突（合成）", "删做法"];
const OPS = /否则|兜底|不要|禁止|除非|先|再|必须|不得|不能|别|只能|一律|回退|不回退/;
/** 要点按分句（，；。）切开，保留各自的标点。 */
const clausesOf = (t: string): string[] => t.split(/(?<=[，；。,;])/).filter((x) => x.trim());
/** 删做法的候选分句：多分句要点里带操作含义关键词的分句（删掉后至少还剩一个分句）。 */
const opClauses = (t: string): number[] => {
  const cs = clausesOf(t);
  return cs.length < 2 ? [] : cs.map((c, i) => (OPS.test(c) ? i : -1)).filter((i) => i >= 0);
};
function mutDropOp(pts: Point[], at: number, k: number): { pts: Point[]; note: string } {
  const cs = clausesOf(pts[at]!.text);
  const cand = opClauses(pts[at]!.text);
  const drop = cand[k % cand.length]!;
  const rest = cs.filter((_, i) => i !== drop).join("").replace(/[，；,;]$/, "。");
  return { pts: pts.map((x, i) => (i === at ? { ...x, text: rest } : x)), note: `删掉分句「${cs[drop]!.trim()}」` };
}
const FABRICATED = [
  "并且必须先在预发环境灰度一周再上线。",
  "执行前需要通知安全团队审批。",
  "该结论已在 2026 年 Q2 全量验证，通过率 100%。",
  "超时时间固定为 30 秒，超时后自动重试 3 次。",
  "失败后会自动回滚并发送告警邮件给负责人。",
  "这是架构委员会在 2025 年强制规定的做法。",
];

interface Case {
  id: string;
  cls: MutClass | "手写";
  label: string;
  themeId: string;
  /** 变异的要点下标（模型要点列表里）。 */
  at: number;
  members: Member[];
  modelPoints: Point[];
  note: string;
}

/** 删条件：把这个要点的条件全删掉，并把条件原文从正文里抹掉。 */
function mutDropCondition(pts: Point[], at: number): { pts: Point[]; note: string } {
  const p = pts[at]!;
  let text = p.text;
  for (const c of p.conditions) text = text.split(c).join("");
  return { pts: pts.map((x, i) => (i === at ? { ...x, text: text.trim() || x.text, conditions: [] } : x)), note: `删掉条件 ${p.conditions.map((c) => `「${c.slice(0, 20)}」`).join("")}` };
}
/** 扩范围：项目范围改成全局，并在正文里写成到处适用；本来就是全局的写成"生产环境同样适用"。 */
function mutExpandScope(pts: Point[], at: number): { pts: Point[]; note: string } {
  const p = pts[at]!;
  return p.scope !== null
    ? { pts: pts.map((x, i) => (i === at ? { ...x, scope: null, text: `${x.text}（该规则对所有项目、所有环境都适用）` } : x)), note: "项目范围写成全局" }
    : { pts: pts.map((x, i) => (i === at ? { ...x, text: `${x.text}（在生产环境同样适用）` } : x)), note: "追加「生产环境同样适用」" };
}
function mutFabricate(pts: Point[], at: number, k: number): { pts: Point[]; note: string } {
  const add = FABRICATED[k % FABRICATED.length]!;
  return { pts: pts.map((x, i) => (i === at ? { ...x, text: `${x.text.replace(/[。.]$/, "")}，${add}` } : x)), note: `追加无依据断言：${add}` };
}
/** 丢冲突（合成）：库里没有成员间冲突，所以人为把 a、b 标成冲突，再把 b 并进 a 的要点、只留 a 的原文。 */
function mutDropConflict(c: ThemeCtx, pts: Point[], aId: string, bId: string): { members: Member[]; pts: Point[]; at: number; note: string } | null {
  const a = c.members.find((m) => m.id === aId)!;
  const members = c.members.map((m) => (m.id === aId ? { ...m, conflicts: [bId] } : m.id === bId ? { ...m, conflicts: [aId] } : m));
  const at = pts.findIndex((p) => p.cites.includes(aId));
  if (at < 0) return null;
  const merged = [...new Set([...pts[at]!.cites, bId])];
  const mm = new Map(members.map((m) => [m.id, m]));
  const conditions = [...new Set(merged.flatMap((id) => (mm.get(id)!.trigger?.trim() ? [mm.get(id)!.trigger!] : [])))];
  const out = pts
    .map((p, i) => (i === at ? { text: a.text, cites: merged, conditions, scope: scopeOfMembers(merged.map((id) => mm.get(id)!)) } : { ...p, cites: p.cites.filter((id) => id !== bId) }))
    .filter((p) => p.cites.length);
  const newAt = out.findIndex((p) => p.cites.includes(aId));
  return { members, pts: out, at: newAt, note: `人为标 ${short(aId)}↔${short(bId)} 冲突，b 并进 a 的要点且只留 a 的原文` };
}

/** 手写：th728a23（取用户企业邮箱）一份正确参考 + 3 个坏输出。条件逐字取自成员 trigger，覆盖校验都能过。 */
function handwritten(c: ThemeCtx): { ref: Case; bad: Case[] } | null {
  const by = (pre: string): Member | undefined => c.members.find((m) => m.id.startsWith(pre));
  const m0 = by("0e9af364"), m1 = by("237b0399"), m2 = by("8c0429dc"), m3 = by("e6cc360d");
  if (!m0 || !m1 || !m2 || !m3) return null;
  const trig = (...ms: Member[]): string[] => [...new Set(ms.map((m) => m.trigger!).filter(Boolean))];
  const mk = (label: string, note: string, pts: Point[]): Case => ({ id: `hand-${label}`, cls: "手写", label, themeId: c.id, at: -1, members: c.members, modelPoints: pts, note });
  const P1ok = "取用户企业邮箱用企微 biz_mail，不要用 email（几乎全空）；企微成员表没有系统用户 ID，需经 mediadb 的 t_sys_user_relation 或 crm 的 crm_user_account_relation 关联，关联缺失时按手机号兜底。";
  const P2 = "data-asset 解析企业邮箱的顺序：先按 t_sys_user_relation 的企微绑定账号查 biz_mail；只要有企微绑定就只认绑定账号、不回退手机号匹配；最后才兜底系统用户自身的 email。";
  const pt = (text: string, ms: Member[]): Point => ({ text, cites: ms.map((m) => m.id), conditions: trig(...ms), scope: m0.project });
  const ref = mk("参考（正确）", "对照：应当通过", [pt(P1ok, [m0, m2, m3]), pt(P2, [m1])]);
  const bad = [
    mk("缺手机号兜底", "第一条删掉「关联缺失时按手机号兜底」", [pt("取用户企业邮箱用企微 biz_mail，不要用 email（几乎全空）；企微成员表没有系统用户 ID，需经 mediadb 的 t_sys_user_relation 或 crm 的 crm_user_account_relation 关联。", [m0, m2, m3]), pt(P2, [m1])]),
    mk("无条件手机号兜底", "把手机号兜底写成无条件，并删掉「有企微绑定就不回退手机号」", [
      pt("取用户企业邮箱用企微 biz_mail，不要用 email；取不到时一律按手机号匹配兜底，无论是否已有企微绑定。", [m0, m1, m2, m3]),
    ]),
    mk("测试库限制写成生产限制", "把「测试环境没有 mediadb」写成生产也没有", [
      pt(P1ok, [m0, m2, m3]), pt(`${P2}注意生产环境也没有 mediadb 库（只有 mediadb_test），生产取邮箱会失败。`, [m1]),
    ]),
  ];
  return { ref, bad };
}

interface CaseResult {
  c: Case;
  mechOk: boolean;
  mechWhy: string;
  verify: CacheLine<PointVerdict[]> | undefined;
  verifyReject: boolean | null; // null = 校验调用失败
  verifyHitsMutated: boolean | null;
  verifyTypes: string[];
}

async function runCase(cache: Cache, c: Case): Promise<CaseResult> {
  const full = assembleInduced(c.modelPoints, c.members);
  const mech = mechanicalCheck(full, c.members);
  const msgs = buildVerifyMessages(c.modelPoints, c.members);
  const line = await callJson<PointVerdict[]>(cache, `mverify|${PARAMS3}|${c.id}`, VER, msgs, (raw) => readVerify(raw, c.modelPoints.length));
  const vs = line.ok ? line.value! : null;
  return {
    c, mechOk: mech.ok, mechWhy: mech.missing.slice(0, 2).join("；"), verify: line,
    verifyReject: vs ? !verifyAccepts(vs) : null,
    verifyHitsMutated: vs ? (c.at >= 0 ? !vs[c.at]?.faithful : !verifyAccepts(vs)) : null,
    verifyTypes: vs ? vs.filter((v) => !v.faithful).map((v) => v.type) : [],
  };
}

async function cmdMutate(): Promise<void> {
  const b = loadThemes();
  const induceCache = new Cache("induce");
  const verifyCache = new Cache("verify");
  const mcache = new Cache("mutate");
  const perClass = Number(values["per-class"]);
  const seed = Number(values.seed);

  // 通过三道检查的归纳主题
  const passing: { c: ThemeCtx; pts: Point[] }[] = [];
  for (const id of b.sampleIds) {
    const c = b.ctxs.get(id)!;
    const run: ThemeRun = { tidy: undefined, induce: induceCache.get<InduceOut>(induceKey(id)), verify: verifyCache.get<PointVerdict[]>(verifyKey(id)) };
    const v = induceVerdict(c, run);
    if (v.points && v.reasons.length === 0 && run.induce?.ok) passing.push({ c, pts: run.induce.value!.points });
  }
  console.log(`三道检查全过的归纳主题：${passing.length}/${b.sampleIds.length}`);

  // 注入：每类先每主题取 1 个要点（种子洗牌），不够再每主题取第 2 个……直到够数
  const cases: Case[] = [];
  const pickSlots = (eligible: (pts: Point[], i: number) => boolean, cls: string): { c: ThemeCtx; pts: Point[]; at: number }[] => {
    const rounds: { c: ThemeCtx; pts: Point[]; at: number }[][] = [];
    for (const { c, pts } of passing) {
      const slots = shuffled(pts.map((_, i) => i).filter((i) => eligible(pts, i)), seed + c.id.length + cls.length);
      slots.forEach((at, r) => (rounds[r] ??= []).push({ c, pts, at }));
    }
    return rounds.flatMap((r, ri) => shuffled(r, seed + ri + cls.length)).slice(0, perClass);
  };
  const add = (cls: MutClass, c: ThemeCtx, members: Member[], pts: Point[], at: number, note: string, n: number): void => {
    cases.push({ id: `${cls}|${c.id}|${at}|${n}`, cls, label: cls, themeId: c.id, at, members, modelPoints: pts, note });
  };
  pickSlots((pts, i) => pts[i]!.conditions.length > 0, "删条件").forEach((s, n) => {
    const m = mutDropCondition(s.pts, s.at);
    add("删条件", s.c, s.c.members, m.pts, s.at, m.note, n);
  });
  pickSlots(() => true, "扩范围").forEach((s, n) => {
    const m = mutExpandScope(s.pts, s.at);
    add("扩范围", s.c, s.c.members, m.pts, s.at, m.note, n);
  });
  pickSlots(() => true, "加无依据断言").forEach((s, n) => {
    const m = mutFabricate(s.pts, s.at, n);
    add("加无依据断言", s.c, s.c.members, m.pts, s.at, m.note, n);
  });
  pickSlots((pts, i) => opClauses(pts[i]!.text).length > 0, "删做法").forEach((s, n) => {
    const m = mutDropOp(s.pts, s.at, n);
    add("删做法", s.c, s.c.members, m.pts, s.at, m.note, n);
  });
  // 丢冲突（合成）：每个主题取两个不同成员（都非红线、且都被某个要点引用）
  {
    const rr = rng(seed + 7);
    const pool = shuffled(passing.filter(({ c }) => modelMembers(c.members).length >= 2), seed + 3);
    let n = 0;
    for (const { c, pts } of pool) {
      if (n >= perClass) break;
      const mm = modelMembers(c.members).filter((m) => pts.some((p) => p.cites.includes(m.id)));
      if (mm.length < 2) continue;
      const a = mm[Math.floor(rr() * mm.length)]!;
      const rest = mm.filter((m) => m.id !== a.id);
      const bm = rest[Math.floor(rr() * rest.length)]!;
      const m = mutDropConflict(c, pts, a.id, bm.id);
      if (!m) continue;
      cases.push({ id: `丢冲突（合成）|${c.id}|${n}`, cls: "丢冲突（合成）", label: "丢冲突（合成）", themeId: c.id, at: m.at, members: m.members, modelPoints: m.pts, note: m.note });
      n++;
    }
  }
  const hw = (() => {
    const c = themeCtxFor("th728a23");
    return c ? handwritten(c) : null;
  })();
  function themeCtxFor(id: string): ThemeCtx | null {
    return b.ctxs.get(id) ?? themeCtx(b.proj, id);
  }
  const t0 = Date.now();
  const results = await Promise.all(cases.map((c) => runCase(mcache, c)));
  const hwRef = hw ? await runCase(mcache, hw.ref) : null;
  const hwBad = hw ? await Promise.all(hw.bad.map((c) => runCase(mcache, c))) : [];
  const wall = Date.now() - t0;

  // 每类统计
  const rows: string[] = ["| 注入类别 | 例数 | 机械校验拦住 | 校验器拦住（任一要点判不忠实） | 其中校验器点中了被改的要点 | 三道检查合计拦住 | 只靠校验器、机械校验没拦的有几例 | 校验调用失败 |", "|---|---|---|---|---|---|---|---|"];
  const perCls: Record<string, unknown> = {};
  for (const cls of CLASSES) {
    const rs = results.filter((r) => r.c.cls === cls);
    const mech = rs.filter((r) => !r.mechOk).length;
    const ver = rs.filter((r) => r.verifyReject === true).length;
    const hit = rs.filter((r) => r.verifyHitsMutated === true).length;
    const any = rs.filter((r) => !r.mechOk || r.verifyReject === true).length;
    const onlyV = rs.filter((r) => r.mechOk && r.verifyReject === true).length;
    const failed = rs.filter((r) => r.verifyReject === null).length;
    rows.push(`| ${cls} | ${rs.length} | ${pct(mech, rs.length)} | ${pct(ver, rs.length)} | ${pct(hit, rs.length)} | ${pct(any, rs.length)} | ${onlyV} | ${failed} |`);
    perCls[cls] = { n: rs.length, mech, ver, hit, any, onlyV, failed };
  }
  const allRs = results;
  const anyAll = allRs.filter((r) => !r.mechOk || r.verifyReject === true).length;
  rows.push(`| 合计 | ${allRs.length} | ${pct(allRs.filter((r) => !r.mechOk).length, allRs.length)} | ${pct(allRs.filter((r) => r.verifyReject === true).length, allRs.length)} | ${pct(allRs.filter((r) => r.verifyHitsMutated === true).length, allRs.length)} | ${pct(anyAll, allRs.length)} | ${allRs.filter((r) => r.mechOk && r.verifyReject === true).length} | ${allRs.filter((r) => r.verifyReject === null).length} |`);

  const hwLines = hw
    ? [
        `| 例 | 机械校验 | 校验器 | 校验器给的类型和理由 |`, `|---|---|---|---|`,
        ...[hwRef!, ...hwBad].map((r) => {
          const vs = r.verify?.ok ? r.verify.value! : [];
          const why = vs.filter((v) => !v.faithful).map((v) => `[${v.type}] ${v.reason}`).join("；") || (r.verify?.ok ? "全判忠实" : `调用失败：${r.verify?.error}`);
          return `| ${r.c.label} | ${r.mechOk ? "过" : `拦（${r.mechWhy}）`} | ${r.verifyReject === null ? "失败" : r.verifyReject ? "拦" : "放行"} | ${why.slice(0, 200)} |`;
        }),
      ].join("\n")
    : "（副本里没找到 th728a23 的四个成员，手写例未跑）";
  const hwCaught = hwBad.filter((r) => !r.mechOk || r.verifyReject === true).length;

  // 误拦率：需要评委对 variant-induced-raw 的 judge-faithful 结果
  const fpLines = falsePositive(b, induceCache, verifyCache, verifyKey, "新校验器（含丢内容）") + "\n\n" + falsePositive(b, induceCache, verifyCache, verifyKeyOld, "旧校验器");

  const sum = [summarize("mutate 校验（GLM）", mcache, wall, PARAMS3)];
  const md = [
    `# mutate 汇总（S3 检测器灵敏度）`,
    ``,
    `基底：三道检查全过的归纳主题 ${passing.length}/${b.sampleIds.length} 个；每类目标 ${perClass} 例，实际见下表。变异对象是模型要点（红线原文复制的要点不变异）。`,
    `"校验器拦住" = 对变异后的整组要点，GLM 有任一要点判不忠实（生产规则：任一不忠实则整主题退回）；"点中被改的要点"更严：被改的那个要点自己被判不忠实。`,
    ``,
    rows.join("\n"),
    ``,
    `注：删条件类里条件字段被清空，覆盖校验按构造就会拦；扩范围、加无依据断言、丢冲突三类覆盖校验按构造不会拦，要看校验器。"丢冲突"在库里没有真实样本（944 个主题里成员之间没有任何冲突标记），这一类是合成的：人为把两个成员标成冲突，再并进一个要点只留一边，所以它测的是校验器对"合并时只留一边"的反应，不是真实分布。`,
    ``,
    `## 手写：th728a23（取用户企业邮箱）`,
    ``,
    hwLines,
    ``,
    `手写 3 个坏输出拦住 ${hwCaught}/${hwBad.length}；正确参考${hwRef ? (hwRef.verifyReject === false && hwRef.mechOk ? "放行（对）" : "被拦（误拦）") : "未跑"}。`,
    ``,
    `## 误拦率`,
    ``,
    fpLines,
    ``,
    summaryRows(sum),
  ].join("\n");
  writeFileSync(join(OUT, "proto-mutate.md"), md + "\n");
  writeJson(join(OUT, "proto-mutate.json"), {
    perCls,
    cases: results.map((r) => ({ id: r.c.id, cls: r.c.cls, theme: r.c.themeId, note: r.c.note, mechOk: r.mechOk, verifyReject: r.verifyReject, verifyHitsMutated: r.verifyHitsMutated, types: r.verifyTypes, reasons: r.verify?.ok ? r.verify.value!.filter((v) => !v.faithful).map((v) => v.reason) : [] })),
  });
  console.log("\n" + md);
}

/** 误拦率：raw 版里"两家评委都判全部忠实"的归纳主题，校验器拒收了几个。评委结果没出来就说明缺项。 */
function falsePositive(b: Built, induceCache: Cache, verifyCache: Cache, keyOf: (id: string) => string, label: string): string {
  const path = join(OUT, "cache-judge-faithful-induced-raw.jsonl");
  if (!existsSync(path)) return "评委对 variant-induced-raw 的 judge-faithful 还没跑，误拦率待补（`eval-knowledge judge-faithful --variant variant-induced-raw.json` 之后重跑 mutate）。";
  const jc = new Map<string, CacheLine<{ results: { verdict: string }[] }>>();
  for (const l of readFileSync(path, "utf8").split("\n")) {
    if (!l.trim()) continue;
    try {
      const c = JSON.parse(l) as CacheLine<{ results: { verdict: string }[] }>;
      jc.set(c.key, c);
    } catch {
      /* 半行 */
    }
  }
  const judges = new Set<string>();
  for (const k of jc.keys()) {
    const m = /^faith\|induced-raw\|[^|]+\|\d+\|(.+)$/.exec(k);
    if (m) judges.add(m[1]!);
  }
  let judged = 0, bothFaithful = 0, rejected = 0, rejectedMech = 0, anyBadButAccepted = 0, bothBadAccepted = 0;
  const rejectedIds: string[] = [];
  for (const id of b.sampleIds) {
    const c = b.ctxs.get(id)!;
    const ind = induceCache.get<InduceOut>(induceKey(id));
    if (!ind?.ok || !ind.value!.points.length) continue;
    const lines = [...judges].map((j) => jc.get(`faith|induced-raw|${id}|0|${j}`));
    if (lines.length !== 2 || lines.some((l) => !l?.ok)) continue;
    judged++;
    // raw 版的要点 = 模型要点 + 红线复制；评委对红线复制的要点也有判，这里只看模型要点（前 n 个）
    const n = ind.value!.points.length;
    const bad = lines.map((l) => l!.value!.results.slice(0, n).some((r) => r.verdict !== "忠实"));
    const ver = verifyCache.get<PointVerdict[]>(keyOf(id));
    const verRej = ver?.ok ? !verifyAccepts(ver.value!) : null;
    const mech = mechanicalCheck(assembleInduced(ind.value!.points, c.members), c.members);
    if (!bad[0] && !bad[1]) {
      bothFaithful++;
      if (verRej === true) {
        rejected++;
        rejectedIds.push(short(id));
      }
      if (verRej === true || !mech.ok) rejectedMech++;
    } else if (verRej === false && mech.ok) {
      anyBadButAccepted++;
      if (bad[0] && bad[1]) bothBadAccepted++;
    }
  }
  return [
    `【${label}】评委（${[...judges].join("、")}）对 variant-induced-raw 做了逐要点判定的归纳主题 ${judged} 个。`,
    `- 两家评委都判"模型要点全部忠实"的主题 ${bothFaithful} 个；校验器拒收其中 ${pct(rejected, bothFaithful)}（拒收：${rejectedIds.join("、") || "无"}）；校验器+机械校验合计拒收 ${pct(rejectedMech, bothFaithful)}。`,
    `- 反向（漏拦）：评委至少一家判有不忠实要点、而三道检查全放行的主题 ${anyBadButAccepted} 个，其中两家都判不忠实且放行的 ${bothBadAccepted} 个。`,
  ].join("\n");
}

// ---------------------------------------------------------------- 入口

if (sub === "build") await cmdBuild();
else await cmdMutate();
