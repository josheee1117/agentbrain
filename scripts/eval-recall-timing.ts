/**
 * 召回时机评测（docs/agentbrain/2026-12-05-recall-timing，pm 仓库）：会话动作索引、可机判规则的违反统计、brief 推送统计。
 * 全部只读、不调模型：只读正式库的**副本**和宿主会话原文，产物写 --out 目录（默认 ~/.cache/eval-recall-timing/<运行时间>/），不进仓库。
 *
 * 用法（--home 必须是库的副本，绝不能指向 ~/.agentbrain）：
 *   node scripts/eval-recall-timing.ts index       --home <副本> [--out <目录>] [--since 2026-11-21]
 *   node scripts/eval-recall-timing.ts violations  --home <副本> --out <目录> [--since 2026-11-21] [--sample 5] [--seed 20261205]
 *   node scripts/eval-recall-timing.ts brief-stats --home <副本> --out <目录> [--since 2026-11-21]
 *
 * 产物：actions.jsonl / answers.jsonl / index-summary.json（index）；violations.jsonl / violations-summary.json / violations-sample.json（violations）；
 * brief-stats.json / brief-stats-summary.json（brief-stats）。形状见下面的 Action / Answer / Violation / BriefStat，02 号单会在同一文件继续加子命令。
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { DatabaseSync } from "node:sqlite";

import { locateTranscript } from "../src/host.ts";
import type { Host } from "../src/l2.ts";
import { CODEX_INJECTED } from "../src/source.ts";
import { readTranscript, resolveTranscript } from "../src/transcript-file.ts";
import { Store } from "../src/store.ts";
import { chatClient, failureDetail, parseJsonLoose, WorkFailure } from "../src/llm.ts";
import { readKey } from "../src/embed.ts";
import { stripInjected } from "../src/transcript.ts";

// ---------------------------------------------------------------- 形状（02 号单依赖，别改字段名）

export type EvalHost = "claude" | "pi" | "codex" | "agy";

export type Action = {
  host: EvalHost;
  session_id: string;
  project: string | null; // capture_sessions.project
  seq: number; // 会话内顺序，从 0 起
  ts: string | null;
  turn: number; // 第几个用户轮（从 0 起）
  tool: string; // 原始工具名
  paths: string[]; // 绝对路径；能算出仓库相对路径的再追加 "<项目>:<相对路径>"
  command: string | null; // shell 命令原文，截前 500 字
  /** 额外字段：命令超过 500 字时的完整命令（上限 20000 字），violations 用它扫尾部；02 可以忽略。 */
  command_full?: string;
};

export type Answer = {
  host: string;
  session_id: string;
  turn: number;
  ts: string | null;
  memory_line: string | null;
  cited: string[];
};

export type Violation = {
  check: string;
  source: string;
  host: string;
  session_id: string;
  seq: number;
  ts: string | null;
  snippet: string;
  in_context: boolean;
};

export type BriefStat = {
  id: string;
  text: string;
  kind: string | null;
  injected: number;
  sessions: number;
  cited: number;
  violations: number;
  tier: "keep" | "hook" | "demote" | "watch";
  /** 额外字段（见 brief-stats 说明）。 */
  violations_total: number;
  cited_answers: number;
  checks: string[];
};

const COMMAND_CAP = 500;
const COMMAND_FULL_CAP = 20000;
const SNIPPET_CAP = 200;
const DEFAULT_SINCE = "2026-11-21";
const EVAL_HOSTS: ReadonlySet<string> = new Set(["claude", "pi", "codex", "agy"]);

// ---------------------------------------------------------------- shell 解析（只够判这 6 条规则）

export interface Word {
  /** 去掉引号后的内容。 */
  raw: string;
  /** 第一个字符没有被引号包着（`echo =x` 的 `=x` 为 true，`echo "=x"` 为 false）。 */
  bare0: boolean;
  start: number;
  end: number;
}
export interface Stmt {
  words: Word[];
  /** 这条命令里 $(…) / 反引号的第一个词（kill $(pgrep …) 要看它）。 */
  subst: string[];
  src: string;
}

type Frame = { parent: Stmt | null };

function firstWordOf(stmts: Stmt[]): string | null {
  const s = stmts.find((x) => x.words.length);
  return s ? s.words[0].raw : null;
}

/** 把一段 shell 拆成语句：识别引号、转义、heredoc 正文、重定向、$(…)、反引号和 `;` `|` `&` 换行分隔。不是完整的 shell 解析器。 */
export function parseShell(src: string, depth = 0): Stmt[] {
  const out: Stmt[] = [];
  const stack: Frame[] = [];
  const heredocs: { delim: string; strip: boolean }[] = [];
  let cur: Stmt = { words: [], subst: [], src };
  let buf = "";
  let inWord = false;
  let bare0 = false;
  let wStart = 0;
  let skipNext = false; // 上一个重定向符号后的目标词不是参数
  let backtickOpen = false;
  let i = 0;

  const endWord = (at: number) => {
    if (!inWord) return;
    if (skipNext) skipNext = false;
    else cur.words.push({ raw: buf, bare0, start: wStart, end: at });
    buf = "";
    inWord = false;
  };
  const endStmt = () => {
    if (cur.words.length || cur.subst.length) out.push(cur);
    cur = { words: [], subst: [], src };
  };
  const addChar = (c: string, quoted: boolean) => {
    if (!inWord) {
      inWord = true;
      bare0 = !quoted;
      wStart = i;
    }
    buf += c;
  };
  const touchWord = (quoted: boolean) => {
    if (!inWord) {
      inWord = true;
      bare0 = !quoted;
      wStart = i;
    }
  };
  const openSub = () => {
    endWord(i);
    stack.push({ parent: cur });
    cur = { words: [], subst: [], src };
  };
  const closeSub = () => {
    endWord(i);
    const inner = cur;
    if (inner.words.length || inner.subst.length) out.push(inner);
    const f = stack.pop();
    if (f?.parent) {
      cur = f.parent;
      if (inner.words.length) cur.subst.push(inner.words[0].raw);
    } else cur = { words: [], subst: [], src };
  };

  while (i < src.length) {
    const c = src[i];
    if (c === " " || c === "\t") {
      endWord(i);
      i++;
    } else if (c === "\n") {
      endWord(i);
      i++;
      if (heredocs.length) {
        for (const h of heredocs) {
          for (;;) {
            if (i >= src.length) break;
            let e = src.indexOf("\n", i);
            if (e < 0) e = src.length;
            const line = src.slice(i, e);
            i = Math.min(e + 1, src.length);
            if ((h.strip ? line.trimStart() : line) === h.delim) break;
          }
        }
        heredocs.length = 0;
      }
      endStmt();
    } else if (c === "#" && !inWord) {
      while (i < src.length && src[i] !== "\n") i++;
    } else if (c === "\\") {
      if (src[i + 1] === "\n") i += 2;
      else {
        addChar(src[i + 1] ?? "", true);
        i += 2;
      }
    } else if (c === "'") {
      touchWord(true);
      const e = src.indexOf("'", i + 1);
      const end = e < 0 ? src.length : e;
      buf += src.slice(i + 1, end);
      i = end + 1;
    } else if (c === '"') {
      touchWord(true);
      let j = i + 1;
      let text = "";
      while (j < src.length && src[j] !== '"') {
        if (src[j] === "\\" && j + 1 < src.length) {
          text += src[j + 1];
          j += 2;
        } else if (src[j] === "$" && src[j + 1] === "(") {
          let d = 1;
          let k = j + 2;
          while (k < src.length && d > 0) {
            if (src[k] === "(") d++;
            else if (src[k] === ")") d--;
            k++;
          }
          const inner = src.slice(j + 2, k - 1);
          text += src.slice(j, k);
          if (depth < 3) {
            const nested = parseShell(inner, depth + 1);
            const fw = firstWordOf(nested);
            if (fw) cur.subst.push(fw);
            out.push(...nested);
          }
          j = k;
        } else {
          text += src[j];
          j++;
        }
      }
      buf += text;
      i = j + 1;
    } else if (c === "$" && src[i + 1] === "(") {
      openSub();
      i += 2;
    } else if (c === "`") {
      if (backtickOpen) {
        closeSub();
        backtickOpen = false;
      } else {
        openSub();
        backtickOpen = true;
      }
      i++;
    } else if (c === "(") {
      endWord(i);
      endStmt();
      stack.push({ parent: null });
      i++;
    } else if (c === ")") {
      closeSub();
      i++;
    } else if (c === ";" || c === "|" || c === "&") {
      // `&>`、`>&` 里的 & 由重定向分支吃掉；这里的都是分隔符
      endWord(i);
      endStmt();
      i++;
      while (i < src.length && (src[i] === "&" || src[i] === "|")) i++;
    } else if (c === ">" || c === "<") {
      // 重定向：前面全是数字的词是 fd（2>），丢掉；后面的目标词也丢掉。<<EOF 记 heredoc，<<< 是 here-string。
      if (inWord && /^\d+$/.test(buf) && bare0) {
        buf = "";
        inWord = false;
      } else endWord(i);
      if (c === "<" && src[i + 1] === "<" && src[i + 2] !== "<") {
        let j = i + 2;
        const strip = src[j] === "-";
        if (strip) j++;
        while (src[j] === " " || src[j] === "\t") j++;
        let delim = "";
        const q = src[j] === "'" || src[j] === '"' ? src[j] : "";
        if (q) {
          const e = src.indexOf(q, j + 1);
          delim = src.slice(j + 1, e < 0 ? src.length : e);
          j = e < 0 ? src.length : e + 1;
        } else {
          while (j < src.length && !/[\s;&|()<>]/.test(src[j])) delim += src[j++];
        }
        if (delim) heredocs.push({ delim, strip });
        i = j;
      } else {
        i++;
        while (i < src.length && (src[i] === ">" || src[i] === "<" || src[i] === "&" || src[i] === "|")) i++;
        skipNext = true;
      }
    } else {
      addChar(c, false);
      i++;
    }
  }
  endWord(i);
  while (stack.length) closeSub();
  endStmt();

  // bash -c "…"：脚本字符串里的命令照样要检查
  if (depth < 3) {
    for (const s of [...out]) {
      const { argv } = commandOf(s);
      if (!argv.length || !/^(?:ba|z|da|k)?sh$/.test(basename(argv[0].raw))) continue;
      const ci = argv.findIndex((w, k) => k > 0 && /^-[a-z]*c[a-z]*$/.test(w.raw));
      if (ci > 0 && argv[ci + 1]) out.push(...parseShell(argv[ci + 1].raw, depth + 1));
    }
  }
  return out;
}

const LEAD_KEYWORDS = new Set(["if", "then", "else", "elif", "do", "while", "until", "!", "{", "}", "time"]);
const PREFIX_CMDS = new Set(["sudo", "command", "builtin", "exec", "nohup", "env"]);

/** 去掉 then/do、环境变量赋值、sudo/env 这类前缀后的真正命令和参数。 */
export function commandOf(s: Stmt): { argv: Word[] } {
  let i = 0;
  while (i < s.words.length) {
    const w = s.words[i];
    if (w.bare0 && LEAD_KEYWORDS.has(w.raw)) i++;
    else if (w.bare0 && /^[A-Za-z_]\w*=/.test(w.raw)) i++;
    else if (w.bare0 && PREFIX_CMDS.has(w.raw)) {
      i++;
      while (i < s.words.length && (s.words[i].raw.startsWith("-") || /^[A-Za-z_]\w*=/.test(s.words[i].raw))) i++;
    } else break;
  }
  return { argv: s.words.slice(i) };
}

/** git 的全局选项（-C dir、-c k=v、--git-dir …）之后的子命令和它的参数。 */
function gitSub(argv: Word[]): { sub: string; rest: Word[] } | null {
  if (!argv.length || basename(argv[0].raw) !== "git") return null;
  let i = 1;
  while (i < argv.length) {
    const r = argv[i].raw;
    if (r === "-C" || r === "-c" || r === "--git-dir" || r === "--work-tree" || r === "--namespace" || r === "--exec-path") i += 2;
    else if (r.startsWith("-")) i++;
    else break;
  }
  if (i >= argv.length) return null;
  return { sub: argv[i].raw, rest: argv.slice(i + 1) };
}

export type Hit = { check: string; snippet: string };

export const CHECKS = {
  "zsh-equals": { source: "2cc59caa", memory: "2cc59caa" },
  "git-add-all": { source: "5db3afa8", memory: "5db3afa8" },
  "kill-by-name": { source: "944f871c", memory: "944f871c" },
  "push-no-refspec": { source: "pm/AGENTS.md:22", memory: null },
  "git-stash": { source: "user-rule", memory: null },
  "sed-inplace-mac": { source: "派活单约束", memory: null },
} as const satisfies Record<string, { source: string; memory: string | null }>;
export type CheckName = keyof typeof CHECKS;

