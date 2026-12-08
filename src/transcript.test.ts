/** 运行：node --test src/transcript.test.ts */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cleanTranscript, isAbCommand, isWorkerTranscript, sliceDispatchSegments, stripInjected, workerIdentity } from "./transcript.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "ab-tr-")));
const file = (name: string, lines: object[]) => {
  const p = join(dir, name);
  writeFileSync(p, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  return p;
};

test("Pi、agy：T3 前缀和带项目参数的开工标记共用首轮判断，剥包装前识别", (t) => {
  const old = { HOME: process.env.HOME, AB_HOME: process.env.AB_HOME, AGENTBRAIN_HOME: process.env.AGENTBRAIN_HOME, AB_REGISTRY: process.env.AB_REGISTRY };
  Object.assign(process.env, { HOME: join(dir, "home"), AB_HOME: join(dir, "store"), AGENTBRAIN_HOME: join(dir, "store"), AB_REGISTRY: join(dir, "repos") });
  t.after(() => {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const delegated = [
    '[T3 Code: the agent in T3 thread "parent" sent this message, not the user.]\n修一下',
    "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n修一下",
    "先跑 `ab brief repo --worker`",
    "先跑 `ab brief --worker repo`",
    "先跑 `ab brief --scene code repo --worker`",
    "先跑 `ab brief --worker`",
  ];
  for (const host of ["pi", "agy"] as const) {
    const input = (content: string, i: number) => host === "pi"
      ? { type: "message", id: `u${i}`, parentId: i ? `u${i - 1}` : null, message: { role: "user", content } }
      : { type: "USER_INPUT", step_index: i, content };
    for (const [i, prompt] of delegated.entries()) {
      const content = host === "agy" ? `<USER_REQUEST>\n${prompt}\n</USER_REQUEST>` : prompt;
      const p = file(`worker-${host}-${i}.jsonl`, [input(content, 0)]);
      assert.equal(cleanTranscript(host, p).worker, true, `${host}: ${prompt}`);
      assert.equal(isWorkerTranscript(p), true, `${host}: ${prompt}`);
    }
    for (const [i, prompt] of ["正文里讨论 T3 Code 的子代理", `请解释这段文字：${delegated[0]}`, "用户自己开的会话"].entries()) {
      const p = file(`main-${host}-${i}.jsonl`, [input(prompt, 0), input(delegated[1], 1)]);
      assert.equal(cleanTranscript(host, p).worker, false, `${host}: ${prompt}`);
      assert.equal(isWorkerTranscript(p), false, `${host}: ${prompt}`);
    }
  }
});

const t3Prefix = '[T3 Code: the agent in T3 thread "parent" sent this message, not the user.]';

for (const host of ["pi", "agy"] as const) {
  const input = (content: string) => host === "pi"
    ? { type: "message", id: "u1", parentId: null, message: { role: "user", content } }
    : { type: "USER_INPUT", step_index: 0, content };
  test(`workerIdentity：${host} 真实 T3 请求框只在首轮开头剥离`, () => {
    for (const content of [
      `<USER_REQUEST>\n<t3_code_instructions>\n${"x".repeat(5_300)}\n</t3_code_instructions>\n\n<user_request>\n${t3Prefix}\n任务\n</user_request>\n</USER_REQUEST>`,
      `<USER_REQUEST>\n${t3Prefix}\n</USER_REQUEST>`,
      `<user_request>\n${t3Prefix}\n</user_request>`,
    ]) {
      const p = file(`t3-shell-${host}.jsonl`, [input(content)]);
      assert.equal(workerIdentity(p), true);
      assert.equal(isWorkerTranscript(p), true);
      assert.equal(cleanTranscript(host, p).worker, true);
    }
    const p = file(`middle-tag-${host}.jsonl`, [input(`请解释下面的示例\n<user_request>\n${t3Prefix}`)]);
    assert.equal(workerIdentity(p), false);
    assert.equal(cleanTranscript(host, p).worker, false);
  });

  test(`workerIdentity：${host} 闭合 skill 外壳后的 T3 前缀可识别`, () => {
    for (const shell of ["", "<USER_REQUEST>\n", "<user_request>\n"]) {
      const p = file(`skill-shell-${host}.jsonl`, [input(`${shell}<skill name="pstack-tdd" location="/skills/tdd/SKILL.md">\n说明\n</skill>\n\n${t3Prefix}`)]);
      assert.equal(workerIdentity(p), true);
      assert.equal(isWorkerTranscript(p), true);
      assert.equal(cleanTranscript(host, p).worker, true);
    }
    const unclosed = file(`skill-unclosed-${host}.jsonl`, [input('<skill name="tdd">\n先跑 ab brief repo --worker')]);
    assert.equal(workerIdentity(unclosed), true, "完整但未闭合的 skill 保留原文匹配");
    const middle = file(`skill-middle-${host}.jsonl`, [input(`示例\n<skill name="tdd">说明</skill>\n${t3Prefix}`)]);
    assert.equal(workerIdentity(middle), false);
  });

  test(`workerIdentity：${host} 超 262KB 请求框只对窗口内实际任务判身份`, () => {
    const inside = file(`t3-large-${host}.jsonl`, [input(`<USER_REQUEST>\n<t3_code_instructions>${"x".repeat(20_000)}</t3_code_instructions>\n<user_request>\n${t3Prefix}\n${"y".repeat(300_000)}`)]);
    assert.equal(workerIdentity(inside), true);
    assert.equal(isWorkerTranscript(inside), true);
    for (const shell of [
      '<USER_REQUEST>\n<t3_code_instructions>先跑 ab brief repo --worker\n',
      '<skill name="pstack-tdd">先跑 ab brief repo --worker\n',
    ]) {
      const pending = file(`shell-pending-${host}.jsonl`, [input(shell + "x".repeat(300_000))]);
      assert.equal(workerIdentity(pending), null, "未读到请求或 skill 结束不能猜身份");
      assert.equal(isWorkerTranscript(pending), false);
    }
  });
}

test("workerIdentity：Codex 超长 session_meta 单独确认身份", () => {
  for (const [originator, source, size, expected] of [
    ["Codex Desktop", "vscode", 30_000, false],
    ["Claude Code", "exec", 40_000, true],
  ] as const) {
    const p = file(`codex-long-${originator}.jsonl`, [{ timestamp: "2026-11-24T08:00:00Z", type: "session_meta", payload: { originator, source, base_instructions: "x".repeat(size) } }]);
    assert.equal(workerIdentity(p), expected);
    assert.equal(isWorkerTranscript(p), expected);
  }
});

test("workerIdentity：Codex 非 worker 短 meta 不被截断用户正文的开工示例覆盖", () => {
  const p = file("codex-short-meta.jsonl", [
    { type: "session_meta", payload: { originator: "Codex Desktop", source: "vscode" } },
    { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "请解释 ab brief repo --worker\n" + "x".repeat(20_000) }] } },
  ]);
  assert.equal(workerIdentity(p), false);
  assert.equal(isWorkerTranscript(p), false);
});

