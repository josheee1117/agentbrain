/**
 * Pi 接线：每轮召回（before_agent_start）+ 切片 3 会话登记（before_agent_start / session_shutdown）
 * + 话题结束触发（§8.6）：session_before_compact 时登记一个话题边界（ab 的开关关着时 ab 什么都不做）
 * + 底部状态栏与 /ab 命令（§11.7）。
 * 只调用 ab，不读记忆库。文件名沿用切片 2，已有的符号链接不用改。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { BeforeAgentStartEventResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { execFailure, hookPath, recordHookError, type HookReason } from "../agy/hook-errors.ts";

const TIMEOUT_MS = 5000;
const SHUTDOWN_TIMEOUT_MS = 3000;
/** 状态栏待办数的刷新超时；超时保留上一次的值（§11.7）。 */
export const STATUS_TIMEOUT_MS = 3000;
const COMMAND_TIMEOUT_MS = 15000;
export const STATUS_KEY = "agentbrain";
const CAPTURE_EVENTS = { before_agent_start: "UserPromptSubmit", session_shutdown: "SessionEnd", session_before_compact: "PreCompact" } as const;
type HookEvent = keyof typeof CAPTURE_EVENTS;
// 宿主 PATH 不一定有 ab 和 Node ≥ 24（integrations/README.md）。本机装法存在时用绝对路径，否则退回 PATH。
const NODE = ["/opt/homebrew/bin/node", "/usr/local/bin/node"].find(existsSync);
const AB = join(homedir(), ".local/bin/ab");
const hasLocalAb = existsSync(AB);
if (hasLocalAb) process.env.PATH = hookPath();
const CMD: [string, string[]] = hasLocalAb ? [NODE ?? process.execPath, [AB]] : ["ab", []];

/** ab 调用结果：出错和"没输出"分开（以前出错也当空字符串，状态栏分不出没命中还是坏了）。 */
export type AbResult = { ok: true; out: string } | { ok: false; reason: "timeout" | "missing" | "exit" };
export type Runner = (args: string[], input: object, timeout: number, cwd?: string) => Promise<AbResult>;

/** execFile 的错误归类：找不到命令 / 超时被杀 / 其余（非零退出、输出超限等）。 */
export function classifyExecError(err: unknown): "timeout" | "missing" | "exit" {
  const { reason } = execFailure(err);
  return reason === "missing_ab" ? "missing" : reason;
}

let lastExecDetail = "";

function killDetached(pid: number | undefined): void {
  if (!pid) return;
  try { process.kill(-pid, "SIGKILL"); } catch { try { process.kill(pid, "SIGKILL"); } catch {} }
}

function launchHook(cmd: [string, string[]], args: string[], input: object, cwd?: string): ChildProcess | undefined {
  const safeCwd = cwd && existsSync(cwd) ? cwd : undefined;
  const env = { ...process.env, PATH: hookPath() };
  const isShutdownCapture = args[0] === "capture"
    && (input as { hook_event_name?: unknown })?.hook_event_name === "SessionEnd"
    && existsSync(cmd[0]);
  if (isShutdownCapture) {
    if (cmd[1][0] && !existsSync(cmd[1][0])) return;
    // The shell exits before capture finishes, so the capture process leaves Pi's process tree.
    return spawn("/bin/sh", ["-c", 'printf "%s" "$AB_HOOK_JSON" | "$0" "$@" >/dev/null 2>&1 &', cmd[0], ...cmd[1], ...args], {
      cwd: safeCwd, detached: true, stdio: ["ignore", "ignore", "ignore"],
      env: { ...env, AB_HOOK_JSON: JSON.stringify(input) },
    });
  }
  return spawn(cmd[0], [...cmd[1], ...args], { cwd: safeCwd, detached: true, stdio: ["pipe", "pipe", "ignore"], env });
}

function watchHook(child: ChildProcess, finish: (result: AbResult, detail?: string) => void): void {
  const chunks: Buffer[] = [];
  let total = 0;
  child.stdout?.on("data", (chunk: Buffer) => {
    total += chunk.length;
    if (total > 1024 * 1024) { killDetached(child.pid); finish({ ok: false, reason: "exit" }, "stdout 超限"); return; }
    chunks.push(chunk);
  });
  child.on("error", (err) => finish({ ok: false, reason: classifyExecError(err) }, execFailure(err).detail));
  child.on("close", (code, signal) => finish(
    code === 0 && !signal ? { ok: true, out: Buffer.concat(chunks).toString("utf8") } : { ok: false, reason: "exit" },
    `exit=${code ?? "null"} signal=${signal ?? "none"}`,
  ));
}

