/**
 * 用前核对（§21 2026-10-14，参考 Copilot 的 citation 校验）：按代码核验过的条目在召回时便宜地重查引文——
 * 文件还在、核对过的片段还在文件里（行号可漂移）。只读文件，不调 git、不调模型；超出时间预算或任何意外都按"没问题"放行。
 */
import { readFileSync, statSync } from "node:fs";
import { RepoEscape, RepoTools } from "./codeverify.ts";
import type { CodeRef } from "./l2.ts";
import { sanitize } from "./sanitize.ts";

/** 每次召回花在核对上的总预算（毫秒）。用完后剩下的引文不查，视为通过。 */
export const CITE_CHECK_BUDGET_MS = 5;
const MAX_FILE_BYTES = 1_000_000;
const norm = (s: string) => s.replace(/\s+/g, " ").trim();

/** 一条引文的核对结果：present=还在、changed=已变、unchecked=没法判断（commit 引文、超预算、读不了，fail-open）。 */
export type CitationState = "present" | "changed" | "unchecked";

/**
 * 逐条引文核对，沿用同一个时间预算 deadline：超出预算后剩下的都算 unchecked（只列位置，不下结论）。
 * 只读文件，不调 git、不调模型；任何意外按 unchecked 放行。
 */
export function citationStates(root: string, refs: readonly CodeRef[], deadline: number, now: () => number = () => performance.now()): CitationState[] {
  let tools: RepoTools;
  try {
    tools = new RepoTools(root);
  } catch {
    return refs.map(() => "unchecked");
  }
  const out: CitationState[] = [];
  let expired = false;
  for (const ref of refs) {
    if (expired || now() > deadline) {
      expired = true;
      out.push("unchecked");
      continue;
    }
    if (!("path" in ref)) {
      out.push("unchecked"); // commit 引文要调 git，太慢，不在读路径查
      continue;
    }
    try {
      let abs: string;
      try {
        abs = tools.resolve(ref.path);
      } catch (e) {
        out.push(e instanceof RepoEscape && e.message.startsWith("路径不存在") ? "changed" : "unchecked");
        continue;
      }
      const st = statSync(abs);
      if (!st.isFile()) {
        out.push("changed");
        continue;
      }
      if (st.size > MAX_FILE_BYTES) {
        out.push("unchecked");
        continue;
      }
      const raw = readFileSync(abs, "utf8");
      if (norm(raw).includes(ref.quote)) {
        out.push("present");
        continue;
      }
      // 引文入库前脱敏过；原文不含时再按脱敏后的文本比一次
      if (now() > deadline) {
        expired = true;
        out.push("unchecked");
        continue;
      }
      out.push(norm(sanitize(raw).text).includes(ref.quote) ? "present" : "changed");
    } catch {
      out.push("unchecked");
    }
  }
  return out;
}

/** 引文是否已失效：文件没了、或片段不在文件里。true=可能过时；false=通过或没法判断（fail-open）。 */
export function citationsStale(root: string, refs: readonly CodeRef[], deadline: number, now: () => number = () => performance.now()): boolean {
  return citationStates(root, refs, deadline, now).includes("changed");
}
