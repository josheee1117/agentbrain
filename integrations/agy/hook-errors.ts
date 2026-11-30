import { appendFileSync, closeSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

const HOSTS = ["agy", "pi", "claude", "codex", "unknown"] as const;
const REASONS = ["missing_node", "missing_ab", "timeout", "exit", "bad_json", "exception"] as const;
const LOG = "hook-errors.jsonl";
const MAX_BYTES = 262_144;
const KEEP_BYTES = 131_072;
const SYSTEM_BINS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] as const;
const SYSTEM_SET = new Set<string>(SYSTEM_BINS);

export type HookHost = (typeof HOSTS)[number];
export type HookReason = (typeof REASONS)[number];
export type HookSite = { host: HookHost; event: string; session_id?: unknown };
type HookError = { ts: string; host: HookHost; event: string; session_id: string | null; reason: HookReason; detail: string };

export function agentbrainHome(): string {
  return process.env.AB_HOME || process.env.AGENTBRAIN_HOME || join(homedir(), ".agentbrain");
}

export function hookPath(): string {
  const custom = (process.env.PATH ?? "").split(":").filter((dir) => dir && !SYSTEM_SET.has(dir));
  return [...new Set([
    ...custom, join(homedir(), ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin", ...SYSTEM_BINS,
  ])].join(":");
}

export function execFailure(error: unknown): { reason: "missing_ab" | "timeout" | "exit"; detail: string } {
  const e = error as { code?: unknown; status?: unknown; signal?: unknown; killed?: boolean } | null;
  if (e?.code === "ENOENT") return { reason: "missing_ab", detail: "找不到 ab" };
  if (e?.code === "ETIMEDOUT" || (e?.killed && e.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")) {
    return { reason: "timeout", detail: "ab 子进程超时" };
  }
  const code = typeof e?.status === "number" ? e.status : (e?.signal ?? e?.code);
  const tag = typeof code === "number" || (typeof code === "string" && /^[A-Z][A-Z_0-9]{1,40}$/.test(code)) ? ` ${code}` : "";
  return { reason: "exit", detail: `ab 子进程退出${tag}` };
}

function compact(file: string, size: number): void {
  const fd = openSync(file, "r");
  const bytes = Buffer.alloc(KEEP_BYTES);
  let read: number;
  try { read = readSync(fd, bytes, 0, bytes.length, size - bytes.length); } finally { closeSync(fd); }
  const tail = bytes.subarray(0, read);
  const first = tail.indexOf(10), last = tail.lastIndexOf(10);
  const temp = `${file}.${randomUUID()}`;
  try {
    writeFileSync(temp, first < last ? tail.subarray(first + 1, last + 1) : "", { mode: 0o600 });
    renameSync(temp, file);
  } finally {
    rmSync(temp, { force: true });
  }
}

function label(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9_.:-]{1,160}$/.test(value) ? value : null;
}

// 摘要只接受调用方给的阶段和错误码。不要传 stderr、异常原文、输入或命令行。
export function recordHookError(site: HookSite, reason: HookReason, detail: string): void {
  try {
    const root = agentbrainHome();
    const file = join(root, LOG);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    const size = statSync(file, { throwIfNoEntry: false })?.size ?? 0;
    if (size > MAX_BYTES) compact(file, size);
    const row: HookError = {
      ts: new Date().toISOString(), host: site.host, event: label(site.event) ?? "unknown",
      session_id: label(site.session_id), reason, detail: detail.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").slice(0, 240),
    };
    appendFileSync(file, JSON.stringify(row) + "\n", { mode: 0o600 });
  } catch {
    // 钩子账本尽力写入，宿主继续执行。
  }
}

function parseRow(line: string): HookError | undefined {
  try {
    const row = JSON.parse(line) as HookError;
    if (typeof row?.ts !== "string" || !HOSTS.includes(row.host) || !REASONS.includes(row.reason)) return;
    if (!label(row.event) || !(row.session_id === null || label(row.session_id))) return;
    if (typeof row.detail !== "string" || row.detail.length > 240 || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(row.detail)) return;
    return row;
  } catch { /* 略过损坏的单行。 */ }
}

export function recentHookErrors(root: string, now: Date): { file: string; rows: HookError[] } {
  const file = join(root, LOG);
  let data: string;
  try { data = readFileSync(file, "utf8"); } catch { return { file, rows: [] }; }
  const since = now.getTime() - 86_400_000;
  const rows = data.split("\n").map(parseRow).filter((row): row is HookError => row !== undefined && Date.parse(row.ts) >= since);
  return { file, rows };
}