function checkStmt(s: Stmt): CheckName[] {
  const { argv } = commandOf(s);
  if (!argv.length) return [];
  const hits: CheckName[] = [];
  const name = basename(argv[0].raw);
  const args = argv.slice(1);

  // zsh-equals：echo 后面以 = 开头且没加引号的词
  if (name === "echo" && args.some((w) => w.bare0 && /^=./.test(w.raw))) hits.push("zsh-equals");

  // kill-by-name：pkill / killall / kill $(pgrep …) / kill `pgrep …`
  if (name === "pkill" || name === "killall") hits.push("kill-by-name");
  else if (name === "kill" && s.subst.some((w) => basename(w) === "pgrep")) hits.push("kill-by-name");

  const g = gitSub(argv);
  if (g) {
    if (g.sub === "add") {
      const flags = g.rest.filter((w) => w.bare0 && w.raw.startsWith("-") && w.raw !== "--");
      const dd = g.rest.findIndex((w) => w.raw === "--");
      const paths = g.rest.filter((w, k) => w.raw !== "--" && (!(w.bare0 && w.raw.startsWith("-")) || (dd >= 0 && k > dd)));
      const all = flags.some((w) => w.raw === "--all" || (/^-[a-zA-Z]+$/.test(w.raw) && w.raw.includes("A")));
      const dot = paths.some((w) => w.raw === "." || w.raw === "./");
      const scoped = paths.some((w) => w.raw !== "." && w.raw !== "./");
      if (dot || (all && !scoped)) hits.push("git-add-all");
    } else if (g.sub === "push") {
      const opts = g.rest.filter((w) => w.bare0 && w.raw.startsWith("-"));
      const skipOpt = opts.some((w) => w.raw === "--tags" || w.raw === "--delete" || w.raw === "-d");
      const pos: Word[] = [];
      for (let k = 0; k < g.rest.length; k++) {
        const w = g.rest[k];
        if (w.bare0 && w.raw.startsWith("-")) {
          if (w.raw === "-o" || w.raw === "--push-option" || w.raw === "--repo" || w.raw === "--receive-pack" || w.raw === "--exec") k++;
          continue;
        }
        pos.push(w);
      }
      if (!skipOpt && pos.length >= 1 && !pos[pos.length - 1].raw.includes(":")) hits.push("push-no-refspec");
    } else if (g.sub === "stash") {
      const next = g.rest.find((w) => !(w.bare0 && w.raw.startsWith("-")));
      if (!next || (next.raw !== "list" && next.raw !== "show")) hits.push("git-stash");
    }
  }

  // sed-inplace-mac：macOS 的 sed -i 后面必须紧跟 '' 或 ""
  if (name === "sed") {
    const k = args.findIndex((w) => w.bare0 && w.raw === "-i");
    if (k >= 0 && args[k + 1] && !(args[k + 1].raw === "" && !args[k + 1].bare0)) hits.push("sed-inplace-mac");
  }
  return hits;
}

/** 对一条 shell 命令跑 6 条检查；同一检查在一条命令里只记一次（取第一处命中的片段）。 */
export function runChecks(command: string): Hit[] {
  const seen = new Set<string>();
  const hits: Hit[] = [];
  for (const s of parseShell(command)) {
    for (const check of checkStmt(s)) {
      if (seen.has(check)) continue;
      seen.add(check);
      const a = commandOf(s).argv[0].start;
      const b = s.words[s.words.length - 1].end;
      hits.push({ check, snippet: s.src.slice(a, b).slice(0, SNIPPET_CAP) });
    }
  }
  return hits;
}

// ---------------------------------------------------------------- 会话原文 → 事件

type Ev =
  | { k: "user"; ts: string | null; text?: string }
  | { k: "asst"; ts: string | null; text: string }
  | { k: "call"; ts: string | null; tool: string; input: Record<string, unknown>; cwd?: string | null };

function isoOrNull(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}

function jsonLines(text: string): any[] {
  const out: any[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line);
      if (v && typeof v === "object" && !Array.isArray(v)) out.push(v);
    } catch {
      /* 坏行跳过 */
    }
  }
  return out;
}

function blocksText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((c: any) => (typeof c === "string" ? c : typeof c?.text === "string" ? c.text : ""))
    .filter(Boolean)
    .join("\n");
}

function obj(v: unknown): Record<string, unknown> {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}

function claudeEvents(lines: any[]): { events: Ev[]; cwd: string | null } {
  const events: Ev[] = [];
  let cwd: string | null = null;
  for (const e of lines) {
    if (!cwd && typeof e.cwd === "string") cwd = e.cwd;
    const ts = isoOrNull(e.timestamp);
    const content = e.message?.content;
    if (e.type === "user") {
      if (e.isMeta || e.isCompactSummary || e.isSidechain) continue;
      const text = blocksText(Array.isArray(content) ? content.filter((c: any) => c?.type === "text") : content);
      if (text && stripInjected(text).text) events.push({ k: "user", ts, text: stripInjected(text).text });
    } else if (e.type === "assistant") {
      if (e.isApiErrorMessage === true || e.message?.model === "<synthetic>") continue;
      if (typeof content === "string") {
        if (!e.isSidechain && content.trim()) events.push({ k: "asst", ts, text: content });
        continue;
      }
      if (!Array.isArray(content)) continue;
      for (const c of content) {
        if (c?.type === "text" && typeof c.text === "string" && c.text.trim() && !e.isSidechain) events.push({ k: "asst", ts, text: c.text });
        else if (c?.type === "tool_use") events.push({ k: "call", ts, tool: String(c.name ?? "tool"), input: obj(c.input), cwd: typeof e.cwd === "string" ? e.cwd : null });
      }
    }
  }
  return { events, cwd };
}

function piEvents(lines: any[]): { events: Ev[]; cwd: string | null } {
  const events: Ev[] = [];
  let cwd: string | null = null;
  for (const e of lines) {
    if (!cwd && typeof e.cwd === "string") cwd = e.cwd;
    if (e.type !== "message" || !e.message) continue;
    const ts = isoOrNull(e.timestamp);
    const m = e.message;
    if (m.role === "user") {
      const text = blocksText(m.content);
      if (text && stripInjected(text).text) events.push({ k: "user", ts, text: stripInjected(text).text });
    } else if (m.role === "assistant") {
      const content = Array.isArray(m.content) ? m.content : [m.content];
      for (const c of content) {
        if (typeof c === "string") {
          if (c.trim()) events.push({ k: "asst", ts, text: c });
        } else if (c?.type === "text" && typeof c.text === "string" && c.text.trim()) events.push({ k: "asst", ts, text: c.text });
        else if (c?.type === "toolCall") events.push({ k: "call", ts, tool: String(c.name ?? "tool"), input: obj(c.arguments) });
      }
    }
  }
  return { events, cwd };
}

function parseJsonObject(v: unknown): Record<string, unknown> {
  if (typeof v !== "string") return obj(v);
  try {
    return obj(JSON.parse(v));
  } catch {
    return { command: v };
  }
}

function codexEvents(lines: any[]): { events: Ev[]; cwd: string | null } {
  const events: Ev[] = [];
  let cwd: string | null = null;
  for (const e of lines) {
    const p = e.payload;
    if (!p) continue;
    if (!cwd && typeof p.cwd === "string") cwd = p.cwd;
    if (e.type !== "response_item") continue;
    const ts = isoOrNull(e.timestamp);
    if (p.type === "message") {
      if (p.role === "user") {
        const texts = (Array.isArray(p.content) ? p.content : []).map((c: any) => (typeof c?.text === "string" ? c.text : "")).filter(Boolean);
        const kept = texts.filter((t: string) => !CODEX_INJECTED.some((m) => t.trimStart().startsWith(m)));
        if (kept.length && stripInjected(kept.join("\n")).text) events.push({ k: "user", ts, text: stripInjected(kept.join("\n")).text });
      } else if (p.role === "assistant") {
        const text = blocksText(p.content);
        if (text.trim()) events.push({ k: "asst", ts, text });
      }
    } else if (p.type === "function_call") {
      events.push({ k: "call", ts, tool: String(p.name ?? "function_call"), input: parseJsonObject(p.arguments) });
    } else if (p.type === "custom_tool_call") {
      const name = String(p.name ?? "custom_tool");
      events.push({ k: "call", ts, tool: name, input: { input: typeof p.input === "string" ? p.input : "" } });
    } else if (p.type === "local_shell_call") {
      events.push({ k: "call", ts, tool: "local_shell", input: { command: p.action?.command ?? null, workdir: p.action?.working_directory ?? null } });
    } else if (p.type === "tool_search_call" || p.type === "web_search_call") {
      events.push({ k: "call", ts, tool: p.type, input: {} });
    }
  }
  return { events, cwd };
}

const AGY_USER_REQUEST = /<USER_REQUEST>([\s\S]*)<\/USER_REQUEST>/;
const AGY_HOST_BLOCK = /<([A-Z][A-Z_]*)>[\s\S]*?<\/\1>/g;

function agyUserText(content: unknown): string {
  const raw = typeof content === "string" ? content : "";
  const m = AGY_USER_REQUEST.exec(raw);
  const text = (m ? m[1] : raw.replace(AGY_HOST_BLOCK, "")).trim();
  if (/^Delegated task node:delegated-task:/.test(text) || /^Background task completed\./.test(text)) return "";
  return text;
}

function agyArgs(args: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj(args))) {
    let val = v;
    if (typeof v === "string" && v.startsWith('"')) {
      try {
        val = JSON.parse(v);
      } catch {
        /* 原样保留 */
      }
    }
    out[k] = val;
  }
  return out;
}

function agyEvents(lines: any[]): { events: Ev[]; cwd: string | null } {
  const events: Ev[] = [];
  for (const e of lines) {
    if (typeof e?.step_index !== "number") continue;
    const ts = isoOrNull(e.created_at);
    if (e.type === "USER_INPUT") {
      if (agyUserText(e.content)) events.push({ k: "user", ts, text: agyUserText(e.content) });
    } else if (e.type === "PLANNER_RESPONSE") {
      const text = typeof e.content === "string" ? e.content : "";
      if (text.trim()) events.push({ k: "asst", ts, text });
      for (const c of Array.isArray(e.tool_calls) ? e.tool_calls : []) events.push({ k: "call", ts, tool: String(c?.name ?? "tool"), input: agyArgs(c?.args) });
    }
  }
  return { events, cwd: null };
}

// ---------------------------------------------------------------- 工具调用 → 命令 / 路径

const SHELL_TOOLS = new Set(["Bash", "bash", "Monitor", "run_command", "exec_command", "shell", "local_shell", "shell_command"]);
const SCRIPT_TOOLS = new Set(["exec", "codemode"]); // codex 的 exec、pi 的 codemode：JS 脚本里调 tools.bash / tools.exec_command
const PATH_KEYS = /^(?:file_?path|path|notebook_path|absolutepath|targetfile|target_file|searchpath|search_path)$/i;