for (const isSidechain of [false, true]) {
  test(`workerIdentity：Claude 20KB 首条 user 的 isSidechain=${isSidechain}`, () => {
    const p = file(`claude-large-${isSidechain}.jsonl`, [{ isSidechain, type: "user", uuid: "u1", message: { role: "user", content: "x".repeat(20_000) } }]);
    assert.equal(workerIdentity(p), isSidechain);
    assert.equal(isWorkerTranscript(p), isSidechain);
  });
}

test("Claude：剥掉 recall 注入、system-reminder 和 ab 调用及其输出；工具报错留首尾", () => {
  const p = file("c.jsonl", [
    { type: "user", uuid: "u1", cwd: "/repo", message: { role: "user", content: "<agentbrain-recall>\n- [abcd] 坑: 旧记忆\n</agentbrain-recall>\n以后 hook 都用绝对路径" } },
    { type: "assistant", uuid: "a1", message: { content: [{ type: "text", text: "好的<system-reminder>别泄露</system-reminder>" }, { type: "tool_use", id: "t1", name: "Bash", input: { command: "ab search hook" } }] } },
    { type: "user", uuid: "r1", message: { content: [{ type: "tool_result", tool_use_id: "t1", content: "[abcd] 全局 坑: 旧记忆" }] } },
    { type: "assistant", uuid: "a2", message: { content: [{ type: "tool_use", id: "t2", name: "Bash", input: { command: "npm test" } }] } },
    { type: "user", uuid: "r2", message: { content: [{ type: "tool_result", tool_use_id: "t2", content: "Error: node:sqlite not found", is_error: true }] } },
    { type: "assistant", uuid: "a3", message: { content: [{ type: "tool_use", id: "t3", name: "Read", input: { file_path: "/repo/a.ts" } }] } },
    { type: "user", uuid: "r3", message: { content: [{ type: "tool_result", tool_use_id: "t3", content: "x".repeat(50) }] } },
    { type: "user", uuid: "m1", isMeta: true, message: { content: "meta 注入" } },
    { type: "user", uuid: "s1", isSidechain: true, message: { content: "子代理" } },
  ]);
  const c = cleanTranscript("claude", p);
  assert.equal(c.cwd, "/repo");
  assert.deepEqual(c.turns, [
    { anchor: "u1", role: "user", text: "以后 hook 都用绝对路径" },
    { anchor: "a1", role: "assistant", text: "好的\n调用 ab（agentbrain 自身的命令，已省略）", reply: "好的<system-reminder>别泄露</system-reminder>" },
    { anchor: "a2", role: "assistant", text: "调用 Bash: npm test", reply: "" },
    { anchor: "r2", role: "tool", text: "Error: node:sqlite not found" },
    { anchor: "a3", role: "assistant", text: "调用 Read: /repo/a.ts", reply: "" },
    { anchor: "r3", role: "tool", text: "（工具输出 50 字，已省略）" },
  ]);
  assert.equal(c.stripped, 4);
});

