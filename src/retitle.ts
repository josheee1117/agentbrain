/**
 * 主题标题模型（单 63）：配置 `<home>/knowledge.json`、一次标题调用（带重试、解析）。文件不存在 = 不改标题，行为和没有这个功能时一样。
 * 提示词和解析在 consolidate.ts（C1 评测过的那一份）；这里不写死模型、地址或钥匙串名。
 * 调用本身不碰库、不碰租约：谁调用谁负责在调用前后续租、写前复核（work.ts knowledgePass、knowledge-build.ts retitle）。
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { buildTidyMessages, readTitle, type Member, type Result } from "./consolidate.ts";
import { readKey } from "./embed.ts";
import { chatClient, failureDetail, parseJsonLoose, promptVersion, type Chat, type ChatConfig } from "./llm.ts";
import { TIDY_SYSTEM } from "./consolidate.ts";
import { buildSummaryMessages, readSummary, SUMMARY_SYSTEM } from "./summary.ts";
import type { SummaryLine } from "./l2.ts";

export const KNOWLEDGE_FILE = "knowledge.json";
/** 单次调用超时（毫秒）：C1 实测 p50 150 秒、p95 338 秒（reasoning_effort=max），默认取 300 秒，配置 timeoutMs 可改。 */
export const DEFAULT_TITLE_TIMEOUT_MS = 300_000;
/** --retitle 同时在途的模型调用数：C1 的并发，配置 concurrency 或 --concurrency 可改。 */
export const DEFAULT_TITLE_CONCURRENCY = 8;

export interface KnowledgeConfig extends ChatConfig {
  timeoutMs: number;
  concurrency: number;
}

/** null = 没有 knowledge.json（不改标题）；{ error } = 有文件但写坏了（报错，不静默当成没配）。 */
export function loadKnowledgeConfig(home: string): KnowledgeConfig | null | { error: string } {
  const path = join(home, KNOWLEDGE_FILE);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    return { error: `读不了 ${path}: ${(e as Error).message}` };
  }
  let o: Record<string, unknown>;
  try {
    o = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return { error: `${path} 不是合法 JSON` };
  }
  if (typeof o !== "object" || o === null || Array.isArray(o)) return { error: `${path} 必须是对象` };
  for (const k of ["baseUrl", "model", "keyService"]) if (typeof o[k] !== "string" || !(o[k] as string).trim()) return { error: `${path} 缺 ${k}` };
  if (o.extraBody !== undefined && (typeof o.extraBody !== "object" || o.extraBody === null || Array.isArray(o.extraBody))) return { error: `${path} 的 extraBody 必须是对象` };
  const positive = (k: string, dflt: number): number | { error: string } => {
    if (o[k] === undefined) return dflt;
    return typeof o[k] === "number" && Number.isInteger(o[k]) && (o[k] as number) > 0 ? (o[k] as number) : { error: `${path} 的 ${k} 必须是正整数` };
  };
  const timeoutMs = positive("timeoutMs", DEFAULT_TITLE_TIMEOUT_MS);
  if (typeof timeoutMs !== "number") return timeoutMs;
  const concurrency = positive("concurrency", DEFAULT_TITLE_CONCURRENCY);
  if (typeof concurrency !== "number") return concurrency;
  return { baseUrl: o.baseUrl as string, model: o.model as string, keyService: o.keyService as string, ...(o.extraBody !== undefined ? { extraBody: o.extraBody as Record<string, unknown> } : {}), timeoutMs, concurrency };
}

export interface TitleBy {
  model: string;
  prompt_version: string;
}

/** 标题模型：一个主题一次调用（可重试），失败返回原因，不抛错。 */
export interface Titler {
  by: TitleBy;
  summaryBy: TitleBy;
  timeoutMs: number;
  concurrency: number;
  /** 累计调用次数（含重试）和 token，--retitle / --summarize 的报告和全量估算用。 */
  stats: { calls: number; tokens: number };
  title(currentTitle: string, members: readonly Member[], opts?: { attempts?: number }): Promise<Result<string>>;
  /** 主题短总结：解析校验不过重试一次，再不过返回失败（不写总结）。 */
  summarize(currentTitle: string, members: readonly Member[]): Promise<Result<SummaryLine[]>>;
}

async function summarizeWithRetry(chat: Chat, stats: Titler["stats"], timeoutMs: number, currentTitle: string, members: readonly Member[]): Promise<Result<SummaryLine[]>> {
  let reason = "没调用";
  const started = Date.now();
  for (let i = 0; i < 2; i++) {
    // 后台调用期间不续租：两次都等满超时会顶到租约 10 分钟的时限，第一次已经慢就不再试
    if (i > 0 && Date.now() - started > timeoutMs / 2) break;
    try {
      stats.calls++;
      const r = await chat(buildSummaryMessages(currentTitle, members), { json: true });
      stats.tokens += r.tokens;
      const parsed = readSummary(parseJsonLoose(r.message.content ?? null), members);
      if (parsed.ok) return parsed;
      reason = parsed.reason;
    } catch (e) {
      reason = failureDetail(e);
    }
  }
  return { ok: false, reason };
}

export function titlerFromChat(chat: Chat, cfg: { model: string; timeoutMs?: number; concurrency?: number }): Titler {
  const stats = { calls: 0, tokens: 0 };
  return {
    stats,
    by: { model: cfg.model, prompt_version: promptVersion(TIDY_SYSTEM) },
    summaryBy: { model: cfg.model, prompt_version: promptVersion(SUMMARY_SYSTEM) },
    timeoutMs: cfg.timeoutMs ?? DEFAULT_TITLE_TIMEOUT_MS,
    concurrency: cfg.concurrency ?? DEFAULT_TITLE_CONCURRENCY,
    async title(currentTitle, members, opts) {
      let reason = "没调用";
      for (let i = 0; i < (opts?.attempts ?? 1); i++) {
        try {
          stats.calls++;
          const r = await chat(buildTidyMessages(currentTitle, members), { json: true });
          stats.tokens += r.tokens;
          const parsed = readTitle(parseJsonLoose(r.message.content ?? null));
          if (parsed.ok) return parsed;
          reason = parsed.reason;
        } catch (e) {
          reason = failureDetail(e);
        }
      }
      return { ok: false, reason };
    },
    summarize: (currentTitle, members) => summarizeWithRetry(chat, stats, cfg.timeoutMs ?? DEFAULT_TITLE_TIMEOUT_MS, currentTitle, members),
  };
}

/** 读配置和钥匙串，建真实的标题模型。null = 没配置；{ error } = 配置坏了或没有密钥。 */
export function createTitler(home: string): Titler | null | { error: string } {
  const cfg = loadKnowledgeConfig(home);
  if (cfg === null || "error" in cfg) return cfg;
  const key = readKey(cfg.keyService);
  if (typeof key !== "string") return { error: `knowledge.json 的钥匙串 ${cfg.keyService} 读不到密钥: ${key.error}` };
  return titlerFromChat(chatClient(cfg, key, cfg.timeoutMs), cfg);
}