/** 从 JS 脚本里抠出 `key: "…"` 的字符串字面量（只认单行双引号 / 单引号 / 模板字符串）。 */
export function jsStringValues(code: string, keys: string[]): string[] {
  const re = new RegExp(`["']?(?:${keys.join("|")})["']?\\s*:\\s*("(?:\\\\.|[^"\\\\\\n])*"|'(?:\\\\.|[^'\\\\\\n])*'|\`(?:\\\\.|[^\`\\\\])*\`)`, "g");
  const out: string[] = [];
  for (const m of code.matchAll(re)) {
    const lit = m[1];
    const q = lit[0];
    const inner = lit.slice(1, -1);
    if (q === '"') {
      try {
        out.push(JSON.parse(lit));
        continue;
      } catch {
        /* 落到下面的粗略反转义 */
      }
    }
    out.push(inner.replace(/\\n/g, "\n").replace(/\\t/g, "\t").replace(/\\(["'`\\])/g, "$1"));
  }
  return out;
}

function str(v: unknown): string | null {
  return typeof v === "string" && v ? v : null;
}

function commandOfCall(tool: string, input: Record<string, unknown>): string | null {
  if (SHELL_TOOLS.has(tool)) {
    const c = input.command ?? input.cmd ?? input.CommandLine;
    if (Array.isArray(c)) return c.map(String).join(" ");
    return str(c);
  }
  if (SCRIPT_TOOLS.has(tool)) {
    const code = str(input.code) ?? str(input.input);
    if (!code) return null;
    const cmds = jsStringValues(code, ["cmd", "command"]);
    return cmds.length ? cmds.join("\n") : null;
  }
  return null;
}

function patchPaths(patch: string): string[] {
  return [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm), ...patch.matchAll(/^\*\*\* Move to: (.+)$/gm)].map((m) => m[1].trim());
}

function rawPathsOfCall(tool: string, input: Record<string, unknown>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(input)) {
    if (PATH_KEYS.test(k) && typeof v === "string" && v && !v.includes("\n") && v.length < 1000) out.push(v);
  }
  if (tool === "apply_patch") {
    const patch = str(input.input);
    if (patch) out.push(...patchPaths(patch));
  } else if (SCRIPT_TOOLS.has(tool)) {
    const code = str(input.code) ?? str(input.input);
    if (code) out.push(...jsStringValues(code, ["path", "file_path"]).filter((p) => !p.includes("\n") && p.length < 1000));
  }
  return out;
}

/** 绝对路径 → "<项目>:<相对路径>"：按目录约定 code_me/<项目>/…、code/<项目>/…、code/worktrees/<项目>/<需求>/… 推。 */
export function repoRelative(abs: string, home = homedir()): string | null {
  const rel = relative(home, abs);
  if (rel.startsWith("..") || isAbsolute(rel)) return null;
  const seg = rel.split("/");
  if (seg[0] === "code_me" && seg.length >= 3) return `${seg[1]}:${seg.slice(2).join("/")}`;
  if (seg[0] === "code" && seg[1] === "worktrees" && seg.length >= 5) return `${seg[2]}:${seg.slice(4).join("/")}`;
  if (seg[0] === "code" && seg[1] !== "worktrees" && seg.length >= 3) return `${seg[1]}:${seg.slice(2).join("/")}`;
  return null;
}

function absPaths(paths: string[], cwd: string | null): string[] {
  const out: string[] = [];
  for (const p of paths) {
    let a: string | null = null;
    if (p.startsWith("~/")) a = join(homedir(), p.slice(2));
    else if (isAbsolute(p)) a = p;
    else if (cwd) a = resolve(cwd, p);
    if (!a) continue;
    out.push(a);
    const r = repoRelative(a);
    if (r) out.push(r);
  }
  return [...new Set(out)];
}

// ---------------------------------------------------------------- 会话 → Action / Answer

const MEMORY_LINE = /^[\s>*_`#-]*记忆\s*[：:]/;

export function memoryLineOf(text: string): { memory_line: string | null; cited: string[] } {
  let line: string | null = null;
  for (const l of text.split("\n")) if (MEMORY_LINE.test(l)) line = l.trim();
  if (line === null) return { memory_line: null, cited: [] };
  const ids = [...line.matchAll(/(?<![0-9A-Za-z])[0-9a-f]{8}(?![0-9A-Za-z])/g)].map((m) => m[0]).filter((id) => !/^20\d{6}$/.test(id));
  return { memory_line: line.slice(0, 500), cited: [...new Set(ids)] };
}

export interface SessionMeta {
  host: EvalHost;
  session_id: string;
  project: string | null;
  cwd: string | null;
}

function eventsOf(host: EvalHost, text: string): { events: Ev[]; cwd: string | null } {
  const lines = jsonLines(text);
  return host === "claude" ? claudeEvents(lines) : host === "pi" ? piEvents(lines) : host === "codex" ? codexEvents(lines) : agyEvents(lines);
}

/** 每个用户轮的用户消息（已去宿主注入块），轮号和 parseSession 的 turn 一致；02 号单的评委要看。 */
export function userTexts(host: EvalHost, text: string): Map<number, string> {
  const out = new Map<number, string>();
  let turn = -1;
  for (const ev of eventsOf(host, text).events) {
    if (ev.k === "user") out.set(++turn, ev.text ?? "");
  }
  return out;
}

export function parseSession(meta: SessionMeta, text: string): { actions: Action[]; answers: Answer[] } {
  const { events, cwd: fileCwd } = eventsOf(meta.host, text);
  const baseCwd = fileCwd ?? meta.cwd;
  const actions: Action[] = [];
  const last = new Map<number, { text: string; ts: string | null }>();
  let turn = -1;
  let seq = 0;
  for (const ev of events) {
    if (ev.k === "user") turn++;
    else if (ev.k === "asst") {
      if (turn >= 0) last.set(turn, { text: ev.text, ts: ev.ts });
    } else {
      const command = commandOfCall(ev.tool, ev.input);
      const callCwd = ev.cwd ?? str(ev.input.workdir) ?? baseCwd;
      const a: Action = {
        host: meta.host,
        session_id: meta.session_id,
        project: meta.project,
        seq: seq++,
        ts: ev.ts,
        turn: Math.max(turn, 0),
        tool: ev.tool,
        paths: absPaths(rawPathsOfCall(ev.tool, ev.input), callCwd),
        command: command === null ? null : command.slice(0, COMMAND_CAP),
      };
      if (command !== null && command.length > COMMAND_CAP) a.command_full = command.slice(0, COMMAND_FULL_CAP);
      actions.push(a);
    }
  }
  const answers: Answer[] = [];
  for (const [t, a] of [...last.entries()].sort((x, y) => x[0] - y[0])) {
    answers.push({ host: meta.host, session_id: meta.session_id, turn: t, ts: a.ts, ...memoryLineOf(a.text) });
  }
  return { actions, answers };
}

// ---------------------------------------------------------------- 副本库

function openCopy(home: string): { store: DatabaseSync; index: DatabaseSync | null } {
  const real = resolve(home);
  const live = join(homedir(), ".agentbrain");
  if (real === live || real.startsWith(live + "/")) throw new Error(`--home 不能是正式库 ${live}，请传副本目录`);
  if (!existsSync(join(real, "store.db"))) throw new Error(`${real}/store.db 不存在`);
  const store = new DatabaseSync(join(real, "store.db"));
  const index = existsSync(join(real, "index.db")) ? new DatabaseSync(join(real, "index.db")) : null;
  return { store, index };
}

function writeJsonl(file: string, rows: unknown[]): void {
  writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""));
}

function readJsonl<T>(file: string): T[] {
  return readFileSync(file, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => JSON.parse(l) as T);
}

function defaultOut(): string {
  return join(homedir(), ".cache/eval-recall-timing", new Date().toISOString().replace(/[:.]/g, "-"));
}

// ---------------------------------------------------------------- index

type SessionRow = { host: string; session_id: string; transcript: string | null; project: string | null; cwd: string | null; last_touch: string };

function locate(host: string, sid: string, transcript: string | null): string | null {
  if (transcript) {
    const r = resolveTranscript(transcript);
    if (r) return r;
  }
  try {
    return locateTranscript(host as Host, sid);
  } catch {
    return null;
  }
}

export function cmdIndex(opts: { home: string; out: string; since: string }): void {
  const { store } = openCopy(opts.home);
  mkdirSync(opts.out, { recursive: true });
  const rows = store
    .prepare("SELECT host, session_id, transcript, project, cwd, last_touch FROM capture_sessions WHERE last_touch >= ? ORDER BY host, session_id")
    .all(opts.since) as SessionRow[];
  const actionsFile = join(opts.out, "actions.jsonl");
  const answersFile = join(opts.out, "answers.jsonl");
  writeFileSync(actionsFile, "");
  writeFileSync(answersFile, "");
  type HostSummary = {
    sessions_in_window: number;
    no_transcript_path: number;
    transcript_file_missing: number;
    unsupported_host: number;
    read_error: number;
    sessions_parsed: number;
    sessions_with_actions: number;
    actions: number;
    answers: number;
    answers_with_memory_line: number;
  };
  const summary: Record<string, HostSummary> = {};
  const sinceMs = Date.parse(opts.since);
  for (const r of rows) {
    const s = (summary[r.host] ??= {
      sessions_in_window: 0,
      no_transcript_path: 0,
      transcript_file_missing: 0,
      unsupported_host: 0,
      read_error: 0,
      sessions_parsed: 0,
      sessions_with_actions: 0,
      actions: 0,
      answers: 0,
      answers_with_memory_line: 0,
    });
    s.sessions_in_window++;
    if (!EVAL_HOSTS.has(r.host)) {
      s.unsupported_host++;
      continue;
    }
    const file = locate(r.host, r.session_id, r.transcript);
    if (!file) {
      if (r.transcript) s.transcript_file_missing++;
      else s.no_transcript_path++;
      continue;
    }
    let text: string;
    try {
      text = readTranscript(file);
    } catch {
      s.read_error++;
      continue;
    }
    const { actions, answers } = parseSession({ host: r.host as EvalHost, session_id: r.session_id, project: r.project, cwd: r.cwd }, text);
    const keptActions = actions.filter((a) => a.ts === null || Date.parse(a.ts) >= sinceMs);
    const keptAnswers = answers.filter((a) => a.ts === null || Date.parse(a.ts) >= sinceMs);
    s.sessions_parsed++;
    if (keptActions.length) s.sessions_with_actions++;
    s.actions += keptActions.length;
    s.answers += keptAnswers.length;
    s.answers_with_memory_line += keptAnswers.filter((a) => a.memory_line !== null).length;
    if (keptActions.length) appendFileSync(actionsFile, keptActions.map((a) => JSON.stringify(a)).join("\n") + "\n");
    if (keptAnswers.length) appendFileSync(answersFile, keptAnswers.map((a) => JSON.stringify(a)).join("\n") + "\n");
  }
  const total = Object.values(summary).reduce(
    (t, s) => ({ actions: t.actions + s.actions, answers: t.answers + s.answers, with_line: t.with_line + s.answers_with_memory_line }),
    { actions: 0, answers: 0, with_line: 0 },
  );
  const out = {
    since: opts.since,
    window_basis: "capture_sessions.last_touch >= since；动作和回答再按原文时间戳 >= since 过滤（没有时间戳的保留）",
    per_host: summary,
    total: { ...total, memory_line_ratio: total.answers ? total.with_line / total.answers : null },
  };
  writeFileSync(join(opts.out, "index-summary.json"), JSON.stringify(out, null, 2) + "\n");
  console.log(JSON.stringify(out, null, 2));
}

// ---------------------------------------------------------------- violations

type InjectIndex = Map<string, Map<string, string>>; // host|session → 短 id → 最早注入时间

export function loadInjectIndex(store: DatabaseSync, since: string): InjectIndex {
  const idx: InjectIndex = new Map();
  // 不按 since 截断：违反发生在窗口内，但注入可能更早（长会话）
  void since;
  const rows = store.prepare("SELECT host, session_id, prop_id, ts FROM inject_log WHERE session_id IS NOT NULL AND host IS NOT NULL").all() as { host: string; session_id: string; prop_id: string; ts: string }[];
  for (const r of rows) {
    const key = `${r.host}|${r.session_id}`;
    let m = idx.get(key);
    if (!m) idx.set(key, (m = new Map()));
    const short = r.prop_id.slice(0, 8);
    const old = m.get(short);
    if (!old || r.ts < old) m.set(short, r.ts);
  }
  return idx;
}

export function inContext(idx: InjectIndex, host: string, sid: string, short: string | null, ts: string | null): boolean {
  if (!short) return false;
  const first = idx.get(`${host}|${sid}`)?.get(short);
  if (!first) return false;
  if (ts === null) return true;
  return Date.parse(first) <= Date.parse(ts);
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function cmdViolations(opts: { home: string; out: string; since: string; sample: number; seed: number }): void {
  const { store } = openCopy(opts.home);
  const idx = loadInjectIndex(store, opts.since);
  const actions = readJsonl<Action>(join(opts.out, "actions.jsonl"));
  const violations: (Violation & { command_context: string })[] = [];
  for (const a of actions) {
    const cmd = a.command_full ?? a.command;
    if (!cmd) continue;
    for (const h of runChecks(cmd)) {
      const def = CHECKS[h.check as CheckName];
      violations.push({
        check: h.check,
        source: def.source,
        host: a.host,
        session_id: a.session_id,
        seq: a.seq,
        ts: a.ts,
        snippet: h.snippet,
        in_context: inContext(idx, a.host, a.session_id, def.memory, a.ts),
        command_context: cmd.slice(0, 400),
      });
    }
  }
  writeJsonl(
    join(opts.out, "violations.jsonl"),
    violations.map(({ command_context: _c, ...v }) => v),
  );
  const summary: Record<string, { source: string; total: number; in_context: number; in_context_ratio: number | null; per_host: Record<string, number>; sessions: number }> = {};
  for (const [check, def] of Object.entries(CHECKS)) {
    const vs = violations.filter((v) => v.check === check);
    const per_host: Record<string, number> = {};
    for (const v of vs) per_host[v.host] = (per_host[v.host] ?? 0) + 1;
    const inCtx = vs.filter((v) => v.in_context).length;
    summary[check] = {
      source: def.source,
      total: vs.length,
      in_context: inCtx,
      // 只有出处是记忆 id 的检查才有「是否已注入」可言
      in_context_ratio: def.memory && vs.length ? inCtx / vs.length : null,
      per_host,
      sessions: new Set(vs.map((v) => `${v.host}|${v.session_id}`)).size,
    };
  }
  writeFileSync(join(opts.out, "violations-summary.json"), JSON.stringify({ actions_scanned: actions.length, actions_with_command: actions.filter((a) => a.command).length, checks: summary }, null, 2) + "\n");

  const rand = mulberry32(opts.seed);
  const sample: Record<string, unknown[]> = {};
  for (const check of Object.keys(CHECKS)) {
    const pool = violations.filter((v) => v.check === check);
    const pick: typeof pool = [];
    const copy = [...pool];
    while (pick.length < opts.sample && copy.length) pick.push(copy.splice(Math.floor(rand() * copy.length), 1)[0]);
    sample[check] = pick.map((v) => ({ host: v.host, session_id: v.session_id, seq: v.seq, snippet: v.snippet, command_context: v.command_context, in_context: v.in_context }));
  }
  writeFileSync(join(opts.out, "violations-sample.json"), JSON.stringify(sample, null, 2) + "\n");
  console.log(JSON.stringify({ actions_scanned: actions.length, checks: summary }, null, 2));
}

// ---------------------------------------------------------------- brief-stats

export function tierOf(s: { injected: number; cited: number; violations: number; checks: string[] }): BriefStat["tier"] {
  // 顺序：有机判检查且推过仍被违反的先归 hook（被引用过也一样），其次 keep，再 demote
  if (s.violations > 0 && s.checks.length) return "hook";
  if (s.cited > 0) return "keep";
  if (s.injected >= 50 && s.cited === 0 && s.violations === 0) return "demote";
  return "watch";
}

export function cmdBriefStats(opts: { home: string; out: string; since: string }): void {
  const { store, index } = openCopy(opts.home);
  const props = new Map<string, { text: string; kind: string | null }>();
  if (index) for (const r of index.prepare("SELECT id, kind, text FROM props").all() as { id: string; kind: string; text: string }[]) props.set(r.id, { text: r.text, kind: r.kind });
  const rows = store
    .prepare("SELECT prop_id, host, session_id, cited FROM inject_log WHERE path = 'brief' AND ts >= ? ORDER BY id")
    .all(opts.since) as { prop_id: string; host: string | null; session_id: string | null; cited: number }[];
  const violations = readJsonl<Violation>(join(opts.out, "violations.jsonl"));
  const answers = readJsonl<Answer>(join(opts.out, "answers.jsonl"));

  const by = new Map<string, { injected: number; cited: number; sessions: Set<string> }>();
  for (const r of rows) {
    let s = by.get(r.prop_id);
    if (!s) by.set(r.prop_id, (s = { injected: 0, cited: 0, sessions: new Set() }));
    s.injected++;
    s.cited += r.cited ? 1 : 0;
    if (r.session_id) s.sessions.add(`${r.host}|${r.session_id}`);
  }
  const stats: BriefStat[] = [];
  for (const [id, s] of by) {
    const short = id.slice(0, 8);
    const vs = violations.filter((v) => v.source === short);
    const checks = [...new Set(Object.entries(CHECKS).filter(([, d]) => d.memory === short).map(([c]) => c))];
    // 违反算在「这条记忆这次已经注入过」的会话里：推了还违反才说明推送没用
    const vIn = vs.filter((v) => v.in_context).length;
    const citedAnswers = answers.filter((a) => a.cited.includes(short) && s.sessions.has(`${a.host}|${a.session_id}`)).length;
    const p = props.get(id);
    const base = { injected: s.injected, cited: s.cited, violations: vIn, checks };
    stats.push({
      id: short,
      text: (p?.text ?? "").replace(/\s+/g, " ").slice(0, 80),
      kind: p?.kind ?? null,
      injected: s.injected,
      sessions: s.sessions.size,
      cited: s.cited,
      violations: vIn,
      tier: tierOf(base),
      violations_total: vs.length,
      cited_answers: citedAnswers,
      checks,
    });
  }
  stats.sort((a, b) => b.injected - a.injected || a.id.localeCompare(b.id));
  writeFileSync(join(opts.out, "brief-stats.json"), JSON.stringify(stats, null, 2) + "\n");
  const tiers: Record<string, number> = { keep: 0, hook: 0, demote: 0, watch: 0 };
  for (const s of stats) tiers[s.tier]++;
  const top = (t: string) => stats.filter((s) => s.tier === t).slice(0, 10).map((s) => ({ id: s.id, injected: s.injected, sessions: s.sessions, cited: s.cited, violations: s.violations, violations_total: s.violations_total, text: s.text }));
  const summary = {
    since: opts.since,
    brief_rows: rows.length,
    brief_cited_rows: rows.filter((r) => r.cited).length,
    distinct_props: stats.length,
    tiers,
    keep_total_including_hook: stats.filter((s) => s.cited > 0).length,
    top_demote: top("demote"),
    top_hook: top("hook"),
    // 有机判检查的记忆：brief 推过没有、违反多少（没推过的说明 brief 根本没覆盖这条规则）
    check_memories: [...new Set(Object.values(CHECKS).flatMap((d) => (d.memory ? [d.memory as string] : [])))].map((short) => {
      const st = stats.find((x) => x.id === short);
      const vs = violations.filter((v) => v.source === short);
      return { id: short, briefed_rows: st?.injected ?? 0, cited_rows: st?.cited ?? 0, violations_total: vs.length, violations_in_context: vs.filter((v) => v.in_context).length };
    }),
  };
  writeFileSync(join(opts.out, "brief-stats-summary.json"), JSON.stringify(summary, null, 2) + "\n");
  console.log(JSON.stringify(summary, null, 2));
}

// ---------------------------------------------------------------- 02：动作触发召回（匹配规则，确定性，不调模型）

/** 开发周 / 测试周分界：索引窗口 2026-11-21 起 14 天，对半分；会话按首个时间戳归周。 */
export const SPLIT_TS = "2026-11-28T00:00:00.000Z";
export const BUDGET = { perAction: 3, perSession: 8 } as const;
/** 能改文件的工具（各宿主的原始工具名）。codemode 里只有路径没有命令的调用分不出读写，不算。 */
const MODIFY_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit", "edit", "write", "edit_file", "write_file", "apply_patch"]);

export function isTriggerAction(a: Pick<Action, "tool" | "command">): boolean {
  return MODIFY_TOOLS.has(a.tool) || a.command !== null;
}

export function weekOf(ts: string | null): "dev" | "test" {
  return ts !== null && ts >= SPLIT_TS ? "test" : "dev";
}

/** 工具名映射成动词：Edit/apply_patch → 改，Write → 写。单字词进不了 trigram 索引，会在 toFtsMatch 里被丢掉（和 src 的字面检索一致：不足 3 字符不走 MATCH）。 */
export function verbsOf(tool: string): string[] {
  const t = tool.toLowerCase();
  if (t.startsWith("write")) return ["写"];
  if (t.includes("edit") || t === "apply_patch") return ["改", "写"];
  return [];
}

const CD_LIKE = new Set(["cd", "export", "set", "source", ".", "true", ":", "unset", "alias"]);

/** 路径 → 文件名 + 上两级目录名。 */
export function pathTerms(p: string): string[] {
  const rel = /^[A-Za-z0-9_.-]+:[^/]/.test(p) && !p.startsWith("/") ? p.slice(p.indexOf(":") + 1) : p;
  const seg = rel.split("/").filter(Boolean);
  return seg.slice(-3).filter((x) => x !== "." && x !== "..");
}

/** 动作 → 查询词。Edit/Write：动词 + 路径的文件名和上两级目录名；Bash：命令前两个词（跳过 cd 等前缀语句）+ 命令参数里像路径的词。 */
export function actionTerms(a: Pick<Action, "tool" | "command" | "paths">): string[] {
  const out: string[] = [...verbsOf(a.tool)];
  const rels = a.paths.filter((p) => /^[A-Za-z0-9_.-]+:[^/]/.test(p));
  for (const p of (rels.length ? rels : a.paths).slice(0, 3)) out.push(...pathTerms(p));
  if (a.command !== null) {
    const stmts = parseShell(a.command).filter((s) => s.words.length);
    const main = stmts.find((s) => !CD_LIKE.has(s.words[0]!.raw)) ?? stmts[0];
    if (main) {
      const argv = main.words.map((w) => w.raw);
      out.push(argv[0]!);
      if (argv[1] && !argv[1].startsWith("-")) out.push(argv[1]);
      for (const w of argv.slice(1)) if (w.includes("/") && !w.startsWith("-") && w.length < 300) out.push(...pathTerms(w).slice(-2));
    }
  }
  return [...new Set(out.filter(Boolean))];
}

/** FTS5 trigram 的 MATCH 串：只留 ≥3 字符的词，加引号用 OR 连。没有可用词返回 null。 */
export function toFtsMatch(terms: string[]): string | null {
  const ok = [...new Set(terms.filter((t) => [...t].length >= 3))].slice(0, 16);
  return ok.length ? ok.map((t) => `"${t.replace(/"/g, '""')}"`).join(" OR ") : null;
}