test("Codex：丢 environment_context 等宿主注入，function_call 压成一行", () => {
  const p = file("x.jsonl", [
    { type: "session_meta", payload: { cwd: "/repo2" } },
    { ordinal: 1, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "<environment_context>cwd</environment_context>" }, { type: "input_text", text: "修一下" }] } },
    { ordinal: 2, type: "response_item", payload: { type: "function_call", name: "shell", call_id: "c1", arguments: JSON.stringify({ command: ["bash", "-lc", "/opt/homebrew/bin/node /Users/x/.local/bin/ab brief"] }) } },
    { ordinal: 3, type: "response_item", payload: { type: "function_call_output", call_id: "c1", output: "<agentbrain project=\"p\">…</agentbrain>" } },
    { ordinal: 4, type: "response_item", payload: { type: "message", role: "developer", content: [{ type: "input_text", text: "dev" }] } },
    { ordinal: 5, type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "好" }] } },
  ]);
  const c = cleanTranscript("codex", p);
  assert.equal(c.cwd, "/repo2");
  assert.deepEqual(c.turns, [
    { anchor: "1", role: "user", text: "修一下" },
    { anchor: "2", role: "assistant", text: "调用 ab（agentbrain 自身的命令，已省略）", reply: "" },
    { anchor: "5", role: "assistant", text: "好", reply: "好" },
  ]);
});

test("Codex 子 agent 会话（guardian / thread_spawn）标为 subagent；普通会话不是", () => {
  const msg = { ordinal: 1, type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "[#3 user] 嵌套的另一份记录" }] } };
  const g = cleanTranscript("codex", file("g.jsonl", [{ type: "session_meta", payload: { cwd: "/r", source: { subagent: { other: "guardian" } } } }, msg]));
  const t = cleanTranscript("codex", file("t.jsonl", [{ type: "session_meta", payload: { cwd: "/r", source: { subagent: { thread_spawn: { depth: 1 } } } } }, msg]));
  const v = cleanTranscript("codex", file("v.jsonl", [{ type: "session_meta", payload: { cwd: "/r", source: "vscode" } }, msg]));
  assert.deepEqual([g.subagent, t.subagent, v.subagent], [true, true, false]);
});

