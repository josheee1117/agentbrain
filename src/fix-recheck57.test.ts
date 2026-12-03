/**
 * 单 56 追加（修单 54 复审 57 阻断 1）：同会话独占主题（全部成员都属于被清会话）在 runs/ 首次不可读、恢复后重跑清除时，
 * runs/themes-*.json、runs/knowledge-*.json 的主题标题和 debug/ 里按主题 id 命中的文件也要清干净，退出 0 才算数。
 * 内存外的真文件、真 purge，不调模型。运行：node --test src/fix-recheck57.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store } from "./store.ts";
import { purge } from "./admin.ts";
import { relateInput, type MemberBody, type RememberBody } from "./l2.ts";
import { knowledgeTodo, publishKnowledge } from "./knowledge.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-fix57-")));
let n = 0;
const TITLE = "独占主题的标题线索";
const source = (session: string): RememberBody["source"] => ({ host: "claude", session_id: session, transcript: null, anchor: null, summary: "单 56 追加" });

function env(withDerive: boolean) {
  const dir = join(base, `e${n++}`);
  for (const d of ["runs", "debug"]) mkdirSync(join(dir, d), { recursive: true });
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  const put = (session: string, text: string): string =>
    store.remember(pid, session, false, { kind: "note", text, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source: source(session) });
  const x = put("sess-C", "同会话的坑甲");
  const y = put("sess-C", "同会话的坑乙");
  const other = put("sess-D", "别会话的坑丙");
  const join_ = (entry: string, theme: string, title?: string) => {
    const p = store.project().props.get(entry)!;
    const body: MemberBody = { theme, op: "join", project_id: pid, reason: "判定理由", model: "fixture", prompt_version: "v0", input: relateInput(p), ...(title ? { title } : {}) };
    store.commit([{ kind: "member", project_id: pid, session_id: null, target_id: entry, body }], () => {});
  };
  join_(x, "th0000c1", TITLE);
  join_(y, "th0000c1");
  join_(other, "th0000d1", "别会话主题的标题");
  if (withDerive) for (const t of knowledgeTodo(store.project())) publishKnowledge(store, t.id, { fence: () => {} });
  const themesReport = join(dir, "runs", "themes-20261203000000-aaaa.json");
  const knowledgeReport = join(dir, "runs", "knowledge-20261203000000-bbbb.json");
  writeFileSync(themesReport, JSON.stringify({ run: "themes-20261203000000-aaaa", verdicts: [{ subject: x, themes: ["th0000c1"], created: [{ id: "th0000c1", title: TITLE }] }, { subject: other, themes: ["th0000d1"], created: [{ id: "th0000d1", title: "别会话主题的标题" }] }] }));
  writeFileSync(knowledgeReport, JSON.stringify({ run: "knowledge-20261203000000-bbbb", themes: [{ theme: "th0000c1", title: TITLE }, { theme: "th0000d1", title: "别会话主题的标题" }] }));
  const debugFile = join(dir, "debug", "theme-th0000c1.log");
  return { dir, store, x, themesReport, knowledgeReport, debugFile, rewriteDebug: () => writeFileSync(debugFile, "主题 th0000c1 的调试输出\n") };
}

for (const withDerive of [true, false]) {
  test(`同会话独占主题（${withDerive ? "有" : "无"} derive）：runs/ 首次不可读、恢复权限后重跑清除，退出 0 且 themes / knowledge 报告与 debug/ 零残留，别会话主题标题不动`, () => {
    const e = env(withDerive);
    const files = [e.themesReport, e.knowledgeReport];
    for (const f of files) chmodSync(f, 0o000);
    const first = purge(e.store, e.dir, "sess-C", { dropBackups: false });
    assert.equal(first.complete, false, "runs/ 读不了：部分完成");
    for (const f of files) chmodSync(f, 0o600);
    e.rewriteDebug(); // 模拟第一次在清 debug/ 之前中断
    const second = purge(e.store, e.dir, "sess-C", { dropBackups: false });
    assert.equal(second.complete, true, second.faces.map((f) => `${f.name}:${f.status}:${f.detail}`).join("|"));
    assert.equal(readFileSync(e.themesReport, "utf8").includes(TITLE), false, "themes 报告无标题残留");
    assert.equal(readFileSync(e.knowledgeReport, "utf8").includes(TITLE), false, "knowledge 报告无标题残留");
    assert.equal(existsSync(e.debugFile), false, "debug/ 里按主题 id 命中的文件删掉");
    assert.equal(readFileSync(e.themesReport, "utf8").includes("别会话主题的标题"), true, "别会话创建的主题标题不动");
    assert.equal(readFileSync(e.knowledgeReport, "utf8").includes("别会话主题的标题"), true);
    e.store.close();
  });
}

test("旧版升级补清：同会话独占主题的成员正文和 derive 都已抹空，报告里的标题照样补抹（有 derive）", () => {
  const e = env(true);
  purge(e.store, e.dir, "sess-C", { dropBackups: false }); // 第一次干净清完
  writeFileSync(e.knowledgeReport, JSON.stringify({ run: "knowledge-20261203000000-bbbb", themes: [{ theme: "th0000c1", title: TITLE }] })); // 旧版没抹到的残留
  const again = purge(e.store, e.dir, "sess-C", { dropBackups: false });
  assert.equal(again.complete, true);
  assert.equal(readFileSync(e.knowledgeReport, "utf8").includes(TITLE), false);
  e.store.close();
});