export function makeExecRunner(cmd: [string, string[]]): Runner {
  return (args, input, timeout, cwd) =>
    new Promise((resolve) => {
      let done = false;
      let childPid: number | undefined;
      const finish = (r: AbResult, detail = "") => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (!r.ok) lastExecDetail = detail;
        resolve(r);
      };
      const timer = setTimeout(() => { killDetached(childPid); finish({ ok: false, reason: "timeout" }, "ab 子进程超时"); }, timeout);
      try {
        const child = launchHook(cmd, args, input, cwd);
        if (!child) return finish({ ok: false, reason: "missing" }, "ENOENT");
        childPid = child.pid;
        watchHook(child, finish);
        child.stdin?.on("error", () => {});
        child.stdin?.end(JSON.stringify(input));
      } catch (err) {
        finish({ ok: false, reason: classifyExecError(err) }, execFailure(err).detail);
      }
    });
}

export const execRunner: Runner = makeExecRunner(CMD);

/** Pi 的会话管理器。getSessionFile 为空即 inMemory 会话（子代理），按 ephemeral 登记（§9.5）。 */
type SessionCtx = { sessionManager?: { getSessionFile?(): string | undefined; getSessionId?(): string | undefined } };
type UiCtx = { ui?: { setStatus?(key: string, text: string | undefined): void; notify?(m: string, t?: "info" | "warning" | "error"): void } };

export type RecallState = { error: "timeout" | "missing" | "exit" } | null;
export type Todo = { review: number; work_failed: number } | null;

/** 状态栏文字。值为 0 的段不显示；pi-cc-extensions 会剥掉颜色，所以状态只靠文字和 ⚠ 区分。 */
export function renderStatus(recall: RecallState, todo: Todo): string {
  const parts: string[] = [];
  if (recall && "error" in recall) {
    parts.push(recall.error === "missing" ? "⚠ ab 不可用" : recall.error === "timeout" ? "🧠 ab ⚠ 召回超时" : "🧠 ab ⚠ 召回出错");
  } else {
    parts.push("🧠 ab");
  }
  if (todo?.review) parts.push(`待确认 ${todo.review}`);
  if (todo?.work_failed) parts.push(`⚠ 抽取失败 ${todo.work_failed}`);
  return parts.join(" · ");
}

function parseTodo(r: AbResult): Todo {
  if (!r.ok) return null;
  try {
    const j = JSON.parse(r.out) as { review?: unknown; work_failed?: unknown };
    if (typeof j.review !== "number" || typeof j.work_failed !== "number") return null;
    return { review: j.review, work_failed: j.work_failed };
  } catch {
    return null;
  }
}

/** 会话工作目录：Pi 的 ctx.cwd（resume 别的目录的会话时与进程 cwd 不同），没有再退回进程 cwd。 */
function cwdOf(ctx: unknown): string {
  const c = (ctx as { cwd?: unknown } | undefined)?.cwd;
  return typeof c === "string" && c ? c : process.cwd();
}

function isSubagent(ctx: unknown): boolean {
  // 异步回调拿到的 ctx 可能已被 newSession/reload 换掉，再读就抛；状态栏只是展示，按主会话处理。
  try {
    return !(ctx as SessionCtx | undefined)?.sessionManager?.getSessionFile?.();
  } catch {
    return false;
  }
}

function recallContent(out: string): string | undefined {
  if (!out.trim()) return;
  const parsed = JSON.parse(out) as { hookSpecificOutput?: { additionalContext?: unknown } };
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new SyntaxError();
  const content = parsed.hookSpecificOutput?.additionalContext;
  return typeof content === "string" ? content : undefined;
}