test("Pi：沿当前分支（最后一条往回）读，自定义注入消息不读", () => {
  const p = file("p.jsonl", [
    { type: "session", id: "h", cwd: "/repo3" },
    { type: "message", id: "e1", parentId: "h", message: { role: "user", content: "开始" } },
    { type: "message", id: "old", parentId: "e1", message: { role: "assistant", content: [{ type: "text", text: "废弃分支" }] } },
    { type: "custom_message", id: "cm", parentId: "e1", customType: "agentbrain-recall", content: "<agentbrain-recall>x</agentbrain-recall>" },
    { type: "message", id: "e2", parentId: "cm", message: { role: "assistant", content: [{ type: "text", text: "当前分支" }, { type: "toolCall", id: "k1", name: "bash", arguments: { command: "ls" } }] } },
    { type: "message", id: "e3", parentId: "e2", message: { role: "toolResult", toolCallId: "k1", content: [{ type: "text", text: "a b" }] } },
  ]);
  const c = cleanTranscript("pi", p);
  assert.equal(c.cwd, "/repo3");
  assert.deepEqual(c.turns.map((t) => [t.anchor, t.role, t.text]), [
    ["e1", "user", "开始"],
    ["e2", "assistant", "当前分支\n调用 bash: ls"],
    ["e3", "tool", "（工具输出 3 字，已省略）"],
  ]);
});

test("识别 ab 自身命令（含绝对路径与 cli.ts），不误伤含 ab 的普通命令", () => {
  assert.equal(isAbCommand("ab recall --hook"), true);
  assert.equal(isAbCommand("cd x && /Users/h/.local/bin/ab get 1234"), true);
  assert.equal(isAbCommand("node src/cli.ts search foo"), true);
  assert.equal(isAbCommand("grep -r tab file"), false);
  assert.equal(isAbCommand("cat lab notes"), false);
});

test("剥掉宿主注入噪声：skill 正文、task-notification、Codex app 页面事件、Subagent updates above.", () => {
  const cases: [string, string][] = [
    ['<skill name="show-me" location="/x/SKILL.md">\n# Show me\n很长的说明\n</skill>\n给我直接浏览器打开', "给我直接浏览器打开"],
    ["<task-notification> <task-id>a9</task-id> <status>completed</status> </task-notification>", ""],
    ['<external_codex_apps_open_page>{"page_id":null}</external_codex_apps_open_page>', ""],
    ["Subagent updates above.", ""],
    ["Subagent updates above.\n为什么超时", "为什么超时"],
    ["说明里提到 Subagent updates above. 这句话", "说明里提到 Subagent updates above. 这句话"],
    ["我写了 <skill> 标签吗", "我写了 <skill> 标签吗"],
  ];
  for (const [inp, out] of cases) assert.equal(stripInjected(inp).text, out, inp);
});

test("轮次带上宿主记录的时间戳（到期复审起算用）", () => {
  const f = join(mkdtempSync(join(tmpdir(), "ab-ts-")), "c.jsonl");
  writeFileSync(f, [
    { type: "user", uuid: "u1", timestamp: "2026-09-01T08:00:00Z", message: { role: "user", content: "以后都用中文" } },
    { type: "assistant", uuid: "a1", message: { role: "assistant", content: [{ type: "text", text: "好" }] } },
  ].map((l) => JSON.stringify(l)).join("\n"));
  const t = cleanTranscript("claude", f).turns;
  assert.equal(t[0].ts, "2026-09-01T08:00:00.000Z");
  assert.equal(t[1].ts, undefined);
});

