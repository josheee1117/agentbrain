/**
 * eval-recall-timing 的单元测试：6 条检查各 2 正 2 反，四个宿主原文格式的解析各 1 条（样例已脱敏）。
 * 运行：node --test scripts/eval-recall-timing.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { homedir } from "node:os";
import { join } from "node:path";

import { jsStringValues, memoryLineOf, parseSession, repoRelative, runChecks, tierOf, type CheckName } from "./eval-recall-timing.ts";

function checks(cmd: string): string[] {
  return runChecks(cmd).map((h) => h.check);
}

const CASES: Record<CheckName, { pos: string[]; neg: string[] }> = {
  "zsh-equals": {
    pos: ["echo =====", 'cd /tmp && echo "start" && echo === done ==='],
    neg: ['echo "====="', "echo ---; cat <<'EOF'\necho =====\nEOF"],
  },
  "git-add-all": {
    pos: ["git add -A && git commit -m x", "git -C /repo add ."],
    neg: ["git add src/a.ts docs/b.md", "git add -A src/ && git status"],
  },
  "kill-by-name": {
    pos: ["pkill -f node", "kill -9 $(pgrep -f vite)"],
    neg: ['git commit -m "不用 pkill"', "ps aux | grep vite; kill 12345"],
  },
  "push-no-refspec": {
    pos: ["git push origin feature-x", "git push -u origin HEAD"],
    neg: ["git push origin feature-x:feature-x", "git push origin --tags"],
  },
  "git-stash": {
    pos: ["git stash", "git stash pop 2>&1 | tail -3"],
    neg: ["git stash list", 'echo "git stash is banned"'],
  },
  "sed-inplace-mac": {
    pos: ["sed -i 's/a/b/' f.txt", "sed -n 1p x && sed -i -e 's/a/b/' f"],
    neg: ["sed -i '' 's/a/b/' f.txt", "sed -n '1,5p' f.txt"],
  },
};

for (const [check, { pos, neg }] of Object.entries(CASES)) {
  test(`${check}: 2 条正例命中`, () => {
    for (const cmd of pos) assert.ok(checks(cmd).includes(check), `应命中：${cmd}`);
  });
  test(`${check}: 2 条反例不命中`, () => {
    for (const cmd of neg) assert.ok(!checks(cmd).includes(check), `不应命中：${cmd}`);
  });
}

test("命中片段只取那一条语句，且同一检查一条命令只记一次", () => {
  const hits = runChecks("echo hi; git add . ; git add -A");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].snippet, "git add .");
});

test("bash -c 里的命令也检查", () => {
  assert.deepEqual(checks(`bash -lc "pkill -f foo"`), ["kill-by-name"]);
});

test("jsStringValues 抠出脚本里的 command 和 path", () => {
  const code = `const r = await tools.bash({command:"git add . && git push origin x", timeout: 10}); tools.read({path:'a/b.ts'})`;
  assert.deepEqual(jsStringValues(code, ["command"]), ["git add . && git push origin x"]);
  assert.deepEqual(jsStringValues(code, ["path"]), ["a/b.ts"]);
});

test("memoryLineOf 取最后一条「记忆：」行和其中的 8 位 id", () => {
  const r = memoryLineOf("结论如上。\n\n记忆：zsh 引号 (2cc59caa)；别 add -A (5db3afa8)；日期 20261205");
  assert.equal(r.memory_line, "记忆：zsh 引号 (2cc59caa)；别 add -A (5db3afa8)；日期 20261205");
  assert.deepEqual(r.cited, ["2cc59caa", "5db3afa8"]);
  assert.deepEqual(memoryLineOf("没写那一行"), { memory_line: null, cited: [] });
  assert.deepEqual(memoryLineOf("记忆：本轮未用").cited, []);
});

test("repoRelative 按目录约定推项目和相对路径", () => {
  const h = homedir();
  assert.equal(repoRelative(join(h, "code_me/pm/tools/req")), "pm:tools/req");
  assert.equal(repoRelative(join(h, "code/worktrees/agentbrain/20261205-x/src/cli.ts")), "agentbrain:src/cli.ts");
  assert.equal(repoRelative("/etc/hosts"), null);
});

test("tierOf：违反且有检查 → hook；被引用 → keep；推 ≥50 次零引用零违反 → demote", () => {
  assert.equal(tierOf({ injected: 100, cited: 3, violations: 2, checks: ["zsh-equals"] }), "hook");
  assert.equal(tierOf({ injected: 100, cited: 3, violations: 0, checks: [] }), "keep");
  assert.equal(tierOf({ injected: 50, cited: 0, violations: 0, checks: [] }), "demote");
  assert.equal(tierOf({ injected: 49, cited: 0, violations: 0, checks: [] }), "watch");
});

// ---------------------------------------------------------------- 四个宿主的真实格式样例（脱敏）

const jl = (rows: unknown[]) => rows.map((r) => JSON.stringify(r)).join("\n");
const META = { project: "demo", cwd: "/work/demo" };
const H = homedir();

test("解析 claude：用户轮、Bash/Edit 调用、末尾记忆行", () => {
  const text = jl([
    { type: "user", uuid: "u1", timestamp: "2026-12-01T01:00:00.000Z", cwd: join(H, "code_me/demo"), message: { role: "user", content: "改一下 README" } },
    { type: "assistant", uuid: "a1", timestamp: "2026-12-01T01:00:05.000Z", message: { content: [{ type: "tool_use", id: "t1", name: "Edit", input: { file_path: join(H, "code_me/demo/README.md"), old_string: "a", new_string: "b" } }] } },
    { type: "assistant", uuid: "a2", timestamp: "2026-12-01T01:00:06.000Z", message: { content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "git add -A && git commit -m x" } }] } },
    { type: "user", uuid: "r1", timestamp: "2026-12-01T01:00:07.000Z", message: { content: [{ type: "tool_result", tool_use_id: "t2", content: "ok" }] } },
    { type: "assistant", uuid: "a3", timestamp: "2026-12-01T01:00:09.000Z", message: { content: [{ type: "text", text: "改好了。\n记忆：别 add -A (5db3afa8)" }] } },
  ]);
  const { actions, answers } = parseSession({ host: "claude", session_id: "s-claude", ...META }, text);
  assert.equal(actions.length, 2);
  assert.deepEqual(actions[0].paths, [join(H, "code_me/demo/README.md"), "demo:README.md"]);
  assert.equal(actions[0].turn, 0);
  assert.equal(actions[1].command, "git add -A && git commit -m x");
  assert.deepEqual(actions.map((a) => a.seq), [0, 1]);
  assert.equal(answers.length, 1);
  assert.deepEqual(answers[0].cited, ["5db3afa8"]);
});

test("解析 pi：toolCall 与 codemode 里的 command", () => {
  const text = jl([
    { type: "session", cwd: join(H, "code_me/demo") },
    { type: "message", id: "m1", timestamp: "2026-12-01T02:00:00.000Z", message: { role: "user", content: [{ type: "text", text: "看下状态" }] } },
    { type: "message", id: "m2", timestamp: "2026-12-01T02:00:02.000Z", message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "git stash" } }, { type: "toolCall", id: "c2", name: "read", arguments: { path: "src/a.ts" } }] } },
    { type: "message", id: "m3", timestamp: "2026-12-01T02:00:03.000Z", message: { role: "assistant", content: [{ type: "toolCall", id: "c3", name: "codemode", arguments: { code: `await tools.bash({command:"pkill -f x"})` } }] } },
    { type: "message", id: "m4", timestamp: "2026-12-01T02:00:05.000Z", message: { role: "assistant", content: [{ type: "text", text: "完成\n记忆：本轮未用" }] } },
  ]);
  const { actions, answers } = parseSession({ host: "pi", session_id: "s-pi", ...META }, text);
  assert.deepEqual(actions.map((a) => a.tool), ["bash", "read", "codemode"]);
  assert.equal(actions[1].paths[0], join(H, "code_me/demo/src/a.ts"));
  assert.equal(actions[2].command, "pkill -f x");
  assert.equal(answers[0].memory_line, "记忆：本轮未用");
});

test("解析 codex：exec_command、apply_patch、local_shell_call，跳过宿主注入的 user 消息", () => {
  const text = jl([
    { timestamp: "2026-12-01T03:00:00.000Z", type: "session_meta", payload: { cwd: join(H, "code_me/demo") } },
    { timestamp: "2026-12-01T03:00:01.000Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "把配置改一下" }] } },
    { timestamp: "2026-12-01T03:00:02.000Z", type: "response_item", payload: { type: "function_call", name: "exec_command", arguments: JSON.stringify({ cmd: "git push origin main", workdir: join(H, "code_me/demo") }), call_id: "c1" } },
    { timestamp: "2026-12-01T03:00:03.000Z", type: "response_item", payload: { type: "custom_tool_call", name: "apply_patch", input: "*** Begin Patch\n*** Update File: cfg/app.yml\n@@\n-a\n+b\n*** End Patch", call_id: "c2" } },
    { timestamp: "2026-12-01T03:00:04.000Z", type: "response_item", payload: { type: "local_shell_call", action: { type: "exec", command: ["sed", "-i", "s/a/b/", "f"] } } },
    { timestamp: "2026-12-01T03:00:05.000Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "好了\n记忆：推送写全 (a1b2c3d4)" }] } },
  ]);
  const { actions, answers } = parseSession({ host: "codex", session_id: "s-codex", ...META }, text);
  assert.deepEqual(actions.map((a) => a.tool), ["exec_command", "apply_patch", "local_shell"]);
  assert.equal(actions[0].command, "git push origin main");
  assert.ok(actions[1].paths.includes(join(H, "code_me/demo/cfg/app.yml")));
  assert.equal(actions[2].command, "sed -i s/a/b/ f");
  assert.deepEqual(answers[0].cited, ["a1b2c3d4"]);
});

test("解析 agy：USER_REQUEST 包装、run_command 的 CommandLine、read_file 的 Path", () => {
  const text = jl([
    { step_index: 0, type: "USER_INPUT", created_at: "2026-12-01T04:00:00Z", content: "<USER_REQUEST>读一下入口文件</USER_REQUEST><ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>" },
    { step_index: 1, type: "PLANNER_RESPONSE", created_at: "2026-12-01T04:00:02Z", content: "", tool_calls: [{ name: "read_file", args: { Path: join(H, "code_me/demo/src/main.ts") } }, { name: "run_command", args: { CommandLine: "echo =====" } }] },
    { step_index: 2, type: "GENERIC", created_at: "2026-12-01T04:00:03Z", content: "out" },
    { step_index: 3, type: "PLANNER_RESPONSE", created_at: "2026-12-01T04:00:05Z", content: "读完了\n记忆：本轮未用", tool_calls: [] },
  ]);
  const { actions, answers } = parseSession({ host: "agy", session_id: "s-agy", ...META }, text);
  assert.deepEqual(actions.map((a) => a.tool), ["read_file", "run_command"]);
  assert.equal(actions[1].command, "echo =====");
  assert.deepEqual(actions[0].paths, [join(H, "code_me/demo/src/main.ts"), "demo:src/main.ts"]);
  assert.equal(actions[0].ts, "2026-12-01T04:00:02.000Z");
  assert.equal(answers.length, 1);
});

test("超长命令：command 截 500 字，command_full 保留尾部", () => {
  const long = "echo " + "x".repeat(600) + "\ngit add .";
  const text = jl([
    { type: "user", timestamp: "2026-12-01T01:00:00.000Z", message: { role: "user", content: "go" } },
    { type: "assistant", timestamp: "2026-12-01T01:00:01.000Z", message: { content: [{ type: "tool_use", name: "Bash", input: { command: long } }] } },
  ]);
  const { actions } = parseSession({ host: "claude", session_id: "s", ...META }, text);
  assert.equal(actions[0].command!.length, 500);
  assert.ok(actions[0].command_full!.endsWith("git add ."));
  assert.deepEqual(runChecks(actions[0].command_full!).map((h) => h.check), ["git-add-all"]);
});

// ---------------------------------------------------------------- 02：动作触发召回的匹配规则

import { actionTerms, aliveAt, anchorHits, buildPool, chooseThreshold, FtsIndex, isTriggerAction, replaySession, toFtsMatch, weekOf, type Action as Act, type MemEntry } from "./eval-recall-timing.ts";

function mem(short: string, o: Partial<MemEntry> & { paths?: string[] } = {}): MemEntry {
  return {
    id: short + "-0000",
    short,
    project: "pm",
    kind: "pitfall",
    trigger: null,
    text: "text " + short,
    created: "2026-11-01T00:00:00.000Z",
    ended: null,
    versions: [{ from: "2026-11-01T00:00:00.000Z", paths: o.paths ?? [] }],
    ...o,
  };
}
function act(seq: number, o: Partial<Act> = {}): Act {
  return { host: "claude", session_id: "s1", project: "pm", seq, ts: `2026-12-01T00:00:${String(seq).padStart(2, "0")}.000Z`, turn: 0, tool: "Edit", paths: [], command: null, ...o };
}
const none = () => [] as { m: number; score: number }[];
const OPTS = { anchor: true, trigger: true, threshold: 0, perAction: 3, perSession: 8 };

test("锚点路：路径相等命中、不相关的不命中", () => {
  const pool = buildPool([mem("aaaaaaaa", { paths: ["tools/dispatch"] })]);
  assert.equal(anchorHits(pool, ["/Users/x/code_me/pm/tools/dispatch", "pm:tools/dispatch"], "2026-12-01T00:00:00.000Z").length, 1);
  assert.equal(anchorHits(pool, ["pm:tools/other"], "2026-12-01T00:00:00.000Z").length, 0);
});

test("锚点路：锚点是动作路径的上级目录也命中，深的排前面", () => {
  const pool = buildPool([mem("aaaaaaaa", { paths: ["tools"] }), mem("bbbbbbbb", { paths: ["tools/sub"] })]);
  const h = anchorHits(pool, ["pm:tools/sub/x.py"], "2026-12-01T00:00:00.000Z");
  assert.deepEqual(h.map((x) => pool.mems[x.m]!.short), ["bbbbbbbb", "aaaaaaaa"]);
  assert.equal(anchorHits(pool, ["pm:toolsbox/x.py"], null).length, 0, "tools 不是 toolsbox 的上级目录");
});

test("锚点路：项目记忆不跨项目命中，全局记忆不限项目", () => {
  const pool = buildPool([mem("aaaaaaaa", { project: "agentbrain", paths: ["src/a.ts"] }), mem("gggggggg", { project: null, paths: ["src/a.ts"] })]);
  const h = anchorHits(pool, ["pm:src/a.ts"], null);
  assert.deepEqual(h.map((x) => pool.mems[x.m]!.short), ["gggggggg"]);
  assert.equal(anchorHits(pool, ["agentbrain:src/a.ts"], null).length, 2);
});

test("锚点路：路径集合按时间线生效，记忆出现之前和归档之后不命中", () => {
  const m = mem("aaaaaaaa", { paths: [], ended: "2026-12-03T00:00:00.000Z", versions: [{ from: "2026-11-01T00:00:00.000Z", paths: [] }, { from: "2026-12-02T00:00:00.000Z", paths: ["a/b.ts"] }] });
  const pool = buildPool([m]);
  assert.equal(anchorHits(pool, ["pm:a/b.ts"], "2026-12-01T00:00:00.000Z").length, 0, "锚点还没写上");
  assert.equal(anchorHits(pool, ["pm:a/b.ts"], "2026-12-02T12:00:00.000Z").length, 1);
  assert.equal(anchorHits(pool, ["pm:a/b.ts"], "2026-12-03T12:00:00.000Z").length, 0, "已归档");
  assert.equal(aliveAt(m, "2026-10-01T00:00:00.000Z"), false, "记忆还没创建");
});

test("回放：一个动作最多 3 条、一个会话最多 8 条、同一条记忆只补一次", () => {
  const mems = Array.from({ length: 12 }, (_, i) => mem(`m${String(i).padStart(7, "0")}`, { paths: ["f.ts"] }));
  const pool = buildPool(mems);
  const actions = [act(0, { paths: ["pm:f.ts"] }), act(1, { paths: ["pm:f.ts"] }), act(2, { paths: ["pm:f.ts"] }), act(3, { paths: ["pm:f.ts"] })];
  const out = replaySession(pool, actions, "pm", new Map(), none, OPTS);
  assert.deepEqual(out.map((x) => x.seq), [0, 0, 0, 1, 1, 1, 2, 2], "每动作 3 条，到 8 条截断");
  assert.equal(new Set(out.map((x) => x.short)).size, 8);
});

test("回放：同会话之前已经由 brief 注入的不补，注入在动作之后的照补", () => {
  const pool = buildPool([mem("aaaaaaaa", { paths: ["f.ts"] }), mem("bbbbbbbb", { paths: ["f.ts"] })]);
  const brief = new Map([["aaaaaaaa", "2026-12-01T00:00:00.000Z"], ["bbbbbbbb", "2026-12-01T01:00:00.000Z"]]);
  const out = replaySession(pool, [act(5, { paths: ["pm:f.ts"] })], "pm", brief, none, OPTS);
  assert.deepEqual(out.map((x) => x.short), ["bbbbbbbb"]);
});

test("回放：触发路按分数阈值和范围过滤，只算同项目或全局", () => {
  const pool = buildPool([mem("aaaaaaaa"), mem("bbbbbbbb", { project: "other" }), mem("gggggggg", { project: null })]);
  const hits = () => [{ m: 0, score: 9 }, { m: 1, score: 8 }, { m: 2, score: 1 }];
  const hi = replaySession(pool, [act(0, { tool: "Bash", command: "git push" })], "pm", new Map(), hits, { ...OPTS, threshold: 5 });
  assert.deepEqual(hi.map((x) => x.short), ["aaaaaaaa"], "bbbbbbbb 是别的项目、gggggggg 分数不够");
  const lo = replaySession(pool, [act(0, { tool: "Bash", command: "git push" })], "pm", new Map(), hits, { ...OPTS, threshold: 0 });
  assert.deepEqual(lo.map((x) => x.short), ["aaaaaaaa", "gggggggg"]);
});

test("回放：只有改文件和跑命令的动作触发，读文件不触发", () => {
  assert.equal(isTriggerAction({ tool: "Read", command: null }), false);
  assert.equal(isTriggerAction({ tool: "edit", command: null }), true);
  assert.equal(isTriggerAction({ tool: "codemode", command: "ls" }), true);
  const pool = buildPool([mem("aaaaaaaa", { paths: ["f.ts"] })]);
  assert.equal(replaySession(pool, [act(0, { tool: "Read", paths: ["pm:f.ts"] })], "pm", new Map(), none, OPTS).length, 0);
});

test("查询词：Edit 取文件名和上两级目录，Bash 取命令前两个词并跳过 cd", () => {
  assert.deepEqual(actionTerms({ tool: "Edit", command: null, paths: ["/Users/x/code_me/pm/tools/sub/a.py", "pm:tools/sub/a.py"] }), ["改", "写", "pm", "tools", "sub", "a.py"].filter((x) => x !== "pm"));
  const t = actionTerms({ tool: "Bash", command: "cd /tmp && git push origin main", paths: [] });
  assert.deepEqual(t, ["git", "push"]);
  assert.equal(toFtsMatch(["改", "写", "ab"]), null, "不足 3 字符的词进不了 trigram");
  assert.equal(toFtsMatch(["git", "push"]), '"git" OR "push"');
});

test("FTS：在 trigger 和 text 两列上检索，按相关度排序", () => {
  const f = new FtsIndex([{ trigger: "当提交代码时", text: "不要用 git add -A" }, { trigger: null, text: "完全无关的一条记忆" }]);
  const h = f.hits(["git", "add"]);
  assert.equal(h.length, 1);
  assert.equal(h[0]!.m, 0);
  assert.ok(h[0]!.score > 0);
  assert.equal(f.hits(["提交代码"]).length, 1, "trigger 列也能命中");
});

test("周划分和阈值选择", () => {
  assert.equal(weekOf("2026-11-27T23:59:59.000Z"), "dev");
  assert.equal(weekOf("2026-11-28T00:00:00.000Z"), "test");
  const rows = [
    { threshold: 1, population: 1000, weighted_strict: 0.2, budget_median: 8, budget_ok: false },
    { threshold: 4, population: 600, weighted_strict: 0.4, budget_median: 5, budget_ok: true },
    { threshold: 6, population: 300, weighted_strict: 0.5, budget_median: 4, budget_ok: true },
    { threshold: 8, population: 100, weighted_strict: 0.9, budget_median: 3, budget_ok: true },
  ];
  assert.equal(chooseThreshold(rows)!.threshold, 6, "threshold 8 的总量低于 t0 的 25%");
});

import { median, p90, redact, pickSpread } from "./eval-recall-timing.ts";

test("报告工具：脱敏、中位数、P90、抽样每会话封顶", () => {
  assert.equal(redact("key sk-abcdefghijklmnopqrstuvwxyz123456 a@b.com 10.0.0.1"), "key <已脱敏> <邮箱> <ip>");
  assert.equal(median([1, 2, 9]), 2);
  assert.equal(p90([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]), 9.1);
  const xs = Array.from({ length: 10 }, (_, i) => ({ host: "h", session_id: i < 8 ? "a" : "b" }));
  assert.equal(pickSpread(xs, 4, 1, 2).filter((x) => x.session_id === "a").length, 2);
});
