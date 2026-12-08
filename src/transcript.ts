/**
 * 切片 3 的 transcript 去噪（设计 §7.2、§8.1）：把三宿主的 transcript 读成按时间排列的轮次。
 * 丢掉宿主注入与 ab 自己的输出（防自回声），工具调用压成一行，工具输出只在像报错时留首尾。
 * 只读文件，不脱敏（脱敏在调用方，送模型前与写 L1 前各一次）。
 */
import { CODEX_INJECTED, linesOf } from "./source.ts";
import { SCENES, type Host, type Scene } from "./l2.ts";
import { opencodeParts } from "./opencode.ts";
import { ASSISTANT_CITATIONS, ASSISTANT_QUOTE_MARK, citationComments } from "./extract.ts";
import { allowedTranscript, readTranscript, readTranscriptTail } from "./transcript-file.ts";

export type TurnRole = "user" | "assistant" | "tool";

export interface Turn {
  /** 宿主定位点：pi entry id / claude uuid / codex ordinal。 */
  anchor: string;
  role: TurnRole;
  text: string;
  /** 这一轮的时间（宿主记录的 ISO 时间戳）；没有就缺省。 */
  ts?: string;
  /** 助手轮里模型自己写的文字（原文，不含工具调用行）；只调了工具的轮为空串。 */
  reply?: string;
  /** 已完成的最终回答；进度、工具继续、模型失败的轮不设（缺省即不是最终回答）。 */
  final?: boolean;
}

type Part = string | { call: string };

export interface Cleaned {
  turns: Turn[];
  /** 被剥掉的注入块与 ab 输出数。 */
  stripped: number;
  /** transcript 里记的工作目录（首个出现的），找不到为 null。 */
  cwd: string | null;
  /** Codex 子 agent 会话（guardian 审批、thread_spawn 等）：里面的 user 是另一个 agent，不是用户。 */
  subagent: boolean;
  /**
   * 被委派的 worker 会话（codex exec、Claude 子代理、pi worker 等）：user 轮是父 agent 写的派活提示，不是用户本人的话，
   * 不能当用户原话证据（§21 2026-10-14 价值审计 B）。
   */
  worker: boolean;
  /** Pi 分叉会话沿 parentSession 链解析出的根会话 id；非分叉会话缺省。 */
  root?: string;
  /**
   * 被跳过、但旧版可能已经存成处理进度的锚点 → 它前面最近一个保留下来的轮次（没有为 null）。
   * 目前只有 Claude 压缩摘要（isCompactSummary）：旧版会把它当一轮，处理进度可能正好停在它上面。
   */
  aliases?: Map<string, string | null>;
}