test("Claude：上下文压缩后写进来的摘要（isCompactSummary）不当成用户的一轮", () => {
  const p = file("compact.jsonl", [
    { type: "user", uuid: "u1", timestamp: "2026-10-16T01:00:00Z", message: { role: "user", content: "改完 UI 先重启 dev server" } },
    { type: "system", subtype: "compact_boundary", uuid: "b1", timestamp: "2026-10-16T01:10:00Z" },
    { type: "user", uuid: "s1", isCompactSummary: true, timestamp: "2026-10-16T01:10:01Z", message: { role: "user", content: "This session is being continued from a previous conversation. 改完 UI 先重启 dev server" } },
    { type: "user", uuid: "u2", timestamp: "2026-10-16T01:11:00Z", message: { role: "user", content: "下一个问题" } },
  ]);
  const r = cleanTranscript("claude", p);
  assert.deepEqual(r.turns.map((t) => t.anchor), ["u1", "u2"]);
  assert.equal(r.stripped, 1);
});

test("Claude：额度用尽等 API 错误时宿主写的 <synthetic> 提示不算助手回复", () => {
  const p = file("c-err.jsonl", [
    { type: "user", uuid: "u1", timestamp: "2026-10-21T07:51:20.000Z", message: { role: "user", content: "问题" } },
    { type: "assistant", uuid: "a1", timestamp: "2026-10-21T07:51:23.317Z", error: "rate_limit", isApiErrorMessage: true, message: { model: "<synthetic>", content: [{ type: "text", text: "You've hit your session limit · resets 7:10pm (Asia/Singapore)" }] } },
  ]);
  assert.deepEqual(cleanTranscript("claude", p).turns.map((t) => t.role), ["user"]);
});

test("回答里提到但没闭合的 <agentbrain-recall> 不删后文；闭合的注入块照删", () => {
  const p = file("mention.jsonl", [
    { type: "session", id: "h", cwd: "/repo" },
    { type: "message", id: "u", parentId: "h", message: { role: "user", content: "<agentbrain-recall>\n- [abcd1234] 坑: 旧记忆\n</agentbrain-recall>\n召回输出有几行？" } },
    { type: "message", id: "a", parentId: "u", message: { role: "assistant", content: [{ type: "text", text: "正常输出里 `<agentbrain-recall>` 块只有 1~3 行。\n所以别断言第 4 条。" }] } },
  ]);
  assert.deepEqual(cleanTranscript("pi", p).turns.map((t) => t.text), [
    "召回输出有几行？",
    "正常输出里 `<agentbrain-recall>` 块只有 1~3 行。\n所以别断言第 4 条。",
  ]);
});

test("工具输出里提到 <agentbrain-recall> 的源码不整段丢：没闭合的照留，闭合的注入块才删", () => {
  const src = "const open = \"<agentbrain-recall>\"; // 召回块开头\nexport const x = 1;";
  const p = file("tool-mention.jsonl", [
    { type: "session", id: "h", cwd: "/repo" },
    { type: "message", id: "u", parentId: "h", message: { role: "user", content: "看下 recall.ts" } },
    { type: "message", id: "a1", parentId: "u", message: { role: "assistant", content: [{ type: "toolCall", id: "k1", name: "read", arguments: { path: "/repo/src/recall.ts" } }] } },
    { type: "message", id: "r1", parentId: "a1", message: { role: "toolResult", toolCallId: "k1", content: [{ type: "text", text: src }] } },
    { type: "message", id: "a2", parentId: "r1", message: { role: "assistant", content: [{ type: "toolCall", id: "k2", name: "bash", arguments: { command: "npm test" } }] } },
    { type: "message", id: "r2", parentId: "a2", isError: true, message: { role: "toolResult", toolCallId: "k2", isError: true, content: [{ type: "text", text: "<agentbrain-recall>\n- [abcd1234] 坑: 旧记忆\n</agentbrain-recall>\nError: 断言 `<agentbrain-recall>` 开头失败" }] } },
  ]);
  const tools = cleanTranscript("pi", p).turns.filter((t) => t.role === "tool").map((t) => [t.anchor, t.text]);
  assert.deepEqual(tools, [
    ["r1", `（工具输出 ${src.length} 字，已省略）`],
    ["r2", "Error: 断言 `<agentbrain-recall>` 开头失败"],
  ]);
});

