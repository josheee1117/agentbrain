/**
 * 改标题的提示词与解析（单 63）：只取 title，split 不影响；提示词是 C1 评测过的那一份，改了要同步改评测。
 * 不调模型。运行：node --test src/consolidate.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

import { MAX_TITLE, TIDY_SYSTEM, buildTidyMessages, readTitle, type Member } from "./consolidate.ts";

const mem = (id: string, over: Partial<Member> = {}): Member => ({ id, text: `原文 ${id}`, trigger: null, kind: "rule", project: null, confirmed: false, conflicts: [], body: null, ...over });

test("提示词和 C1 评测过的整理提示词逐字相同（sha256 固定，改提示词必须重评）", () => {
  assert.equal(createHash("sha256").update(TIDY_SYSTEM).digest("hex").slice(0, 16), "6204f17f956f4198", "提示词变了：评测过的是 3c30625 的 TIDY_SYSTEM");
});

test("readTitle：只取 title；split 不合法或不是 null 都不影响", () => {
  assert.deepEqual(readTitle({ title: " 标题 ", split: null }), { ok: true, value: "标题" });
  assert.deepEqual(readTitle({ title: "标题", split: "乱写" }), { ok: true, value: "标题" });
  assert.deepEqual(readTitle({ title: "标题", split: [{ title: "x", members: ["M9"] }] }), { ok: true, value: "标题" });
  assert.deepEqual(readTitle({ title: "标题" }), { ok: true, value: "标题" });
});

test("readTitle：缺失、空白、超长、不是对象都拒收；刚好 40 字收", () => {
  assert.equal(readTitle({ split: null }).ok, false);
  assert.equal(readTitle({ title: "  " }).ok, false);
  assert.equal(readTitle({ title: 3 }).ok, false);
  assert.equal(readTitle({ title: "字".repeat(MAX_TITLE + 1) }).ok, false);
  assert.equal(readTitle({ title: "字".repeat(MAX_TITLE) }).ok, true);
  for (const bad of ["坏", null, [], undefined]) assert.equal(readTitle(bad).ok, false);
});

test("提示词输入：现标题、成员编号、种类、范围、确认、适用条件、冲突、详情前 300 字", () => {
  const a = mem("aaaaaaaa-1", { trigger: "当部署时", conflicts: ["bbbbbbbb-2"], confirmed: true, body: "详".repeat(400) });
  const b = mem("bbbbbbbb-2", { project: "proj-1234567", conflicts: ["aaaaaaaa-1", "不在主题里"] });
  const [sys, user] = buildTidyMessages("旧标题", [a, b]);
  assert.equal(sys.content, TIDY_SYSTEM);
  assert.match(user.content, /^现标题：旧标题\n\n成员（共 2 个）：/);
  assert.match(user.content, /\[M1\] 种类：rule；范围：全局；已确认\n {2}适用条件：当部署时\n {2}原文：原文 aaaaaaaa-1\n {2}详情（前 300 字）：详{300}\n {2}与之冲突的成员：M2/);
  assert.match(user.content, /\[M2\] 种类：rule；范围：项目 proj-123；未确认/);
  assert.doesNotMatch(user.content, /详{301}/);
  assert.doesNotMatch(user.content, /不在主题里/);
});