/** 首轮派活的开工标记，允许项目名和其他 brief 参数放在 --worker 前。 */
const WORKER_PROMPT_MARK = /\bab brief(?:[ \t]+\S+)*?[ \t]+--worker\b/;
const T3_WORKER_PREFIX = /^\s*\[T3 Code: (?:the agent in T3 thread "[^"\n]+" sent this message, not the user\.|this message came through T3 Code's tools, not from the user typing in this chat\.)\]/;
/** pi 会话名：pi-worker、pi-worker: xxx、worker。 */
const PI_WORKER_NAME = /^(?:pi-)?worker\b/i;
const HANDOFF_PREFIX = "Context handoff (full_thread_summary):";
const HANDOFF_BOUNDARY = "\n\nUser message:\n";
const REQ_VALUE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const TASK_VALUE = /^[A-Za-z0-9._-]+$/;
const BRIEF_CMD = /\bab[ \t]+brief\b([^\n`'"()（）;；|&。，、]*)/g;

export interface DispatchAttribution {
  req: string;
  task: string;
  scenes: Scene[];
}

export interface DispatchSegment {
  turns: Turn[];
  attribution: DispatchAttribution | null;
}

function stripHandoffSummary(text: string, truncated = false): string | null {
  if (!text.startsWith(HANDOFF_PREFIX)) return text;
  const at = text.lastIndexOf(HANDOFF_BOUNDARY);
  if (at < 0) return truncated ? null : "";
  return text.slice(at + HANDOFF_BOUNDARY.length).trimStart();
}

function stripLeadingSkill(text: string, truncated = false): string | null {
  if (!/^<skill\b/.test(text)) return text;
  const end = text.indexOf("</skill>");
  if (end < 0) return truncated ? null : text;
  return text.slice(end + "</skill>".length).trimStart();
}

function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((c: any) => (typeof c === "string" ? c : typeof c?.text === "string" ? c.text : "")).join("\n");
}

/** 只剥输入开头的请求框、skill 与交接摘要，读头未到任务起点时保留待定。 */
function workerPromptStart(text: string, truncated = false): string | null {
  let prompt = text;
  if (prompt.startsWith("<USER_REQUEST>")) {
    prompt = prompt.slice("<USER_REQUEST>".length).trimStart();
    const instructionsEnd = prompt.indexOf("</t3_code_instructions>");
    if (/^<t3_code_instructions\b/.test(prompt) || (instructionsEnd >= 0 && prompt.includes("<user_request>"))) {
      const request = instructionsEnd < 0 ? -1 : prompt.indexOf("<user_request>", instructionsEnd + "</t3_code_instructions>".length);
      if (request < 0) return truncated ? null : text;
      prompt = prompt.slice(request + "<user_request>".length).trimStart();
    }
  } else if (prompt.startsWith("<user_request>")) {
    prompt = prompt.slice("<user_request>".length).trimStart();
  }
  const afterSkill = stripLeadingSkill(prompt, truncated);
  if (afterSkill === null) return null;
  const afterHandoff = stripHandoffSummary(afterSkill, truncated);
  if (afterHandoff === null) return null;
  return stripLeadingSkill(afterHandoff, truncated);
}

export function isWorkerPrompt(content: string, truncated = false): boolean {
  const text = workerPromptStart(content, truncated);
  return text !== null && (WORKER_PROMPT_MARK.test(text) || T3_WORKER_PREFIX.test(text));
}

function parseDispatchCmd(argsText: string): DispatchAttribution | null {
  const tokens = argsText.trim().split(/\s+/).filter(Boolean);
  let hasWorker = false;
  let req: string | null = null;
  let task: string | null = null;
  let scenes: Scene[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "--worker") {
      hasWorker = true;
      continue;
    }
    const readVal = (flag: string): string | null => {
      if (tok === flag && i + 1 < tokens.length) return tokens[++i];
      if (tok.startsWith(`${flag}=`)) return tok.slice(flag.length + 1);
      return null;
    };
    const r = readVal("--req");
    if (r !== null) { req = r; continue; }
    const t = readVal("--task");
    if (t !== null) { task = t; continue; }
    const s = readVal("--scene");
    if (s !== null) {
      const parts = s.split(",").map((p) => p.trim()).filter(Boolean);
      if (!parts.length || parts.some((p) => !(SCENES as readonly string[]).includes(p))) return null;
      scenes = [...new Set(parts)] as Scene[];
    }
  }
  if (!hasWorker || !req || !task) return null;
  if (!REQ_VALUE.test(req) || req.split("/").some((p) => p === "." || p === "..")) return null;
  if (!TASK_VALUE.test(task) || task === "." || task === "..") return null;
  return { req, task, scenes };
}

/** 从真实用户消息里提取派活标记行（忽略交接摘要和引用行）。 */
function parseDispatchMark(text: string): DispatchAttribution | null {
  const start = workerPromptStart(text, false);
  if (!start) return null;
  for (const line of start.split("\n")) {
    if (/^\s*>/.test(line)) continue;
    for (const m of line.matchAll(BRIEF_CMD)) {
      const parsed = parseDispatchCmd(m[1]);
      if (parsed) return parsed;
    }
  }
  return null;
}

/** 按真实用户消息里的派活标记把会话切成多段，首个标记前不带归属。 */
export function sliceDispatchSegments(turns: Turn[]): DispatchSegment[] {
  const segments: DispatchSegment[] = [];
  let cur: DispatchSegment | null = null;
  for (const t of turns) {
    if (t.role === "user") {
      const attr = parseDispatchMark(t.text);
      if (attr) {
        cur = { turns: [t], attribution: attr };
        segments.push(cur);
        continue;
      }
    }
    if (!cur) {
      cur = { turns: [], attribution: null };
      segments.push(cur);
    }
    cur.turns.push(t);
  }
  return segments;
}

function truncatedPromptIdentity(line: string): true | null {
  const start = /"(?:content|text)"\s*:\s*"/.exec(line);
  const content = start ? line.slice(start.index + start[0].length).replace(/\\"/g, '"').replace(/\\n/g, "\n") : "";
  return isWorkerPrompt(content, true) ? true : null;
}

/** Pi 与 agy 共用首轮判断，身份识别先于正文去噪。 */
function piAgyIdentity(lines: any[]): boolean | null {
  if (lines.some((e) =>
    (e?.type === "session" && e.parentSession) ||
    (e?.type === "session_info" && typeof e.name === "string" && PI_WORKER_NAME.test(e.name.trim())) ||
    (e?.type === "SYSTEM_MESSAGE" && typeof e.content === "string" && AGY_WORKER_BRIEF.test(e.content)),
  )) return true;
  for (const e of lines) {
    if (typeof e === "string") {
      // 读头可能截在首条输入的 JSON 字符串里，只检查这一条，不扫系统提示或后续正文。
      if (!/"type"\s*:\s*"USER_INPUT"/.test(e) && !(/"type"\s*:\s*"message"/.test(e) && /"role"\s*:\s*"user"/.test(e))) continue;
      return truncatedPromptIdentity(e);
    }
    const content = e?.type === "USER_INPUT" ? textOf(e.content)
      : e?.type === "message" && e.message?.role === "user" ? textOf(e.message.content) : null;
    if (content !== null) return isWorkerPrompt(content);
  }
  return null;
}

export function isPiWorker(lines: any[]): boolean {
  return piAgyIdentity(lines) === true;
}

/** Claude 顶层会话与子代理共用首轮判断，与 recall --hook 保持同一判据。 */
function claudeIdentity(lines: any[]): boolean | null {
  if (lines.some((e) => e?.isSidechain === true)) return true;
  for (const e of lines) {
    if (typeof e === "string") {
      if (!/"type"\s*:\s*"user"/.test(e)) continue;
      if (/"isSidechain"\s*:\s*true/.test(e)) return true;
      if (/"isMeta"\s*:\s*true|"isCompactSummary"\s*:\s*true/.test(e)) continue;
      return truncatedPromptIdentity(e);
    }
    if (e?.type !== "user" || e.isMeta || e.isCompactSummary || e.message?.role !== "user") continue;
    const content = textOf(e.message.content).replace(LOCAL_COMMAND_OUTPUT, "");
    if (/^\s*<command-(?:name|message)>/.test(content) || !content.trim()) continue;
    return isWorkerPrompt(content);
  }
  return null;
}

const PI_ROOT_MAX_HOPS = 20;
const PI_HEADER_READ_BYTES = 4096;

function piIdFromRef(ref: string): string | null {
  const m = /_([^_/]+)\.jsonl$/.exec(ref);
  if (m) return m[1];
  if (!ref.includes("/") && !ref.endsWith(".jsonl") && ref.trim()) return ref.trim();
  return null;
}

function readPiSessionHeader(path: string): { id?: string; parentSession?: string } | null {
  try {
    const firstLine = readTranscript(path, PI_HEADER_READ_BYTES).split("\n")[0];
    const parsed = firstLine ? JSON.parse(firstLine) as { type?: unknown; id?: unknown; parentSession?: unknown } : null;
    if (parsed?.type !== "session") return null;
    return {
      ...(typeof parsed.id === "string" && parsed.id.trim() ? { id: parsed.id.trim() } : {}),
      ...(typeof parsed.parentSession === "string" && parsed.parentSession.trim() ? { parentSession: parsed.parentSession.trim() } : {}),
    };
  } catch {
    return null;
  }
}

/** 顺 Pi 分叉会话的 parentSession 链往上解析根会话 id；非分叉会话返回 undefined。 */
function piRootSession(lines: any[], file: string): string | undefined {
  const header = lines.find((e) => e?.type === "session");
  if (!header || typeof header.parentSession !== "string" || !header.parentSession.trim()) return undefined;
  const selfId = typeof header.id === "string" && header.id.trim() ? header.id.trim() : piIdFromRef(file);
  const confined = allowedTranscript("pi", file) !== null;
  const seen = new Set<string>([file]);
  let cur = header.parentSession.trim();
  let lastId: string | undefined;
  for (let hop = 0; hop < PI_ROOT_MAX_HOPS && cur && !seen.has(cur); hop++) {
    seen.add(cur);
    const readable = cur.endsWith(".jsonl") ? (confined ? allowedTranscript("pi", cur) : cur) : null;
    const parsed = readable ? readPiSessionHeader(readable) : null;
    if (!parsed) {
      lastId = piIdFromRef(cur) ?? lastId;
      break;
    }
    lastId = parsed.id ?? piIdFromRef(cur) ?? lastId;
    if (!parsed.parentSession) break;
    cur = parsed.parentSession;
  }
  return lastId && lastId !== selfId ? lastId : undefined;
}

/** Codex：session_meta 的 source 是子 agent 或 exec，或 originator 是 Claude Code / codex_exec。 */
function isCodexWorkerMeta(meta: any): boolean {
  return !!meta && (!!meta.source?.subagent || meta.source === "exec" || meta.originator === "Claude Code" || meta.originator === "codex_exec");
}

/** Codex rollout 的 session_meta.payload.source.subagent 存在即子 agent 会话（§21 2026-10-13）。 */
export function isCodexSubagent(lines: any[]): boolean {
  const meta = lines.find((e) => e?.type === "session_meta");
  return !!meta?.payload?.source?.subagent;
}

const TOOL_KEEP_CHARS = 300;
const TOOL_CALL_CHARS = 200;
const ERRORISH = /exit code:?\s*[1-9]|exit status [1-9]|\berror\b|failed|traceback|exception|ERR_|not found|denied|panic|fatal/i;
const LOCAL_COMMAND_OUTPUT = /<local-command-(stdout|stderr|caveat)>[\s\S]*?(?:<\/local-command-\1>|$)/g;
const INJECTED_BLOCKS = [
  /<(agentbrain(?:-recall)?)(?:\s[^>]*)?>[\s\S]*?<\/\1>/g,
  /<system-reminder>[\s\S]*?(?:<\/system-reminder>|$)/g,
  LOCAL_COMMAND_OUTPUT,
  // 宿主注入的 skill 正文、后台任务通知、Codex app 页面事件、Pi 子代理提示（§21 2026-10-13）
  /<skill\s+name="[^"]*"[^>]*>[\s\S]*?(?:<\/skill>|$)/g,
  /<task-notification>[\s\S]*?(?:<\/task-notification>|$)/g,
  /<external_codex_apps_[a-z_]+>[\s\S]*?(?:<\/external_codex_apps_[a-z_]+>|$)/g,
  /<user-prompt-submit-hook>[\s\S]*?(?:<\/user-prompt-submit-hook>|$)/g,
  /^[ \t]*Subagent updates above\.[ \t]*$/gm,
];
const AB_COMMAND = /(?:^|[\s;&|(`'"])(?:\S*\/)?ab\s+(?:brief|search|get|status|doctor|recall|remember|correct|confirm|archive|capture|work)\b|\bcli\.ts\s+(?:brief|search|get|status|doctor|recall|remember|correct|confirm|archive|capture|work)\b/;

export function isAbCommand(cmd: string): boolean {
  return AB_COMMAND.test(cmd);
}

/** 返回剥掉注入后的文本与剥掉的块数。 */
export function stripInjected(text: string): { text: string; stripped: number } {
  let stripped = 0;
  let out = text.replace(ASSISTANT_CITATIONS, (_m, inner: string) => {
    stripped++;
    return citationComments(inner);
  }).replace(ASSISTANT_QUOTE_MARK, "");
  for (const re of INJECTED_BLOCKS) {
    out = out.replace(re, () => {
      stripped++;
      return "";
    });
  }
  return { text: out.trim(), stripped };
}

/** 按字符数截断，但不从代理对中间切开：切出一个孤立代理后 JSON.stringify 会写出 \udXXX 转义，下游编码直接报 surrogates not allowed。 */
function sliceKeepingPairs(s: string, from: number, to?: number): string {
  const cut = s.slice(from, to).toWellFormed();
  return cut;
}

function compressOutput(output: string, isError: boolean): string {
  const t = output.trim();
  if (!t) return "";
  if (!isError && !ERRORISH.test(t)) return `（工具输出 ${t.length} 字，已省略）`;
  if (t.length <= TOOL_KEEP_CHARS * 2) return t;
  return `${sliceKeepingPairs(t, 0, TOOL_KEEP_CHARS)}\n…\n${sliceKeepingPairs(t, -TOOL_KEEP_CHARS)}`;
}

function callLine(name: string, input: unknown): { line: string; ab: boolean } {
  const o = (input && typeof input === "object" ? input : {}) as Record<string, unknown>;
  let parsed = o;
  if (typeof input === "string") {
    try {
      parsed = JSON.parse(input) as Record<string, unknown>;
    } catch {
      parsed = { command: input };
    }
  }
  const cmd = parsed.command ?? parsed.cmd ?? parsed.script;
  const cmdText = Array.isArray(cmd) ? cmd.join(" ") : typeof cmd === "string" ? cmd : "";
  if (cmdText && isAbCommand(cmdText)) return { line: `调用 ab（agentbrain 自身的命令，已省略）`, ab: true };
  const path = parsed.file_path ?? parsed.path;
  const what = cmdText || (typeof path === "string" ? path : JSON.stringify(parsed));
  return { line: `调用 ${name}: ${sliceKeepingPairs(what, 0, TOOL_CALL_CHARS)}`, ab: false };
}

function blockText(c: unknown): string {
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  return c
    .map((b) => (b && typeof b === "object" && typeof (b as any).text === "string" ? (b as any).text : typeof b === "string" ? b : ""))
    .filter(Boolean)
    .join("\n");
}

class Builder {
  turns: Turn[] = [];
  stripped = 0;
  aliases = new Map<string, string | null>();
  abCalls = new Set<string>();
  push(anchor: string, role: TurnRole, parts: Part[], ts?: unknown, final = false): void {
    const joined = parts.map((p) => (typeof p === "string" ? p : p.call)).filter(Boolean).join("\n");
    const s = stripInjected(joined);
    this.stripped += s.stripped;
    const at = typeof ts === "string" && Number.isFinite(Date.parse(ts)) ? new Date(ts).toISOString() : undefined;
    const reply = role === "assistant" ? { reply: parts.filter((p): p is string => typeof p === "string").join("\n").trim(), ...(final ? { final: true } : {}) } : {};
    if (s.text) this.turns.push({ anchor, role, text: s.text, ...(at ? { ts: at } : {}), ...reply });
  }
  call(id: unknown, name: string, input: unknown): Part {
    const c = callLine(name, input);
    if (c.ab) {
      this.stripped++;
      if (typeof id === "string") this.abCalls.add(id);
    }
    return { call: c.line };
  }
  output(id: unknown, output: string, isError: boolean): string {
    if (typeof id === "string" && this.abCalls.has(id)) {
      this.stripped++;
      return "";
    }
    const s = stripInjected(output);
    this.stripped += s.stripped;
    return compressOutput(s.text, isError);
  }
}

function cwdOf(e: any): string | null {
  if (typeof e?.cwd === "string") return e.cwd;
  if (typeof e?.payload?.cwd === "string") return e.payload.cwd;
  return null;
}

function isClaudeApiError(entry: { isApiErrorMessage?: unknown; message?: { model?: unknown } }): boolean {
  return entry.isApiErrorMessage === true || entry.message?.model === "<synthetic>";
}

function readClaude(lines: any[], b: Builder): void {
  for (const e of lines) {
    if ((e.type !== "user" && e.type !== "assistant") || !e.uuid || e.isMeta || e.isSidechain) continue;
    // 模型调用失败时宿主自己写的提示（如额度用尽 "You've hit your session limit"），不是模型的回答
    if (e.type === "assistant" && isClaudeApiError(e)) continue;
    // 上下文压缩后宿主写进来的摘要（以 user 身份出现，但不是用户的话，内容是前面话题的复述）：不当成新一轮，免得压缩后把前一个话题再抽一遍（§8.6）
    if (e.isCompactSummary === true) {
      b.stripped++;
      b.aliases.set(e.uuid, b.turns.length ? b.turns[b.turns.length - 1].anchor : null);
      continue;
    }
    const content = e.message?.content;
    if (typeof content === "string") {
      b.push(e.uuid, e.type, [content], e.timestamp, e.message?.stop_reason === "end_turn");
      continue;
    }
    if (!Array.isArray(content)) continue;
    const parts: Part[] = [];
    let tool = false;
    for (const c of content) {
      if (!c || typeof c !== "object") continue;
      if (c.type === "text" && typeof c.text === "string") parts.push(c.text);
      else if (c.type === "tool_use") parts.push(b.call(c.id, String(c.name ?? "tool"), c.input));
      else if (c.type === "tool_result") {
        tool = true;
        parts.push(b.output(c.tool_use_id, blockText(c.content), c.is_error === true));
      }
    }
    b.push(e.uuid, tool ? "tool" : e.type, parts, e.timestamp, e.message?.stop_reason === "end_turn");
  }
}

function readCodex(lines: any[], b: Builder): void {
  lines.forEach((e, i) => {
    if (!e.payload) return;
    const anchor = typeof e.ordinal === "number" ? String(e.ordinal) : `L${i}`;
    const p = e.payload;
    if (e.type === "event_msg" && p.type === "task_complete" && !p.error && typeof p.last_agent_message === "string" && p.last_agent_message.trim()) {
      const last = b.turns.at(-1);
      if (last?.role === "assistant" && last.reply === p.last_agent_message.trim()) last.final = true;
      else b.push(anchor, "assistant", [p.last_agent_message], e.timestamp, true);
      return;
    }
    if (e.type !== "response_item") return;
    if (p.type === "message") {
      if (p.role !== "user" && p.role !== "assistant") return;
      const texts = (Array.isArray(p.content) ? p.content : []).map((c: any) => (typeof c?.text === "string" ? c.text : "")).filter(Boolean);
      const kept = p.role === "user" ? texts.filter((t: string) => !CODEX_INJECTED.some((m) => t.trimStart().startsWith(m))) : texts;
      b.stripped += texts.length - kept.length;
      b.push(anchor, p.role, kept, e.timestamp, p.phase === "final_answer");
    } else if (p.type === "function_call" || p.type === "custom_tool_call" || p.type === "local_shell_call") {
      b.push(anchor, "assistant", [b.call(p.call_id, String(p.name ?? "shell"), p.arguments ?? p.input ?? p.action)], e.timestamp);
    } else if (p.type === "function_call_output" || p.type === "custom_tool_call_output") {
      const out = typeof p.output === "string" ? p.output : JSON.stringify(p.output ?? "");
      b.push(anchor, "tool", [b.output(p.call_id, out, false)], e.timestamp);
    }
  });
}

/** Pi 是一棵树：从最后一条记录沿 parentId 回到根，就是当前分支。 */
function readPi(lines: any[], b: Builder): void {
  const byId = new Map<string, any>();
  let leaf: any = null;
  for (const e of lines) {
    if (typeof e.id !== "string") continue;
    byId.set(e.id, e);
    leaf = e;
  }
  const chain: any[] = [];
  const seen = new Set<string>();
  for (let cur = leaf; cur && !seen.has(cur.id); cur = cur.parentId ? byId.get(cur.parentId) : null) {
    seen.add(cur.id);
    chain.push(cur);
  }
  chain.reverse();
  for (const e of chain) {
    if (e.type !== "message" || !e.message) continue;
    const m = e.message;
    if (m.role === "user") b.push(e.id, "user", [blockText(m.content)], e.timestamp);
    else if (m.role === "assistant") {
      const content = Array.isArray(m.content) ? m.content : [m.content];
      const parts = content.map((c: any): Part => {
        if (typeof c === "string") return c;
        if (c?.type === "text") return String(c.text ?? "");
        if (c?.type === "toolCall") return b.call(c.id, String(c.name ?? "tool"), c.arguments);
        return "";
      });
      b.push(e.id, "assistant", parts, e.timestamp, m.stopReason === "stop");
    } else if (m.role === "toolResult") {
      b.push(e.id, "tool", [b.output(m.toolCallId, blockText(m.content), m.isError === true)], e.timestamp);
    }
  }
}

/** agy 用户原话在 <USER_REQUEST> 里；后面的 <ADDITIONAL_METADATA>、<USER_SETTINGS_CHANGE> 等是宿主块。 */
// 贪婪取末个闭标签，尾部只允许宿主块；正文中的同名字面标签不截断请求。
const AGY_USER_REQUEST = /^\s*<USER_REQUEST>([\s\S]*)<\/USER_REQUEST>\s*(?:<([A-Z][A-Z_]*)>[\s\S]*?<\/\2>\s*)*$/;
const AGY_HOST_BLOCK = /<([A-Z][A-Z_]*)>[\s\S]*?<\/\1>/g;
/** 插件在 pm 队列任务里跑 `ab brief --worker`，注入的头带 worker（§7.7），可带 scene 属性。 */
const AGY_WORKER_BRIEF = /<agentbrain project="[^"]*" worker\b/;

function agyUserText(content: unknown): string {
  let text = typeof content === "string" ? content : "";
  const m = AGY_USER_REQUEST.exec(text);
  text = (m ? m[1] : text.replace(AGY_HOST_BLOCK, "")).trim();
  if (text.startsWith("<t3_code_instructions>")) {
    const end = text.indexOf("</t3_code_instructions>");
    const request = end < 0 ? null : /<user_request>([\s\S]*)<\/user_request>\s*<runtime_info>/.exec(text.slice(end + "</t3_code_instructions>".length));
    text = request ? request[1].trim() : "";
  }
  text = (stripHandoffSummary(text, false) ?? "").trim();
  // 只认宿主完成头。Background task completed. 来自 T3 ProviderContinuationService。
  if (/^Delegated task node:delegated-task:\S+(?:[ \t]+\([^\n]*\))?[ \t]+in child thread \S+/.test(text) || /^Background task completed\.(?:\s|$)/.test(text)) return "";
  return text;
}

/** agy 的工具参数：`CommandLine` 当命令、`Path` 当路径；有的值被多包了一层 JSON 字符串。 */
function agyArgs(args: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(args && typeof args === "object" ? args : {})) {
    let val = v;
    if (typeof v === "string" && v.startsWith('"')) {
      try {
        val = JSON.parse(v);
      } catch {
        /* 原样保留 */
      }
    }
    out[k === "CommandLine" ? "command" : k === "Path" ? "path" : k] = val;
  }
  return out;
}

/** agy 每行一步。重复 step_index 按原始行次序编号；工具输出没有 call id，按先进先出配对。 */
function readAgy(lines: any[], b: Builder): void {
  const pending: string[] = [];
  const occurrences = new Map<number, number>();
  let prevStepIndex = -Infinity;
  for (const e of lines) {
    if (typeof e?.step_index !== "number") continue;
    const n = (occurrences.get(e.step_index) ?? 0) + 1;
    occurrences.set(e.step_index, n);
    const anchor = n === 1 ? String(e.step_index) : `${e.step_index}#${n}`;
    if (e.step_index <= prevStepIndex) pending.length = 0;
    prevStepIndex = e.step_index;
    if (e.type === "USER_INPUT") {
      pending.length = 0;
      const text = agyUserText(e.content);
      if (text) b.push(anchor, "user", [text], e.created_at);
      else b.stripped++;
    } else if (e.type === "PLANNER_RESPONSE") {
      const calls: any[] = Array.isArray(e.tool_calls) ? e.tool_calls : [];
      const text = typeof e.content === "string" ? e.content : "";
      const parts: Part[] = [text];
      calls.forEach((c, i) => {
        const id = `${anchor}:${i}`;
        pending.push(id);
        parts.push(b.call(id, String(c?.name ?? "tool"), agyArgs(c?.args)));
      });
      b.push(anchor, "assistant", parts, e.created_at, !calls.length && !!text.trim() && e.status === "DONE");
    } else if (e.type === "GENERIC") {
      b.push(anchor, "tool", [b.output(pending.shift(), typeof e.content === "string" ? e.content : "", !!e.error)], e.created_at);
    } else if (e.type === "SYSTEM_MESSAGE") {
      b.stripped++;
    }
  }
}

/** 文件读不了时抛错，由调用方记为 source_unavailable。 */
export function cleanTranscript(host: Host, file: string): Cleaned {
  if (host === "opencode") {
    const { session, parts } = opencodeParts(file);
    const b = new Builder();
    for (const p of parts) {
      if (p.data.type === "text" && typeof p.data.text === "string") b.push(p.id, p.role, [p.data.text], p.ts, p.final);
      if (p.data.type === "tool" && p.data.state && typeof p.data.state === "object") {
        const state = p.data.state as Record<string, unknown>;
        const name = typeof p.data.tool === "string" ? p.data.tool : "tool";
        b.push(`${p.id}:call`, "assistant", [b.call(p.id, name, state.input)], p.ts);
        const out = typeof state.error === "string" && state.error ? state.error : typeof state.output === "string" ? state.output : "";
        b.push(p.id, "tool", [b.output(p.id, out, state.status === "error")], p.ts);
      }
    }
    const worker = !!session.parent_id || isWorkerPrompt(b.turns.find((t) => t.role === "user")?.text ?? "");
    return { turns: b.turns, stripped: b.stripped, cwd: session.directory, subagent: !!session.parent_id, worker };
  }
  const lines = linesOf(file) as any[];
  const b = new Builder();
  if (host === "agy") {
    readAgy(lines, b);
    return { turns: b.turns, stripped: b.stripped, cwd: null, subagent: false, worker: piAgyIdentity(lines) === true };
  }
  if (host === "claude") readClaude(lines, b);
  else if (host === "codex") readCodex(lines, b);
  else readPi(lines, b);
  let cwd: string | null = null;
  for (const e of lines) {
    cwd = cwdOf(e);
    if (cwd) break;
  }
  const worker =
    host === "claude" ? claudeIdentity(lines) === true
    : host === "codex" ? isCodexWorkerMeta(lines.find((e) => e?.type === "session_meta")?.payload)
    : isPiWorker(lines);
  const root = host === "pi" ? piRootSession(lines, file) : undefined;
  return {
    turns: b.turns,
    stripped: b.stripped,
    cwd,
    subagent: host === "codex" && isCodexSubagent(lines),
    worker,
    ...(root ? { root } : {}),
    ...(b.aliases.size ? { aliases: b.aliases } : {}),
  };
}

/** true 表示宿主信号或首轮阳性标记；false 表示完整首轮无标记；null 表示首轮不完整且无阳性标记。 */
export function workerIdentity(file: string | null | undefined): boolean | null {
  return readWorkerIdentity(file, 16_384);
}

/** 兼容既有 boolean 调用方：只有确定是 worker 才返回 true，读不了仍返回 false。 */
export function isWorkerTranscript(file: string | null | undefined, maxBytes = 16_384): boolean {
  return readWorkerIdentity(file, maxBytes) === true;
}

const TRANSCRIPT_HEAD_MAX_BYTES = 262_144;

function transcriptHasLine(file: string | null | undefined, matches: (line: string) => boolean, matchesTail = matches): boolean {
  if (!file) return false;
  try {
    return readTranscript(file, TRANSCRIPT_HEAD_MAX_BYTES).split("\n").some(matches)
      || readTranscriptTail(file, TRANSCRIPT_HEAD_MAX_BYTES).split("\n").some(matchesTail);
  } catch {
    return false;
  }
}

/** 只认宿主注入行，用户正文里的同名标签不能证明 brief 已注入。 */
export function hasBriefInjected(file: string | null | undefined): boolean {
  return transcriptHasLine(file, (line) => {
    try {
      const entry: unknown = JSON.parse(line);
      return !!entry && typeof entry === "object" && "type" in entry && entry.type === "SYSTEM_MESSAGE"
        && "content" in entry && typeof entry.content === "string" && entry.content.includes("<agentbrain-brief>");
    } catch {
      // 读头可截断最后一行；先确认 type，不能裸搜整份读头。
      return /^\s*\{[^{}]*"type"\s*:\s*"SYSTEM_MESSAGE"/.test(line) && line.includes("<agentbrain-brief>");
    }
  });
}

type SessionDeliveryEvent = "prompt" | "reply" | "delivered" | { failedAt: string | null } | undefined;

function isRecallPrompt(content: string): boolean {
  const prompt = content.trimStart();
  return prompt !== "" && !prompt.startsWith("/");
}

function sessionDeliveryEvent(line: string): SessionDeliveryEvent {
  if (!line.trim()) return;
  let e;
  try {
    e = JSON.parse(line);
  } catch {
    // 读头可能截在本行的正文里。仍需识别行首可见的交付标记。
    const type = /^\s*\{[^{}]*"type"\s*:\s*"(PLANNER_RESPONSE|assistant|SYSTEM_MESSAGE)"/.exec(line)?.[1];
    if (type === "assistant" && /"isApiErrorMessage"\s*:\s*true|"model"\s*:\s*"<synthetic>"/.test(line)) return { failedAt: null };
    if (type === "assistant" || type === "PLANNER_RESPONSE") return "reply";
    if (type === "SYSTEM_MESSAGE" && line.includes("<agentbrain-prefs>")) return "delivered";
    return;
  }
  if (!e || typeof e !== "object") return;
  if (e.type === "SYSTEM_MESSAGE" && typeof e.content === "string" && e.content.includes("<agentbrain-prefs>")) return "delivered";
  if (e.type === "custom_message" && e.customType === "agentbrain-recall") return "delivered";
  if (e.type === "assistant" && isClaudeApiError(e)) {
    const failedAt = typeof e.timestamp === "string" ? Date.parse(e.timestamp) : NaN;
    return { failedAt: Number.isFinite(failedAt) ? new Date(failedAt).toISOString() : null };
  }
  if (e.type === "assistant" || e.type === "PLANNER_RESPONSE") return "reply";
  if (e.type === "USER_INPUT") return isRecallPrompt(agyUserText(e.content)) ? "prompt" : undefined;
  if (e.type === "user" && !e.isMeta && !e.isCompactSummary) {
    const content = textOf(e.message?.content).replace(LOCAL_COMMAND_OUTPUT, "");
    if (!/^\s*<command-(?:name|message)>/.test(content) && isRecallPrompt(content)) return "prompt";
    return;
  }
  const message = e.type === "message" ? e.message : e.type === "response_item" && e.payload?.type === "message" ? e.payload : undefined;
  if (message?.role === "assistant") return "reply";
  if (message?.role !== "user") return;
  const content = textOf(message.content);
  if (e.type === "response_item" && CODEX_INJECTED.some((mark) => content.trimStart().startsWith(mark))) return;
  if (isRecallPrompt(content)) return "prompt";
}

/** 首轮状态取转写证据。尾部可能缺用户行，保留对有效助手回复的兜底。 */
export function sessionDeliveryProgress(file: string | null | undefined): { seeded: boolean; retryAfter?: string | null } {
  if (file?.startsWith("opencode://")) {
    try {
      const turns = cleanTranscript("opencode", file).turns;
      const firstPrompt = turns.findIndex((turn) => turn.role === "user" && isRecallPrompt(turn.text));
      return { seeded: firstPrompt >= 0 && turns.slice(firstPrompt + 1).some((turn) => turn.role === "assistant") };
    } catch {
      return { seeded: false };
    }
  }
  let seenNonSlashUser = false;
  let retryAfter: string | null | undefined;
  const scan = (line: string, location: "head" | "tail"): boolean => {
    const event = sessionDeliveryEvent(line);
    if (event === "prompt") seenNonSlashUser = true;
    if (event === "delivered") return true;
    if (!seenNonSlashUser && location === "head") return false;
    if (typeof event === "object") retryAfter = event.failedAt;
    return event === "reply";
  };
  const seeded = transcriptHasLine(file, (line) => scan(line, "head"), (line) => scan(line, "tail"));
  return { seeded, retryAfter };
}

function readWorkerIdentity(file: string | null | undefined, maxBytes: number): boolean | null {
  if (!file) return null;
  if (file.startsWith("opencode://")) {
    try {
      const cleaned = cleanTranscript("opencode", file);
      return cleaned.worker ? true : cleaned.turns.some((t) => t.role === "user") ? false : null;
    } catch {
      return null;
    }
  }
  let raw: string;
  try {
    raw = readTranscript(file, maxBytes);
  } catch {
    return null;
  }
  const parseHead = (text: string): any[] => text.split("\n").filter(Boolean).map((l) => {
    try {
      return JSON.parse(l);
    } catch {
      return l;
    }
  });
  const head = parseHead(raw);
  if (head.some((e) => e?.isSidechain === true)) return true;
  const meta = head.find((e) => e?.type === "session_meta");
  if (meta) return isCodexWorkerMeta(meta.payload);
  // Codex 元数据常超出读头，阴性也已确认，不能落到 Pi 的正文匹配。
  if (/^\{"(?:timestamp|type)"[^\n]*"session_meta"/.test(raw)) {
    return /"originator"\s*:\s*"(?:Claude Code|codex_exec)"/.test(raw) || /"source"\s*:\s*(?:"exec"|\{\s*"subagent")/.test(raw);
  }
  const expandWith = (detect: (entries: any[]) => boolean | null): boolean | null => {
    const id = detect(head);
    if (id !== null) return id;
    try {
      return detect(parseHead(readTranscript(file, TRANSCRIPT_HEAD_MAX_BYTES)));
    } catch {
      return null;
    }
  };
  // Claude 顶层会话同样需要按首轮用户消息跑 isWorkerPrompt，超长首轮扩读到同一上限。
  const isClaude = head.some((e) =>
    (typeof e === "string" && /"type"\s*:\s*"(?:user|assistant|system|queue-operation|derived-from)"/.test(e)) ||
    (typeof e === "object" && e !== null && (e.type === "user" || e.type === "assistant" || e.type === "queue-operation" || e.type === "derived-from" || "isSidechain" in e)),
  );
  if (isClaude) return expandWith(claudeIdentity);
  const piAgy = head.some((e) => {
    const type = typeof e === "string" ? /"type"\s*:\s*"([^"]+)"/.exec(e)?.[1] : e?.type;
    return /^(?:session|session_info|message|USER_INPUT|SYSTEM_MESSAGE|PLANNER_RESPONSE|GENERIC)$/.test(type);
  });
  if (piAgy) return expandWith(piAgyIdentity);
  return head.some((e) =>
    e?.type === "response_item" && e.payload?.type === "message" && e.payload?.role === "user",
  ) ? false : null;
}