export function createExtension(raw: Runner) {
  // runner 契约是只 resolve；万一抛错或 reject，也按"出错"处理，不让宿主这一轮失败
  const run: Runner = (args, input, timeout, cwd) =>
    Promise.resolve()
      .then(() => raw(args, input, timeout, cwd))
      .catch((): AbResult => ({ ok: false, reason: "exit" }));
  return function (pi: ExtensionAPI) {
    let recallState: RecallState = null;
    let todo: Todo = null;

    const paint = (ctx: unknown) => {
      if (isSubagent(ctx)) return; // 子代理不设状态
      try {
        (ctx as UiCtx | undefined)?.ui?.setStatus?.(STATUS_KEY, renderStatus(recallState, todo));
      } catch {
        // 状态栏只是展示，失败不影响召回
      }
    };
    /** 后台刷新待办数；失败或超时保留旧值。 */
    const refreshTodo = (ctx: unknown): Promise<void> => {
      if (isSubagent(ctx)) return Promise.resolve();
      return run(["status", "--line"], {}, STATUS_TIMEOUT_MS, cwdOf(ctx)).then((r) => {
        const next = parseTodo(r);
        if (next) todo = next;
        paint(ctx);
      });
    };

    const hookFailure = (ctx: unknown, event: string, sessionId: string | null, error: NonNullable<RecallState>["error"], detail: string, reason: HookReason = error === "missing" ? "missing_ab" : error) => {
      recordHookError({ host: "pi", event, session_id: sessionId }, reason, detail);
      recallState = { error };
      paint(ctx);
    };

    const readSession = (ctx: unknown, event: HookEvent) => {
      try {
        const sm = (ctx as SessionCtx | undefined)?.sessionManager;
        return { session_id: sm?.getSessionId?.() ?? null, transcript_path: sm?.getSessionFile?.() ?? null, cwd: cwdOf(ctx) };
      } catch {
        hookFailure(ctx, event, null, "exit", "读取 Pi 会话坐标失败", "exception");
      }
    };

    const activeSessions = new Set<string>();

    const capture = async (event: HookEvent, ctx: unknown, timeout: number) => {
      const coords = readSession(ctx, event);
      if (!coords) return;
      if (event === "before_agent_start" && coords.session_id) activeSessions.add(coords.session_id);
      if (event !== "before_agent_start") {
        const hasTranscript = !!coords.transcript_path && existsSync(coords.transcript_path);
        if (!coords.session_id || (!activeSessions.has(coords.session_id) && !hasTranscript)) return;
      }
      lastExecDetail = "";
      const r = await run(["capture", "--hook", "--host", "pi"], {
        ...coords, ephemeral: !coords.transcript_path, hook_event_name: CAPTURE_EVENTS[event],
      }, timeout, coords.cwd);
      if (!r.ok) hookFailure(ctx, event, coords.session_id, r.reason, lastExecDetail ? `ab capture 调用失败 (${lastExecDetail})` : "ab capture 调用失败");
    };

    const recall = async (prompt: string, ctx: unknown): Promise<BeforeAgentStartEventResult | undefined> => {
      const event = "before_agent_start";
      const coords = readSession(ctx, event);
      if (!coords) return;
      const r = await run(["recall", "--hook"], { prompt, ...coords }, TIMEOUT_MS, coords.cwd);
      if (!r.ok) {
        hookFailure(ctx, event, coords.session_id, r.reason, "ab recall 调用失败");
        return;
      }
      let content: string | undefined;
      try { content = recallContent(r.out); } catch {
        hookFailure(ctx, event, coords.session_id, "exit", "recall 返回无效 JSON 对象", "bad_json");
        return;
      }
      recallState = null;
      paint(ctx);
      if (content) return { message: { customType: "agentbrain-recall", content, display: false } };
    };

    const showStatus = async (ctx: unknown) => {
      const ui = (ctx as UiCtx | undefined)?.ui;
      const r = await run(["status"], {}, COMMAND_TIMEOUT_MS, cwdOf(ctx));
      if (!r.ok) {
        ui?.notify?.(r.reason === "missing" ? "ab 不可用：找不到 ab 命令" : r.reason === "timeout" ? "ab status 超时" : "ab status 出错", "error");
        return;
      }
      ui?.notify?.(`${renderStatus(recallState, todo)}\n\n${r.out.trimEnd()}`, "info");
      void refreshTodo(ctx);
    };

    pi.on("session_start", async (_e, ctx) => {
      paint(ctx);
      void refreshTodo(ctx);
    });
    pi.on("before_agent_start", async (e, ctx) => {
      void capture("before_agent_start", ctx, TIMEOUT_MS);
      // 扩展发起的轮次没有用户原话，跳过召回。
      if ((e as { messageType?: string }).messageType !== "custom") return recall(e.prompt, ctx);
    });
    pi.on("agent_end", (_e, ctx) => { void refreshTodo(ctx); });
    pi.on("session_shutdown", (_e, ctx) => capture("session_shutdown", ctx, SHUTDOWN_TIMEOUT_MS));
    // 后台登记，压缩照常继续。
    pi.on("session_before_compact", (_e, ctx) => { void capture("session_before_compact", ctx, TIMEOUT_MS); });
    pi.registerCommand("ab", {
      description: "agentbrain 状态：召回、待确认、后台抽取（ab status）",
      handler: (_args, ctx) => showStatus(ctx),
    });
  };
}

export default createExtension(execRunner);