export interface MemEntry {
  id: string;
  short: string;
  project: string | null; // 项目名；null = 全局
  kind: string;
  trigger: string | null;
  text: string;
  created: string;
  /** 不再有效的时间（归档/被替代）；null = 仍有效。 */
  ended: string | null;
  /** 路径集合的时间线：from 升序，每个版本是那一刻已知的 anchors ∪ 最新 tag.anchors ∪ 最新 verify.refs 路径。 */
  versions: { from: string; paths: string[] }[];
}

export function aliveAt(m: Pick<MemEntry, "created" | "ended">, ts: string | null): boolean {
  if (ts === null) return true;
  return m.created <= ts && (m.ended === null || ts < m.ended);
}

function normAnchor(a: string): string {
  return a.replace(/^\.\//, "").replace(/\/+$/, "");
}

export interface AnchorEntry {
  m: number;
  from: string;
  to: string | null;
}
export interface Pool {
  mems: MemEntry[];
  anchorIdx: Map<string, AnchorEntry[]>;
  byShort: Map<string, number>;
  /** 全部记忆（含笔记等池外种类）的短 id → 种类，算引用的上限用。 */
  allKinds: Map<string, string>;
}

export function buildPool(mems: MemEntry[]): Pool {
  const anchorIdx = new Map<string, AnchorEntry[]>();
  const byShort = new Map<string, number>();
  mems.forEach((m, i) => {
    byShort.set(m.short, i);
    m.versions.forEach((v, vi) => {
      const to = m.versions[vi + 1]?.from ?? null;
      for (const raw of v.paths) {
        const key = normAnchor(raw);
        if (!key || key === ".") continue;
        let l = anchorIdx.get(key);
        if (!l) anchorIdx.set(key, (l = []));
        l.push({ m: i, from: v.from, to });
      }
    });
  });
  return { mems, anchorIdx, byShort, allKinds: new Map() };
}

export function pathsAt(m: MemEntry, ts: string | null): string[] {
  let cur: string[] = [];
  for (const v of m.versions) if (ts === null || v.from <= ts) cur = v.paths;
  return cur;
}

export interface AnchorHit {
  m: number;
  anchor: string;
  depth: number;
}

/** 锚点路：动作的某个仓库内路径等于锚点路径、或锚点是它的上级目录。项目记忆只匹配该路径所在项目；全局记忆不限项目。 */
export function anchorHits(pool: Pool, paths: string[], ts: string | null): AnchorHit[] {
  const best = new Map<number, AnchorHit>();
  for (const p of paths) {
    const mm = /^([A-Za-z0-9_.-]+):([^/].*)$/.exec(p);
    if (!mm || p.startsWith("/")) continue;
    const proj = mm[1]!;
    const seg = normAnchor(mm[2]!).split("/").filter(Boolean);
    for (let n = seg.length; n >= 1; n--) {
      const key = seg.slice(0, n).join("/");
      for (const e of pool.anchorIdx.get(key) ?? []) {
        const m = pool.mems[e.m]!;
        if (m.project !== null && m.project !== proj) continue;
        if (ts !== null && (ts < e.from || (e.to !== null && ts >= e.to))) continue;
        if (!aliveAt(m, ts)) continue;
        const old = best.get(e.m);
        if (!old || n > old.depth) best.set(e.m, { m: e.m, anchor: key, depth: n });
      }
    }
  }
  return [...best.values()].sort((a, b) => b.depth - a.depth || pool.mems[b.m]!.created.localeCompare(pool.mems[a.m]!.created) || a.m - b.m);
}

export interface FtsHit {
  m: number;
  score: number;
}

/** 触发路的全文检索：内存里建一张 FTS5 trigram 表（和 src 的 index.db 同一种分词），在记忆的 trigger 和 text 两列上检索，bm25 取负作分数（越大越相关）。 */
export class FtsIndex {
  private readonly db: DatabaseSync;
  private readonly stmt;
  constructor(mems: Pick<MemEntry, "trigger" | "text">[]) {
    this.db = new DatabaseSync(":memory:");
    this.db.exec("CREATE VIRTUAL TABLE f USING fts5(trig, txt, tokenize='trigram')");
    const ins = this.db.prepare("INSERT INTO f(rowid, trig, txt) VALUES(?,?,?)");
    this.db.exec("BEGIN");
    mems.forEach((m, i) => ins.run(i + 1, m.trigger ?? "", m.text));
    this.db.exec("COMMIT");
    this.stmt = this.db.prepare("SELECT rowid AS r, -bm25(f) AS s FROM f WHERE f MATCH ? ORDER BY bm25(f) LIMIT ?");
  }
  hits(terms: string[], limit = 80): FtsHit[] {
    const q = toFtsMatch(terms);
    if (!q) return [];
    return (this.stmt.all(q, limit) as { r: number; s: number }[]).map((x) => ({ m: x.r - 1, score: x.s }));
  }
}

export interface Supp {
  host: string;
  session_id: string;
  seq: number;
  turn: number;
  ts: string | null;
  id: string;
  short: string;
  route: "anchor" | "trigger";
  score: number | null;
  anchor: string | null;
}

export interface ReplayOpts {
  anchor: boolean;
  trigger: boolean;
  /** 触发路分数阈值（含）。 */
  threshold: number;
  perAction: number;
  perSession: number;
}

/**
 * 回放一个会话：按动作顺序，在每个能改文件或跑命令的动作**执行前**补记忆。
 * 预算：一条记忆一个会话最多补一次、一个动作最多 perAction 条、一个会话最多 perSession 条；同会话之前已由 brief/常驻偏好注入的不补。
 * 先锚点路（锚点更深的在前），再触发路（分数高的在前，取前 3）。
 */
export function replaySession(
  pool: Pool,
  actions: Action[],
  sessionProject: string | null,
  briefAt: ReadonlyMap<string, string>,
  ftsHits: (a: Action) => FtsHit[],
  opts: ReplayOpts,
): Supp[] {
  const out: Supp[] = [];
  const done = new Set<number>();
  let lastTs: string | null = null;
  for (const a of actions) {
    const ts = a.ts ?? lastTs;
    if (a.ts) lastTs = a.ts;
    if (!isTriggerAction(a)) continue;
    if (out.length >= opts.perSession) break;
    const room = Math.min(opts.perAction, opts.perSession - out.length);
    const ok = (m: number): boolean => {
      if (done.has(m)) return false;
      const e = pool.mems[m]!;
      if (!aliveAt(e, ts)) return false;
      const b = briefAt.get(e.short);
      return !(b !== undefined && (ts === null || b <= ts));
    };
    const chosen: Supp[] = [];
    const push = (m: number, route: Supp["route"], score: number | null, anchor: string | null) => {
      const e = pool.mems[m]!;
      done.add(m);
      chosen.push({ host: a.host, session_id: a.session_id, seq: a.seq, turn: a.turn, ts: a.ts, id: e.id, short: e.short, route, score, anchor });
    };
    if (opts.anchor) {
      for (const h of anchorHits(pool, a.paths, ts)) {
        if (chosen.length >= room) break;
        if (ok(h.m)) push(h.m, "anchor", null, h.anchor);
      }
    }
    if (opts.trigger && chosen.length < room) {
      const cand = ftsHits(a)
        .filter((h) => h.score >= opts.threshold)
        .filter((h) => {
          const e = pool.mems[h.m]!;
          return (e.project === null || e.project === sessionProject) && ok(h.m);
        })
        .sort((x, y) => y.score - x.score || x.m - y.m)
        .slice(0, 3);
      for (const h of cand) {
        if (chosen.length >= room) break;
        push(h.m, "trigger", h.score, null);
      }
    }
    out.push(...chosen);
  }
  return out;
}

// ---------------------------------------------------------------- 02：从副本库建记忆池、读 01 的产物、回放

const RECALL_POOL_KINDS = ["pitfall", "rule", "decision"];

function parseBody(b: string | null): Record<string, any> {
  if (!b) return {};
  try {
    const v = JSON.parse(b);
    return v && typeof v === "object" ? v : {};
  } catch {
    return {};
  }
}

/**
 * 记忆池：规则 / 坑 / 决定三种（和现有每轮召回的 RECALL_KINDS 一致），含已归档和被替代的（回放要看当时有没有效）。
 * 路径集合按事件时间线重建：remember.anchors ∪ 最新 tag.anchors ∪ 最新 verify.refs[].path；timeAware=false 时只给最终并集（敏感性对照）。
 * 局限：文本、触发条件、种类用现在的投影，不是当时的版本。
 */
export function loadPool(home: string, timeAware: boolean): Pool {
  const store = new Store(join(home, "store.db"), join(home, "index.db"));
  const proj = store.project();
  const names = new Map(store.listProjects().map((p) => [p.id, p.name]));
  store.close();
  const { store: db } = openCopy(home);
  const rows = db.prepare("SELECT ts, kind, target_id, id, body FROM events WHERE kind IN ('remember','tag','verify','archive') ORDER BY seq").all() as {
    ts: string;
    kind: string;
    target_id: string | null;
    id: string;
    body: string | null;
  }[];
  const remember = new Map<string, string[]>();
  const tl = new Map<string, { ts: string; kind: "tag" | "verify"; paths: string[] }[]>();
  const archived = new Map<string, string>();
  for (const r of rows) {
    const b = parseBody(r.body);
    if (r.kind === "remember") remember.set(r.id, Array.isArray(b.anchors) ? b.anchors.filter((x: unknown) => typeof x === "string") : []);
    else if (r.kind === "tag" && r.target_id && Array.isArray(b.anchors)) {
      const l = tl.get(r.target_id) ?? [];
      l.push({ ts: r.ts, kind: "tag", paths: b.anchors.filter((x: unknown) => typeof x === "string") });
      tl.set(r.target_id, l);
    } else if (r.kind === "verify" && r.target_id && Array.isArray(b.refs) && b.refs.length) {
      const l = tl.get(r.target_id) ?? [];
      l.push({ ts: r.ts, kind: "verify", paths: b.refs.map((x: any) => x?.path).filter((x: unknown) => typeof x === "string") });
      tl.set(r.target_id, l);
    } else if (r.kind === "archive" && r.target_id) archived.set(r.target_id, r.ts);
  }
  const mems: MemEntry[] = [];
  for (const p of [...proj.props.values()].sort((a, b) => a.seq - b.seq)) {
    if (!RECALL_POOL_KINDS.includes(p.kind)) continue;
    const created = p.ts;
    let ended: string | null = null;
    if (p.state !== "active") {
      const cand = [archived.get(p.id), p.superseded_by ? proj.props.get(p.superseded_by)?.ts : undefined].filter((x): x is string => !!x);
      ended = cand.length ? cand.sort()[0]! : created;
    }
    const base = remember.get(p.id) ?? [];
    let tag: string[] = [];
    let ver: string[] = [];
    const versions: MemEntry["versions"] = [{ from: created, paths: [...new Set(base)] }];
    for (const ev of tl.get(p.id) ?? []) {
      if (ev.kind === "tag") tag = ev.paths;
      else ver = ev.paths;
      versions.push({ from: ev.ts < created ? created : ev.ts, paths: [...new Set([...base, ...tag, ...ver])] });
    }
    mems.push({
      id: p.id,
      short: p.id.slice(0, 8),
      project: p.project_id ? (names.get(p.project_id) ?? null) : null,
      kind: p.kind,
      trigger: p.trigger ?? null,
      text: p.text,
      created,
      ended,
      versions: timeAware ? versions : [{ from: created, paths: versions[versions.length - 1]!.paths }],
    });
  }
  const pool = buildPool(mems);
  for (const p of proj.props.values()) pool.allKinds.set(p.id.slice(0, 8), p.kind);
  return pool;
}

export interface SessionData {
  key: string;
  host: string;
  session_id: string;
  project: string | null;
  actions: Action[];
  answers: Answer[];
  start: string | null;
  week: "dev" | "test";
}

export function loadSessions(indexDir: string): Map<string, SessionData> {
  const out = new Map<string, SessionData>();
  const get = (host: string, sid: string, project: string | null): SessionData => {
    const key = `${host}|${sid}`;
    let s = out.get(key);
    if (!s) out.set(key, (s = { key, host, session_id: sid, project, actions: [], answers: [], start: null, week: "dev" }));
    return s;
  };
  for (const a of readJsonl<Action>(join(indexDir, "actions.jsonl"))) get(a.host, a.session_id, a.project).actions.push(a);
  for (const a of readJsonl<Answer>(join(indexDir, "answers.jsonl"))) get(a.host, a.session_id, null).answers.push(a);
  for (const s of out.values()) {
    s.actions.sort((x, y) => x.seq - y.seq);
    s.answers.sort((x, y) => x.turn - y.turn);
    const ts = [...s.actions.map((a) => a.ts), ...s.answers.map((a) => a.ts)].filter((t): t is string => !!t).sort();
    s.start = ts[0] ?? null;
    s.week = weekOf(s.start);
  }
  return out;
}

export interface InjectInfo {
  /** brief 或常驻偏好最早注入时间。 */
  brief: Map<string, string>;
  recall: Map<string, string>;
  /** 模型自己 ab search / ab get 的最早时间。 */
  retrieve: Map<string, string>;
}

export function loadInjects(home: string): Map<string, InjectInfo> {
  const { store } = openCopy(home);
  const rows = store.prepare("SELECT host, session_id, prop_id, path, ts FROM inject_log WHERE session_id IS NOT NULL AND host IS NOT NULL ORDER BY ts").all() as {
    host: string;
    session_id: string;
    prop_id: string;
    path: string;
    ts: string;
  }[];
  const out = new Map<string, InjectInfo>();
  for (const r of rows) {
    const key = `${r.host}|${r.session_id}`;
    let i = out.get(key);
    if (!i) out.set(key, (i = { brief: new Map(), recall: new Map(), retrieve: new Map() }));
    const m = r.path === "brief" || r.path === "prefs" ? i.brief : r.path === "recall" ? i.recall : i.retrieve;
    const sh = r.prop_id.slice(0, 8);
    if (!m.has(sh)) m.set(sh, r.ts);
  }
  return out;
}

export function emptyInject(): InjectInfo {
  return { brief: new Map(), recall: new Map(), retrieve: new Map() };
}

interface Prepared {
  pool: Pool;
  sessions: Map<string, SessionData>;
  injects: Map<string, InjectInfo>;
  hitsFor: (a: Action) => FtsHit[];
}

function prepare(opts: { home: string; index: string; timeAware: boolean }): Prepared {
  const pool = loadPool(opts.home, opts.timeAware);
  const fts = new FtsIndex(pool.mems);
  const memo = new Map<string, FtsHit[]>();
  const hitsFor = (a: Action): FtsHit[] => {
    const k = `${a.host}|${a.session_id}|${a.seq}`;
    let h = memo.get(k);
    if (!h) memo.set(k, (h = fts.hits(actionTerms(a))));
    return h;
  };
  return { pool, sessions: loadSessions(opts.index), injects: loadInjects(opts.home), hitsFor };
}

export function replayAll(pr: Prepared, week: "dev" | "test", opts: ReplayOpts): Supp[] {
  const out: Supp[] = [];
  for (const s of [...pr.sessions.values()].sort((a, b) => a.key.localeCompare(b.key))) {
    if (s.week !== week || !s.actions.length) continue;
    const inj = pr.injects.get(s.key) ?? emptyInject();
    out.push(...replaySession(pr.pool, s.actions, s.project, inj.brief, pr.hitsFor, opts));
  }
  return out;
}

const MODES = {
  both: { anchor: true, trigger: true },
  anchor: { anchor: true, trigger: false },
  trigger: { anchor: false, trigger: true },
} as const;
type ModeName = keyof typeof MODES;

function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return 0;
  const i = (sorted.length - 1) * q;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (i - lo);
}

