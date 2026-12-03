// agentbrain 接 Antigravity CLI（agy）的钩子脚本，SessionStart、PreInvocation 和 Stop 都调它。
// agy 从 stdin 给驼峰 JSON（hookEventName、conversationId、cwd、lastUserInput …），从 stdout 读
// {"injectSteps":[{"systemMessage":{"systemMessage":"…"}}]}。任何失败都回答 {}，不挡 agy。
import { execFileSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { execFailure, hookPath, recordHookError } from "./hook-errors.ts";

const AB = process.env.AGENTBRAIN_AB || join(homedir(), ".local/bin/ab");
const deadline = performance.now() + 8000;
const logError = (hook, reason, detail) => recordHookError({ host: "agy", event: hook.hookEventName, session_id: hook.conversationId }, reason, detail);

// IDE 没开工作区时 agy 给的 cwd 可能不存在：召回子进程改起在家目录（stdin 仍给原 cwd，只出全局记忆），登记跳过。
function runDir(cwd) {
  try { return !cwd || statSync(cwd).isDirectory() ? cwd : homedir(); } catch { return homedir(); }
}

function ab(args, hook, env, input = "") {
  const timeout = Math.min(5000, Math.floor(deadline - performance.now()));
  if (timeout <= 0) {
    logError(hook, "timeout", `${args[0]} 耗尽钩子时间`);
    return "";
  }
  try {
    return execFileSync(process.execPath, [AB, ...args], { cwd: runDir(hook.cwd), env, input, encoding: "utf8", timeout, stdio: ["pipe", "pipe", "ignore"] }).trim();
  } catch (e) {
    const { reason, detail } = execFailure(e);
    logError(hook, reason, `${args[0]}：${detail}`);
    return "";
  }
}

function readAbReply(raw, hook) {
  if (!raw) return;
  try {
    const reply = JSON.parse(raw);
    if (reply && typeof reply === "object" && !Array.isArray(reply)) return reply;
  } catch { /* 账本只记阶段，避免记录回包原文。 */ }
  logError(hook, "bad_json", "recall 返回无效 JSON 对象");
}
const inject = (text) => (text ? { injectSteps: [{ systemMessage: { systemMessage: text } }] } : {});
const readMarker = (file) => existsSync(file) ? readFileSync(file, "utf8") : "";

function appRoot(hook) {
  const fromTranscript = typeof hook.transcriptPath === "string" && /^(.*)\/brain\/[^/]+\/\.system_generated\/logs\/transcript(?:_full)?\.jsonl$/.exec(hook.transcriptPath)?.[1];
  const acp = process.env.GEMINI_HOME && join(process.env.GEMINI_HOME, "antigravity-acp");
  const root = fromTranscript || process.env.ANTIGRAVITY_APP_DATA_DIR || (acp && existsSync(acp) ? acp : "");
  return root && existsSync(root) ? realpathSync(root) : root;
}

// prompt seen 只控制 capture 和偏好；brief pending 可以在同一轮工具循环中重试。
function recall(hook, root, env) {
  const prompt = hook.lastUserInput;
  if (typeof prompt !== "string" || !prompt || !hook.conversationId) return { text: "" };
  const data = process.env.PLUGIN_DATA || join(tmpdir(), "agentbrain-agy");
  const sessionKey = createHash("sha1").update(root + "\0" + hook.conversationId).digest("hex");
  const seenFile = join(data, "seen", sessionKey), briefFile = join(data, "briefs", sessionKey);
  const promptKey = createHash("sha1").update(prompt).digest("hex");
  const isNewPrompt = readMarker(seenFile) !== promptKey;
  const isDone = readMarker(briefFile) === "done";
  if (!isNewPrompt && isDone) return { text: "" };
  if (!isDone) {
    mkdirSync(join(data, "briefs"), { recursive: true });
    writeFileSync(briefFile, "pending");
  }
  if (isNewPrompt) {
    mkdirSync(join(data, "seen"), { recursive: true });
    writeFileSync(seenFile, promptKey);
    capture(hook, "UserPromptSubmit", env);
  }
  const raw = ab(["recall", "--hook"], hook, env, JSON.stringify({ prompt, cwd: hook.cwd, session_id: hook.conversationId, transcript_path: hook.transcriptPath, want_session_state: true }));
  const reply = readAbReply(raw, hook);
  const session = reply?.agentbrain?.session;
  const additionalContext = isNewPrompt && reply?.hookSpecificOutput?.additionalContext;
  const context = typeof additionalContext === "string" ? additionalContext : "";
  let briefText = "";
  if (session?.brief_present === true) writeFileSync(briefFile, "done");
  else if (!isDone && typeof session?.worker === "boolean") {
    const out = ab(session.worker ? ["brief", "--worker"] : ["brief"], hook, env);
    if (out) briefText = `<agentbrain-brief>\n${out}\n</agentbrain-brief>`;
  }
  return { text: [briefText, context].filter(Boolean).join("\n"), doneFile: briefText ? briefFile : null };
}

// Stop 且不再继续时按 SessionEnd 登记，ab 会拉起分离的 ab work --session。
function capture(hook, event, env) {
  if (!hook.conversationId || runDir(hook.cwd) !== hook.cwd) return;  // 目录不存在判不出项目，交给 sweep 扫描
  ab(["capture", "--hook", "--host", "agy"], hook, env, JSON.stringify({ session_id: hook.conversationId, transcript_path: hook.transcriptPath, cwd: hook.cwd, hook_event_name: event }));
}

function readHook() {
  const hook = JSON.parse(readFileSync(0, "utf8"));
  if (!hook || typeof hook !== "object" || Array.isArray(hook)) throw new SyntaxError();
  return hook;
}

function runHook(hook) {
  if (process.env.AGENTBRAIN_REVIEWER || !hook.conversationId) return { text: "" };
  const isRecall = hook.hookEventName === "PreInvocation" && typeof hook.lastUserInput === "string" && hook.lastUserInput;
  const isStop = hook.hookEventName === "Stop" && hook.continuationActive !== true;
  if (!isRecall && !isStop) return { text: "" };
  try {
    accessSync(resolve(hook.cwd || process.cwd(), AB), constants.R_OK);
  } catch (e) {
    logError(hook, e.code === "ENOENT" ? "missing_ab" : "exception", "ab 入口无法读取");
    return { text: "" };
  }
  const root = appRoot(hook);
  const env = { ...process.env, PATH: hookPath(), ANTIGRAVITY_CONVERSATION_ID: hook.conversationId, ...(root ? { ANTIGRAVITY_APP_DATA_DIR: root } : {}) };
  if (isRecall) return recall(hook, root, env);
  capture(hook, "SessionEnd", env);
  return { text: "" };
}

let hook = { hookEventName: process.argv[2] };
let result = { text: "" };
try {
  hook = readHook();
  result = runHook(hook);
} catch (e) {
  if (e instanceof SyntaxError) logError(hook, "bad_json", "AGY 钩子输入无效 JSON 对象");
  else logError(hook, "exception", "AGY 钩子执行异常");
}
// 同步输出成功后才提交 done，避免输出失败却提前阻止下一次注入。
writeFileSync(1, JSON.stringify(inject(result.text)));
if (result.doneFile) {
  try { writeFileSync(result.doneFile, "done"); } catch { logError(hook, "exception", "保存已注入标记失败"); }
}
