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
  | { k: "user"; ts: string | null }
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
      if (text && stripInjected(text).text) events.push({ k: "user", ts });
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
      if (text && stripInjected(text).text) events.push({ k: "user", ts });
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
        if (kept.length && stripInjected(kept.join("\n")).text) events.push({ k: "user", ts });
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
      if (agyUserText(e.content)) events.push({ k: "user", ts });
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

export function parseSession(meta: SessionMeta, text: string): { actions: Action[]; answers: Answer[] } {
  const lines = jsonLines(text);
  const { events, cwd: fileCwd } =
    meta.host === "claude" ? claudeEvents(lines) : meta.host === "pi" ? piEvents(lines) : meta.host === "codex" ? codexEvents(lines) : agyEvents(lines);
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
    },
  });
  if (!values.home) throw new Error("缺 --home <正式库副本目录>");
  const since = values.since!;
  if (cmd === "index") {
    cmdIndex({ home: values.home, out: values.out ?? defaultOut(), since });
    return;
  }
  if (!values.out) throw new Error("缺 --out <index 产物目录>");
  if (cmd === "violations") cmdViolations({ home: values.home, out: values.out, since, sample: Number(values.sample), seed: Number(values.seed) });
  else if (cmd === "brief-stats") cmdBriefStats({ home: values.home, out: values.out, since });
  else throw new Error(`未知子命令 ${cmd ?? ""}；可用：index | violations | brief-stats`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main(process.argv.slice(2));