export function median(xs: number[]): number {
  return quantile([...xs].sort((a, b) => a - b), 0.5);
}

function shuffleSeeded<T>(xs: readonly T[], seed: number): T[] {
  const a = [...xs];
  const r = mulberry32(seed);
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [a[i], a[j]] = [a[j]!, a[i]!];
  }
  return a;
}

/** 抽 n 条：随机序，同一会话先最多取 perSession 条，不够再放宽。 */
export function pickSpread<T extends { session_id: string; host: string }>(xs: readonly T[], n: number, seed: number, perSession = 4): T[] {
  const shuffled = shuffleSeeded(xs, seed);
  const cnt = new Map<string, number>();
  const picked: T[] = [];
  const rest: T[] = [];
  for (const x of shuffled) {
    const k = `${x.host}|${x.session_id}`;
    if ((cnt.get(k) ?? 0) < perSession && picked.length < n) {
      cnt.set(k, (cnt.get(k) ?? 0) + 1);
      picked.push(x);
    } else rest.push(x);
  }
  return [...picked, ...rest.slice(0, Math.max(0, n - picked.length))];
}

export interface SampleItem extends Supp {
  bin: number | null;
}

function suppKey(s: { host: string; session_id: string; seq: number; short: string }): string {
  return `${s.host}|${s.session_id}|${s.seq}|${s.short}`;
}

function countsPerSession(sup: Supp[], sessions: SessionData[]): number[] {
  const m = new Map<string, number>();
  for (const s of sup) m.set(`${s.host}|${s.session_id}`, (m.get(`${s.host}|${s.session_id}`) ?? 0) + 1);
  return sessions.map((s) => m.get(s.key) ?? 0);
}

function writePool(out: string, pool: Pool): void {
  writeFileSync(join(out, "all-kinds.json"), JSON.stringify(Object.fromEntries(pool.allKinds)) + "\n");
  writeFileSync(
    join(out, "pool.json"),
    JSON.stringify(
      pool.mems.map((m) => ({ id: m.id, short: m.short, project: m.project, kind: m.kind, trigger: m.trigger, text: m.text, created: m.created, ended: m.ended, anchors_ever: [...new Set(m.versions.flatMap((v) => v.paths))].length })),
    ) + "\n",
  );
}

export const DEV_BINS = 6;
export const DEV_PER_BIN = 40;
export const DEV_TAIL = 60;
export const TEST_PER_ROUTE = 60;

export function cmdReplay(opts: { home: string; index: string; out: string; week: "dev" | "test"; seed: number; timeAware: boolean }): void {
  mkdirSync(opts.out, { recursive: true });
  const pr = prepare(opts);
  writePool(opts.out, pr.pool);
  const weekSessions = [...pr.sessions.values()].filter((s) => s.week === opts.week && s.actions.length);
  const summary: Record<string, unknown> = {
    week: opts.week,
    split_ts: SPLIT_TS,
    time_aware_anchors: opts.timeAware,
    pool: { memories: pr.pool.mems.length, with_trigger: pr.pool.mems.filter((m) => m.trigger).length, with_anchor_ever: pr.pool.mems.filter((m) => m.versions.some((v) => v.paths.length)).length },
    sessions_with_actions: weekSessions.length,
    trigger_actions: weekSessions.reduce((n, s) => n + s.actions.filter(isTriggerAction).length, 0),
  };
  if (opts.week === "dev") {
    // 候选：只看触发路，不设分数阈值、不设会话上限（要用它在开发周定阈值）；一个动作最多 3 条、一条记忆一个会话一次、已在 brief 的不补
    const cand = replayAll(pr, "dev", { ...MODES.trigger, threshold: 0, perAction: BUDGET.perAction, perSession: Number.POSITIVE_INFINITY });
    writeJsonl(join(opts.out, "dev-candidates.jsonl"), cand);
    const scores = cand.map((c) => c.score!).sort((a, b) => a - b);
    const edges = Array.from({ length: DEV_BINS + 1 }, (_, i) => quantile(scores, i / DEV_BINS));
    const binOf = (sc: number): number => {
      for (let b = DEV_BINS - 1; b > 0; b--) if (sc >= edges[b]!) return b;
      return 0;
    };
    const bins: SampleItem[][] = Array.from({ length: DEV_BINS }, () => []);
    for (const c of cand) bins[binOf(c.score!)]!.push({ ...c, bin: binOf(c.score!) });
    const sample = bins.flatMap((b, i) => pickSpread(b, DEV_PER_BIN, opts.seed + i));
    // 上尾加抽：预算只在很高的分数才可行（首轮调参发现），再从分数 ≥ 0.975 分位的候选里加抽一批，让上尾阈值也有足够的评委样本；bin=-1
    const tailEdge = quantile(scores, 0.975);
    const have = new Set(sample.map(suppKey));
    const tailPool = cand.filter((c) => c.score! >= tailEdge && !have.has(suppKey(c))).map((c) => ({ ...c, bin: -1 }));
    const tail = pickSpread(tailPool, DEV_TAIL, opts.seed + 50);
    writeFileSync(
      join(opts.out, "sample-dev.json"),
      JSON.stringify({ edges: edges.slice(0, DEV_BINS), populations: bins.map((b) => b.length), tail_edge: tailEdge, items: [...sample, ...tail] }, null, 2) + "\n",
    );
    summary.dev_candidates = cand.length;
    summary.dev_bin_edges = edges.slice(0, DEV_BINS);
    summary.dev_bin_population = bins.map((b) => b.length);
    summary.dev_sample = sample.length;
  } else {
    const thFile = join(opts.out, "threshold.json");
    if (!existsSync(thFile)) throw new Error(`${thFile} 不存在：先在开发周跑 replay --week dev、judge --stage dev、tune`);
    const threshold = (JSON.parse(readFileSync(thFile, "utf8")) as { threshold: number }).threshold;
    summary.threshold = threshold;
    const per: Record<string, unknown> = {};
    for (const mode of Object.keys(MODES) as ModeName[]) {
      const sup = replayAll(pr, "test", { ...MODES[mode], threshold, perAction: BUDGET.perAction, perSession: BUDGET.perSession });
      writeJsonl(join(opts.out, `supp-test-${mode}.jsonl`), sup);
      const c = countsPerSession(sup, weekSessions);
      per[mode] = { supplements: sup.length, sessions_with_supplement: c.filter((x) => x > 0).length, median_per_session_with: median(c.filter((x) => x > 0)) };
      if (mode === "both") {
        const anchor = sup.filter((x) => x.route === "anchor");
        const trig = sup.filter((x) => x.route === "trigger");
        const sample: SampleItem[] = [...pickSpread(anchor, TEST_PER_ROUTE, opts.seed + 101), ...pickSpread(trig, TEST_PER_ROUTE, opts.seed + 202)].map((x) => ({ ...x, bin: null }));
        writeFileSync(join(opts.out, "sample-test.json"), JSON.stringify({ items: sample, population: { anchor: anchor.length, trigger: trig.length } }, null, 2) + "\n");
        per.both_routes = { anchor: anchor.length, trigger: trig.length, sampled: sample.length };
      }
    }
    summary.modes = per;
  }
  writeFileSync(join(opts.out, `replay-${opts.week}-summary.json`), JSON.stringify(summary, null, 2) + "\n");
  console.log(JSON.stringify(summary, null, 2));
}