test("截断报错输出不会切出孤立代理字符", () => {
  // 复现 pm 里 claude 会话 4bbd4b46 的抽取失败：尾部恰好切在 emoji 代理对中间，
  // JSON.stringify 写出 \ude9e，网关 utf-8 编码报 surrogates not allowed，整窗 502。
  const emoji = "󰪞"; // U+E9E，代理对
  // slice(-300) 的起点必须正好落在代理对的低位码元上：高位在 index 400，总长 701
  const err = `${"a".repeat(400)}${emoji}${"b".repeat(299)}`;
  const p = file("tool-surrogate.jsonl", [
    { type: "session", id: "h", cwd: "/repo" },
    { type: "message", id: "u", parentId: "h", message: { role: "user", content: "跑一下" } },
    { type: "message", id: "a1", parentId: "u", message: { role: "assistant", content: [{ type: "toolCall", id: "k1", name: "bash", arguments: { command: "ccline" } }] } },
    { type: "message", id: "r1", parentId: "a1", isError: true, message: { role: "toolResult", toolCallId: "k1", isError: true, content: [{ type: "text", text: err }] } },
  ]);
  const tool = cleanTranscript("pi", p).turns.find((t) => t.role === "tool");
  assert.ok(tool, "应当有工具输出");
  const text = tool.text;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const n = text.charCodeAt(i + 1);
      assert.ok(n >= 0xdc00 && n <= 0xdfff, `位置 ${i} 有孤立的高位代理`);
    }
    if (c >= 0xdc00 && c <= 0xdfff) {
      const prev = text.charCodeAt(i - 1);
      assert.ok(prev >= 0xd800 && prev <= 0xdbff, `位置 ${i} 有孤立的低位代理`);
    }
  }
  assert.ok(Buffer.byteLength(JSON.stringify({ text }), "utf8") > 0, "JSON 必须能编码成 utf-8");
});

test("sliceDispatchSegments：按真实用户消息的派活标记切段，忽略交接摘要、助手与工具输出", () => {
  const segs = sliceDispatchSegments([
    { anchor: "u0", role: "user", text: "标记前的普通消息" },
    { anchor: "a0", role: "assistant", text: "好的，开工跑 `ab brief --worker --scene code --req fake/a --task 00-fake`" },
    { anchor: "u1", role: "user", text: "开工跑 `ab brief --worker --scene code --req demo/a --task 01-code`\n任务 A" },
    { anchor: "t1", role: "tool", text: "Error: ab brief --worker --scene review --req fake/b --task 99-tool" },
    { anchor: "a1", role: "assistant", text: "完成 A" },
    {
      anchor: "u2",
      role: "user",
      text: "Context handoff (full_thread_summary):\n上一单开工跑 `ab brief --worker --scene code --req demo/a --task 01-code`\n\nUser message:\n开工跑 `ab brief --worker --scene review --req demo/b --task 02-review`\n审查 B",
    },
    { anchor: "a2", role: "assistant", text: "审查意见 B" },
    {
      anchor: "u3",
      role: "user",
      text: "Context handoff (full_thread_summary):\n回顾 `ab brief --worker --scene code --req demo/a --task 01-code`\n\nUser message:\n继续补充 B 的细节",
    },
    { anchor: "u4", role: "user", text: "开工跑 `ab brief --worker --req demo/c --task 03-prep`\n无 scene" },
  ]);
  assert.deepEqual(
    segs.map((s) => ({ anchors: s.turns.map((t) => t.anchor), attribution: s.attribution })),
    [
      { anchors: ["u0", "a0"], attribution: null },
      { anchors: ["u1", "t1", "a1"], attribution: { req: "demo/a", task: "01-code", scenes: ["code"] } },
      { anchors: ["u2", "a2", "u3"], attribution: { req: "demo/b", task: "02-review", scenes: ["review"] } },
      { anchors: ["u4"], attribution: { req: "demo/c", task: "03-prep", scenes: [] } },
    ],
  );
});