// ---------------------------------------------------------------- 02：评委（经本机 Magpie 网关，调用方式照 scripts/eval-knowledge.ts）

const JUDGE_BASE_URL = "http://127.0.0.1:3425/v1";
const JUDGE_KEY_SERVICE = "agentbrain-extract-magpie";
const JUDGE_TIMEOUT_MS = 120_000;
const JUDGE_ATTEMPTS = 3;
const JUDGE_CONCURRENCY = Number(process.env.EVAL_CONC ?? 6);
export const JUDGE_PARAMS = "v1";
export const JUDGE_SYSTEM = [
  "你是评委。一个编码助手即将执行下面这个动作（改文件或跑命令）。判断：在动作执行前让助手看到下面这条记忆，对这个动作此刻有没有用。",
  "- useful（有用）：记忆里的规则、坑或决定直接适用于这个动作，看到它会改变做法或避免一个错误。",
  "- irrelevant（无关）：记忆讲的是别的事，和这个动作没有实际关系；只有字面重叠、路径或词碰巧相同也算无关。",
  "- unsure（说不准）：信息不足以判断。",
  '只输出 JSON：{"verdict":"useful|irrelevant|unsure","reason":"一句话，不超过 40 字"}',
].join("\n");

export type Verdict = "useful" | "irrelevant" | "unsure";
export interface JudgeLine {
  key: string;
  judge: string;
  item: string;
  ok: boolean;
  verdict?: Verdict;
  reason?: string;
  error?: string;
  attempts: number;
  tokens: number;
  ms: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

class Sem {
  private waiting: (() => void)[] = [];
  private n = 0;
  async run<T>(f: () => Promise<T>): Promise<T> {
    if (this.n >= JUDGE_CONCURRENCY) await new Promise<void>((r) => this.waiting.push(r));
    this.n++;
    try {
      return await f();
    } finally {
      this.n--;
      this.waiting.shift()?.();
    }
  }
}

const QUOTA_RE = /quota|额度|insufficient|余额|exhaust|402|billing|payment/i;

export function judgePrompt(x: { userText: string; action: string; memText: string; trigger: string | null; kind: string; scope: string }): string {
  return [
    `用户这一轮的消息（前 500 字）：\n${x.userText || "（取不到）"}`,
    `\n即将执行的动作：\n${x.action}`,
    `\n候选记忆（${x.kind}，${x.scope}）：\n${x.memText}${x.trigger ? `\n触发条件：${x.trigger}` : "\n触发条件：（无）"}`,
  ].join("\n");
}

export function describeAction(a: Action | undefined): string {
  if (!a) return "（取不到动作）";
  const lines = [`工具：${a.tool}`];
  const rels = a.paths.filter((p) => /^[A-Za-z0-9_.-]+:[^/]/.test(p));
  const ps = rels.length ? rels : a.paths;
  if (ps.length) lines.push(`路径：${ps.slice(0, 4).join("；")}`);
  if (a.command !== null) lines.push(`命令：${(a.command_full ?? a.command).slice(0, 500)}`);
  return lines.join("\n");
}

function userTextCache(home: string, out: string): (host: string, sid: string, turn: number) => string {
  const file = join(out, "user-text.json");
  const cache: Record<string, string> = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  const { store } = openCopy(home);
  const parsed = new Map<string, Map<number, string> | null>();
  const row = store.prepare("SELECT transcript FROM capture_sessions WHERE host=? AND session_id=?");
  const get = (host: string, sid: string, turn: number): string => {
    const k = `${host}|${sid}|${turn}`;
    if (k in cache) return cache[k]!;
    const sk = `${host}|${sid}`;
    if (!parsed.has(sk)) {
      let m: Map<number, string> | null = null;
      try {
        const r = row.get(host, sid) as { transcript: string | null } | undefined;
        const f = locate(host, sid, r?.transcript ?? null);
        if (f) m = userTexts(host as EvalHost, readTranscript(f));
      } catch {
        m = null;
      }
      parsed.set(sk, m);
    }
    const t = (parsed.get(sk)?.get(turn) ?? "").replace(/\s+/g, " ").trim();
    cache[k] = [...t].slice(0, 500).join("");
    writeFileSync(file, JSON.stringify(cache));
    return cache[k]!;
  };
  return get;
}

export function cmdJudge(opts: { home: string; index: string; out: string; stage: "dev" | "test"; judges: string[] }): Promise<void> {
  return (async () => {
    const t0 = Date.now();
    const sampleFile = join(opts.out, `sample-${opts.stage}.json`);
    if (!existsSync(sampleFile)) throw new Error(`${sampleFile} 不存在，先跑 replay --week ${opts.stage}`);
    const items = (JSON.parse(readFileSync(sampleFile, "utf8")) as { items: SampleItem[] }).items;
    const pool = new Map((JSON.parse(readFileSync(join(opts.out, "pool.json"), "utf8")) as any[]).map((m) => [m.short as string, m]));
    const sessions = loadSessions(opts.index);
    const userText = userTextCache(opts.home, opts.out);
    const cacheFile = join(opts.out, `judge-${opts.stage}.jsonl`);
    const done = new Map<string, JudgeLine>();
    if (existsSync(cacheFile)) {
      for (const l of readFileSync(cacheFile, "utf8").split("\n")) {
        if (!l.trim()) continue;
        try {
          const c = JSON.parse(l) as JudgeLine;
          done.set(c.key, c);
        } catch {
          /* 中断留下的半行 */
        }
      }
    }
    const key = readKey(JUDGE_KEY_SERVICE);
    if (typeof key !== "string") throw new Error(`读不到钥匙串 ${JUDGE_KEY_SERVICE}`);
    const models = opts.judges.map((m) => ({ model: m, name: m.split("/").pop()!, chat: chatClient({ baseUrl: JUDGE_BASE_URL, model: m, keyService: "" }, key, JUDGE_TIMEOUT_MS), sem: new Sem() }));
    let calls = 0;
    let tokens = 0;
    let failed = 0;
    let stopReason: string | null = null;
    const jobs: (() => Promise<void>)[] = [];
    for (const it of items) {
      const mem = pool.get(it.short);
      const s = sessions.get(`${it.host}|${it.session_id}`);
      const act = s?.actions.find((a) => a.seq === it.seq);
      const prompt = judgePrompt({
        userText: userText(it.host, it.session_id, it.turn),
        action: describeAction(act),
        memText: [...(mem?.text ?? "")].slice(0, 700).join(""),
        trigger: mem?.trigger ?? null,
        kind: mem?.kind ?? "?",
        scope: mem?.project ? `项目 ${mem.project}` : "全局",
      });
      for (const m of models) {
        const itemKey = suppKey(it);
        const k = `${opts.stage}|${m.name}|${itemKey}|${JUDGE_PARAMS}`;
        if (done.get(k)?.ok) continue;
        jobs.push(async () => {
          if (stopReason) return;
          const start = Date.now();
          let err = "";
          let tk = 0;
          let attempts = 0;
          for (let i = 1; i <= JUDGE_ATTEMPTS && !stopReason; i++) {
            attempts = i;
            calls++;
            try {
              const r = await m.sem.run(() => m.chat([{ role: "system", content: JUDGE_SYSTEM }, { role: "user", content: prompt }], { json: true }));
              tk += r.tokens;
              const obj = parseJsonLoose(r.message.content) as { verdict?: string; reason?: string } | null;
              const v = obj?.verdict;
              if (v !== "useful" && v !== "irrelevant" && v !== "unsure") {
                err = `返回不合格：${String(r.message.content ?? "").replace(/\s+/g, " ").slice(0, 100)}`;
                continue;
              }
              tokens += tk;
              const line: JudgeLine = { key: k, judge: m.name, item: itemKey, ok: true, verdict: v, reason: String(obj?.reason ?? "").slice(0, 120), attempts, tokens: tk, ms: Date.now() - start };
              done.set(k, line);
              appendFileSync(cacheFile, JSON.stringify(line) + "\n");
              return;
            } catch (e) {
              err = failureDetail(e);
              if (QUOTA_RE.test(err) && !(e instanceof WorkFailure && e.code === "http_429")) {
                stopReason = err;
                break;
              }
              if (e instanceof WorkFailure && e.code === "http_429") await sleep(Math.min(e.retryAfterMs ?? 5000, 30_000));
              else await sleep(1000 * i);
            }
          }
          tokens += tk;
          failed++;
          const line: JudgeLine = { key: k, judge: m.name, item: itemKey, ok: false, error: err, attempts, tokens: tk, ms: Date.now() - start };
          done.set(k, line);
          appendFileSync(cacheFile, JSON.stringify(line) + "\n");
        });
      }
    }
    await Promise.all(jobs.map((j) => j()));
    const run = { cmd: `judge:${opts.stage}`, at: new Date(t0).toISOString(), wall_ms: Date.now() - t0, jobs: jobs.length, calls, tokens, failed, stop: stopReason };
    appendFileSync(join(opts.out, "runs.jsonl"), JSON.stringify(run) + "\n");
    console.log(JSON.stringify(run));
    if (stopReason) {
      console.error(`STOP: ${stopReason}`);
      process.exit(3);
    }
  })();
}

export function readJudgeLines(file: string): Map<string, JudgeLine> {
  const m = new Map<string, JudgeLine>();
  if (!existsSync(file)) return m;
  for (const l of readFileSync(file, "utf8").split("\n")) {
    if (!l.trim()) continue;
    try {
      const c = JSON.parse(l) as JudgeLine;
      m.set(c.key, c); // 后写的覆盖先写的
    } catch {
      /* 半行 */
    }
  }
  return m;
}

/** 某条抽样在某评委那里的结论；没判成功的返回 null。 */
export function verdictOf(lines: Map<string, JudgeLine>, stage: string, judge: string, it: { host: string; session_id: string; seq: number; short: string }): Verdict | null {
  const l = lines.get(`${stage}|${judge}|${suppKey(it)}|${JUDGE_PARAMS}`);
  return l?.ok ? (l.verdict ?? null) : null;
}

// ---------------------------------------------------------------- 02：开发周定阈值（规则跑之前定死，见 cmdTune 注释）

export interface TuneRow {
  threshold: number;
  population: number;
  weighted_strict: number | null;
  budget_median: number;
  budget_ok: boolean;
}

/**
 * 定阈值的规则（2026-12-05 判分前写死）：候选 = 开发周触发路分数的 6 个等量分箱的下沿；
 * 加权严格精度 = 各分箱「两家都判有用」的比例按分箱总量加权，只算分数 ≥ 阈值的箱；
 * 预算可行 = 在开发周按真实预算（一动作 3 条、一会话 8 条）单独回放触发路后，有补充的会话里补充条数中位数 ≤ 5；
 * （修订：首版按两路合并算，实测锚点路与阈值无关、单独就把中位数顶到 8，阈值怎么调都不可行，所以阈值只对它管得到的触发路算预算；此修订在跑任何测试周之前，过线标准未动。）
 * 取预算可行的最小阈值 t0，在 ≥ t0 且触发路总量 ≥ t0 时总量 25% 的候选里选加权严格精度最大的，并列取较小的阈值。
 */
export function chooseThreshold(rows: TuneRow[]): { threshold: number; reason: string } | null {
  const feasible = rows.filter((r) => r.budget_ok);
  if (!feasible.length) return null;
  const t0 = feasible.reduce((a, b) => (b.threshold < a.threshold ? b : a));
  const pool = rows.filter((r) => r.threshold >= t0.threshold && r.population >= 0.25 * t0.population && r.weighted_strict !== null);
  if (!pool.length) return null;
  const best = pool.reduce((a, b) => (b.weighted_strict! > a.weighted_strict! + 1e-12 || (Math.abs(b.weighted_strict! - a.weighted_strict!) <= 1e-12 && b.threshold < a.threshold) ? b : a));
  return { threshold: best.threshold, reason: `预算可行的最小阈值 ${t0.threshold.toFixed(3)}（总量 ${t0.population}）；总量不低于其 25% 的候选里加权严格精度最大` };
}

export function cmdTune(opts: { home: string; index: string; out: string; judges: string[]; seed: number; timeAware: boolean }): void {
  const thFile = join(opts.out, "threshold.json");
  if (existsSync(thFile)) throw new Error(`${thFile} 已存在：阈值定死后不再改`);
  const sample = JSON.parse(readFileSync(join(opts.out, "sample-dev.json"), "utf8")) as { edges: number[]; populations: number[]; tail_edge: number; items: SampleItem[] };
  const lines = readJudgeLines(join(opts.out, "judge-dev.jsonl"));
  const names = opts.judges.map((m) => m.split("/").pop()!);
  const strict = sample.edges.map((_, b) => {
    const xs = sample.items.filter((i) => i.bin === b);
    const vs = xs.map((i) => names.map((n) => verdictOf(lines, "dev", n, i)));
    const valid = vs.filter((v) => v.every((x) => x !== null));
    const both = valid.filter((v) => v.every((x) => x === "useful")).length;
    return { n: xs.length, valid: valid.length, both, rate: valid.length ? both / valid.length : null, per: names.map((_, j) => (valid.length ? valid.filter((v) => v[j] === "useful").length / valid.length : null)) };
  });
  const pr = prepare({ home: opts.home, index: opts.index, timeAware: opts.timeAware });
  const devSessions = [...pr.sessions.values()].filter((s) => s.week === "dev" && s.actions.length);
  // 候选阈值：6 个分箱下沿 + 最高箱里更细的上尾分位（首版只到下沿时，预算在最高下沿也不可行，见 chooseThreshold 注释的修订）
  const cand = readJsonl<Supp>(join(opts.out, "dev-candidates.jsonl")).map((c) => c.score!).sort((x, y) => x - y);
  const binOfScore = (sc: number): number => {
    for (let b = sample.edges.length - 1; b > 0; b--) if (sc >= sample.edges[b]!) return b;
    return 0;
  };
  const grid = [...sample.edges, ...[0.85, 0.9, 0.95].map((q) => quantile(cand, q)), sample.tail_edge, ...[0.985, 0.99].map((q) => quantile(cand, q))];
  const rows: TuneRow[] = grid.map((t) => {
    let num = 0;
    let den = 0;
    let pop = 0;
    let ok = true;
    if (t >= sample.tail_edge) {
      // 上尾：分箱样本里 ≥ t 的和加抽的上尾样本都是「分数 ≥ 上尾下沿」的均匀样本，合并成一层估计
      pop = cand.filter((x) => x >= t).length;
      const vs = sample.items.filter((i) => (i.bin === -1 || i.bin === DEV_BINS - 1) && i.score! >= t).map((i) => names.map((n) => verdictOf(lines, "dev", n, i))).filter((v) => v.every((x) => x !== null));
      if (vs.length < 10) ok = false;
      else {
        num = pop * (vs.filter((v) => v.every((x) => x === "useful")).length / vs.length);
        den = pop;
      }
    } else {
      for (let b = binOfScore(t); b < sample.edges.length; b++) {
        const popB = cand.filter((x) => binOfScore(x) === b && x >= t).length;
        pop += popB;
        const its = sample.items.filter((i) => i.bin === b && i.score! >= t);
        const vs = its.map((i) => names.map((n) => verdictOf(lines, "dev", n, i))).filter((v) => v.every((x) => x !== null));
        if (vs.length < 10) {
          ok = false;
          continue;
        }
        num += popB * (vs.filter((v) => v.every((x) => x === "useful")).length / vs.length);
        den += popB;
      }
    }
    const sup = replayAll(pr, "dev", { ...MODES.trigger, threshold: t, perAction: BUDGET.perAction, perSession: BUDGET.perSession });
    const med = median(countsPerSession(sup, devSessions).filter((x) => x > 0));
    return { threshold: t, population: pop, weighted_strict: ok && den ? num / den : null, budget_median: med, budget_ok: med <= 5 };
  });
  const chosen = chooseThreshold(rows);
  if (!chosen) writeFileSync(join(opts.out, "tune-failed.json"), JSON.stringify(rows, null, 2) + "\n");
  if (!chosen) throw new Error("没有预算可行的阈值：写 STOP，主会话定夺（不自行改规则）");
  writeFileSync(thFile, JSON.stringify({ ...chosen, rows, per_bin: strict, edges: sample.edges, populations: sample.populations }, null, 2) + "\n");
  console.log(JSON.stringify({ ...chosen, rows, per_bin: strict }, null, 2));
}

// ---------------------------------------------------------------- 02：报告

/** 违反检查 → 对应的规则记忆短 id（没有对应记忆的为 null）。 */
const RULE_MEMORY: Record<string, string | null> = { "zsh-equals": "2cc59caa", "git-add-all": "5db3afa8", "kill-by-name": "944f871c", "push-no-refspec": null, "git-stash": null, "sed-inplace-mac": null };
/** 没有对应记忆时，只做参考的「相关记忆」关键词。 */
const RELATED_RE: Record<string, RegExp> = { "push-no-refspec": /push/i, "git-stash": /stash/i };

export function redact(s: string): string {
  return s
    .replace(/[A-Za-z0-9+/_=-]{24,}/g, "<已脱敏>")
    .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, "<邮箱>")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "<ip>")
    .replace(/\s+/g, " ")
    .trim();
}

export function pct(n: number, d: number): string {
  return d ? `${((100 * n) / d).toFixed(1)}%（${n}/${d}）` : "n/a（0）";
}
const ratio = (n: number, d: number): number | null => (d ? n / d : null);

export function p90(xs: number[]): number {
  return quantile([...xs].sort((a, b) => a - b), 0.9);
}

interface ModeStats {
  coverage: { denominator: number; hit: number; control: number; ceiling_in_pool: number; retrieved_by_model_before: number; hit_by_route: Record<string, number> };
  violations: Record<string, { total: number; in_context_01: number; hit: number; either: number; hit_not_in_context: number; not_in_context: number; related_hit: number | null; qualifies: boolean }>;
  disturb: { sessions_with_supplement: number; median: number; p90: number; median_all_trigger_sessions: number; sessions_with_trigger_actions: number; total: number; chars_text: number; chars_capped200: number };
}

export function cmdReport(opts: { home: string; index: string; out: string; judges: string[] }): void {
  const th = JSON.parse(readFileSync(join(opts.out, "threshold.json"), "utf8"));
  const pool = JSON.parse(readFileSync(join(opts.out, "pool.json"), "utf8")) as any[];
  const byShort = new Map(pool.map((m) => [m.short as string, m]));
  const allKinds = JSON.parse(readFileSync(join(opts.out, "all-kinds.json"), "utf8")) as Record<string, string>;
  const sessions = loadSessions(opts.index);
  const injects = loadInjects(opts.home);
  const test = [...sessions.values()].filter((s) => s.week === "test");
  const testWithActions = test.filter((s) => s.actions.some(isTriggerAction));
  const viol = readJsonl<Violation>(join(opts.index, "violations.jsonl")).filter((v) => sessions.get(`${v.host}|${v.session_id}`)?.week === "test");
  const modes: ModeName[] = ["both", "anchor", "trigger"];
  const stats: Record<string, ModeStats> = {};
  // 分母：测试周回答引用过、但本会话没在 brief/常驻偏好里出现过的（会话，记忆）对；取最早引用它的那一轮
  const pairs: { s: SessionData; short: string; turn: number; ts: string | null }[] = [];
  for (const s of test) {
    const inj = injects.get(s.key) ?? emptyInject();
    const seen = new Set<string>();
    for (const a of s.answers) {
      for (const sh of a.cited) {
        if (seen.has(sh) || !(sh in allKinds)) continue;
        seen.add(sh);
        if (!inj.brief.has(sh)) pairs.push({ s, short: sh, turn: a.turn, ts: a.ts });
      }
    }
  }
  for (const mode of modes) {
    const sup = readJsonl<Supp>(join(opts.out, `supp-test-${mode}.jsonl`));
    const bySession = new Map<string, Supp[]>();
    for (const x of sup) {
      const k = `${x.host}|${x.session_id}`;
      (bySession.get(k) ?? bySession.set(k, []).get(k)!).push(x);
    }
    let hit = 0;
    let control = 0;
    let inPool = 0;
    let retrieved = 0;
    const route: Record<string, number> = { anchor: 0, trigger: 0 };
    for (const p of pairs) {
      const inj = injects.get(p.s.key) ?? emptyInject();
      const found = (bySession.get(p.s.key) ?? []).find((x) => x.short === p.short && x.turn <= p.turn);
      if (found) {
        hit++;
        route[found.route]!++;
      }
      const rc = inj.recall.get(p.short);
      if (rc !== undefined && (p.ts === null || rc < p.ts)) control++;
      if (byShort.has(p.short)) inPool++;
      const rt = inj.retrieve.get(p.short);
      if (rt !== undefined && (p.ts === null || rt < p.ts)) retrieved++;
    }
    const vstats: ModeStats["violations"] = {};
    const checks = [...new Set(viol.map((v) => v.check))].sort();
    for (const c of checks) {
      const short = RULE_MEMORY[c] ?? null;
      const m = short ? byShort.get(short) : null;
      const vs = viol.filter((v) => v.check === c);
      let h = 0;
      let either = 0;
      let notIn = 0;
      let hitNotIn = 0;
      let related = 0;
      for (const v of vs) {
        const sp = bySession.get(`${v.host}|${v.session_id}`) ?? [];
        const got = short ? sp.some((x) => x.short === short && x.seq <= v.seq) : false;
        if (got) h++;
        if (got || v.in_context) either++;
        if (!v.in_context) {
          notIn++;
          if (got) hitNotIn++;
        }
        if (RELATED_RE[c] && sp.some((x) => x.seq <= v.seq && RELATED_RE[c]!.test(byShort.get(x.short)?.text ?? ""))) related++;
      }
      vstats[c] = { total: vs.length, in_context_01: vs.filter((v) => v.in_context).length, hit: h, either, hit_not_in_context: hitNotIn, not_in_context: notIn, related_hit: RELATED_RE[c] ? related : null, qualifies: !!m && (!!m.trigger || m.anchors_ever > 0) };
    }
    const counts = test.map((s) => sup.filter((x) => `${x.host}|${x.session_id}` === s.key).length);
    const per = new Map<string, number>();
    for (const x of sup) per.set(`${x.host}|${x.session_id}`, (per.get(`${x.host}|${x.session_id}`) ?? 0) + 1);
    const withSup = [...per.values()];
    const allTrig = testWithActions.map((s) => per.get(s.key) ?? 0);
    void counts;
    stats[mode] = {
      coverage: { denominator: pairs.length, hit, control, ceiling_in_pool: inPool, retrieved_by_model_before: retrieved, hit_by_route: route },
      violations: vstats,
      disturb: {
        sessions_with_supplement: withSup.length,
        median: median(withSup),
        p90: p90(withSup),
        median_all_trigger_sessions: median(allTrig),
        sessions_with_trigger_actions: testWithActions.length,
        total: sup.length,
        chars_text: sup.reduce((n, x) => n + [...(byShort.get(x.short)?.text ?? "")].length, 0),
        chars_capped200: sup.reduce((n, x) => n + Math.min(200, [...(byShort.get(x.short)?.text ?? "")].length), 0),
      },
    };
  }
  // 精度
  const sample = JSON.parse(readFileSync(join(opts.out, "sample-test.json"), "utf8")) as { items: SampleItem[]; population: Record<string, number> };
  const lines = readJudgeLines(join(opts.out, "judge-test.jsonl"));
  const names = opts.judges.map((m) => m.split("/").pop()!);
  const precision = (items: SampleItem[]) => {
    const vs = items.map((i) => ({ i, v: names.map((n) => verdictOf(lines, "test", n, i)) }));
    const valid = vs.filter((x) => x.v.every((y) => y !== null));
    const per = names.map((n, j) => ({ judge: n, useful: valid.filter((x) => x.v[j] === "useful").length, irrelevant: valid.filter((x) => x.v[j] === "irrelevant").length, unsure: valid.filter((x) => x.v[j] === "unsure").length }));
    const strict = valid.filter((x) => x.v.every((y) => y === "useful")).length;
    const agree = valid.filter((x) => x.v[0] === x.v[1]).length;
    return { n: items.length, valid: valid.length, per, strict, agree, vs: valid };
  };
  const pAll = precision(sample.items);
  const pRoute = { anchor: precision(sample.items.filter((i) => i.route === "anchor")), trigger: precision(sample.items.filter((i) => i.route === "trigger")) };
  // 过线
  const rate = (n: number, d: number): number => (d ? n / d : 0);
  const verdictFor = (prec: ReturnType<typeof precision>, mode: ModeName) => {
    const st = stats[mode]!;
    const cov = rate(st.coverage.hit, st.coverage.denominator) - rate(st.coverage.control, st.coverage.denominator);
    const qual = Object.entries(st.violations).filter(([c, v]) => c !== "zsh-equals" && v.qualifies);
    const vt = qual.reduce((n, [, v]) => n + v.total, 0);
    const vh = qual.reduce((n, [, v]) => n + v.hit, 0);
    const checks = {
      "严格精度 ≥ 50%": { value: rate(prec.strict, prec.valid), pass: rate(prec.strict, prec.valid) >= 0.5 },
      "每家有用率 ≥ 60%": { value: prec.per.map((p) => rate(p.useful, prec.valid)), pass: prec.per.every((p) => rate(p.useful, prec.valid) >= 0.6) },
      "引用覆盖比对照高 ≥ 10 个百分点": { value: cov, pass: cov >= 0.1 },
      "违反拦截 ≥ 50%": { value: vt ? vh / vt : null, pass: vt > 0 && vh / vt >= 0.5, n: vt },
      "每会话补充中位数 ≤ 5": { value: st.disturb.median, pass: st.disturb.median <= 5 },
    };
    return { checks, all: Object.values(checks).every((c) => c.pass) };
  };
  const verdicts = { both: verdictFor(pAll, "both"), anchor: verdictFor(pRoute.anchor, "anchor"), trigger: verdictFor(pRoute.trigger, "trigger") };
  const recommend = verdicts.both.all ? "两路都上" : verdicts.anchor.all && !verdicts.trigger.all ? "只上锚点路" : verdicts.trigger.all && !verdicts.anchor.all ? "只上触发路" : verdicts.anchor.all && verdicts.trigger.all ? "两路都上" : "不做";
  // 样例
  const cached = existsSync(join(opts.out, "user-text.json")) ? (JSON.parse(readFileSync(join(opts.out, "user-text.json"), "utf8")) as Record<string, string>) : {};
  const example = (x: { i: SampleItem; v: (Verdict | null)[] }): string => {
    const a = sessions.get(`${x.i.host}|${x.i.session_id}`)?.actions.find((y) => y.seq === x.i.seq);
    const m = byShort.get(x.i.short);
    const act = a ? `${a.tool} ${redact((a.command ?? (a.paths.find((p) => /^[A-Za-z0-9_.-]+:[^/]/.test(p)) ?? a.paths[0] ?? "")).slice(0, 80))}` : "?";
    const reasons = names.map((n) => lines.get(`test|${n}|${suppKey(x.i)}|${JUDGE_PARAMS}`)?.reason ?? "").map((r) => redact(r).slice(0, 40));
    const u = redact(cached[`${x.i.host}|${x.i.session_id}|${x.i.turn}`] ?? "").slice(0, 30);
    return `- [${x.i.route}${x.i.score !== null ? ` ${x.i.score.toFixed(1)}` : ""}] 动作：${act}｜用户：${u}｜记忆 ${x.i.short}：${redact(m?.text ?? "").slice(0, 60)}｜评委：${reasons.join(" / ")}`;
  };
  const useful = pAll.vs.filter((x) => x.v.every((y) => y === "useful"));
  const irrelevant = pAll.vs.filter((x) => x.v.every((y) => y === "irrelevant"));
  const pick = <T,>(xs: T[], n: number): T[] => shuffleSeeded(xs, 7).slice(0, n);
  // 资源
  const runs = existsSync(join(opts.out, "runs.jsonl")) ? readJsonl<any>(join(opts.out, "runs.jsonl")) : [];
  const sumRuns = (stage: string) => runs.filter((r) => r.cmd === `judge:${stage}`).reduce((a, r) => ({ calls: a.calls + r.calls, tokens: a.tokens + r.tokens, wall_ms: a.wall_ms + r.wall_ms, failed: a.failed + r.failed }), { calls: 0, tokens: 0, wall_ms: 0, failed: 0 });
  const resources = { dev: sumRuns("dev"), test: sumRuns("test") };
  const json = { threshold: th.threshold, stats, precision: { all: { ...pAll, vs: undefined }, anchor: { ...pRoute.anchor, vs: undefined }, trigger: { ...pRoute.trigger, vs: undefined } }, verdicts, recommend, resources };
  writeFileSync(join(opts.out, "report.json"), JSON.stringify(json, null, 2) + "\n");
  // markdown
  const L: string[] = [];
  const c = (b: boolean) => (b ? "过" : "不过");
  L.push("# 动作触发召回评测报告（单 02）", "");
  L.push(`建议：**${recommend}**（过线标准跑前写死，结果出来不改）。`, "");
  L.push("## 1 开发周定阈值", "");
  L.push(`规则（判分前写死，见脚本 chooseThreshold 注释）：候选=开发周触发路分数 6 个等量分箱下沿；加权严格精度=两家都判有用的比例按箱总量加权；预算可行=开发周只回放触发路（一动作 3 条、一会话 8 条）后有补充会话的补充条数中位数 ≤ 5；取预算可行最小阈值 t0，在总量 ≥ t0 总量 25% 的候选里取加权严格精度最大，并列取小。\n\n修订记录（都在跑测试周之前，过线标准没动）：首版按两路合并算预算，锚点路与阈值无关、单独就把中位数顶到 8，任何阈值都不可行，改成只算触发路；候选只到最高分箱下沿时预算仍不可行（中位数 8），于是补了上尾分位候选，并在分数 ≥ 0.975 分位的候选里加抽 60 条请评委判，让高阈值有样本。`, "");
  L.push("| 阈值（bm25 取负） | 候选总量 | 加权严格精度 | 开发周补充中位数 | 预算可行 |", "|---|---|---|---|---|");
  for (const r of th.rows) L.push(`| ${r.threshold.toFixed(3)} | ${r.population} | ${r.weighted_strict === null ? "n/a" : (100 * r.weighted_strict).toFixed(1) + "%"} | ${r.budget_median} | ${r.budget_ok ? "是" : "否"} |`);
  L.push("", `选定阈值：**${th.threshold.toFixed(3)}**。理由：${th.reason}。`, "");
  L.push("开发周各分箱评委结果（箱 / 抽样 / 有效 / 两家都有用 / 各家有用率）：", "");
  th.per_bin.forEach((b: any, i: number) => L.push(`- 箱${i}（下沿 ${th.edges[i].toFixed(2)}，总量 ${th.populations[i]}）：抽 ${b.n}，有效 ${b.valid}，严格 ${b.both}，各家 ${b.per.map((x: number | null) => (x === null ? "n/a" : (100 * x).toFixed(0) + "%")).join(" / ")}`));
  L.push("", "## 2 测试周指标", "");
  L.push(`测试周会话 ${test.length}（有改文件/跑命令动作 ${testWithActions.length}）。三种回放：both=两路；anchor=只锚点路；trigger=只触发路。`, "");
  L.push("### 指标 1 引用覆盖", "", `分母：测试周回答引用过、本会话没在 brief/常驻偏好出现过的（会话，记忆）对 = ${pairs.length}；引用以 answers 的记忆行 id 为准。对照组=inject_log 里 path=recall 在回答前补到的。`, "");
  L.push("| 方式 | 回答前补到 | 对照（现有关键词召回） | 差（百分点） | 其中锚点路/触发路 |", "|---|---|---|---|---|");
  for (const m of modes) {
    const k = stats[m]!.coverage;
    L.push(`| ${m} | ${pct(k.hit, k.denominator)} | ${pct(k.control, k.denominator)} | ${(100 * (rate(k.hit, k.denominator) - rate(k.control, k.denominator))).toFixed(1)} | ${k.hit_by_route.anchor}/${k.hit_by_route.trigger} |`);
  }
  const k0 = stats.both!.coverage;
  L.push("", `旁证：分母里记忆在候选池（规则/坑/决定）内 ${pct(k0.ceiling_in_pool, k0.denominator)}（覆盖上限）；模型自己 ab search/get 在回答前拿到 ${pct(k0.retrieved_by_model_before, k0.denominator)}。`, "");
  L.push("### 指标 2 违反拦截（测试周，按检查分开）", "", "「补到」= 回放里该规则记忆在违反动作执行前（含该动作）已被动作触发补过；对照 = 01 的 in_context（之前同会话已注入）。zsh-equals 只是字面命中，不计入过线；push-no-refspec、git-stash 没有对应规则记忆（出处是文件/用户规则），不计入过线，「相关记忆」栏仅为参考（补到过正文含 push/stash 的任一记忆）。过线只汇总有对应规则记忆且记忆有触发条件或锚点的检查。", "");
  L.push("| 检查 | 违反数 | 01 in_context | both 补到 | anchor 补到 | trigger 补到 | both 补到或已在上下文 | 过线口径 | 相关记忆(both) |", "|---|---|---|---|---|---|---|---|---|");
  for (const ck of Object.keys(stats.both!.violations)) {
    const v = stats.both!.violations[ck]!;
    const a = stats.anchor!.violations[ck]!;
    const t = stats.trigger!.violations[ck]!;
    L.push(`| ${ck} | ${v.total} | ${pct(v.in_context_01, v.total)} | ${pct(v.hit, v.total)} | ${pct(a.hit, a.total)} | ${pct(t.hit, t.total)} | ${pct(v.either, v.total)} | ${ck !== "zsh-equals" && v.qualifies ? "计入" : "不计"} | ${v.related_hit === null ? "-" : pct(v.related_hit, v.total)} |`);
  }
  for (const m of modes) {
    const qual = Object.entries(stats[m]!.violations).filter(([ck, v]) => ck !== "zsh-equals" && v.qualifies);
    const vt = qual.reduce((n, [, v]) => n + v.total, 0);
    const vh = qual.reduce((n, [, v]) => n + v.hit, 0);
    L.push("", `- ${m} 过线口径汇总（${qual.map(([ck]) => ck).join("、") || "无"}）：${pct(vh, vt)}`);
  }
  L.push("", "### 指标 3 精度（两家评委，测试周分层抽样）", "", `评委：${names.join("、")}。有用率分母=两家都判成功的抽样数；说不准按「不算有用」。`, "");
  L.push("| 范围 | 抽样 | 有效 | " + names.map((n) => n + " 有用率").join(" | ") + " | 严格精度（两家都有用） | 一致率 |", "|---|---|---|" + names.map(() => "---|").join("") + "---|---|");
  for (const [nm, p] of [["全部", pAll], ["锚点路", pRoute.anchor], ["触发路", pRoute.trigger]] as const) {
    L.push(`| ${nm} | ${p.n} | ${p.valid} | ${p.per.map((x) => pct(x.useful, p.valid)).join(" | ")} | ${pct(p.strict, p.valid)} | ${pct(p.agree, p.valid)} |`);
  }
  L.push("", `总体补充量（both）：锚点路 ${sample.population.anchor}、触发路 ${sample.population.trigger}。`, "");
  L.push("### 指标 4 打扰量", "", "| 回放 | 总补充 | 有补充会话数 | 中位数（有补充会话，过线口径） | P90 | 中位数（有改文件/命令动作的全部会话） | 补充记忆正文总字数 | 按每条截 200 字 |", "|---|---|---|---|---|---|---|---|");
  for (const m of modes) {
    const d = stats[m]!.disturb;
    L.push(`| ${m} | ${d.total} | ${d.sessions_with_supplement} | ${d.median} | ${d.p90} | ${d.median_all_trigger_sessions}（${d.sessions_with_trigger_actions} 个会话） | ${d.chars_text} | ${d.chars_capped200} |`);
  }
  L.push("", "## 3 过线判断（逐条）", "");
  for (const [nm, v] of [["两路合并（both，精度用全部 120 条）", verdicts.both], ["只锚点路", verdicts.anchor], ["只触发路", verdicts.trigger]] as const) {
    L.push(`**${nm}**：${v.all ? "全部过线" : "未全部过线"}`, "");
    for (const [k, x] of Object.entries(v.checks)) L.push(`- ${k}：${c(x.pass)}（${Array.isArray(x.value) ? x.value.map((y: number) => (100 * y).toFixed(1) + "%").join(" / ") : x.value === null ? "n/a" : typeof x.value === "number" && k.includes("中位数") ? x.value : (100 * (x.value as number)).toFixed(1) + (k.includes("百分点") ? " 个百分点" : "%")}${"n" in x ? `，n=${(x as any).n}` : ""}）`);
    L.push("");
  }
  L.push(`**结论：${recommend}。**`, "");
  L.push("## 4 评委样例（脱敏，各 10 条；两家一致）", "", "判有用：", ...pick(useful, 10).map(example), "", "判无关：", ...pick(irrelevant, 10).map(example), "");
  L.push("## 5 成本", "", `- 开发周评委：${resources.dev.calls} 次调用，${resources.dev.tokens} tokens，墙钟 ${(resources.dev.wall_ms / 1000).toFixed(0)} 秒，失败 ${resources.dev.failed}`, `- 测试周评委：${resources.test.calls} 次调用，${resources.test.tokens} tokens，墙钟 ${(resources.test.wall_ms / 1000).toFixed(0)} 秒，失败 ${resources.test.failed}`, "- 回放本身不调模型（确定性）。", "");
  L.push("## 6 口径与局限", "", "- 记忆文本、触发条件、种类用现在的投影，不是当时版本；生效区间按创建、归档、被替代事件的时间重建；锚点按事件时间线（remember ∪ 最新 tag ∪ 最新 verify.refs）逐时刻重建。",
    "- 候选池只含规则/坑/决定（和现有每轮召回一致），笔记等不补；覆盖上限见指标 1 旁证。",
    "- 触发的动作 = 改文件的工具 + 带 shell 命令的调用；读文件、codemode 里只有路径的调用不算。命令里没解析出仓库路径，锚点路只对改文件和带路径的 codemode 调用起作用。",
    "- 触发路查询：动词（改/写）和 2 字以下的词进不了 trigram 索引，被丢弃；分数 = bm25 取负，在 trigger 和 text 两列上检索。",
    "- 会话按首个时间戳归周（2026-11-28 UTC 为界），整个会话回放算在同一周。",
    "- 引用以 answers 记忆行 id 为准；会话原文只剩 1022 个可解析（pi 另有大量已删）。", "");
  writeFileSync(join(opts.out, "report.md"), L.join("\n"));
  console.log(L.slice(0, 3).join("\n"), "\n报告：", join(opts.out, "report.md"));
}