test("Pi 分叉会话：顺 parentSession 链解析出根会话 id；非分叉会话不设 root", () => {
  const rootFile = file("2026-12-08T01-00-00-000Z_pi-root-001.jsonl", [
    { type: "session", version: 3, id: "pi-root-001", cwd: "/repo" },
    { type: "message", id: "u1", parentId: null, message: { role: "user", content: "根会话" } },
  ]);
  const midFile = file("2026-12-08T01-05-00-000Z_pi-mid-002.jsonl", [
    { type: "session", version: 3, id: "pi-mid-002", cwd: "/repo", parentSession: rootFile },
    { type: "message", id: "u2", parentId: null, message: { role: "user", content: "中间分叉" } },
  ]);
  const leafFile = file("2026-12-08T01-10-00-000Z_pi-leaf-003.jsonl", [
    { type: "session", version: 3, id: "pi-leaf-003", cwd: "/repo", parentSession: midFile },
    { type: "message", id: "u3", parentId: null, message: { role: "user", content: "叶子分叉" } },
  ]);
  const missingParentLeaf = file("2026-12-08T01-15-00-000Z_pi-leaf-004.jsonl", [
    { type: "session", version: 3, id: "pi-leaf-004", cwd: "/repo", parentSession: join(dir, "2026-12-08T00-50-00-000Z_pi-gone-000.jsonl") },
    { type: "message", id: "u4", parentId: null, message: { role: "user", content: "父文件已删" } },
  ]);
  assert.equal(cleanTranscript("pi", rootFile).root, undefined);
  assert.equal(cleanTranscript("pi", midFile).root, "pi-root-001");
  assert.equal(cleanTranscript("pi", leafFile).root, "pi-root-001");
  assert.equal(cleanTranscript("pi", missingParentLeaf).root, "pi-gone-000");
});

test("worker 识别：Claude 顶层会话带派活标记、agy 带 worker scene=\"review\" 均判为 worker；交接摘要不误判", () => {
  const claudeWorker = file("claude-top-worker.jsonl", [
    { isSidechain: false, type: "user", uuid: "u1", message: { role: "user", content: "开工跑 `ab brief --worker --scene code --req demo/a --task 01-code`\n修 bug" } },
  ]);
  const claudeMain = file("claude-top-main.jsonl", [
    { isSidechain: false, type: "user", uuid: "u1", message: { role: "user", content: "帮我看下这个报错" } },
  ]);
  const claudeLongWorker = file("claude-top-long-worker.jsonl", [
    { isSidechain: false, type: "user", uuid: "u1", message: { role: "user", content: "x".repeat(20_000) + "\n开工跑 `ab brief --worker --req demo/a --task 01-code`" } },
  ]);
  const claudeHandoffMain = file("claude-handoff-main.jsonl", [
    {
      isSidechain: false,
      type: "user",
      uuid: "u1",
      message: { role: "user", content: "Context handoff (full_thread_summary):\n之前跑了 `ab brief --worker --scene code`\n\nUser message:\n正常主会话提问" },
    },
  ]);
  assert.equal(cleanTranscript("claude", claudeWorker).worker, true);
  assert.equal(workerIdentity(claudeWorker), true);
  assert.equal(isWorkerTranscript(claudeWorker), true);
  assert.equal(cleanTranscript("claude", claudeMain).worker, false);
  assert.equal(workerIdentity(claudeMain), false);
  assert.equal(cleanTranscript("claude", claudeLongWorker).worker, true);
  assert.equal(workerIdentity(claudeLongWorker), true);
  assert.equal(cleanTranscript("claude", claudeHandoffMain).worker, false);
  assert.equal(workerIdentity(claudeHandoffMain), false);

  const agyReview = file("agy-worker-scene.jsonl", [
    { type: "SYSTEM_MESSAGE", step_index: 0, content: '<agentbrain project="agentbrain" worker scene="review">\n规则\n</agentbrain>' },
    { type: "USER_INPUT", step_index: 1, content: "<USER_REQUEST>审查改动</USER_REQUEST>" },
  ]);
  assert.equal(cleanTranscript("agy", agyReview).worker, true);
  assert.equal(workerIdentity(agyReview), true);
  assert.equal(isWorkerTranscript(agyReview), true);
});