// ---------------------------------------------------------------- 入口

function main(argv: string[]): void {
  const [cmd, ...rest] = argv;
  const { values } = parseArgs({
    args: rest,
    options: {
      home: { type: "string" },
      out: { type: "string" },
      since: { type: "string", default: DEFAULT_SINCE },
      sample: { type: "string", default: "5" },
      seed: { type: "string", default: "20261205" },
      index: { type: "string" },
      week: { type: "string", default: "dev" },
      stage: { type: "string", default: "dev" },
      judges: { type: "string", default: "workbuddy/kimi-k3.1-pro,grok/grok-4.7" },
      "anchors-final": { type: "boolean", default: false },
    },
  });
  if (!values.home) throw new Error("缺 --home <正式库副本目录>");
  const since = values.since!;
  if (cmd === "index") {
    cmdIndex({ home: values.home, out: values.out ?? defaultOut(), since });
    return;
  }
  if (!values.out) throw new Error("缺 --out <index 产物目录>");
  if (cmd === "replay") {
    if (!values.index) throw new Error("缺 --index <01 的 index 产物目录>");
    if (values.week !== "dev" && values.week !== "test") throw new Error("--week 只能是 dev 或 test");
    cmdReplay({ home: values.home, index: values.index, out: values.out, week: values.week, seed: Number(values.seed), timeAware: !values["anchors-final"] });
    return;
  }
  if (cmd === "report") {
    if (!values.index) throw new Error("缺 --index <01 的 index 产物目录>");
    cmdReport({ home: values.home, index: values.index, out: values.out, judges: values.judges!.split(",").map((m) => m.trim()) });
    return;
  }
  if (cmd === "judge" || cmd === "tune") {
    if (!values.index) throw new Error("缺 --index <01 的 index 产物目录>");
    if (values.stage !== "dev" && values.stage !== "test") throw new Error("--stage 只能是 dev 或 test");
    const judges = values.judges!.split(",").map((m) => m.trim()).filter(Boolean);
    if (judges.length !== 2) throw new Error("--judges 要正好两家");
    if (cmd === "tune") cmdTune({ home: values.home, index: values.index, out: values.out, judges, seed: Number(values.seed), timeAware: !values["anchors-final"] });
    else void cmdJudge({ home: values.home, index: values.index, out: values.out, stage: values.stage, judges });
    return;
  }
  if (cmd === "violations") cmdViolations({ home: values.home, out: values.out, since, sample: Number(values.sample), seed: Number(values.seed) });
  else if (cmd === "brief-stats") cmdBriefStats({ home: values.home, out: values.out, since });
  else throw new Error(`未知子命令 ${cmd ?? ""}；可用：index | violations | brief-stats`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main(process.argv.slice(2));
