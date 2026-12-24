/**
 * 命令行流程。运行：node --test src/cli.test.ts
 * store 与清单都指向临时目录，不碰真实的 ~/.agentbrain 与 pm。
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Store, SCHEMA_VERSION } from "./store.ts";
import { relateInput } from "./l2.ts";
import * as intake from "./intake.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "ab-cli-")));
const home = join(dir, "store");
const fakeHome = join(dir, "fakehome");
const repos = join(dir, "pm/repos");
mkdirSync(repos, { recursive: true });

// 子进程不走真实宿主：假 ps 把父进程报成 pi，假 home 里放一份 transcript。
const SESSION = "cli-test-session";
const bin = join(dir, "bin");
mkdirSync(bin);
// CLI 的父进程就是本测试进程；ps -A -o pid=,ppid=,<col>= 都报它为 pi。
writeFileSync(join(bin, "ps"), `#!/bin/sh\necho '${process.pid} 1 pi'\n`);
chmodSync(join(bin, "ps"), 0o755);
const keyRead = join(dir, "fake-key-read");
writeFileSync(join(bin, "security"), `#!/bin/sh\ntouch '${keyRead}'\necho fixture-key\n`);
chmodSync(join(bin, "security"), 0o755);
const networkGuard = join(dir, "offline.mjs");
writeFileSync(networkGuard, `
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { syncBuiltinESMExports } from 'node:module';
const blocked = () => { throw new Error('测试禁止真实网络请求'); };
http.request = http.get = https.request = https.get = net.connect = net.createConnection = blocked;
net.Socket.prototype.connect = blocked;
syncBuiltinESMExports();
globalThis.fetch = async (url, init) => {
  if (String(url) !== 'https://embedding.invalid/v1/embeddings') blocked();
  const body = JSON.parse(init.body);
  if (body.model === 'fail') return new Response(JSON.stringify({ error: { message: '假接口故障' } }), { status: 503 });
  // 同步整批是脏的（含 SYNCFAIL）就失败，但查询向量仍算得出：用来造 pending>0
  if (body.input.some((t) => t.includes('SYNCFAIL'))) return new Response(JSON.stringify({ error: { message: '假同步故障' } }), { status: 503 });
  // model=cross：文本里写 SIM0.7 就得到与查询（[1,0]）相似度 0.7 的向量，没写就是 1.0
  const vec = (text) => {
    if (body.model !== 'cross') return [1, 0, 0];
    const m = /SIM([0-9.]+)/.exec(text);
    const s = m ? Number(m[1]) : 1;
    return [s, Math.sqrt(Math.max(0, 1 - s * s))];
  };
  return new Response(JSON.stringify({ data: body.input.map((text, index) => ({ index, embedding: vec(text) })) }));
};
`);
const transcriptDir = join(fakeHome, ".pi/agent/sessions/x");
mkdirSync(transcriptDir, { recursive: true });
writeFileSync(
  join(transcriptDir, `2026-01-01T00-00-00-000Z_${SESSION}.jsonl`),
  [
    { type: "message", id: "e1", parentId: null, message: { role: "user", content: "fixture 用户原话" } },
    { type: "message", id: "e2", parentId: "e1", message: { role: "assistant", content: "fixture 助手回复" } },
  ]
    .map((l) => JSON.stringify(l))
    .join("\n") + "\n",
);

function repo(name: string): string {
  const r = join(dir, name);
  execFileSync("git", ["init", "-q", r]);
  writeFileSync(join(repos, `${name}.md`), `- 路径：\`${r}\`\n`);
  return r;
}
const alpha = repo("alpha");
const beta = repo("beta");
const nowhere = join(dir, "nowhere");
mkdirSync(nowhere);

const CLI = join(import.meta.dirname, "cli.ts");

function ab(args: string[], cwd: string, storeHome = home, extraEnv: Record<string, string> = {}): { out: string; err: string; code: number } {
  try {
    const out = execFileSync("node", ["--import", networkGuard, CLI, ...args], {
      cwd,
      encoding: "utf8",
      env: {
        ...process.env,
        AB_HOME: storeHome,
        AGENTBRAIN_HOME: storeHome,
        AB_REGISTRY: repos,
        HOME: fakeHome,
        PATH: `${bin}:${process.env.PATH}`,
        CLAUDE_CODE_SESSION_ID: "",
        CODEX_THREAD_ID: "",
        PI_SESSION_ID: SESSION,
        ...extraEnv,
      },
    });
    return { out, err: "", code: 0 };
  } catch (e) {
    const err = e as { stdout?: string; stderr?: string; status?: number };
    return { out: err.stdout ?? "", err: err.stderr ?? "", code: err.status ?? -1 };
  }
}

test("hook 只注入偏好和提醒，不再检索；search/get/brief 交付带会话", () => {
  const own = join(dir, "visibility-store");
  const remembered = ab(["remember", "--confirmed", "--kind", "pitfall", "--text", "自动检索不应注入的特有旧坑", "--summary", "fixture"], alpha, own);
  assert.equal(remembered.code, 0);
  const id = /\[([0-9a-f]{8})\]/.exec(remembered.out)![1];
  const hook = spawnSync("node", ["--import", networkGuard, CLI, "recall", "--hook"], {
    cwd: alpha, encoding: "utf8", input: JSON.stringify({ prompt: "自动检索不应注入的特有旧坑", cwd: alpha }),
    env: { ...process.env, AB_HOME: own, AB_REGISTRY: repos, HOME: fakeHome, PATH: `${bin}:${process.env.PATH}`, PI_SESSION_ID: SESSION },
  });
  assert.equal(hook.status, 0);
  const content = JSON.parse(hook.stdout).hookSpecificOutput.additionalContext;
  assert.equal(content, "");
  assert.doesNotMatch(content, /自动检索不应注入的特有旧坑/);
  for (const args of [["brief"], ["search", "特有旧坑"], ["get", id]]) assert.equal(ab(args, alpha, own).code, 0);
  const db = new DatabaseSync(join(own, "store.db"));
  try {
    const rows = db.prepare("SELECT path,host,session_id FROM inject_log WHERE substr(prop_id,1,8)=? ORDER BY id").all(id);
    assert.deepEqual(rows.map((r) => r.path), ["brief", "search", "get"]);
    assert.ok(rows.every((r) => r.host === "pi" && r.session_id === SESSION));
  } finally { db.close(); }
});

test("零结果 search 也记录查询事件，不伪造交付 id", () => {
  const own = join(dir, "empty-query-store");
  const result = ab(["search", "nonexistent_unique_query_123"], alpha, own);
  assert.equal(result.code, 0, result.err);
  const db = new DatabaseSync(join(own, "store.db"));
  try {
    const queries = db.prepare("SELECT host,session_id,path,ts FROM memory_queries").all();
    assert.equal(queries.length, 1);
    assert.equal(queries[0].host, "pi");
    assert.equal(queries[0].session_id, SESSION);
    assert.equal(queries[0].path, "search");
    assert.ok(Number.isFinite(Date.parse(String(queries[0].ts))));
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM inject_log").get()?.n, 0);
  } finally { db.close(); }
});

test("已登记仓库 remember 一个坑后 brief 能看到", () => {
  const r = ab(["remember", "--confirmed", "--kind", "pitfall", "--text", "别在 alpha 里用全局锁", "--summary", "讨论锁"], alpha);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /已记住/);
  const b = ab(["brief"], alpha);
  assert.match(b.out, /别在 alpha 里用全局锁/);
  assert.match(b.out, /<agentbrain project="alpha">/);
});

test("全局规则出现在另一个已登记仓库的 brief 里", () => {
  const r = ab(["remember", "--confirmed", "--global", "--kind", "rule", "--text", "实现交给 Codex", "--summary", "分工"], alpha);
  assert.equal(r.code, 0, r.err);
  const b = ab(["brief"], beta);
  assert.match(b.out, /实现交给 Codex/);
});

test("--worker 只看得到标了 for_workers 的全局规则", () => {
  const marked = ab(
    ["remember", "--confirmed", "--global", "--for-workers", "--kind", "rule", "--text", "代码风格统一两个空格", "--summary", "风格"],
    alpha,
  );
  assert.equal(marked.code, 0, marked.err);
  const b = ab(["brief", "--worker"], beta);
  assert.match(b.out, /代码风格统一两个空格/);
  assert.doesNotMatch(b.out, /实现交给 Codex/);
  assert.match(b.out, /worker/);
});

test("pm 仓库里不给项目名时，brief 给全局规则和各项目概况", () => {
  execFileSync("git", ["init", "-q", join(dir, "pm")]);
  const b = ab(["brief"], join(dir, "pm"));
  assert.equal(b.code, 0, b.err);
  assert.match(b.out, /实现交给 Codex/);
  assert.match(b.out, /^各项目概况（已确认的坑\/规则\/决定，全为 0 的不列）：alpha 1\/0\/0$/m, "一行列完，省下预算给规则");
  assert.doesNotMatch(b.out, /beta/, "没有已确认坑、规则、决定的项目不占 brief 预算");
});

test("pm 仓库 brief --scene 只给全局场景规则并提示各项目条数，指明项目才给该项目", async (t) => {
  const own = join(dir, "pm-brief");
  const pm = repo("pm");
  t.after(() => rmSync(join(repos, "pm.md")));
  for (const [text, flags] of [
    ["全局核对发布公告", ["--global"]],
    ["pm 合并前核对派活记录", []],
    ["pm 设计阶段检查门槛", ["--scene", "design"]],
  ] as const) {
    const r = ab(["remember", "--confirmed", "--kind", "rule", "--text", text, "--summary", "pm", ...flags], pm, own);
    assert.equal(r.code, 0, r.err);
  }
  const { Store } = await import("./store.ts");
  const store = new Store(join(own, "store.db"), join(own, "index.db"));
  store.remember(store.ensureProject("pm"), null, false, {
    kind: "rule", text: "pm 复核队列异常处理步骤", confirmed: true, scenes: ["design"],
    trigger: "当队列异常时", on_demand: true,
    source: { host: null, session_id: null, transcript: null, anchor: null, summary: "pm" },
  });
  store.close();
  const b = ab(["brief", "--scene", "design"], pm, own);
  assert.equal(b.code, 0, b.err);
  assert.match(b.out, /^<agentbrain scope="pm" scene="design">/);
  for (const text of ["各项目概况", "全局核对发布公告"]) assert.ok(b.out.includes(text), b.out);
  assert.doesNotMatch(b.out, /pm 设计阶段检查门槛|队列异常/);
  assert.match(b.out, /各项目自己的规则没列：pm 2 条；用 ab brief <项目> --scene design 看/);
  const named = ab(["brief", "pm", "--scene", "design"], pm, own);
  assert.equal(named.code, 0, named.err);
  assert.match(named.out, /^<agentbrain project="pm" scene="design">/);
  for (const text of ["全局核对发布公告", "pm 合并前核对派活记录", "pm 设计阶段检查门槛", "队列异常"]) assert.ok(named.out.includes(text), named.out);
  assert.doesNotMatch(named.out, /pm 复核队列异常处理步骤/);
  assert.doesNotMatch(named.out, /各项目自己的规则没列/);
});

test("未登记目录 remember 不带 --global 报错", () => {
  const r = ab(["remember", "--kind", "note", "--text", "随便一条", "--summary", "无"], nowhere);
  assert.notEqual(r.code, 0);
  assert.match(r.err, /不是已登记项目/);
  const b = ab(["brief"], nowhere);
  assert.equal(b.code, 0, b.err);
  assert.match(b.out, /当前目录不是已登记项目/);
  assert.match(b.out, /实现交给 Codex/, "未登记目录仍给全局");
});

test("ps 失败时 remember 仍进 brief，status 报宿主检测失败", () => {
  writeFileSync(join(bin, "ps"), "#!/bin/sh\necho 'ps 坏了' >&2\nexit 1\n");
  const r = ab(["remember", "--confirmed", "--kind", "pitfall", "--text", "检测失败也要记住", "--summary", "无来源"], alpha);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /未找到会话记录，这条记忆没有可展开的来源/);
  assert.match(ab(["brief"], alpha).out, /检测失败也要记住/);
  assert.match(ab(["status"], alpha).out, /宿主检测失败/);
  writeFileSync(join(bin, "ps"), `#!/bin/sh\necho '${process.pid} 1 pi'\n`);
});

test("多行记忆在 brief 里压成一行，后半段还在", () => {
  const r = ab(["remember", "--confirmed", "--kind", "pitfall", "--text", "第一行\n\n第二行还在", "--summary", "多行"], alpha);
  assert.equal(r.code, 0, r.err);
  const b = ab(["brief"], alpha);
  assert.match(b.out, /第一行 \/ 第二行还在/);
});

test("--worker 全局规则很多时项目坑仍在", () => {
  for (let i = 0; i < 60; i++) {
    const r = ab(
      ["remember", "--confirmed", "--global", "--for-workers", "--kind", "rule", "--text", `子代理规则第 ${i} 条 `.padEnd(80, "x"), "--summary", "预算"],
      alpha,
    );
    assert.equal(r.code, 0, r.err);
  }
  const pit = ab(["remember", "--confirmed", "--kind", "pitfall", "--text", "worker 预算下的项目坑", "--summary", "预算"], beta);
  assert.equal(pit.code, 0, pit.err);
  assert.match(ab(["brief", "--worker"], beta).out, /worker 预算下的项目坑/);
});

test("清单改名后 status 报孤立项目", () => {
  const r = ab(["remember", "--confirmed", "--kind", "note", "--text", "alpha 里的一条", "--summary", "孤立"], alpha);
  assert.equal(r.code, 0, r.err);
  renameSync(join(repos, "alpha.md"), join(repos, "gamma.md"));
  try {
    assert.match(ab(["status"], beta).out, /孤立项目: alpha/);
  } finally {
    renameSync(join(repos, "gamma.md"), join(repos, "alpha.md"));
  }
});

test("agent 不带 --confirmed 的 remember：照常生效、标未确认，能搜到、不进 brief；用户 confirm 后进 brief（§8.8）", () => {
  const r = ab(["remember", "--kind", "pitfall", "--text", "自己记下的未确认坑", "--summary", "自记"], alpha);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /已记住 \[[0-9a-f]{8}\]/);
  assert.match(r.out, /未确认：不进 brief/);
  const id = r.out.match(/\[([0-9a-f]{8})\]/)![1];
  assert.doesNotMatch(ab(["brief"], alpha).out, /自己记下的未确认坑/);
  assert.match(ab(["search", "自己记下的未确认坑"], alpha).out, new RegExp(`\\[${id}\\].*\\[未确认\\]`));
  assert.doesNotMatch(ab(["get", id], alpha).out, /候选/);
  assert.match(ab(["confirm", id], alpha).out, new RegExp(`已确认 \\[${id}\\]`));
  assert.match(ab(["brief"], alpha).out, /自己记下的未确认坑/);
  const c = ab(["remember", "--confirmed", "--kind", "pitfall", "--text", "用户要记的坑直接生效", "--summary", "用户要记"], alpha);
  assert.match(ab(["brief"], alpha).out, /用户要记的坑直接生效/, c.err);
  assert.notEqual(ab(["stage", id], alpha).code, 0, "ab stage 已删除");
});
test("未带 --confirmed 的坑不进 brief，search 标未确认，confirm 后进 brief", () => {
  const r = ab(["remember", "--kind", "pitfall", "--text", "agent 自记的坑", "--summary", "自记"], alpha);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /未确认：不进 brief/);
  const id = r.out.match(/\[([0-9a-f]{8})\]/)![1];
  const before = ab(["brief"], alpha);
  assert.doesNotMatch(before.out, /agent 自记的坑/);
  assert.match(before.out, /另有 \d+ 条 agent 自记未确认/);
  const s = ab(["search", "agent 自记的坑"], alpha);
  assert.match(s.out, /\[未确认\]/);
  const g = ab(["get", id], alpha);
  assert.match(g.out, /未确认（agent 自记）/);
  const c = ab(["confirm", id], alpha);
  assert.match(c.out, new RegExp(`已确认 \\[${id}\\] agent 自记的坑`));
  assert.match(ab(["brief"], alpha).out, /agent 自记的坑/);
  assert.match(ab(["confirm", id], alpha).out, /已是确认状态/);
  const missing = ab(["confirm", "deadbeef"], alpha);
  assert.notEqual(missing.code, 0);
  assert.match(missing.err, /找不到记忆/);
});

test("--worker 排除未确认的 for_workers 全局规则", () => {
  const r = ab(
    ["remember", "--global", "--for-workers", "--kind", "rule", "--text", "子代理不该看到这条未确认规则", "--summary", "自记"],
    alpha,
  );
  assert.equal(r.code, 0, r.err);
  const b = ab(["brief", "--worker"], beta);
  assert.doesNotMatch(b.out, /子代理不该看到这条未确认规则/);
  assert.doesNotMatch(b.out, /另有 \d+ 条 agent 自记未确认/);
  assert.match(b.out, /不写记忆/);
});

test("search、get、archive 基本流程", () => {
  const s = ab(["search", "全局锁"], alpha);
  assert.match(s.out, /alpha 坑\[用户确认\]\[字面\]: 别在 alpha 里用全局锁/);
  const id = s.out.match(/\[([0-9a-f]{8})\]/)![1];

  const g = ab(["get", id], beta);
  assert.match(g.out, /别在 alpha 里用全局锁/);
  assert.doesNotMatch(g.out, /讨论锁/, "来源放 --expand");
  assert.match(g.out, /--expand/);
  const expanded = ab(["get", id, "--expand"], beta);
  assert.match(expanded.out, /讨论锁/);
  assert.match(expanded.out, /fixture 用户原话/);
  assert.ok(expanded.out.indexOf("fixture 用户原话") < expanded.out.indexOf("fixture 助手回复"));

  const missing = ab(["get", "deadbeef"], alpha);
  assert.notEqual(missing.code, 0);
  assert.match(missing.out, /找不到记忆/);

  const a = ab(["archive", id], alpha);
  assert.match(a.out, /已归档/);
  assert.doesNotMatch(ab(["search", "全局锁"], alpha).out, /全局锁/);
  assert.match(ab(["search", "全局锁", "--archived"], alpha).out, /全局锁/);
  assert.match(ab(["archive", id, "--reactivate"], alpha).out, /已恢复/);
  assert.match(ab(["search", "全局锁"], alpha).out, /全局锁/);
});

test("ab get 一次多个编号：条目与主题混用、重复只出一次、错的写一行说明、退出码 1、只记打印条目", async () => {
  const own = join(dir, "multi-get");
  const a = ab(["remember", "--confirmed", "--kind", "rule", "--text", "多编号条目甲", "--summary", "多编号"], alpha, own);
  const b = ab(["remember", "--confirmed", "--kind", "pitfall", "--text", "多编号条目乙", "--summary", "多编号"], alpha, own);
  assert.equal(a.code, 0, a.err);
  assert.equal(b.code, 0, b.err);
  const idA = /\[([0-9a-f]{8})\]/.exec(a.out)![1];
  const idB = /\[([0-9a-f]{8})\]/.exec(b.out)![1];
  const { Store } = await import("./store.ts");
  const { relateInput } = await import("./l2.ts");
  const s = new Store(join(own, "store.db"), join(own, "index.db"));
  const pid = s.ensureProject("alpha");
  const pa = [...s.project().props.values()].find((p) => p.id.startsWith(idA))!;
  s.commit([{ kind: "member", project_id: pid, session_id: null, target_id: pa.id, body: { theme: "th000001", op: "join", title: "多编号主题", project_id: pid, reason: "夹具", model: "fixture", prompt_version: "v0", input: relateInput(pa) } }], () => {});
  s.close();
  const db0 = new DatabaseSync(join(own, "store.db"));
  db0.exec("DELETE FROM inject_log");
  db0.close();

  const r = ab(["get", idA, "th000001", "ffffffff", idB, idA, "--expand"], alpha, own);
  assert.equal(r.code, 1, "有错编号时退出码 1");
  assert.match(r.out, /多编号条目甲/);
  assert.match(r.out, /多编号条目乙/);
  assert.match(r.out, /多编号主题/);
  assert.equal((r.out.match(new RegExp(`^\\[${idA}\\]`, "gm")) ?? []).length, 1, "重复的只出一次");
  assert.equal((r.out.match(/^\[th000001\] 主题/gm) ?? []).length, 1);
  assert.match(r.out, new RegExp(`^\\[${idB}\\]`, "m"));
  assert.equal((r.out.match(/fixture 用户原话/g) ?? []).length, 2, "--expand 对每条都生效");
  assert.match(r.out, /找不到记忆: ffffffff/, "说明写在正文里，丢掉 stderr 也看得见");
  assert.ok(r.out.indexOf("找不到记忆: ffffffff") < r.out.indexOf(`[${idB}]`), "说明在它自己的位置上");
  const db = new DatabaseSync(join(own, "store.db"));
  const logged = db.prepare("SELECT prop_id FROM inject_log WHERE path='get'").all() as { prop_id: string }[];
  db.close();
  assert.equal(logged.length, 2, "inject_log 只记打印出来的 2 个条目，主题不记");
  assert.deepEqual(new Set(logged.map((x) => x.prop_id.slice(0, 8))), new Set([idA, idB]));

  const oneBad = ab(["get", "ffffffff"], alpha, own);
  assert.equal(oneBad.code, 1);
  assert.match(oneBad.out, /找不到记忆: ffffffff/);
});

test("correct 未确认时旧条目仍在 brief，确认后旧条目消失且 search --archived 标已被替代", () => {
  const own = join(dir, "correct-home");
  const run = (args: string[]) => {
    try {
      const out = execFileSync("node", ["--import", networkGuard, CLI, ...args], {
        cwd: alpha,
        encoding: "utf8",
        env: { ...process.env, AB_HOME: own, AB_REGISTRY: repos, HOME: fakeHome, PATH: `${bin}:${process.env.PATH}`, PI_SESSION_ID: SESSION },
      });
      return { out, err: "", code: 0 };
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string; status?: number };
      return { out: err.stdout ?? "", err: err.stderr ?? "", code: err.status ?? -1 };
    }
  };
  const old = run(["remember", "--confirmed", "--kind", "pitfall", "--text", "锁用全局一把", "--summary", "锁"]);
  assert.equal(old.code, 0, old.err);
  const oldId = old.out.match(/\[([0-9a-f]{8})\]/)![1];
  const neu = run(["correct", oldId, "--text", "锁按账户分", "--summary", "纠正锁"]);
  assert.equal(neu.code, 0, neu.err);
  const neuId = neu.out.match(/\[([0-9a-f]{8})\]/)![1];
  const before = run(["brief"]);
  assert.match(before.out, new RegExp(`锁用全局一把（有待确认的纠正 \\[${neuId}\\]）`));
  // 未确认纠正不进规则正文，只进主会话「待用户拍板」高信号展开块
  const bodyPart = before.out.split("待用户拍板")[0];
  assert.doesNotMatch(bodyPart, /锁按账户分/);
  assert.match(before.out, new RegExp(`待用户拍板[\\s\\S]*\\[${neuId}\\] 纠正→${oldId}·alpha: 锁按账户分`));
  assert.match(run(["get", oldId]).out, new RegExp(`\n待确认的纠正 \\[${neuId}\\]: 锁按账户分（认可用 ab confirm ${neuId}，否决用 ab archive ${neuId}）`));
  assert.match(run(["search", "全局一把"]).out, new RegExp(`坑\\[用户确认\\]\\[字面\\]（有待确认的纠正 \\[${neuId}\\]）: 锁用全局一把`));
  assert.match(run(["recall", "锁用全局一把"]).out, new RegExp(`坑（有待确认的纠正 \\[${neuId}\\]）: 锁用全局一把`));
  assert.equal(run(["confirm", neuId]).code, 0);
  const after = run(["brief"]);
  assert.doesNotMatch(after.out, /锁用全局一把/);
  assert.match(after.out, /锁按账户分/);
  assert.match(run(["search", "全局一把", "--archived"]).out, /已被替代/);
  const again = run(["correct", oldId, "--text", "再改一次", "--summary", "二次"]);
  assert.notEqual(again.code, 0);
  assert.match(again.err, /只能纠正仍有效的记忆/);
});

test("ab correct：直接替代没确认过的旧条目、继承项目/适用情形/场景/主题，归档恢复；用户确认/代码核对/红线各对；标记改成有更新", () => {
  const own = join(dir, "correct-inherit-home");
  const s = new Store(join(own, "store.db"), join(own, "index.db"));
  const pid = s.ensureProject("alpha");
  const src0 = { host: null, session_id: null, transcript: null, anchor: null, summary: "fixture" };
  const old = s.remember(pid, null, false, { kind: "pitfall", text: "旧坑：锁用全局一把", trigger: "当多线程写缓存时", scenes: ["code"], confirmed: false, origin: "extract", source: src0 });
  s.commit([{ kind: "member", project_id: pid, session_id: null, target_id: old, body: { theme: "th123456", op: "join", title: "缓存锁", project_id: pid, reason: "fixture", model: "fixture", prompt_version: "fixture", input: relateInput(s.project().props.get(old)!) } }], () => {});
  const userOld = s.remember(pid, null, false, { kind: "pitfall", text: "用户确认的旧坑", confirmed: true, source: src0 });
  const codeOld = s.remember(pid, null, false, { kind: "pitfall", text: "代码核对过的旧坑", confirmed: false, origin: "extract", source: src0 });
  s.lifecycle("confirm", codeOld, null, { by: "code" });
  const redOld = s.remember(pid, null, false, { kind: "rule", text: "红线旧规则", confirmed: true, source: src0 });
  s.lifecycle("tag", redOld, null, { redline: true });
  const draftOld = s.remember(pid, null, false, { kind: "pitfall", text: "被模型判成有更新的旧草稿", confirmed: false, origin: "extract", source: src0 });
  const draftNew = s.remember(pid, null, false, { kind: "pitfall", text: "模型判出的新草稿", confirmed: false, origin: "extract", source: src0 });
  s.commit([{ kind: "relate", project_id: pid, session_id: null, target_id: draftNew, body: { outcome: "supersedes", target: draftOld, reason: "模型建议", model: "fixture" } }], () => {});
  s.close();

  const ok = (args: string[]) => { const r = ab(args, alpha, own); assert.equal(r.code, 0, r.err); return r.out; };
  const idOf = (out: string) => /\[([0-9a-f]{8})\]/.exec(out)![1];
  const byPrefix = (props: Map<string, { id: string }>, prefix: string) => {
    const hit = [...props.values()].find((p) => p.id.startsWith(prefix));
    assert.ok(hit, `找不到 ${prefix}`);
    return hit as any;
  };

  // 打开没人确认的坑
  const opened = ok(["get", old.slice(0, 8)]);
  assert.match(opened, /旧坑：锁用全局一把/);
  // ab correct 直接生效（不等新条目被确认）
  const corrOut = ok(["correct", old.slice(0, 8), "--text", "新坑：锁按账户分", "--summary", "纠正锁"]);
  const neu = idOf(corrOut);
  assert.match(corrOut, new RegExp(`^已纠正 \\[${neu}\\] 替代 \\[${old.slice(0, 8)}\\]: 新坑：锁按账户分$`, "m"));
  const s2 = new Store(join(own, "store.db"), join(own, "index.db"));
  try {
    const props = s2.project().props;
    assert.equal(props.get(old)!.state, "superseded");
    const np = byPrefix(props, neu);
    assert.equal(np.project_id, pid, "继承项目");
    assert.equal(np.trigger, "当多线程写缓存时", "继承适用情形");
    assert.deepEqual(np.scenes, ["code"], "继承场景");
    assert.deepEqual(np.themes, ["th123456"], "继承主题");
  } finally { s2.close(); }
  assert.doesNotMatch(ok(["search", "锁用全局一把"]), /锁用全局一把/);
  assert.match(ok(["search", "锁按账户分"]), /锁按账户分/);
  ok(["archive", neu]);
  const s3 = new Store(join(own, "store.db"), join(own, "index.db"));
  try { assert.equal(s3.project().props.get(old)!.state, "active", "归档更正后旧条目恢复"); } finally { s3.close(); }

  // 用户确认过的旧条目：照旧等用户确认新条目，输出说清旧条目仍然有效
  const uOut = ok(["correct", userOld.slice(0, 8), "--text", "用户旧坑的更正", "--summary", "纠正"]);
  const uNew = idOf(uOut);
  assert.match(uOut, new RegExp(`^已写下更正 \\[${uNew}\\]，旧条目 \\[${userOld.slice(0, 8)}\\] 是用户确认的，仍然有效；用户认可后 ab confirm ${uNew} 才替代$`, "m"), uOut);
  let chk = new Store(join(own, "store.db"), join(own, "index.db"));
  assert.deepEqual([chk.project().props.get(userOld)!.state, chk.project().props.get(userOld)!.pending_corrections.map((x) => x.slice(0, 8))], ["active", [uNew]]);
  chk.close();
  ok(["confirm", uNew]);
  chk = new Store(join(own, "store.db"), join(own, "index.db"));
  assert.equal(chk.project().props.get(userOld)!.state, "superseded");
  chk.close();

  // 代码核对过的旧条目也不是用户确认的：直接替代
  const cOut = ok(["correct", codeOld.slice(0, 8), "--text", "代码旧坑的更正", "--summary", "纠正"]);
  const cNew = idOf(cOut);
  assert.match(cOut, new RegExp(`^已纠正 \\[${cNew}\\] 替代 \\[${codeOld.slice(0, 8)}\\]: 代码旧坑的更正$`, "m"), cOut);
  chk = new Store(join(own, "store.db"), join(own, "index.db"));
  assert.equal(chk.project().props.get(codeOld)!.state, "superseded");
  chk.close();
  ok(["archive", cNew]);
  chk = new Store(join(own, "store.db"), join(own, "index.db"));
  assert.equal(chk.project().props.get(codeOld)!.state, "active");
  chk.close();

  // 红线旧条目不自动停用，输出说清是红线仍然有效
  const rOut = ok(["correct", redOld.slice(0, 8), "--text", "红线旧规则的更正", "--summary", "纠正"]);
  const rNew = idOf(rOut);
  assert.match(rOut, new RegExp(`^已写下更正 \\[${rNew}\\]，旧条目 \\[${redOld.slice(0, 8)}\\] 是红线，仍然有效；用户认可后 ab confirm ${rNew} 才替代$`, "m"), rOut);
  chk = new Store(join(own, "store.db"), join(own, "index.db"));
  assert.deepEqual([chk.project().props.get(redOld)!.state, chk.project().props.get(redOld)!.pending_corrections.map((x) => x.slice(0, 8))], ["active", [rNew]]);
  chk.close();
  ok(["confirm", rNew]);
  chk = new Store(join(own, "store.db"), join(own, "index.db"));
  assert.equal(chk.project().props.get(redOld)!.state, "superseded");
  chk.close();

  // 模型判出来的替代：标记文字改成有更新，新条目打开显示更新了谁
  assert.match(ok(["get", draftOld.slice(0, 8)]), new RegExp(`有更新，以 \\[${draftNew.slice(0, 8)}\\] 为准`));
  assert.match(ok(["search", "被模型判成有更新的旧草稿"]), new RegExp(`\\[有更新，以 ${draftNew.slice(0, 8)} 为准\\]`));
  assert.match(ok(["get", draftNew.slice(0, 8)]), /更新了 \[[0-9a-f]{8}\]：被模型判成有更新的旧草稿/);
});

test("有更新标记补齐：模型判的替代挂最新新条，新条确认/旧条代码或印证转正/第二目标一样；跨范围只在 get 提示，用户确认照旧待确认", () => {
  const own = join(dir, "mark-fill-home");
  const s = new Store(join(own, "store.db"), join(own, "index.db"));
  const pid = s.ensureProject("alpha");
  const src0 = { host: null, session_id: null, transcript: null, anchor: null, summary: "fixture" };
  const put = (text: string, projectId: string | null = pid) => s.remember(projectId, null, false, { kind: "pitfall", text, confirmed: false, origin: "extract", basis: "agent_inference", evidence: [], source: src0 });
  const relate = (from: string, to: string) => s.commit([{ kind: "relate", project_id: pid, session_id: null, target_id: from, body: { outcome: "supersedes", target: to, reason: "模型建议", model: "fixture" } }], () => {});
  const old1 = put("有更新的旧坑一：苹果");
  const new1 = s.remember(pid, null, false, { kind: "pitfall", text: "已确认的新坑一：橘柚", confirmed: true, source: src0 });
  relate(new1, old1);
  const oldCode = put("代码核对转正的旧坑二：香蕉");
  s.lifecycle("confirm", oldCode, null, { by: "code" });
  const new2 = put("未确认的新坑二：葡萄");
  relate(new2, oldCode);
  const oldCorr = put("印证转正的旧坑三：西瓜");
  s.lifecycle("confirm", oldCorr, null, { by: "corroboration", sessions: ["s1", "s2"] });
  const new3 = put("未确认的新坑三：荔枝");
  relate(new3, oldCorr);
  const oldFirst = put("同一题第一个旧目标");
  const oldSecond = put("同一题第二个旧目标：山竹");
  const newMulti = put("同一题的新条目");
  relate(newMulti, oldFirst);
  relate(newMulti, oldSecond);
  const oldMulti = put("被两条新条判替代的旧条目");
  const newEarly = put("较早的新条目");
  const newLate = put("最新的新条目");
  relate(newEarly, oldMulti);
  relate(newLate, oldMulti);
  const oldGlobal = put("全局旧条目：橙子", null);
  const newProj = put("项目新条目：柚子");
  relate(newProj, oldGlobal);
  const oldUser = s.remember(pid, null, false, { kind: "pitfall", text: "用户确认的旧坑：樱桃", confirmed: true, source: src0 });
  const newSug = put("建议替代用户确认旧坑");
  relate(newSug, oldUser);
  s.close();
  const out = (args: string[]) => { const r = ab(args, alpha, own); assert.equal(r.code, 0, r.err); return r.out; };
  const get = (id: string) => out(["get", id.slice(0, 8)]);
  assert.match(get(old1), new RegExp(`有更新，以 \\[${new1.slice(0, 8)}\\] 为准`));
  assert.match(get(oldCode), new RegExp(`有更新，以 \\[${new2.slice(0, 8)}\\] 为准`));
  assert.match(get(oldCorr), new RegExp(`有更新，以 \\[${new3.slice(0, 8)}\\] 为准`));
  assert.match(get(oldSecond), new RegExp(`有更新，以 \\[${newMulti.slice(0, 8)}\\] 为准`));
  assert.match(get(oldMulti), new RegExp(`有更新，以 \\[${newLate.slice(0, 8)}\\] 为准`));
  assert.doesNotMatch(out(["brief"]), /代码核对转正的旧坑二/);
  assert.match(out(["search", "代码核对转正的旧坑二"]), new RegExp(`有更新，以 ${new2.slice(0, 8)} 为准`));
  const globalGet = get(oldGlobal);
  assert.doesNotMatch(globalGet, /有更新，以 \[/);
  assert.match(globalGet, new RegExp(`\\[${newProj.slice(0, 8)}\\]（alpha）有更新的说法：项目新条目：柚子`));
  assert.doesNotMatch(out(["search", "全局旧条目"]), new RegExp(`有更新，以 ${newProj.slice(0, 8)} 为准`));
  const userGet = get(oldUser);
  assert.match(userGet, new RegExp(`模型建议替代本条 \\[${newSug.slice(0, 8)}\\]`));
  assert.doesNotMatch(userGet, new RegExp(`有更新，以 \\[${newSug.slice(0, 8)}\\] 为准`));
});

test("主题总结句标记：只引用有更新的旧条目才加「有更新，以新编号为准」，已引用新条目或旧条目没有更新不加；搜索页和 ab get th 都带", async () => {
  const own = join(dir, "summary-mark-home");
  const s = new Store(join(own, "store.db"), join(own, "index.db"));
  const pid = s.ensureProject("alpha");
  const src0 = { host: null, session_id: null, transcript: null, anchor: null, summary: "fixture" };
  const put = (text: string) => s.remember(pid, null, false, { kind: "pitfall", text, confirmed: false, origin: "extract", basis: "agent_inference", evidence: [], source: src0 });
  const relate = (from: string, to: string) => s.commit([{ kind: "relate", project_id: pid, session_id: null, target_id: from, body: { outcome: "supersedes", target: to, reason: "模型建议", model: "fixture" } }], () => {});
  const oldOnly = put("只引用旧条目的总结依据：青柠");
  const newOnly = put("只引用新条目的依据：柠檬");
  relate(newOnly, oldOnly);
  const oldBoth = put("两个都引用的旧条目：蓝莓");
  const newBoth = put("两个都引用的新条目：树莓");
  relate(newBoth, oldBoth);
  const plain = put("旧的没有更新：草莓");
  for (const [i, id] of [oldOnly, newOnly, oldBoth, newBoth, plain].entries()) {
    const p = s.project().props.get(id)!;
    s.commit([{ kind: "member", project_id: pid, session_id: null, target_id: id, body: { theme: "th000001", op: "join", title: i === 0 ? "混合总结主题" : undefined, project_id: pid, reason: "夹具", model: "fixture", prompt_version: "v0", input: relateInput(p) } }], () => {});
  }
  const { publishKnowledge, publishSummary } = await import("./knowledge.ts");
  publishKnowledge(s, "th000001", { fence: () => {} });
  const basis = s.project().themes.get("th000001")!.knowledge!.basis;
  publishSummary(s, "th000001", { lines: [
    { text: "只引用旧的总结", cites: [oldOnly] },
    { text: "新旧都引用的总结", cites: [oldBoth, newBoth] },
    { text: "旧的平淡总结", cites: [plain] },
  ], by: { model: "fixture", prompt_version: "p" } }, { fence: () => {}, run: "summarize-20261223000000-aaaa", basis });
  s.close();
  const out = (args: string[]) => { const r = ab(args, alpha, own); assert.equal(r.code, 0, r.err); return r.out; };
  const searchOut = out(["search", "青柠"]);
  assert.match(searchOut, new RegExp(`只引用旧的总结（有更新，以 \\[${newOnly.slice(0, 8)}\\] 为准）`), searchOut);
  const themeOut = out(["get", "th000001"]);
  const lines = themeOut.split("\n");
  const onlyLine = lines.find((l) => l.includes("只引用旧的总结"))!;
  assert.match(onlyLine, new RegExp(`有更新，以 \\[${newOnly.slice(0, 8)}\\] 为准`));
  const bothLine = lines.find((l) => l.includes("新旧都引用的总结"))!;
  assert.doesNotMatch(bothLine, /有更新，以/);
  const plainLine = lines.find((l) => l.includes("旧的平淡总结"))!;
  assert.doesNotMatch(plainLine, /有更新，以/);
  assert.match(onlyLine, new RegExp(`\\[${oldOnly.slice(0, 8)}\\]$`));
  assert.match(bothLine, new RegExp(`\\[${oldBoth.slice(0, 8)} ${newBoth.slice(0, 8)}\\]$`));
});

test("ab get 用前核对行按上次结果说：与代码不符没位置/证据不足/真没核对过/有位置四种末尾各一次", () => {
  const own = join(dir, "precheck-last-home");
  writeFileSync(join(alpha, "ok.ts"), "const OK = 1;\n");
  const s = new Store(join(own, "store.db"), join(own, "index.db"));
  const pid = s.ensureProject("alpha");
  const src0 = { host: null, session_id: null, transcript: null, anchor: null, summary: "fixture" };
  const put = (text: string) => s.remember(pid, null, false, { kind: "pitfall", text, origin: "extract", confirmed: false, source: src0 });
  const staleNoPos = put("与代码不符但没有位置的坑");
  s.commit([{ kind: "verify", project_id: pid, session_id: null, target_id: staleNoPos, body: { outcome: "contradicted", head: "h1", refs: [], model: "fixture" } }], () => {});
  intake.recordVerify(s.workDb, staleNoPos, "h1", "contradicted", new Date());
  const inconclusive = put("证据不足的坑");
  intake.recordVerify(s.workDb, inconclusive, "h1", "inconclusive:2", new Date());
  const never = put("真没核对过的坑");
  const withRef = put("有代码位置的坑");
  s.commit([{ kind: "verify", project_id: pid, session_id: null, target_id: withRef, body: { outcome: "verified", head: "h1", refs: [{ path: "ok.ts", line_start: 1, line_end: 1, quote: "OK = 1" }], model: "fixture" } }], () => {});
  intake.recordVerify(s.workDb, withRef, "h1", "verified", new Date());
  s.close();
  const out = (id: string) => { const r = ab(["get", id.slice(0, 8)], alpha, own); assert.equal(r.code, 0, r.err); return r.out; };
  const suffix = /；对不上就改：ab correct [0-9a-f]{8} --text <新内容> --summary <…>（写全：旧条目里还成立的也写进去）\n$/;
  const staleOut = out(staleNoPos);
  assert.match(staleOut, /与代码不符/);
  assert.match(staleOut, /\n上次核对和代码对不上，用前先读代码；对不上就改：/);
  assert.match(staleOut, suffix);
  const incOut = out(inconclusive);
  assert.match(incOut, /\n核对过，没找到足够依据，用前先读代码；对不上就改：/);
  assert.match(incOut, suffix);
  const neverOut = out(never);
  assert.match(neverOut, /\n还没和代码核对过，用前先读代码；对不上就改：/);
  assert.match(neverOut, suffix);
  const refOut = out(withRef);
  assert.match(refOut, /\n用前先核对代码：ok\.ts:1（还在）；对不上就改：ab correct /);
  assert.match(refOut, suffix);
});

test("ab get 用前先核对代码：引用还在/已变/没核对过/代码之外/全局/规则/没有本地仓库，入队只在该入时入", () => {
  const own = join(dir, "get-precheck-home");
  mkdirSync(alpha, { recursive: true });
  writeFileSync(join(alpha, "ok.ts"), "const OK = 1;\n");
  writeFileSync(join(alpha, "b.ts"), "const B = 1;\n");
  const s = new Store(join(own, "store.db"), join(own, "index.db"));
  const pid = s.ensureProject("alpha");
  const noRepoPid = s.ensureProject("norepo");
  const src0 = { host: null, session_id: null, transcript: null, anchor: null, summary: "fixture" };
  const pOk = s.remember(pid, null, false, { kind: "pitfall", text: "引用还在的坑", origin: "extract", confirmed: false, source: src0 });
  s.commit([{ kind: "verify", project_id: pid, session_id: null, target_id: pOk, body: { outcome: "verified", head: "h1", refs: [{ path: "ok.ts", line_start: 1, line_end: 1, quote: "OK = 1" }], model: "fixture" } }], () => {});
  const pChanged = s.remember(pid, null, false, { kind: "pitfall", text: "引用已变的坑", origin: "extract", confirmed: false, source: src0 });
  s.commit([{ kind: "verify", project_id: pid, session_id: null, target_id: pChanged, body: { outcome: "verified", head: "h1", refs: [{ path: "b.ts", line_start: 1, line_end: 1, quote: "B = 1" }], model: "fixture" } }], () => {});
  const pNever = s.remember(pid, null, false, { kind: "pitfall", text: "从没核对过的坑", origin: "extract", confirmed: false, source: src0 });
  const pOutside = s.remember(pid, null, false, { kind: "pitfall", text: "代码之外的坑", origin: "extract", confirmed: false, source: src0 });
  intake.recordVerify(s.workDb, pOutside, "h1", "not_verifiable", new Date());
  const pGlobal = s.remember(null, null, false, { kind: "pitfall", text: "全局的坑", origin: "extract", confirmed: false, source: src0 });
  const pRule = s.remember(pid, null, false, { kind: "rule", text: "项目规则", confirmed: true, source: src0 });
  const pNoRepo = s.remember(noRepoPid, null, false, { kind: "pitfall", text: "没有本地仓库的坑", origin: "extract", confirmed: false, source: src0 });
  s.close();
  writeFileSync(join(alpha, "b.ts"), "const B = 2;\n");

  const out = (id: string) => { const r = ab(["get", id.slice(0, 8)], alpha, own); assert.equal(r.code, 0, r.err); return r.out; };
  const okOut = out(pOk);
  assert.match(okOut, /用前先核对代码：ok\.ts:1（还在）；对不上就改：ab correct [0-9a-f]{8} --text <新内容> --summary <…>（写全：旧条目里还成立的也写进去）\n$/);
  const changedOut = out(pChanged);
  assert.match(changedOut, /用前先核对代码：b\.ts:1（已变）；对不上就改：ab correct/);
  const neverOut = out(pNever);
  assert.match(neverOut, /还没和代码核对过，用前先读代码；对不上就改：ab correct [0-9a-f]{8} --text <新内容> --summary <…>（写全：旧条目里还成立的也写进去）\n$/);
  assert.doesNotMatch(out(pOutside), /用前先核对代码|还没和代码核对过/);
  assert.doesNotMatch(out(pGlobal), /用前先核对代码|还没和代码核对过/);
  assert.doesNotMatch(out(pRule), /用前先核对代码|还没和代码核对过/);
  assert.match(out(pNoRepo), /还没和代码核对过，用前先读代码/);

  const readQueue = () => {
    const st = new Store(join(own, "store.db"), join(own, "index.db"));
    try { return [...intake.queuedReverify(st.workDb)].sort(); } finally { st.close(); }
  };
  assert.deepEqual(readQueue(), [pChanged, pNever].sort(), "只有引用已变和从没核对过的入队");
  out(pNever); out(pChanged); out(pOk);
  assert.deepEqual(readQueue(), [pChanged, pNever].sort(), "重复打开不重复入队");
});

test("--from-worker 格式错误报错；找不到的子会话仍记下且来源指向 pi", () => {
  const bad = ab(["remember", "--kind", "note", "--text", "x", "--summary", "s", "--from-worker", "nope:abc"], alpha);
  assert.notEqual(bad.code, 0);
  assert.match(bad.err, /--from-worker/);
  const r = ab(
    ["remember", "--confirmed", "--kind", "pitfall", "--text", "子代理报的坑", "--summary", "汇报", "--from-worker", "pi:does-not-exist"],
    alpha,
  );
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /未找到子代理会话记录/);
  const id = r.out.match(/\[([0-9a-f]{8})\]/)![1];
  const g = ab(["get", id, "--expand"], alpha);
  assert.match(g.out, /（pi）（没有可展开的对话记录）（经 pi 主会话转记）/);
});

test("会话解析：各入口保留原报错，首个冒号之后都是 session id", async () => {
  const h = join(dir, "session-parsing");
  const remember = ["remember", "--kind", "note", "--text", "子代理证据", "--summary", "解析测试", "--from-worker"];
  for (const raw of ["nope:abc", "pi", ":abc", "pi:"]) {
    for (const [args, message] of [
      [[...remember, raw], `--from-worker 必须是 claude|codex|pi|opencode|agy:<session_id>，收到: ${raw}`],
      [["capture", raw], `会话必须写成 claude|codex|pi|opencode|agy:<session_id>，收到: ${raw}`],
      [["work", "--session", raw, "--dry-run"], `会话必须写成 claude|codex|pi|opencode|agy:<session_id>，收到: ${raw}`],
    ] as const) {
      const r = ab([...args], alpha, h);
      assert.equal(r.code, 1);
      assert.equal(r.err, `${message}\n`);
    }
  }
  const sid = "worker:part:tail";
  const file = join(transcriptDir, `2026-01-01T00-00-00-000Z_${sid}.jsonl`);
  writeFileSync(file, JSON.stringify({ type: "message", id: "u1", parentId: null, message: { role: "user", content: "以后验证都要附证据" } }) + "\n");
  const r = ab([...remember, `pi:${sid}`], alpha, h);
  assert.equal(r.code, 0, r.err);
  const captured = ab(["capture", `pi:${sid}`, "--transcript", file], alpha, h);
  assert.equal(captured.code, 0, captured.err);
  assert.match(captured.out, /已登记 pi:worker:part:tail/);
  const work = ab(["work", "--session", `pi:${sid}`, "--dry-run"], alpha, h);
  assert.equal(work.code, 0, work.err);
  assert.match(work.out, /pi:worker:part:tail: 待处理窗口/);
  const { Store } = await import("./store.ts");
  const s = new Store(join(h, "store.db"), join(h, "index.db"));
  try {
    assert.equal([...s.project().props.values()][0].source.session_id, sid);
  } finally {
    s.close();
  }
});

test("没有 embedding 配置：search 提示仅全文检索，status 报不可用，不读 key", () => {
  rmSync(keyRead, { force: true });
  assert.equal(existsSync(join(home, "embedding.json")), false);
  const result = ab(["search", "不存在的搜索关键词"], alpha);
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /没有匹配的记忆。\n（仅全文检索：/);
  const status = ab(["status"], alpha);
  assert.equal(status.code, 0, status.err);
  assert.match(status.out, /向量: 不可用（.*embedding\.json/);
  const remembered = ab(["remember", "--kind", "note", "--text", "无配置也记下", "--summary", "降级"], alpha);
  assert.equal(remembered.code, 0, remembered.err);
  assert.match(remembered.out, /\n向量未更新：.*embedding\.json\n$/);
  const id = remembered.out.match(/\[([0-9a-f]{8})\]/)![1];
  const corrected = ab(["correct", id, "--text", "无配置也纠正", "--summary", "降级"], alpha);
  assert.equal(corrected.code, 0, corrected.err);
  assert.match(corrected.out, /\n向量未更新：.*embedding\.json\n$/);
  assert.match(ab(["get", id, "--expand"], alpha).out, /\n相关: 近邻不可用，这条还没有向量\n/);
  assert.equal(existsSync(keyRead), false);
});

test("假 embedding：remember/correct 同步、search 混合、status 数量、模型切换与失败降级", () => {
  const own = join(dir, "vector-home");
  mkdirSync(own);
  const config = (model: string) => writeFileSync(join(own, "embedding.json"), JSON.stringify({ baseUrl: "https://embedding.invalid/v1", model }));
  const run = (args: string[]) => ab(args, alpha, own);
  config("fake-one");
  const old = run(["remember", "--confirmed", "--kind", "note", "--text", "猫咪很可爱", "--summary", "假向量"]);
  assert.equal(old.code, 0, old.err);
  assert.doesNotMatch(old.out, /向量未更新/);
  assert.match(run(["status"]).out, /向量: fake-one，已向量化 1\/1/);
  const id = old.out.match(/\[([0-9a-f]{8})\]/)![1];
  const corrected = run(["correct", id, "--confirmed", "--text", "小猫需要照顾", "--summary", "纠正"]);
  assert.equal(corrected.code, 0, corrected.err);
  assert.doesNotMatch(corrected.out, /向量未更新/);
  const found = run(["search", "喵星人"]);
  assert.equal(found.code, 0, found.err);
  assert.match(found.out, /小猫需要照顾/);
  assert.doesNotMatch(found.out, /仅全文检索|猫咪很可爱/);
  assert.match(run(["status"]).out, /向量: fake-one，已向量化 2\/2/);
  const neighbor = run(["remember", "--confirmed", "--kind", "note", "--text", "猫粮放在柜子里", "--summary", "近邻"]);
  const neighborId = neighbor.out.match(/\[([0-9a-f]{8})\]/)![1];
  const correctedId = corrected.out.match(/\[([0-9a-f]{8})\]/)![1];
  const got = run(["get", correctedId, "--expand"]).out;
  assert.match(got, new RegExp(`\\n相关（向量近邻）:\\n  \\[${neighborId}\\] alpha 事实\\[用户确认\\]: 猫粮放在柜子里（1\\.00）\\n`));
  // §11.6 (ii)：被替代的旧条目在"关联"里列一行并标状态，但不当近邻
  assert.match(got, /\n关联:\n  纠正了 \[[0-9a-f]{8}\]（已被替代） alpha 事实\[用户确认\]: 猫咪很可爱\n/);
  assert.doesNotMatch(got.slice(got.indexOf("相关（向量近邻）")), /猫咪很可爱/, "已被替代的旧条目只出现在关联里，不当近邻");
  config("fake-two");
  assert.match(run(["status"]).out, /向量: fake-two，已向量化 0\/3/);
  assert.equal(run(["search", "喵星人"]).code, 0);
  assert.match(run(["status"]).out, /向量: fake-two，已向量化 3\/3/);
  config("fail");
  const failed = run(["remember", "--confirmed", "--kind", "note", "--text", "假接口失败也要保存", "--summary", "失败"]);
  assert.equal(failed.code, 0, failed.err);
  assert.match(failed.out, /向量未更新：.*HTTP 503.*假接口故障/);
  const fallback = run(["search", "接口失败"]);
  assert.equal(fallback.code, 0, fallback.err);
  assert.match(fallback.out, /假接口失败也要保存/);
  assert.match(fallback.out, /仅全文检索：.*假接口故障/);
  assert.doesNotMatch(failed.out + fallback.out, /fixture-key/);
  const invalid = run(["search", "词", "--not-an-option"]);
  assert.equal(invalid.code, 1);
  assert.match(invalid.err, /Unknown option.*not-an-option[\s\S]*用法:/);
});

function recall(args: string[], cwd: string, storeHome: string, stdin?: string): { out: string; err: string; code: number } {
  const r = spawnSync("node", ["--import", networkGuard, CLI, ...args], {
    cwd,
    encoding: "utf8",
    input: stdin,
    env: {
      ...process.env,
      AB_HOME: storeHome,
      AGENTBRAIN_HOME: storeHome,
      AB_REGISTRY: repos,
      HOME: fakeHome,
      PATH: `${bin}:${process.env.PATH}`,
      CLAUDE_CODE_SESSION_ID: "",
      CODEX_THREAD_ID: "",
      PI_SESSION_ID: SESSION,
    },
  });
  return { out: r.stdout ?? "", err: r.stderr ?? "", code: r.status ?? -1 };
}

test("recall 保留文本检索，recall --hook 改为偏好和提醒（不自动检索）", () => {
  const own = join(dir, "recall-home");
  const remember = (args: string[], cwd = alpha) => ab(["remember", ...args], cwd, own);
  const pit = remember(["--confirmed", "--kind", "pitfall", "--text", "别在 alpha 召回里用全局锁", "--summary", "召回"]);
  assert.equal(pit.code, 0, pit.err);
  assert.equal(remember(["--kind", "pitfall", "--text", "未确认的召回坑不该出现", "--summary", "召回"]).code, 0);
  const archived = remember(["--confirmed", "--kind", "decision", "--text", "已归档的召回决定不该出现", "--summary", "召回"]);
  assert.equal(archived.code, 0, archived.err);
  const archivedId = archived.out.match(/\[([0-9a-f]{8})\]/)![1];
  assert.equal(ab(["archive", archivedId], alpha, own).code, 0);
  assert.equal(remember(["--confirmed", "--kind", "note", "--text", "召回事实不该出现", "--summary", "召回"]).code, 0);
  assert.equal(
    remember(["--confirmed", "--global", "--kind", "rule", "--text", "未标 for_workers 的全局规则不该出现", "--summary", "召回"]).code,
    0,
  );
  const marked = remember([
    "--confirmed",
    "--global",
    "--for-workers",
    "--kind",
    "rule",
    "--text",
    "子代理也要看的召回规则",
    "--summary",
    "召回",
  ]);
  assert.equal(marked.code, 0, marked.err);

  const plain = recall(["recall", "召回 全局锁 子代理"], alpha, own);
  assert.equal(plain.code, 0, plain.err);
  assert.match(plain.out, /^<agentbrain-recall>\n/);
  assert.match(plain.out, /别在 alpha 召回里用全局锁/);
  assert.match(plain.out, /子代理也要看的召回规则/);
  assert.doesNotMatch(plain.out, /未确认的召回坑|已归档的召回决定|召回事实|未标 for_workers/);

  const hit = recall(["recall", "--hook"], alpha, own, JSON.stringify({ prompt: "召回 全局锁 子代理", cwd: alpha, extra: 1 }));
  assert.equal(hit.code, 0, hit.err);
  assert.equal(hit.err, "");
  const json = JSON.parse(hit.out) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
  assert.equal(json.hookSpecificOutput.hookEventName, "UserPromptSubmit");
  const ctx = json.hookSpecificOutput.additionalContext;
  assert.equal(ctx, "");
  assert.doesNotMatch(ctx, /别在 alpha 召回里用全局锁/);

  const slash = recall(["recall", "--hook"], alpha, own, JSON.stringify({ prompt: "/help 召回", cwd: alpha }));
  const bad = recall(["recall", "--hook"], alpha, own, "not json");
  assert.equal(slash.code, 0);
  assert.equal(slash.out, "");
  assert.equal(bad.code, 0);
  assert.equal(bad.out, "");
});

test("recall 超过 3 条只出前 3 条", () => {
  const own = join(dir, "recall-limit");
  for (let i = 0; i < 5; i++) {
    const r = ab(
      ["remember", "--confirmed", "--kind", "pitfall", "--text", `召回限额第 ${i} 条坑`, "--summary", "限额"],
      alpha,
      own,
    );
    assert.equal(r.code, 0, r.err);
  }
  const hit = recall(["recall", "召回限额"], alpha, own);
  assert.equal(hit.code, 0, hit.err);
  const lines = hit.out.split("\n").filter((l) => l.startsWith("- ["));
  assert.equal(lines.length, 3);
  assert.match(hit.out, /召回限额第 [0-4] 条坑/);
});

test("integrations 里 Claude Code 与 Codex 的样例命令能产出 UserPromptSubmit 的 additionalContext，capture 命令静默成功", () => {
  const own = join(dir, "wiring-home");
  const pit = ab(["remember", "--confirmed", "--kind", "pitfall", "--text", "接线样例要能召回这个坑", "--summary", "接线"], alpha, own);
  assert.equal(pit.code, 0, pit.err);
  const shim = join(dir, "ab-shim");
  mkdirSync(shim, { recursive: true });
  writeFileSync(join(shim, "ab"), `#!/bin/sh\nexec node --import '${networkGuard}' '${CLI}' "$@"\n`);
  chmodSync(join(shim, "ab"), 0o755);
  for (const file of ["claude-code/settings.example.json", "codex/hooks.example.json"]) {
    const config = JSON.parse(readFileSync(join(import.meta.dirname, "../integrations", file), "utf8")) as {
      hooks: Record<"UserPromptSubmit" | "SessionEnd" | "PreCompact", { hooks: { type: string; command: string }[] }[]>;
    };
    const [handler, capture] = config.hooks.UserPromptSubmit[0].hooks;
    const host = file.startsWith("claude") ? "claude" : "codex";
    for (const [h, event] of [[capture, "UserPromptSubmit"], [config.hooks.SessionEnd[0].hooks[0], "SessionEnd"], [config.hooks.PreCompact[0].hooks[0], "PreCompact"]] as const) {
      assert.equal(h.command, `ab capture --hook --host ${host}`, file);
      const c = spawnSync("sh", ["-c", h.command], {
        cwd: alpha,
        encoding: "utf8",
        input: JSON.stringify({ session_id: `wiring-${host}`, hook_event_name: event, prompt: "x", cwd: alpha }),
        env: { ...process.env, AB_HOME: own, AB_REGISTRY: repos, HOME: fakeHome, PATH: `${shim}:${bin}:${process.env.PATH}` },
      });
      assert.deepEqual([c.status, c.stdout, c.stderr], [0, "", ""], `${file} ${event}`);
    }
    assert.equal(handler.type, "command");
    const r = spawnSync("sh", ["-c", handler.command], {
      cwd: alpha,
      encoding: "utf8",
      input: JSON.stringify({ session_id: "x", hook_event_name: "UserPromptSubmit", prompt: "接线样例 召回", cwd: alpha }),
      env: { ...process.env, AB_HOME: own, AB_REGISTRY: repos, HOME: fakeHome, PATH: `${shim}:${bin}:${process.env.PATH}`, PI_SESSION_ID: SESSION },
    });
    assert.equal(r.status, 0, file);
    const out = JSON.parse(r.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    assert.equal(out.hookSpecificOutput.hookEventName, "UserPromptSubmit", file);
    assert.equal(out.hookSpecificOutput.additionalContext, "", file);
  }
});

// 放在最后：长内容进独立 AB_HOME，不进共享库；它也负责删掉整个临时目录。
test("recall：有用户原话依据的未确认规则/决定最多 1 条，排在已确认之后、标未确认；推断的坑、有冲突的不进", async () => {
  const own = join(dir, "recall-unconfirmed");
  const made = ab(["remember", "--confirmed", "--kind", "pitfall", "--text", "部署脚本召回要先停旧进程", "--summary", "召回"], alpha, own);
  assert.equal(made.code, 0, made.err);
  const { Store } = await import("./store.ts");
  const store = new Store(join(own, "store.db"), join(own, "index.db"));
  const pid = store.ensureProject("alpha");
  const src = { host: "pi" as const, session_id: "s", transcript: null, anchor: "a", summary: "x" };
  const ev = [{ anchor: "a", role: "user" as const, quote_sha256: "h" }];
  const base = { confirmed: false, origin: "extract" as const, source: src, evidence: ev };
  store.remember(pid, "s", false, { ...base, kind: "rule", basis: "user_directive", text: "部署脚本召回一律用用户原话规则甲" });
  store.remember(pid, "s", false, { ...base, kind: "decision", basis: "user_confirmed", text: "部署脚本召回采用用户认可的决定乙" });
  store.remember(pid, "s", false, { ...base, kind: "pitfall", basis: "agent_inference", text: "部署脚本召回推断的坑丙", evidence: [{ anchor: "a", role: "tool", quote_sha256: "h" }] });
  store.close();
  const r = recall(["recall", "部署脚本召回"], alpha, own);
  assert.equal(r.code, 0, r.err);
  const lines = r.out.split("\n").filter((l) => l.startsWith("- "));
  assert.match(lines[0], /坑: 部署脚本召回要先停旧进程/, "已确认在前");
  const un = lines.filter((l) => /（未确认）/.test(l));
  assert.equal(un.length, 1, r.out);
  assert.match(un[0], /(规则|决定)（未确认）: 部署脚本召回.*(甲|乙)/);
  assert.equal(lines.indexOf(un[0]), lines.length - 1);
  assert.doesNotMatch(r.out, /推断的坑丙/);
});

test("ab review：列出到期未确认条目；--archive 只归档清单里的（可撤销），已确认/未到期的拒绝；brief 列出来不算用过", async () => {
  const own = join(dir, "review-store");
  const { Store } = await import("./store.ts");
  const s = new Store(join(own, "store.db"), join(own, "index.db"));
  const src = { host: "pi" as const, session_id: "s", transcript: null, anchor: null, summary: "讨论" };
  const pid = s.ensureProject("alpha");
  const old = s.remember(pid, "s", false, { kind: "pitfall", text: "早就过时的坑", confirmed: false, source: src });
  const keep = s.remember(pid, "s", false, { kind: "pitfall", text: "用户确认过的老坑", confirmed: true, source: src });
  const fresh = s.remember(pid, "s", false, { kind: "pitfall", text: "刚记的坑", confirmed: false, source: src });
  const long = new Date(Date.now() - 400 * 86_400_000).toISOString();
  s.workDb.prepare("UPDATE events SET ts=? WHERE id IN (?,?)").run(long, old, keep);
  s.close();
  const list = ab(["review"], alpha, own);
  assert.equal(list.code, 0, list.err);
  assert.match(list.out, /到期待复审 1 条/);
  assert.match(list.out, /早就过时的坑.*从未用过/);
  assert.doesNotMatch(list.out, /用户确认过的老坑|刚记的坑/);
  const refuse = ab(["review", "--archive", keep.slice(0, 8), fresh.slice(0, 8)], alpha, own);
  assert.equal(refuse.code, 1);
  assert.match(refuse.err, /不在到期复审清单里/);
  const doc = ab(["doctor"], alpha, own);
  assert.match(doc.out, /到期待复审: 1/);
  const arch = ab(["review", "--archive", "--all"], alpha, own);
  assert.equal(arch.code, 0, arch.err);
  assert.match(arch.out, /已归档（到期）.*早就过时的坑/);
  assert.match(ab(["get", old.slice(0, 8)], alpha, own).out, /到期未确认，已归档/);
  assert.equal(ab(["archive", "--reactivate", old.slice(0, 8)], alpha, own).code, 0);
  ab(["brief"], alpha, own);
  const s2 = new Store(join(own, "store.db"), join(own, "index.db"));
  const used = s2.used();
  s2.close();
  assert.equal(used.has(keep), false, "brief 里列出来不算用过（ab review 到期复审口径）");
  assert.equal(used.has(old), true, "ab get 打开过算用过");
});

// ---------- §11.6 显式关联 / 第 9–16 名 / why 不重复 / Pensieve 原文件（2026-10-19） ----------

async function linkFixtureStore(name: string) {
  const own = join(dir, name);
  // 先用 CLI 建库和项目，再用 Store 接口写关系事件（关系事件只有第 2 层判定会写，CLI 没有入口）
  const seed = ab(["remember", "--confirmed", "--kind", "note", "--text", `${name} 占位事实`, "--summary", "建库"], alpha, own);
  assert.equal(seed.code, 0, seed.err);
  const { Store } = await import("./store.ts");
  const store = new Store(join(own, "store.db"), join(own, "index.db"));
  const pid = store.ensureProject("alpha");
  const src = { host: "pi" as const, session_id: "s", transcript: null, anchor: "a", summary: "x" };
  const base = { confirmed: true, origin: "extract" as const, basis: "user_confirmed" as const, source: src, evidence: [{ anchor: "a", role: "user" as const, quote_sha256: "h" }] };
  const put = (text: string, extra: object = {}) => store.remember(pid, "s", false, { ...base, kind: "decision", text, ...extra });
  const relate = (from: string, outcome: "refines" | "conflicts", target: string) =>
    store.commit([{ kind: "relate", project_id: pid, session_id: null, target_id: from, body: { outcome, target, reason: "fixture", model: "fixture" } }], () => {});
  return { own, store, put, relate };
}

test("关联双向显示：被补充、合并自（对方已归档，标状态）在 search 和 get 都看得到；get 的邻近块不重复列关联条", async () => {
  const { own, store, put, relate } = await linkFixtureStore("links-both-ways");
  const a = put("缓存层采用 Redis 方案甲", { why: "单机内存不够" });
  const b = put("缓存层 Redis 的过期时间定为 300 秒");
  const c = put("缓存层用 Redis 做方案甲的旧说法");
  relate(b, "refines", a); // b 指向 a；a 自己没有任何字段指向 b
  store.lifecycle("archive", c, null, { reason: "duplicate", into: a });
  store.close();
  const id8 = (x: string) => x.slice(0, 8);

  const s = ab(["search", "缓存层"], alpha, own);
  assert.equal(s.code, 0, s.err);
  const rowA = s.out.split("\n").findIndex((l) => l.startsWith(`[${id8(a)}]`));
  assert.ok(rowA >= 0, s.out);
  const rowLine = s.out.split("\n")[rowA];
  assert.match(rowLine, /（关联 2，ab get 看）$/, `a 的结果行只带关联数（被 b 补充、合并自 c），细节走 ab get：\n${s.out}`);
  assert.doesNotMatch(s.out, /^  关联: /m, "search 不再展开关联行（§8.11.4 2026-12-01）");
  assert.doesNotMatch(s.out, new RegExp(`^\\s*\\[${id8(c)}\\]`, "m"), "已归档的 c 不变成结果行（全文行和第 9–16 名一行版都不算）");

  const g = ab(["get", id8(a), "--expand"], alpha, own);
  assert.equal(g.code, 0, g.err);
  assert.match(g.out, new RegExp(`\\n关联:\\n(  .*\\n)*  被它补充 \\[${id8(b)}\\] alpha 决定\\[用户确认\\]: 缓存层 Redis 的过期时间定为 300 秒`));
  assert.match(g.out, new RegExp(`  合并自 \\[${id8(c)}\\]（已归档） alpha 决定\\[用户确认\\]: 缓存层用 Redis 做方案甲的旧说法`));
  assert.equal(g.out.split(`[${id8(b)}]`).length - 1, 1, "关联里列过的不再在邻近块里重复");

  const gc = ab(["get", id8(c), "--expand"], alpha, own);
  assert.equal(gc.code, 0, gc.err);
  assert.match(gc.out, new RegExp(`  已并入 \\[${id8(a)}\\] alpha 决定\\[用户确认\\]: 缓存层采用 Redis 方案甲`));
  assert.match(gc.out, new RegExp(`撤销用 ab archive --reactivate ${id8(c)}`));
});

test("搜索结果只给关联数，ab get 全部列出", async () => {
  const { own, store, put, relate } = await linkFixtureStore("links-overflow");
  const a = put("日志采样率总决定");
  const subs = [1, 2, 3, 4].map((i) => put(`日志采样第${i}条细则`));
  for (const x of subs) relate(x, "refines", a);
  store.close();
  const s = ab(["search", "日志采样率总决定"], alpha, own);
  assert.equal(s.code, 0, s.err);
  const row = s.out.split("\n").find((l) => l.startsWith(`[${a.slice(0, 8)}]`))!;
  assert.match(row, /（关联 4，ab get 看）$/, s.out);
  const g = ab(["get", a.slice(0, 8), "--expand"], alpha, own).out;
  for (const x of subs) assert.match(g, new RegExp(`  被它补充 \\[${x.slice(0, 8)}\\]`));
});

test("冲突两边都显示；被确认的纠正替代后，新条和旧条（已被替代）互相看得到", async () => {
  const { own, store, put, relate } = await linkFixtureStore("links-conflict");
  const a = put("队列重试上限定为 3 次");
  const b = put("队列重试上限定为 5 次");
  relate(b, "conflicts", a);
  const old = put("队列消费者用单线程");
  const fix = put("队列消费者改用 4 线程", { supersedes: old });
  store.close();
  const id8 = (x: string) => x.slice(0, 8);
  const s = ab(["search", "队列"], alpha, own);
  assert.equal(s.code, 0, s.err);
  assert.match(s.out, new RegExp(`与 \\[${id8(a)}\\] 冲突`));
  assert.match(s.out, new RegExp(`与 \\[${id8(b)}\\] 冲突`), "两端都要看到对方");
  assert.match(s.out.split("\n").find((l) => l.startsWith(`[${id8(fix)}]`))!, /（关联 1，ab get 看）$/, s.out);
  const g = ab(["get", id8(old), "--expand"], alpha, own);
  assert.equal(g.code, 0, g.err);
  assert.match(g.out, new RegExp(`  被它纠正 \\[${id8(fix)}\\] alpha 决定\\[用户确认\\]: 队列消费者改用 4 线程`));
});

test("search 结果行不带 why（§8.11.4 2026-12-01），正文用投影里的 text 不用索引文本", async () => {
  const own = join(dir, "search-why-once");
  mkdirSync(own, { recursive: true });
  // 配上假 embedding，走混合检索（向量命中的 text 同样是正文 + why）
  writeFileSync(join(own, "embedding.json"), JSON.stringify({ baseUrl: "https://embedding.invalid/v1", model: "fake-one" }));
  const r = ab(["remember", "--confirmed", "--kind", "decision", "--text", "发布流程改为周四冻结", "--why", "周五上线出过两次事故", "--summary", "发布"], alpha, own);
  assert.equal(r.code, 0, r.err);
  const s = ab(["search", "发布流程"], alpha, own);
  assert.equal(s.code, 0, s.err);
  assert.doesNotMatch(s.out, /仅全文检索/, "确实走了混合检索");
  assert.doesNotMatch(s.out, /周五上线出过两次事故/, `search 只给一行，why 走 ab get：\n${s.out}`);
  assert.match(s.out, /alpha 决定\[用户确认\]\[字面\+相似 1\.00\]: 发布流程改为周四冻结\n/);
});

test("search 第 9–16 名的一行版也带冲突标记：冲突留在行内，不只前 8 条有（单 62）", async () => {
  const { own, store, put, relate } = await linkFixtureStore("search-rank-disputed");
  const other = put("限流阈值按租户单独配置");
  const ids = Array.from({ length: 12 }, (_, i) => put(`灰度开关第${i + 1}号规定`));
  for (const id of ids) relate(id, "conflicts", other);
  store.close();
  const s = ab(["search", "灰度开关", "--kind", "decision"], alpha, own);
  assert.equal(s.code, 0, s.err);
  const lines = s.out.split("\n");
  const head = lines.findIndex((l) => l === "更多（第 9–12 名）:");
  assert.ok(head > 0, s.out);
  const brief = lines.slice(head + 1).filter((l) => /^  \[[0-9a-f]{8}\]/.test(l));
  assert.equal(brief.length, 4, s.out);
  for (const l of brief) assert.match(l, new RegExp(`（与 \\[${other.slice(0, 8)}\\] 冲突）: `), l);
});

test("search 前 8 条一行完整正文，第 9–16 名一行截断，再往后不出，结尾提示逐级展开", async () => {
  const { own, store, put } = await linkFixtureStore("search-rank-16");
  const long = "，后面还有很长很长的一段说明文字用来检查一行显示会截断而不是整段铺开".repeat(3);
  const ids = Array.from({ length: 18 }, (_, i) => put(`灰度开关第${i + 1}号规定${long}`, { why: `理由${i + 1}` }));
  store.close();
  const s = ab(["search", "灰度开关", "--kind", "decision"], alpha, own);
  assert.equal(s.code, 0, s.err);
  const lines = s.out.split("\n");
  const full = lines.filter((l) => /^\[[0-9a-f]{8}\]/.test(l));
  const head = lines.findIndex((l) => l === "更多（第 9–16 名）:");
  assert.equal(full.length, 8, s.out);
  assert.ok(head > 0, s.out);
  const brief = lines.slice(head + 1).filter((l) => /^  \[[0-9a-f]{8}\]/.test(l));
  assert.equal(brief.length, 8);
  const shown = [...full, ...brief].map((l) => l.match(/\[([0-9a-f]{8})\]/)![1]);
  assert.equal(new Set(shown).size, 16, "16 条互不重复");
  assert.ok(shown.every((x) => ids.some((id) => id.startsWith(x))));
  for (const l of brief) {
    assert.doesNotMatch(l, /为什么|理由/, "一行版不带 why");
    const body = l.slice(l.indexOf(": ") + 2);
    assert.ok([...body].length <= 61, `一行版正文应截断：${l}`);
  }
  assert.ok(full.every((l) => l.includes(long.slice(0, 20)) && !l.includes("理由")), "前 8 条是一整行正文，不带 why");
  assert.equal(lines.slice(0, head).filter((l) => /^  /.test(l)).length, 0, `前 8 条之间没有缩进的展开行：\n${s.out}`);
  assert.match(s.out, /\n背景（为什么、正文、关联）用 ab get <id>；当时的原话加 --expand\n/, "结尾提示逐级展开");
  // 排序不变（§11.4）：前 8 条与检索默认 8 条的结果、顺序一致
  const { Store } = await import("./store.ts");
  const s8 = new Store(join(own, "store.db"), join(own, "index.db"));
  const top8 = (await s8.searchHybrid("灰度开关", { projects: [s8.ensureProject("alpha")], includeGlobal: true }, null)).hits.map((h) => h.id.slice(0, 8));
  s8.close();
  assert.deepEqual(shown.slice(0, 8), top8);
});

test("§8.11.4 跨项目段：已登记项目里搜索带出其他项目的相近条目，照常记交付", () => {
  const own = join(dir, "cross-project");
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, "embedding.json"), JSON.stringify({ baseUrl: "https://embedding.invalid/v1", model: "cross" }));
  const run = (args: string[], cwd = alpha) => ab(args, cwd, own);
  const betaIds: string[] = [];
  for (const sim of [0.9, 0.8, 0.7, 0.62]) {
    const r = run(["remember", "--confirmed", "--project", "beta", "--kind", "decision", "--text", `beta 的缓存决定 SIM${sim}`, "--summary", "缓存选型"]);
    assert.equal(r.code, 0, r.err);
    betaIds.push(r.out.match(/\[([0-9a-f]{8})\]/)![1]);
  }
  assert.equal(run(["remember", "--confirmed", "--kind", "decision", "--text", "alpha 的缓存决定", "--summary", "缓存选型"]).code, 0);

  const s = run(["search", "缓存策略"]);
  assert.equal(s.code, 0, s.err);
  const lines = s.out.split("\n");
  const head = lines.indexOf("其他项目里相近的：");
  assert.ok(head >= 0, s.out);
  const cross = lines.slice(head + 1).filter(Boolean);
  assert.equal(cross.length, 3, `门槛 0.65 挡掉 0.62，最多 3 条：\n${s.out}`);
  assert.deepEqual(cross.map((l) => /（([0-9.]+)）$/.exec(l)?.[1]), ["0.90", "0.80", "0.70"]);
  assert.match(cross[0], new RegExp(`^\\[${betaIds[0]}\\] beta 决定\\[用户确认\\]: beta 的缓存决定 SIM0\\.9（0\\.90）$`), s.out);
  assert.ok(!s.out.includes(betaIds[3]), "过不了门槛的不出");
  assert.ok(!s.out.includes("alpha 的缓存决定（"), "本项目的条目不在跨项目段里");
  assert.doesNotMatch(run(["search", "缓存策略", "--kind", "note"]).out, /beta 的缓存决定/, "--kind 同样限定跨项目段");

  const db = new DatabaseSync(join(own, "store.db"));
  try {
    const delivered = db.prepare("SELECT distinct prop_id FROM inject_log WHERE path='search'").all().map((r) => String(r.prop_id).slice(0, 8));
    assert.deepEqual(betaIds.slice(0, 3).sort(), delivered.filter((x) => betaIds.includes(x)).sort(), "跨项目段的条目照常记交付");
  } finally { db.close(); }

  for (const args of [["--project", "alpha"], ["--all"]])
    assert.doesNotMatch(run(["search", "缓存策略", ...args]).out, /其他项目里相近的/, args.join(" "));
  execFileSync("git", ["init", "-q", join(dir, "pm")]);
  assert.doesNotMatch(run(["search", "缓存策略"], join(dir, "pm")).out, /其他项目里相近的/, "pm 目录本来就搜全库");
  run(["remember", "--confirmed", "--global", "--kind", "rule", "--text", "跨项目段的场景规则", "--summary", "场景", "--scene", "code"]);
  assert.doesNotMatch(run(["search", "--scene", "code"]).out, /其他项目里相近的/, "--scene 列举不出");
});

test("§8.11.4 跨项目段：向量不可用不出段并有降级说明；其他项目 pending 在段尾注明", () => {
  const plain = join(dir, "cross-degraded");
  ab(["remember", "--confirmed", "--project", "beta", "--kind", "note", "--text", "beta 的缓存笔记", "--summary", "缓存选型"], alpha, plain);
  const s = ab(["search", "缓存策略"], alpha, plain);
  assert.equal(s.code, 0, s.err);
  assert.doesNotMatch(s.out, /其他项目里相近的/);
  assert.match(s.out, /仅全文检索：.*跨项目段/, `降级提示里要说明跨项目段没出：\n${s.out}`);

  const own = join(dir, "cross-pending");
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, "embedding.json"), JSON.stringify({ baseUrl: "https://embedding.invalid/v1", model: "cross" }));
  const run = (args: string[]) => ab(args, alpha, own);
  assert.equal(run(["remember", "--confirmed", "--project", "beta", "--kind", "note", "--text", "beta 有向量的笔记", "--summary", "缓存选型"]).code, 0);
  const stuck = run(["remember", "--confirmed", "--project", "beta", "--kind", "note", "--text", "beta 还没算向量的笔记 SYNCFAIL", "--summary", "缓存选型"]);
  assert.equal(stuck.code, 0, stuck.err);
  const p = run(["search", "缓存策略"]);
  assert.equal(p.code, 0, p.err);
  assert.match(p.out, /其他项目里相近的：/, p.out);
  assert.match(p.out, /beta 有向量的笔记（1\.00）/);
  assert.match(p.out, /另有 1 条其他项目的记忆还没算向量，可能漏/);
});

test("ab get --expand：Pensieve 导入条打开原 md（脱敏、改过要说明）；文件没了或路径不在 .pensieve 下给出原因", async () => {
  const { own, store } = await linkFixtureStore("pensieve-expand");
  const pdir = join(dir, "pens-repo/.pensieve/decisions");
  mkdirSync(pdir, { recursive: true });
  const md = join(pdir, "2026-01-01-cache.md");
  const content = "# 缓存决定\n\n选 Redis，因为要跨进程共享。\n测试用 key: sk-abcdefghijklmnopqrstuvwx\n";
  writeFileSync(md, content);
  const { createHash } = await import("node:crypto");
  const sha = createHash("sha256").update(content).digest("hex");
  const outside = join(dir, "pens-repo/notes.md");
  writeFileSync(outside, "不该被读出来的笔记\n");
  const pid = store.ensureProject("alpha");
  const src = { host: null, session_id: null, transcript: null, anchor: null, summary: "从 Pensieve 导入" };
  const mk = (text: string, path: string, also?: string[]) =>
    store.remember(pid, null, false, { kind: "decision", text, confirmed: true, origin: "import", source: src, import_ref: { system: "pensieve", id: text, path, sha256: sha, also } } as never);
  const ok = mk("导入决定甲", md);
  const bad = mk("导入决定乙", outside);
  const viaAlso = mk("导入决定丙", join(dir, "gone/.pensieve/decisions/x.md"), [md]);
  store.close();
  const id8 = (x: string) => x.slice(0, 8);

  const e = ab(["get", id8(ok), "--expand"], alpha, own);
  assert.equal(e.code, 0, e.err);
  assert.match(e.out, /--- Pensieve 原文件 ---\n.*2026-01-01-cache\.md\n# 缓存决定\n\n选 Redis，因为要跨进程共享。/);
  assert.doesNotMatch(e.out, /sk-abcdefghijklmnop/, "原文件内容要脱敏");
  assert.doesNotMatch(e.out, /导入后改过/);
  assert.match(ab(["get", id8(viaAlso), "--expand"], alpha, own).out, /选 Redis，因为要跨进程共享/, "主路径不在时用副本");

  const b = ab(["get", id8(bad), "--expand"], alpha, own);
  assert.match(b.out, /原文件不可用：.*不是 \.pensieve 目录下的 \.md 文件，拒绝读取/);
  assert.doesNotMatch(b.out, /不该被读出来的笔记/);

  // 符号链接逃逸：.pensieve 里的 md 指向外面
  const { symlinkSync, chmodSync: chm } = await import("node:fs");
  const escapeLink = join(pdir, "escape.md");
  const outsideMd = join(dir, "pens-repo/secret.md");
  writeFileSync(outsideMd, "外面的秘密笔记\n");
  symlinkSync(outsideMd, escapeLink);
  const s2 = new (await import("./store.ts")).Store(join(own, "store.db"), join(own, "index.db"));
  const mk2 = (text: string, path: string) =>
    s2.remember(pid, null, false, { kind: "decision", text, confirmed: true, origin: "import", source: src, import_ref: { system: "pensieve", id: text, path, sha256: sha } } as never);
  const esc = mk2("导入决定丁", escapeLink);
  const bigMd = join(pdir, "big.md");
  writeFileSync(bigMd, "长".repeat(5000));
  const big = mk2("导入决定戊", bigMd);
  const locked = join(pdir, "locked.md");
  writeFileSync(locked, "锁住的\n");
  chm(locked, 0o000);
  const lock = mk2("导入决定己", locked);
  s2.close();
  const eo = ab(["get", id8(esc), "--expand"], alpha, own).out;
  assert.match(eo, /原文件不可用：.*指向 \.pensieve 目录之外/);
  assert.doesNotMatch(eo, /外面的秘密笔记/);
  const bo = ab(["get", id8(big), "--expand"], alpha, own).out;
  assert.match(bo, /（已截断，完整内容看原文件）/);
  assert.equal(bo.split("长").length - 1, 4000);
  const lo = ab(["get", id8(lock), "--expand"], alpha, own);
  assert.equal(lo.code, 0, "读不了也不崩");
  if (process.getuid?.() !== 0) assert.match(lo.out, /原文件不可用：.*没有读取权限/);
  chm(locked, 0o644);

  writeFileSync(md, content + "后来补了一行\n");
  assert.match(ab(["get", id8(ok), "--expand"], alpha, own).out, /导入后改过/);
  rmSync(md);
  const gone = ab(["get", id8(ok), "--expand"], alpha, own);
  assert.equal(gone.code, 0, gone.err);
  assert.match(gone.out, /原文件不可用：.*文件不存在/);
});

// ---------- §11.7 Pi 状态栏：ab status --line / recall 条数 / 扩展接线（2026-10-20） ----------

test("ab status --line：只数到期待复审（不数刚记下的和已确认）和近 7 天失败窗口", async () => {
  const own = join(dir, "status-line-store");
  const { Store } = await import("./store.ts");
  const s = new Store(join(own, "store.db"), join(own, "index.db"));
  const src = { host: "pi" as const, session_id: "s", transcript: null, anchor: null, summary: "讨论" };
  const pid = s.ensureProject("alpha");
  const old = s.remember(pid, "s", false, { kind: "pitfall", text: "早就过时的坑", confirmed: false, source: src });
  const keep = s.remember(pid, "s", false, { kind: "pitfall", text: "用户确认过的老坑", confirmed: true, source: src });
  s.remember(pid, "s", false, { kind: "pitfall", text: "刚记的坑", confirmed: false, source: src });
  const long = new Date(Date.now() - 400 * 86_400_000).toISOString();
  s.workDb.prepare("UPDATE events SET ts=? WHERE id IN (?,?)").run(long, old, keep);
  s.close();
  const empty = ab(["status", "--line"], alpha, own);
  assert.equal(empty.code, 0, empty.err);
  assert.deepEqual(JSON.parse(empty.out), { review: 1, work_failed: 0 });
  // 刚记下的未确认条目还没到期，不算待复审
  assert.equal(ab(["remember", "--kind", "pitfall", "--text", "刚记下的坑", "--summary", "讨论"], alpha, own).code, 0);
  assert.deepEqual(JSON.parse(ab(["status", "--line"], alpha, own).out), { review: 1, work_failed: 0 });
  const s2 = new Store(join(own, "store.db"), join(own, "index.db"));
  const ins = s2.workDb.prepare(
    "INSERT INTO capture_windows(window_id,host,session_id,from_anchor,to_anchor,state,attempts,next_at,error_code,receipt,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
  );
  const recent = new Date(Date.now() - 86_400_000).toISOString();
  const stale = new Date(Date.now() - 10 * 86_400_000).toISOString();
  ins.run("w1", "pi", "s", null, "a1", "failed", 4, null, "llm_error", null, recent);
  ins.run("w2", "pi", "s", null, "a2", "failed", 4, null, "llm_error", null, stale);
  ins.run("w3", "pi", "s", null, "a3", "done", 1, null, null, null, recent);
  s2.close();
  rmSync(keyRead, { force: true });
  const line = ab(["status", "--line"], alpha, own);
  assert.equal(line.code, 0, line.err);
  assert.deepEqual(JSON.parse(line.out), { review: 1, work_failed: 1 });
  assert.equal(existsSync(keyRead), false, "status --line 不读钥匙串");
});

test("recall --hook 注入常驻偏好与提醒，斜杠命令与不相关目录不注入", () => {
  const own = join(dir, "recall-count-home");
  const remember = (args: string[]) => ab(["remember", ...args], alpha, own);
  assert.equal(remember(["--confirmed", "--kind", "pitfall", "--text", "别在 alpha 计数里用全局锁", "--summary", "计数"]).code, 0);
  assert.equal(remember(["--confirmed", "--kind", "rule", "--text", "alpha 计数规则：全局锁要先拿", "--summary", "计数"]).code, 0);
  const pref = remember(["--confirmed", "--global", "--kind", "rule", "--text", "说人话", "--summary", "偏好"]);
  const prefId = pref.out.match(/\[([0-9a-f]{8})\]/)![1];
  assert.equal(ab(["guidance", prefId], alpha, own).code, 0);
  const turn1File = join(transcriptDir, "2026-01-01T00-00-00-000Z_turn1-guidance.jsonl");
  writeFileSync(turn1File, JSON.stringify({ type: "message", id: "u1", parentId: null, message: { role: "user", content: "首轮提问" } }) + "\n");
  const hit = recall(["recall", "--hook"], alpha, own, JSON.stringify({ prompt: "计数 全局锁", cwd: alpha, session_id: "turn1-guidance", transcript_path: turn1File }));
  assert.equal(hit.code, 0, hit.err);
  const j = JSON.parse(hit.out) as { hookSpecificOutput: { additionalContext: string } };
  assert.match(j.hookSpecificOutput.additionalContext, /说人话/);
  assert.doesNotMatch(j.hookSpecificOutput.additionalContext, /要不要查历史记忆由你判断/);
  assert.doesNotMatch(j.hookSpecificOutput.additionalContext, /别在 alpha 计数里用全局锁/);
  const turn2 = recall(["recall", "--hook"], alpha, own, JSON.stringify({ prompt: "计数 全局锁", cwd: alpha, transcript_path: join(transcriptDir, `2026-01-01T00-00-00-000Z_${SESSION}.jsonl`) }));
  assert.equal(JSON.parse(turn2.out).hookSpecificOutput.additionalContext, "", "第 2 轮起不再每轮常驻偏好");
  const slash = recall(["recall", "--hook"], alpha, own, JSON.stringify({ prompt: "/help 计数", cwd: alpha }));
  assert.equal(slash.out, "");
});

test("recall --hook：Claude 压缩会话后（SessionStart compact）补发一次偏好和引用说明，其他 SessionStart 静默", () => {
  const own = join(dir, "recall-compact-home");
  const pref = ab(["remember", "--confirmed", "--global", "--kind", "rule", "--text", "压缩后也要说大白话", "--summary", "偏好"], alpha, own);
  assert.equal(ab(["guidance", pref.out.match(/\[([0-9a-f]{8})\]/)![1]], alpha, own).code, 0);
  assert.equal(ab(["setup", "--cite", "on"], alpha, own).code, 0);
  const file = join(transcriptDir, "2026-01-01T00-00-00-000Z_compact-prefs.jsonl");
  writeFileSync(file, [
    { type: "message", id: "u1", parentId: null, message: { role: "user", content: "首轮提问" } },
    { type: "message", id: "a1", parentId: "u1", message: { role: "assistant", content: "首轮回复" } },
  ].map((x) => JSON.stringify(x)).join("\n") + "\n");
  const base = { cwd: alpha, session_id: "compact-prefs", transcript_path: file };
  const start = (source: string) => recall(["recall", "--hook"], alpha, own, JSON.stringify({ ...base, hook_event_name: "SessionStart", source }));
  const hit = start("compact");
  assert.equal(hit.code, 0, hit.err);
  const out = JSON.parse(hit.out).hookSpecificOutput as { hookEventName: string; additionalContext: string };
  assert.equal(out.hookEventName, "SessionStart", "宿主按事件名认领上下文");
  assert.match(out.additionalContext, /<agentbrain-prefs>[\s\S]*压缩后也要说大白话/);
  assert.match(out.additionalContext, /每个最终回答末尾/);
  for (const source of ["startup", "resume", "clear"]) assert.equal(start(source).out, "", `${source} 不补发`);
  const next = recall(["recall", "--hook"], alpha, own, JSON.stringify({ ...base, prompt: "接着做", hook_event_name: "UserPromptSubmit" }));
  assert.equal(JSON.parse(next.out).hookSpecificOutput.additionalContext, "", "补发后的下一轮不再重复");
});

for (const prompt of ["/plan 做方案", "  /help"]) test(`recall --hook 会话状态：斜杠命令 ${JSON.stringify(prompt)} 只按需返回状态`, (t) => {
  const own = join(dir, `recall-slash-${prompt.trim().split(" ")[0].slice(1)}`);
  const pref = ab(["remember", "--global", "--confirmed", "--kind", "rule", "--text", "斜杠命令不注入这条偏好", "--summary", "偏好"], alpha, own);
  assert.equal(pref.code, 0, pref.err);
  assert.equal(ab(["guidance", pref.out.match(/\[([0-9a-f]{8})\]/)![1]], alpha, own).code, 0);
  const logs = join(fakeHome, ".gemini/antigravity-cli/brain/slash-state/.system_generated/logs");
  mkdirSync(logs, { recursive: true });
  const full = join(logs, "transcript_full.jsonl");
  for (const worker of [true, false, null]) for (const brief_present of [true, false]) {
    const lines = [];
    if (worker !== null) lines.push({ type: "USER_INPUT", step_index: 0, content: worker ? "ab brief --worker\n任务" : prompt });
    if (brief_present) lines.push({ type: "SYSTEM_MESSAGE", content: "<agentbrain-brief>规则</agentbrain-brief>" });
    writeFileSync(full, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
    for (const flag of [undefined, false, "true", 1, true]) {
      const result = recall(["recall", "--hook"], alpha, own, JSON.stringify({ prompt, cwd: alpha, transcript_path: full, want_session_state: flag }));
      assert.equal(result.code, 0, result.err);
      if (flag !== true) assert.equal(result.out, "", "旧调用方保持空串输出");
      else {
        assert.notEqual(result.out, "", "请求状态的斜杠命令不能返回空串");
        assert.deepEqual(JSON.parse(result.out), {
          hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "" },
          agentbrain: { session: { worker, brief_present } },
        });
      }
    }
    t.diagnostic(JSON.stringify({ prompt, worker, brief_present, additionalContext: "" }));
  }
  const db = new DatabaseSync(join(own, "store.db"));
  try {
    assert.equal(db.prepare("SELECT count(*) AS n FROM recall_runs").get()?.n, 0, "斜杠命令不记录召回");
    assert.equal(db.prepare("SELECT count(*) AS n FROM inject_log WHERE path='recall'").get()?.n, 0, "斜杠命令不标记偏好已交付");
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, SCHEMA_VERSION);
  } finally { db.close(); }
});

for (const failAt of [1, 2]) test(`recall --hook 会话状态：定位 realpath 第 ${failAt} 次失败仍关闭 store`, (t) => {
  const own = join(dir, `recall-realpath-${failAt}`);
  const fault = join(dir, `realpath-fault-${failAt}.mjs`);
  const transcript = join(transcriptDir, `2026-01-01T00-00-00-000Z_${SESSION}.jsonl`);
  writeFileSync(fault, `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { Store } from ${JSON.stringify(join(import.meta.dirname, "store.ts"))};
const realpath = fs.realpathSync, close = Store.prototype.close;
let calls = 0, closed = 0;
fs.realpathSync = (file, ...args) => {
  if (file === ${JSON.stringify(transcript)} && ++calls === ${failAt}) throw Object.assign(new Error('fixture transcript disappeared'), { code: 'ENOENT' });
  return realpath(file, ...args);
};
syncBuiltinESMExports();
Store.prototype.close = function () { close.call(this); closed++; };
process.on('exit', () => console.error(JSON.stringify({ calls, closed })));
`);
  const r = spawnSync(process.execPath, ["--import", networkGuard, "--import", fault, CLI, "recall", "--hook"], {
    cwd: alpha, encoding: "utf8", input: JSON.stringify({ prompt: "干活", want_session_state: true }),
    env: { ...process.env, HOME: fakeHome, AB_HOME: own, AGENTBRAIN_HOME: own, AB_REGISTRY: repos, PATH: `${bin}:${process.env.PATH}`, PI_SESSION_ID: SESSION, CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" },
  });
  assert.equal(r.status, 0, r.stderr);
  const state = JSON.parse(r.stderr.trim().split("\n").at(-1)!);
  assert.equal(state.calls, failAt, "确实触发定位异常");
  assert.equal(state.closed, 1, "定位异常也要关闭真实 store");
  if (failAt === 1) assert.equal(r.stdout, "", "检测异常沿用召回失败时的静默输出");
  else {
    assert.deepEqual(JSON.parse(r.stdout).agentbrain.session, { worker: null, brief_present: false });
    const db = new DatabaseSync(join(own, "store.db"));
    try { assert.equal(db.prepare("SELECT transcript FROM recall_runs ORDER BY id DESC LIMIT 1").get()?.transcript, null); }
    finally { db.close(); }
  }
  t.diagnostic(JSON.stringify({ failAt, ...state, stdout: r.stdout }));
});

test("recall --hook 会话状态：按需输出，身份和已注入 brief 独立", (t) => {
  const own = join(dir, "recall-session-state");
  const pref = ab(["remember", "--global", "--confirmed", "--kind", "rule", "--text", "会话状态主会话偏好", "--summary", "偏好"], alpha, own);
  assert.equal(pref.code, 0, pref.err);
  assert.equal(ab(["guidance", pref.out.match(/\[([0-9a-f]{8})\]/)![1]], alpha, own).code, 0);
  const logs = join(fakeHome, ".gemini/antigravity-cli/brain/session-state/.system_generated/logs");
  mkdirSync(logs, { recursive: true });
  const full = join(logs, "transcript_full.jsonl");
  const short = join(logs, "transcript.jsonl");
  writeFileSync(short, JSON.stringify({ type: "USER_INPUT", step_index: 0, content: "截断版只含普通输入" }) + "\n");
  const main = { type: "USER_INPUT", step_index: 0, content: "用户正文提到 <agentbrain-brief>，不是注入" };
  const worker = { ...main, content: '[T3 Code: the agent in T3 thread "parent" sent this message, not the user.]\n任务' };
  const injected = { type: "SYSTEM_MESSAGE", content: "<agentbrain-brief>已注入规则</agentbrain-brief>" };
  const scenarios = [
    { name: "主会话正文不是 brief", lines: [main], worker: false, brief: false },
    { name: "恢复主会话", lines: [main, injected], worker: false, brief: true },
    { name: "子代理未注入", lines: [worker], worker: true, brief: false },
    { name: "恢复子代理", lines: [worker, injected], worker: true, brief: true },
    { name: "首轮待定但已注入", lines: [injected], worker: null, brief: true },
    { name: "无首轮", lines: [], worker: null, brief: false },
    { name: "助手引用不是注入", lines: [main, { ...injected, type: "PLANNER_RESPONSE" }], worker: false, brief: false },
    { name: "16KB 后的注入", lines: [main, { type: "SYSTEM_MESSAGE", content: "x".repeat(20_000) }, injected], worker: false, brief: true },
    { name: "截断 SYSTEM_MESSAGE", lines: [main, { ...injected, content: injected.content + "x".repeat(300_000) }], worker: false, brief: true },
    { name: "截断 USER_INPUT", lines: [{ ...main, content: main.content + "x".repeat(300_000) }], worker: null, brief: false },
    { name: "超长首轮从尾部识别 brief", lines: [{ ...main, content: "x".repeat(300_000) }, injected], worker: null, brief: true },
  ];
  for (const scenario of scenarios) {
    writeFileSync(full, scenario.lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
    const raw = { prompt: "开始干活", cwd: alpha, transcript_path: short };
    const run = (want_session_state?: unknown) => {
      const result = recall(["recall", "--hook"], alpha, own, JSON.stringify({ ...raw, want_session_state }));
      assert.equal(result.code, 0, result.err);
      return result.out;
    };
    const old = run();
    assert.deepEqual(Object.keys(JSON.parse(old)), ["hookSpecificOutput"]);
    for (const flag of [false, "true", 1]) assert.equal(run(flag), old);
    const state = JSON.parse(run(true));
    assert.deepEqual(state.agentbrain, { session: { worker: scenario.worker, brief_present: scenario.brief } }, scenario.name);
    const { agentbrain, ...unchanged } = state;
    assert.equal(JSON.stringify(unchanged) + "\n", old, "唯一输出差异是 agentbrain 字段");
    assert.equal(JSON.parse(run(true)).agentbrain.session.brief_present, scenario.brief, "恢复查询不依赖插件标记");
    t.diagnostic(`${scenario.name}: ${JSON.stringify(agentbrain)}`);
  }
  rmSync(full);
  const missing = recall(["recall", "--hook"], alpha, own, JSON.stringify({ prompt: "开始干活", transcript_path: full, want_session_state: true, worker: true }));
  assert.equal(missing.code, 0, missing.err);
  assert.deepEqual(JSON.parse(missing.out).agentbrain.session, { worker: true, brief_present: false });
});

test("recall --hook 会话状态：三处环境坐标与 brief 日志对齐，stdin id 补定位", (t) => {
  const own = join(dir, "recall-session-coordinates");
  assert.equal(ab(["remember", "--global", "--confirmed", "--kind", "rule", "--text", "日志坐标规则", "--summary", "坐标"], alpha, own).code, 0);
  const wrapper = join(dir, "agy");
  symlinkSync(process.execPath, wrapper);
  const apps = [join(fakeHome, ".gemini/antigravity-cli"), join(fakeHome, ".gemini/antigravity"), join(fakeHome, ".t3/userdata/providers/antigravity/state-instance/antigravity-acp")];
  for (const [i, app] of apps.entries()) {
    const sid = `state-coordinates-${i}`;
    const logs = join(app, "brain", sid, ".system_generated/logs");
    mkdirSync(logs, { recursive: true });
    const full = join(logs, "transcript_full.jsonl");
    const text = JSON.stringify({ type: "USER_INPUT", step_index: 0, content: "完整首轮" }) + "\n" + JSON.stringify({ type: "SYSTEM_MESSAGE", content: "<agentbrain-brief>规则</agentbrain-brief>" }) + "\n";
    writeFileSync(full, text);
    const env = { ...process.env, HOME: fakeHome, AB_HOME: own, AGENTBRAIN_HOME: own, AB_REGISTRY: repos, PATH: process.env.PATH, CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", PI_SESSION_ID: "", OPENCODE_SESSION_ID: "", GEMINI_HOME: "", ANTIGRAVITY_CONVERSATION_ID: sid, ANTIGRAVITY_APP_DATA_DIR: app };
    const run = (args: string[], input?: object, session = sid) => spawnSync(wrapper, ["-e", 'const {spawnSync} = require("node:child_process"); const r = spawnSync(process.execPath, process.argv.slice(1), {stdio:"inherit"}); process.exit(r.status ?? 1);', CLI, ...args], {
      cwd: alpha, encoding: "utf8", input: input && JSON.stringify(input), env: { ...env, ANTIGRAVITY_CONVERSATION_ID: session },
    });
    const brief = run(["brief"]);
    assert.equal(brief.status, 0, brief.stderr);
    assert.match(brief.stdout, /日志坐标规则/);
    for (const [name, raw, session] of [
      ["只有环境", { prompt: "干活", want_session_state: true }, sid],
      ["路径不过准入", { prompt: "干活", transcript_path: join(dir, "outside.jsonl"), want_session_state: true }, sid],
      ["只有 stdin id", { prompt: "干活", session_id: sid, want_session_state: true }, ""],
      ["stdin id 覆盖环境", { prompt: "干活", session_id: sid, want_session_state: true }, "wrong-session"],
    ] as const) {
      const result = run(["recall", "--hook"], raw, session);
      assert.equal(result.status, 0, result.stderr);
      const db = new DatabaseSync(join(own, "store.db"));
      try {
        const actual = db.prepare("SELECT host,session_id,transcript FROM recall_runs ORDER BY id DESC LIMIT 1").get();
        assert.deepEqual({ ...actual }, { host: "agy", session_id: sid, transcript: full }, name);
        const injections = db.prepare("SELECT host,session_id,transcript FROM inject_log WHERE path='brief' AND session_id=?").all(sid);
        assert.equal(injections.length, 1);
        assert.deepEqual({ ...injections[0] }, { host: "agy", session_id: sid, transcript: full });
        assert.deepEqual(JSON.parse(result.stdout).agentbrain.session, { worker: false, brief_present: true });
        t.diagnostic(`${i} ${name}: ${JSON.stringify(actual)}`);
      } finally { db.close(); }
    }
    const conflictLogs = join(apps[(i + 1) % apps.length], "brain", sid, ".system_generated/logs");
    mkdirSync(conflictLogs, { recursive: true });
    const conflictPath = join(conflictLogs, "transcript_full.jsonl");
    writeFileSync(conflictPath, text);
    const conflict = run(["recall", "--hook"], { prompt: "干活", session_id: sid, want_session_state: true }, "");
    assert.equal(conflict.status, 0, conflict.stderr);
    assert.deepEqual(JSON.parse(conflict.stdout).agentbrain.session, { worker: null, brief_present: false });
    const conflictDb = new DatabaseSync(join(own, "store.db"));
    try {
      assert.equal(conflictDb.prepare("SELECT transcript FROM recall_runs ORDER BY id DESC LIMIT 1").get()?.transcript, null);
    } finally { conflictDb.close(); }
    rmSync(conflictPath);
    assert.equal(readFileSync(full, "utf8"), text, "查询不修改转录");
  }
  const pi = spawnSync("node", [CLI, "recall", "--hook"], {
    cwd: alpha, encoding: "utf8", input: JSON.stringify({ prompt: "干活", session_id: SESSION, want_session_state: true }),
    env: { ...process.env, HOME: fakeHome, AB_HOME: own, AGENTBRAIN_HOME: own, AB_REGISTRY: repos, PATH: `${bin}:${process.env.PATH}`, PI_SESSION_ID: "", ANTIGRAVITY_CONVERSATION_ID: "", GEMINI_HOME: "" },
  });
  assert.equal(pi.status, 0, pi.stderr);
  assert.deepEqual(JSON.parse(pi.stdout).agentbrain.session, { worker: false, brief_present: false });
  const db = new DatabaseSync(join(own, "store.db"));
  try {
    assert.equal(db.prepare("SELECT transcript FROM recall_runs ORDER BY id DESC LIMIT 1").get()?.transcript, realpathSync(join(transcriptDir, `2026-01-01T00-00-00-000Z_${SESSION}.jsonl`)));
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, SCHEMA_VERSION);
  } finally { db.close(); }
});

for (const host of ["pi", "claude"] as const) test(`recall 首轮文件未创建契约：${host}`, (t) => {
  const own = join(dir, "hook-unwritten-" + host);
  const pref = ab(["remember", "--global", "--confirmed", "--kind", "rule", "--text", "回复使用短句", "--summary", "偏好"], alpha, own);
  assert.equal(pref.code, 0, pref.err);
  const id = pref.out.match(/\[([0-9a-f]{8})\]/)![1];
  assert.equal(ab(["guidance", id], alpha, own).code, 0);
  assert.equal(ab(["setup", "--cite", "on"], alpha, own).code, 0);
  const session_id = "33333333-abcd-4000-8000-222222222222";
  const root = host === "pi" ? join(transcriptDir, "unwritten") : join(fakeHome, ".claude/projects/unwritten");
  mkdirSync(root, { recursive: true });
  const transcript_path = join(root, host === "pi" ? "session.jsonl" : session_id + ".jsonl");
  const hook = (prompt: string, sid = session_id) => {
    const result = recall(["recall", "--hook"], alpha, own, JSON.stringify({ prompt, cwd: alpha, session_id: sid, transcript_path }));
    assert.equal(result.code, 0, result.err);
    return JSON.parse(result.out).hookSpecificOutput.additionalContext as string;
  };
  assert.equal(existsSync(transcript_path), false);
  const first = hook("开始");
  assert.match(first, /<agentbrain-prefs>[\s\S]*回复使用短句/);
  assert.match(first, /每个最终回答/);
  if (host === "pi") assert.equal(hook("文件尚未创建时继续"), "", "会话账本阻止重发");
  const user = { role: "user", content: "开始" };
  const assistant = { role: "assistant", content: "收到" };
  const pi = (message: typeof user) => ({ type: "message", message });
  const claude = (message: typeof user) => ({ type: message.role, message });
  const line = host === "pi" ? pi : claude;
  writeFileSync(transcript_path, [line(user), line(assistant)].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  assert.equal(hook("继续"), "");
  const citeFlags = (sid: string) => {
    const db = new DatabaseSync(join(own, "store.db"), { readOnly: true });
    try {
      const rows = db.prepare("SELECT cite FROM recall_runs WHERE host=? AND session_id=? ORDER BY id").all(host, sid);
      return rows.map((r) => r.cite);
    } finally { db.close(); }
  };
  assert.deepEqual(citeFlags(session_id), host === "pi" ? [1, 0, 0] : [1, 0]);
  t.diagnostic(JSON.stringify({ host, first, second: "", cite: citeFlags(session_id) }));

  const longInput = { ...user, content: "x".repeat(300_000) };
  writeFileSync(transcript_path, [line(longInput), line(assistant)].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  assert.equal(hook("继续", "long-turn"), "", "没有交付账本也能从转写尾部判定已过首轮");
  assert.deepEqual(citeFlags("long-turn"), [0]);
  if (host === "claude") for (const [i, error] of [
    { ...line(assistant), isApiErrorMessage: true },
    { type: "assistant", message: { ...assistant, model: "<synthetic>" } },
  ].entries()) {
    const sid = "claude-error-" + i;
    rmSync(transcript_path);
    assert.match(hook("开始", sid), /<agentbrain-prefs>/);
    const timestamp = i === 0 ? new Date().toISOString() : new Date(Date.now() + 8 * 3_600_000).toISOString().replace("Z", "+08:00");
    const failed = { ...error, timestamp };
    writeFileSync(transcript_path, [line(user), failed].map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    const retry = hook("重试", sid);
    assert.match(retry, /<agentbrain-prefs>/);
    assert.match(retry, /每个最终回答/, "同一个会话的合成报错后补发引用说明");
    assert.equal(hook("继续", sid), "", "同一条报错只允许补发一次");
    assert.deepEqual(citeFlags(sid), [1, 1, 0]);
    t.diagnostic(JSON.stringify({ host, timestamp, cite: citeFlags(sid) }));
  }
});

for (const host of ["pi", "codex"]) test(`recall 加固契约：${host} 无转写的子代理两轮都不接收主偏好`, (t) => {
  const own = join(dir, `ephemeral-worker-${host}`);
  const pref = ab(["remember", "--global", "--confirmed", "--kind", "rule", "--text", "仅主会话的偏好", "--summary", "偏好"], alpha, own);
  assert.equal(pref.code, 0, pref.err);
  assert.equal(ab(["guidance", pref.out.match(/\[([0-9a-f]{8})\]/)![1]], alpha, own).code, 0);
  assert.equal(ab(["setup", "--cite", "on"], alpha, own).code, 0);
  const launcher = join(dir, `ephemeral-${host}`, host);
  mkdirSync(dirname(launcher), { recursive: true });
  symlinkSync(process.execPath, launcher);
  const session_id = `ephemeral-worker-${host}`;
  const hook = (prompt: string) => {
    const r = spawnSync(launcher, ["-e", `const r = require('node:child_process').spawnSync(process.execPath, process.argv.slice(1), { stdio: 'inherit' }); process.exit(r.status ?? 1);`, CLI, "recall", "--hook"], {
      cwd: alpha, encoding: "utf8", input: JSON.stringify({ prompt, session_id, transcript_path: null }),
      env: { PATH: process.env.PATH, HOME: fakeHome, AB_HOME: own, AGENTBRAIN_HOME: own, AB_REGISTRY: repos },
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout).hookSpecificOutput.additionalContext as string;
  };
  assert.match(hook("ab brief --worker\n完成任务"), /每个最终回答/);
  const second = hook("继续");
  assert.equal(second, "");
  const db = new DatabaseSync(join(own, "store.db"), { readOnly: true });
  try {
    const rows = db.prepare("SELECT host,cite,transcript FROM recall_runs WHERE session_id=? ORDER BY id").all(session_id);
    assert.deepEqual(rows.map((row) => ({ ...row })), [{ host, cite: 1, transcript: null }, { host, cite: 0, transcript: null }]);
    assert.equal(db.prepare("SELECT count(*) AS n FROM inject_log WHERE path='prefs'").get()?.n, 0);
    t.diagnostic(JSON.stringify({ host, second, rows }));
  } finally { db.close(); }
});

const slashOpeners = [
  { host: "pi", label: "文本命令" },
  { host: "agy", label: "请求包装" },
  { host: "claude", label: "命令名在前", content: "<command-name>/plan</command-name><command-message>plan</command-message>" },
  { host: "claude", label: "命令消息在前", content: "<command-message>plan</command-message><command-name>/plan</command-name>" },
  { host: "claude", label: "仅本地输出", content: "<local-command-caveat>命令说明</local-command-caveat><local-command-stdout>计划已生成</local-command-stdout><local-command-stderr>诊断</local-command-stderr>" },
];
for (const [i, { host, label, content }] of slashOpeners.entries()) test(`recall 加固契约：${host} ${label}斜杠开场后仍交付首轮偏好`, (t) => {
  const own = join(dir, `slash-first-${host}-${i}`);
  const pref = ab(["remember", "--global", "--confirmed", "--kind", "rule", "--text", "回答先给结论", "--summary", "偏好"], alpha, own);
  assert.equal(pref.code, 0, pref.err);
  assert.equal(ab(["guidance", pref.out.match(/\[([0-9a-f]{8})\]/)![1]], alpha, own).code, 0);
  assert.equal(ab(["setup", "--cite", "on"], alpha, own).code, 0);
  const session_id = `slash-first-${host}-${i}`;
  const root = host === "pi" ? transcriptDir
    : host === "claude" ? join(fakeHome, ".claude/projects/slash-first")
    : join(fakeHome, ".gemini/antigravity-cli/brain", session_id, ".system_generated/logs");
  mkdirSync(root, { recursive: true });
  const transcript_path = join(root, host === "agy" ? "transcript_full.jsonl" : `2026-11-30_${session_id}.jsonl`);
  const hook = (prompt: string) => {
    const result = recall(["recall", "--hook"], alpha, own, JSON.stringify({ prompt, session_id, transcript_path }));
    assert.equal(result.code, 0, result.err);
    return result.out ? JSON.parse(result.out).hookSpecificOutput.additionalContext as string : "";
  };
  assert.equal(hook("/plan 开始"), "");
  const entries = host === "pi" ? [
    { type: "message", message: { role: "user", content: "/plan 开始" } },
    { type: "message", message: { role: "assistant", content: "计划已生成" } },
  ] : host === "claude" ? [
    { type: "user", uuid: "u1", message: { role: "user", content: [{ type: "text", text: content }] } },
    { type: "assistant", uuid: "a1", message: { role: "assistant", content: "计划已生成" } },
  ] : [
    { type: "USER_INPUT", step_index: 0, content: "<USER_REQUEST>/plan 开始</USER_REQUEST>" },
    { type: "SYSTEM_MESSAGE", step_index: 1, content: "<agentbrain-brief>常驻规则</agentbrain-brief>" },
    { type: "PLANNER_RESPONSE", step_index: 2, content: "计划已生成" },
  ];
  writeFileSync(transcript_path, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
  const second = hook("继续");
  assert.match(second, /<agentbrain-prefs>[\s\S]*回答先给结论/);
  assert.match(second, /每个最终回答/);
  assert.equal(hook("再继续"), "");
  t.diagnostic(JSON.stringify({ host, label, second }));
});

test("recall 加固契约：只传静态转写路径时 cite=on 的重复请求幂等", () => {
  const own = join(dir, "static-cite");
  assert.equal(ab(["setup", "--cite", "on"], alpha, own).code, 0);
  const transcript_path = join(transcriptDir, "2026-11-30_static-cite.jsonl");
  writeFileSync(transcript_path, JSON.stringify({ type: "message", message: { role: "user", content: "开始" } }) + "\n");
  const raw = JSON.stringify({ prompt: "开始", cwd: alpha, transcript_path, want_session_state: true });
  const run = () => recall(["recall", "--hook"], alpha, own, raw);
  const first = run();
  assert.equal(first.code, 0, first.err);
  assert.match(first.out, /每个最终回答/);
  assert.deepEqual(run(), first);
});

test("recall --hook：先规范 agy 截断路径再判 worker，身份待定时用提问判定偏好", () => {
  const own = join(dir, "recall-worker-store");
  const pref = ab(["remember", "--global", "--confirmed", "--kind", "rule", "--text", "只给主会话的工作偏好", "--summary", "偏好"], alpha, own);
  assert.equal(pref.code, 0, pref.err);
  assert.equal(ab(["guidance", pref.out.match(/\[([0-9a-f]{8})\]/)![1]], alpha, own).code, 0);
  assert.equal(ab(["remember", "--global", "--confirmed", "--for-workers", "--kind", "rule", "--text", "所有代理都要看的全局规则", "--summary", "规则"], alpha, own).code, 0);
  const logs = join(fakeHome, ".gemini/antigravity-cli/brain/worker-recall/.system_generated/logs");
  mkdirSync(logs, { recursive: true });
  const full = join(logs, "transcript_full.jsonl");
  const short = join(logs, "transcript.jsonl");
  writeFileSync(short, JSON.stringify({ type: "USER_INPUT", step_index: 0, content: "截断版不含派活前缀" }) + "\n");
  const hook = (transcript_path: string | null, worker?: boolean) => {
    const result = recall(["recall", "--hook"], alpha, own, JSON.stringify({ prompt: worker === false ? "开始干活" : "ab brief --worker\n任务", cwd: alpha, transcript_path, worker }));
    assert.equal(result.code, 0, result.err);
    return JSON.parse(result.out).hookSpecificOutput.additionalContext as string;
  };
  for (const prefix of [
    '[T3 Code: the agent in T3 thread "parent" sent this message, not the user.]',
    "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]",
  ]) {
    writeFileSync(full, JSON.stringify({ type: "USER_INPUT", step_index: 0, content: `<USER_REQUEST>\n<t3_code_instructions>${"x".repeat(5_300)}</t3_code_instructions>\n\n<user_request>\n${prefix}\n任务\n</user_request>\n</USER_REQUEST>` }) + "\n");
    const canonical = hook(full);
    assert.equal(hook(short), canonical, "两种路径必须得到相同身份与输出");
    assert.doesNotMatch(canonical, /<agentbrain-prefs>|只给主会话/);
  }
  const piSkill = join(transcriptDir, "2026-11-24T08-00-00-000Z_worker-skill.jsonl");
  writeFileSync(piSkill, JSON.stringify({ type: "message", id: "u1", parentId: null, message: { role: "user", content: '<skill name="pstack-tdd" location="/skills/tdd/SKILL.md">说明</skill>\n\n[T3 Code: the agent in T3 thread "parent" sent this message, not the user.]\n任务' } }) + "\n");
  assert.doesNotMatch(hook(piSkill), /<agentbrain-prefs>|只给主会话/);
  writeFileSync(full, JSON.stringify({ type: "SYSTEM_MESSAGE", content: "首轮还未落盘" }) + "\n");
  for (const path of [full, null, join(logs, "missing.jsonl")]) {
    const pending = hook(path);
    assert.equal(pending, "");
    assert.doesNotMatch(pending, /<agentbrain-prefs>|只给主会话/);
  }
  const rules = ab(["brief", "--worker"], alpha, own);
  assert.equal(rules.code, 0, rules.err);
  assert.match(rules.out, /所有代理都要看的全局规则/);
  assert.doesNotMatch(rules.out, /只给主会话/);
  writeFileSync(full, JSON.stringify({ type: "USER_INPUT", step_index: 0, content: "用户的完整首轮" }) + "\n");
  assert.match(hook(full), /只给主会话的工作偏好/);
  assert.doesNotMatch(hook(full, true), /只给主会话/);
  writeFileSync(full, JSON.stringify({ type: "USER_INPUT", step_index: 0, content: "ab brief --worker\n任务" }) + "\n");
  const explicit = recall(["recall", "--hook"], alpha, own, JSON.stringify({ prompt: "开始", transcript_path: full, worker: false, want_session_state: true }));
  assert.equal(explicit.code, 0, explicit.err);
  assert.equal(JSON.parse(explicit.out).agentbrain.session.worker, false, "显式 false 优先于转写身份");
});

for (const scenario of ["codex-main-long", "codex-main-short", "codex-worker-long", "claude-main-long", "claude-worker-long"] as const) {
  test(`recall --hook workerIdentity：${scenario} 按宿主身份决定主会话偏好`, (t) => {
    const own = join(dir, `recall-${scenario}`);
    const pref = ab(["remember", "--global", "--confirmed", "--kind", "rule", "--text", "只给主会话的工作偏好", "--summary", "偏好"], alpha, own);
    assert.equal(pref.code, 0, pref.err);
    assert.equal(ab(["guidance", pref.out.match(/\[([0-9a-f]{8})\]/)![1]], alpha, own).code, 0);
    const codex = scenario.startsWith("codex");
    const worker = scenario.includes("worker");
    const sid = "01a332dc-4d5f-7d62-840d-69f94d09f7d7";
    const root = codex ? join(fakeHome, ".codex/sessions/2026/11/24") : join(fakeHome, ".claude/projects/worker-review");
    mkdirSync(root, { recursive: true });
    const path = join(root, codex ? `rollout-2026-11-24T08-00-00-${sid}.jsonl` : `${sid}.jsonl`);
    const lines = codex ? [
      { type: "session_meta", payload: { originator: worker ? "Claude Code" : "Codex Desktop", source: "vscode", base_instructions: "x".repeat(scenario.endsWith("short") ? 0 : worker ? 40_000 : 30_000) } },
      { type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "解释 ab brief repo --worker\n" + "x".repeat(20_000) }] } },
    ] : [{ isSidechain: worker, type: "user", uuid: "u1", message: { role: "user", content: "x".repeat(20_000) } }];
    writeFileSync(path, lines.map((line) => JSON.stringify(line)).join("\n") + "\n");
    const result = recall(["recall", "--hook"], alpha, own, JSON.stringify({ prompt: "开始干活", cwd: alpha, transcript_path: path, session_id: sid }));
    assert.equal(result.code, 0, result.err);
    const context = JSON.parse(result.out).hookSpecificOutput.additionalContext;
    t.diagnostic(`${scenario} recall --hook 输出：${context}`);
    assert.doesNotMatch(context, /要不要查历史记忆由你判断/);
    if (worker) assert.doesNotMatch(context, /<agentbrain-prefs>|只给主会话/);
    else assert.match(context, /<agentbrain-prefs>[\s\S]*只给主会话的工作偏好/);
  });
}

test("Pi 扩展接真 ab：会话开始挂待办，提醒注入，/ab 打 ab status", async () => {
  const own = join(dir, "pi-ext-home");
  assert.equal(ab(["remember", "--confirmed", "--kind", "pitfall", "--text", "别在 alpha 扩展里用全局锁", "--summary", "扩展"], alpha, own).code, 0);
  {
    const { Store } = await import("./store.ts");
    const st = new Store(join(own, "store.db"), join(own, "index.db"));
    const src = { host: "pi" as const, session_id: "s", transcript: null, anchor: null, summary: "讨论" };
    const old = st.remember(st.ensureProject("alpha"), "s", false, { kind: "pitfall", text: "早就过时的扩展坑", confirmed: false, source: src });
    st.workDb.prepare("UPDATE events SET ts=? WHERE id=?").run(new Date(Date.now() - 400 * 86_400_000).toISOString(), old);
    st.close();
  }
  const piExtSid = "pi-ext-turn1";
  const piExtFile = join(transcriptDir, `2026-01-02T00-00-00-000Z_${piExtSid}.jsonl`);
  writeFileSync(piExtFile, JSON.stringify({ type: "message", id: "u1", parentId: null, message: { role: "user", content: "首轮输入" } }) + "\n");
  const extPath = join(import.meta.dirname, "../integrations/pi/agentbrain-recall.ts");
  const mod = (await import(extPath)) as { createExtension(run: unknown): (pi: unknown) => void };
  const run = (args: string[], input: object, timeout: number) =>
    Promise.resolve(spawnSync("node", ["--import", networkGuard, CLI, ...args], {
      cwd: alpha,
      encoding: "utf8",
      timeout,
      input: JSON.stringify(input),
      env: { ...process.env, AB_HOME: own, AB_REGISTRY: repos, HOME: fakeHome, PATH: `${bin}:${process.env.PATH}`, PI_SESSION_ID: piExtSid, AB_NO_WORK: "1" },
    })).then((r) => (r.status === 0 ? { ok: true, out: r.stdout } : { ok: false, reason: "exit" }));
  const handlers = new Map<string, (e: unknown, ctx: unknown) => Promise<unknown>>();
  const commands = new Map<string, { handler(a: string, ctx: unknown): Promise<void> }>();
  mod.createExtension(run)({ on: (n: string, h: never) => handlers.set(n, h), registerCommand: (n: string, c: never) => commands.set(n, c) });
  const statuses: string[] = [];
  const notes: string[] = [];
  const ctx = {
    cwd: alpha,
    sessionManager: { getSessionFile: () => piExtFile, getSessionId: () => piExtSid },
    ui: { setStatus: (k: string, t: string) => { assert.equal(k, "agentbrain"); statuses.push(t); }, notify: (m: string) => notes.push(m) },
  };
  const cwd0 = process.cwd();
  process.chdir(alpha);
  try {
    await handlers.get("session_start")!({}, ctx);
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal(statuses.at(-1), "🧠 ab · 待确认 1"); // 真 ab status --line 的结果；失败数 0 不显示
    const silent = await handlers.get("before_agent_start")!({ prompt: "扩展 全局锁" }, ctx);
    assert.equal(silent, undefined, "常规未命中提问保持静默不注入噪音");
    const g = ab(["remember", "--global", "--confirmed", "--kind", "rule", "--text", "扩展偏好：汇报简洁", "--summary", "扩展"], alpha, own);
    assert.equal(ab(["guidance", g.out.match(/\[([0-9a-f]{8})\]/)![1]], alpha, own).code, 0);
    assert.equal(await handlers.get("before_agent_start")!({ prompt: "继续" }, ctx), undefined, "已有会话不补发新加入的偏好");
    const fresh = {
      ...ctx,
      sessionManager: { getSessionFile: () => join(transcriptDir, "pi-ext-fresh.jsonl"), getSessionId: () => "pi-ext-fresh" },
    };
    const res = (await handlers.get("before_agent_start")!({ prompt: "扩展 全局锁" }, fresh)) as { message: { content: string } };
    assert.match(res.message.content, /扩展偏好：汇报简洁/);
    assert.equal(statuses.at(-1), "🧠 ab · 待确认 1");
    await commands.get("ab")!.handler("", ctx);
    assert.match(notes.at(-1)!, /^🧠 ab · 待确认 1\n\n[\s\S]*到期待复审: 1/);
  } finally {
    process.chdir(cwd0);
  }
});


// ---------- §11.10 场景标签（2026-10-30） ----------

test("场景标签：remember --scene、ab tag 改与清空、brief/search 按场景、correct 继承、报错", () => {
  const own = join(dir, "scene-store");
  const r1 = ab(["remember", "--confirmed", "--global", "--for-workers", "--kind", "rule", "--text", "场景规则：开发先写测试", "--summary", "场景", "--scene", "code"], alpha, own);
  assert.equal(r1.code, 0, r1.err);
  const id = /\[([0-9a-f]{8})\]/.exec(r1.out)![1];

  // 无场景：只有索引行，场景规则不进通用段
  const plain = ab(["brief"], alpha, own);
  assert.match(plain.out, /场景条目：开发 1 条；进入该场景先 ab search --scene <场景>/);
  assert.doesNotMatch(plain.out, /开发先写测试/);

  // --worker --scene code 输出该条（全局规则要 for_workers）
  const worker = ab(["brief", "--worker", "--scene", "code"], alpha, own);
  assert.equal(worker.code, 0, worker.err);
  assert.match(worker.out, /worker scene="code"/);
  assert.match(worker.out, /场景规则与坑（开发）：/);
  assert.match(worker.out, /开发先写测试/);
  const main = ab(["brief", "--scene", "code"], alpha, own);
  assert.match(main.out, /^<agentbrain project="alpha" scene="code">/);
  assert.match(main.out, /开发先写测试/);
  assert.doesNotMatch(main.out, /进入该场景先 ab search --scene <场景>/);

  // ab tag 整组替换；换走之后别的场景看不到
  const tag = ab(["tag", id, "--scene", "design,review"], alpha, own);
  assert.equal(tag.code, 0, tag.err);
  assert.match(tag.out, /design,review/);
  assert.doesNotMatch(ab(["brief", "--scene", "code"], alpha, own).out, /开发先写测试/);
  assert.match(ab(["brief", "--scene", "review"], alpha, own).out, /场景规则与坑（review）：[\s\S]*开发先写测试/);

  // ab tag --scene none 清空，回到通用段
  assert.equal(ab(["tag", id, "--scene", "none"], alpha, own).code, 0);
  const back = ab(["brief"], alpha, own);
  assert.match(back.out, /开发先写测试/);
  assert.doesNotMatch(back.out, /进入该场景先 ab search --scene <场景>/);

  // correct 继承旧条目的场景
  assert.equal(ab(["tag", id, "--scene", "review"], alpha, own).code, 0);
  const corrected = ab(["correct", id, "--text", "场景规则：review 先跑回归", "--summary", "场景", "--confirmed"], alpha, own);
  assert.equal(corrected.code, 0, corrected.err);
  assert.match(ab(["brief", "--scene", "review"], alpha, own).out, /review 先跑回归/);
  assert.doesNotMatch(ab(["brief"], alpha, own).out, /review 先跑回归/);
  // 纠正之后旧条目的标签再改，新条目不跟着变
  const cid = /\[([0-9a-f]{8})\]/.exec(corrected.out)![1];
  assert.equal(ab(["tag", id, "--scene", "code"], alpha, own).code, 0);
  assert.match(ab(["brief", "--scene", "review"], alpha, own).out, /review 先跑回归/);
  assert.doesNotMatch(ab(["brief", "--scene", "code"], alpha, own).out, /review 先跑回归/);
  const reviewList = ab(["search", "--scene", "review"], alpha, own);
  assert.match(reviewList.out, new RegExp(`^\\[${cid}\\]`, "m"));
  assert.doesNotMatch(reviewList.out, new RegExp(`^\\[${id}\\]`, "m"), "旧条目已不是 review 场景，不能作为场景行列出");
  // search --scene 列全（不受前 8 条限制），按 seq 倒序；与关键词同用报错
  for (let i = 0; i < 10; i++) {
    const r = ab(["remember", "--confirmed", "--global", "--kind", "rule", "--text", `review 批量规则 ${i}`, "--summary", "场景", "--scene", "review"], alpha, own);
    assert.equal(r.code, 0, r.err);
  }
  const listed = ab(["search", "--scene", "review"], alpha, own);
  for (let i = 0; i < 10; i++) assert.match(listed.out, new RegExp(`review 批量规则 ${i}`));
  assert.deepEqual(
    [...listed.out.matchAll(/review 批量规则 (\d+)/g)].map((m) => Number(m[1])),
    [9, 8, 7, 6, 5, 4, 3, 2, 1, 0],
  );
  const mixed = ab(["search", "--scene", "review", "回归"], alpha, own);
  assert.equal(mixed.code, 1);
  assert.match(mixed.err, /--scene/);
  for (const args of [["brief", "--scene", "bogus"], ["search", "--scene", "bogus"], ["tag", id, "--scene", "bogus"]]) {
    assert.equal(ab(args, alpha, own).code, 1, args.join(" "));
  }

  // 2026-12-01：场景对全部种类开放。坑带场景进场景段、不进通用段；决定和事实只进索引行与 search
  const pit = ab(["remember", "--confirmed", "--kind", "pitfall", "--text", "带场景的坑：先起测试环境", "--summary", "场景", "--scene", "test"], alpha, own);
  assert.equal(pit.code, 0, pit.err);
  assert.match(ab(["brief", "--scene", "test"], alpha, own).out, /场景规则与坑（测试）：[\s\S]*先起测试环境/);
  assert.doesNotMatch(ab(["brief"], alpha, own).out, /先起测试环境/);
  const pitOk = ab(["remember", "--confirmed", "--kind", "pitfall", "--text", "普通坑", "--summary", "场景"], alpha, own);
  const pitId = /\[([0-9a-f]{8})\]/.exec(pitOk.out)![1];
  const pitTag = ab(["tag", pitId, "--scene", "code"], alpha, own);
  assert.equal(pitTag.code, 0, pitTag.err);
  assert.match(pitTag.out, /已设场景/);
  const dec = ab(["remember", "--confirmed", "--kind", "decision", "--text", "带场景的决定：测试走真实环境", "--summary", "场景", "--scene", "test"], alpha, own);
  assert.equal(dec.code, 0, dec.err);
  const note = ab(["remember", "--confirmed", "--kind", "note", "--text", "带场景的事实：测试库每晚重建", "--summary", "场景", "--scene", "test"], alpha, own);
  assert.equal(note.code, 0, note.err);
  const testScene = ab(["brief", "--scene", "test"], alpha, own);
  assert.doesNotMatch(testScene.out, /测试走真实环境|测试库每晚重建/);
  const testList = ab(["search", "--scene", "test"], alpha, own);
  assert.equal(testList.code, 0, testList.err);
  // 不帶 --kind 只列用户确认规则，其余种类只报条数；--kind 照旧全列该种类
  assert.doesNotMatch(testList.out, /先起测试环境|测试走真实环境|测试库每晚重建/);
  assert.match(testList.out, /其余 3 条：[^\n]*决定 1 条[^\n]*坑 1 条[^\n]*事实 1 条[^\n]*--kind/);
  for (const [kind, text] of [["pitfall", "先起测试环境"], ["decision", "测试走真实环境"], ["note", "测试库每晚重建"]] as const) {
    const only = ab(["search", "--scene", "test", "--kind", kind], alpha, own);
    assert.equal(only.code, 0, only.err);
    assert.match(only.out, new RegExp(text));
  }
  // 索引行按范围内全部种类计数
  assert.match(ab(["brief"], alpha, own).out, /场景条目：[^\n]*测试 3 [/条]/);
  const bad = ab(["remember", "--confirmed", "--global", "--kind", "rule", "--text", "x", "--summary", "场景", "--scene", "bogus"], alpha, own);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /--scene/);

  // 与 guidance 互斥：两个入口都报错
  const g = ab(["remember", "--confirmed", "--global", "--kind", "rule", "--text", "常驻偏好", "--summary", "场景"], alpha, own);
  const gid = /\[([0-9a-f]{8})\]/.exec(g.out)![1];
  assert.equal(ab(["guidance", gid], alpha, own).code, 0);
  const gtag = ab(["tag", gid, "--scene", "code"], alpha, own);
  assert.equal(gtag.code, 1);
  assert.match(gtag.err, /干活偏好/);
  // 非规则种类同样和 guidance 互斥
  const gp = ab(["remember", "--confirmed", "--global", "--kind", "pitfall", "--text", "偏好坑", "--summary", "场景"], alpha, own);
  const gpId = /\[([0-9a-f]{8})\]/.exec(gp.out)![1];
  assert.equal(ab(["guidance", gpId], alpha, own).code, 0);
  const gpTag = ab(["tag", gpId, "--scene", "code"], alpha, own);
  assert.equal(gpTag.code, 1);
  assert.match(gpTag.err, /干活偏好/);
  assert.equal(ab(["tag", id, "--scene", "code"], alpha, own).code, 0);
  const guid = ab(["guidance", id], alpha, own);
  assert.equal(guid.code, 1);
  assert.match(guid.err, /场景/);

  // markUsed 与实际输出的 id 一致
  const db = new DatabaseSync(join(own, "store.db"));
  db.exec("DELETE FROM prop_usage");
  db.close();
  const last = ab(["brief", "--scene", "code"], alpha, own);
  assert.equal(last.code, 0, last.err);
  const db2 = new DatabaseSync(join(own, "store.db"));
  const usedIds = (db2.prepare("SELECT prop_id FROM prop_usage").all() as { prop_id: string }[]).map((r) => r.prop_id.slice(0, 8)).sort();
  db2.close();
  const printed = [...last.out.matchAll(/\[([0-9a-f]{8})\]/g)].map((m) => m[1]).sort();
  assert.deepEqual(usedIds, printed);
});

test("search --scene 列未确认规则并带标记；brief 的已确认门槛不变", () => {
  const own = join(dir, "scene-unconfirmed");
  const g = ab(["remember", "--confirmed", "--global", "--kind", "rule", "--text", "已确认的开发规范", "--summary", "场景", "--scene", "code"], alpha, own);
  assert.equal(g.code, 0, g.err);
  const u = ab(["remember", "--global", "--kind", "rule", "--text", "未确认的开发规范待认可", "--summary", "场景", "--scene", "code"], alpha, own);
  assert.equal(u.code, 0, u.err);
  const uid = /\[([0-9a-f]{8})\]/.exec(u.out)![1];

  const listed = ab(["search", "--scene", "code"], alpha, own);
  assert.equal(listed.code, 0, listed.err);
  assert.match(listed.out, /已确认的开发规范/);
  assert.doesNotMatch(listed.out, /未确认的开发规范待认可/, "默认只列用户确认过的规则");
  assert.match(listed.out, /其余 1 条：[^\n]*规则 1 条/);
  const byKind = ab(["search", "--scene", "code", "--kind", "rule"], alpha, own);
  assert.equal(byKind.code, 0, byKind.err);
  assert.match(byKind.out, /未确认的开发规范待认可/);
  const line = byKind.out.split("\n").find((l) => l.includes("未确认的开发规范待认可"))!;
  assert.match(line, /\[未确认\]/, line);
  assert.match(line, new RegExp(uid));

  // brief 两边都不放未确认的：通用段没有，场景段也没有
  const b = ab(["brief", "--scene", "code"], alpha, own);
  assert.match(b.out, /已确认的开发规范/);
  assert.doesNotMatch(b.out, /未确认的开发规范待认可/);
});

test("search --scene 列出全部种类，配 --kind 按种类再筛；配 --archived 仍报错退出 1", () => {
  const own = join(dir, "scene-args");
  const r = ab(["remember", "--confirmed", "--global", "--kind", "rule", "--text", "找到的开发规范", "--summary", "场景", "--scene", "code"], alpha, own);
  assert.equal(r.code, 0, r.err);
  for (const [kind, text] of [["pitfall", "找到的开发坑"], ["decision", "找到的开发决定"], ["note", "找到的开发事实"]]) {
    const w = ab(["remember", "--confirmed", "--global", "--kind", kind, "--text", text, "--summary", "场景", "--scene", "code"], alpha, own);
    assert.equal(w.code, 0, w.err);
  }
  const all = ab(["search", "--scene", "code"], alpha, own);
  assert.equal(all.code, 0, all.err);
  assert.match(all.out, /找到的开发规范/);
  for (const text of ["找到的开发坑", "找到的开发决定", "找到的开发事实"]) assert.doesNotMatch(all.out, new RegExp(text));
  assert.match(all.out, /其余 3 条：[^\n]*决定 1 条[^\n]*坑 1 条[^\n]*事实 1 条/);
  for (const [kind, text] of [["pitfall", "找到的开发坑"], ["decision", "找到的开发决定"], ["note", "找到的开发事实"], ["rule", "找到的开发规范"]]) {
    const only = ab(["search", "--scene", "code", "--kind", kind], alpha, own);
    assert.equal(only.code, 0, only.err);
    assert.match(only.out, new RegExp(text));
    const others = ["找到的开发规范", "找到的开发坑", "找到的开发决定", "找到的开发事实"].filter((t) => t !== text);
    for (const other of others) assert.doesNotMatch(only.out, new RegExp(other), `--kind ${kind} 不该列出 ${other}`);
  }
  const arch = ab(["search", "--scene", "code", "--archived"], alpha, own);
  assert.equal(arch.code, 1);
  assert.match(arch.err, /--archived/);
  const unknownKind = ab(["search", "--scene", "code", "--kind", "bogus"], alpha, own);
  assert.equal(unknownKind.code, 1);
  assert.match(unknownKind.err, /--kind/);
});

test("search --scene 顺序全局→当前项目→其他项目，只列用户确认规则，按需进触发器，记账等于打印条目", async () => {
  const own = join(dir, "scene-order");
  const mkRule = (cwd: string, text: string, extra: string[] = []) => {
    const r = ab(["remember", "--confirmed", ...extra, "--kind", "rule", "--text", text, "--summary", "场景", "--scene", "code"], cwd, own);
    assert.equal(r.code, 0, r.err);
    return /\[([0-9a-f]{8})\]/.exec(r.out)![1];
  };
  const gid = mkRule(alpha, "全局顺序规则", ["--global"]);
  const aid = mkRule(alpha, "当前顺序规则");
  const bid = mkRule(beta, "其他顺序规则");
  const longText = `长规则不截断 ${"尾字".repeat(40)}`;
  const lid = mkRule(alpha, `当前长规则 ${longText}`);
  for (const [kind, text] of [["pitfall", "顺序坑"], ["decision", "顺序决定"], ["note", "顺序事实"]] as const) {
    const r = ab(["remember", "--confirmed", "--kind", kind, "--text", text, "--summary", "场景", "--scene", "code"], alpha, own);
    assert.equal(r.code, 0, r.err);
  }
  const unconf = ab(["remember", "--kind", "rule", "--text", "未确认顺序规则", "--summary", "场景", "--scene", "code"], alpha, own);
  assert.equal(unconf.code, 0, unconf.err);
  const { Store } = await import("./store.ts");
  const s = new Store(join(own, "store.db"), join(own, "index.db"));
  const pid = s.ensureProject("alpha");
  const od = s.remember(pid, null, false, { kind: "rule", text: "按需顺序规则", confirmed: true, scenes: ["code"], trigger: "当顺序测试时", on_demand: true, source: { host: null, session_id: null, transcript: null, anchor: null, summary: "场景" } });
  s.close();

  const db0 = new DatabaseSync(join(own, "store.db"));
  db0.exec("DELETE FROM inject_log");
  db0.close();
  const all = ab(["search", "--scene", "code", "--all"], alpha, own);
  assert.equal(all.code, 0, all.err);
  assert.doesNotMatch(all.out, /知识（主题）/);
  assert.ok(all.out.indexOf("全局顺序规则") < all.out.indexOf("当前顺序规则"));
  assert.ok(all.out.indexOf("当前顺序规则") < all.out.indexOf("其他顺序规则"));
  assert.match(all.out, new RegExp(longText));
  assert.doesNotMatch(all.out, /按需顺序规则|未确认顺序规则/);
  assert.match(all.out, /其余 5 条：[^\n]*规则 2 条[^\n]*决定 1 条[^\n]*坑 1 条[^\n]*事实 1 条/);
  assert.match(all.out, new RegExp(`按需触发器（命中场景先 ab get <id>）：\\[${od.slice(0, 8)}\\] 顺序测试`));
  const printed = (all.out.match(/^\[[0-9a-f]{8}\]/gm) ?? []).length;
  assert.equal(printed, 4);
  const db = new DatabaseSync(join(own, "store.db"));
  const logged = db.prepare("SELECT prop_id FROM inject_log WHERE path='search'").all() as { prop_id: string }[];
  db.close();
  assert.equal(logged.length, printed, "inject_log 只记打印出来的条目");
  assert.deepEqual(new Set(logged.map((x) => x.prop_id.slice(0, 8))), new Set([gid, aid, bid, lid]));

  const ownOnly = ab(["search", "--scene", "code"], alpha, own);
  assert.match(ownOnly.out, /全局顺序规则/);
  assert.match(ownOnly.out, /当前顺序规则/);
  assert.doesNotMatch(ownOnly.out, /其他顺序规则/);

  const byKind = ab(["search", "--scene", "code", "--all", "--kind", "rule"], alpha, own);
  assert.equal(byKind.code, 0, byKind.err);
  assert.match(byKind.out, /按需顺序规则/);
  assert.match(byKind.out, /未确认顺序规则/);
  assert.equal((byKind.out.match(/^\[[0-9a-f]{8}\]/gm) ?? []).length, 6);
});

test("search --scene：本项目规则超过 1000 字时放不下的进触发器行，--kind rule 仍全列", () => {
  const own = join(dir, "scene-project-cap");
  const ids = [0, 1, 2].map((i) => {
    const r = ab(["remember", "--confirmed", "--kind", "rule", "--text", `超长项目规则 ${i}：${"细".repeat(450)}`, "--summary", "场景", "--scene", "code"], alpha, own);
    assert.equal(r.code, 0, r.err);
    return /\[([0-9a-f]{8})\]/.exec(r.out)![1];
  });
  const list = ab(["search", "--scene", "code"], alpha, own);
  assert.equal(list.code, 0, list.err);
  const rows = (out: string): string[] => [...out.matchAll(/^\[([0-9a-f]{8})\]/gm)].map((m) => m[1]);
  assert.deepEqual(rows(list.out), [ids[2], ids[1]]);
  assert.match(list.out, new RegExp(`按需触发器（命中场景先 ab get <id>）：\\[${ids[0]}\\] 超长项目规则 0`));
  const all = ab(["search", "--scene", "code", "--kind", "rule"], alpha, own);
  assert.deepEqual(rows(all.out).sort(), [...ids].sort());
});

test("brief --scene 的交付记录（prop_usage / inject_log）与场景段实际输出的 id 完全一致", () => {
  const own = join(dir, "scene-delivery");
  const ids = ["场景交付规则甲", "场景交付规则乙", "场景交付规则丙"].map((text) => {
    const r = ab(["remember", "--confirmed", "--global", "--kind", "rule", "--text", text, "--summary", "场景", "--scene", "review"], alpha, own);
    assert.equal(r.code, 0, r.err);
    return /\[([0-9a-f]{8})\]/.exec(r.out)![1];
  });
  // 别的场景的规则：不进场景段，也不该被记成交付
  const other = ab(["remember", "--confirmed", "--global", "--kind", "rule", "--text", "开发场景规则不入 review 段", "--summary", "场景", "--scene", "code"], alpha, own);
  assert.equal(other.code, 0, other.err);
  const db = new DatabaseSync(join(own, "store.db"));
  db.exec("DELETE FROM prop_usage; DELETE FROM inject_log");
  db.close();

  const out = ab(["brief", "--scene", "review"], alpha, own);
  assert.equal(out.code, 0, out.err);
  const sceneSection = out.out.slice(out.out.indexOf("场景规则与坑（review）："));
  for (const id of ids) assert.ok(sceneSection.includes(`[${id}]`), `场景段里应出现 ${id}`);
  assert.doesNotMatch(sceneSection, /开发场景规则不入 review 段/);
  const printed = [...out.out.matchAll(/^- \[([0-9a-f]{8})\]/gm)].map((m) => m[1]).sort();

  const db2 = new DatabaseSync(join(own, "store.db"));
  const logged = (db2.prepare("SELECT DISTINCT prop_id FROM inject_log WHERE path='brief'").all() as { prop_id: string }[])
    .map((r) => r.prop_id.slice(0, 8))
    .sort();
  const used = (db2.prepare("SELECT prop_id FROM prop_usage").all() as { prop_id: string }[]).map((r) => r.prop_id.slice(0, 8)).sort();
  db2.close();
  assert.deepEqual(logged, printed, "inject_log 与输出一致");
  assert.deepEqual(used, printed, "prop_usage 与输出一致");
  for (const id of ids) assert.ok(printed.includes(id), `交付记录里有 ${id}`);
});

// ---------- §8.11 详情正文与原话（2026-10-30） ----------

test("§8.11 remember --body-file / --alternative 写入；ab get 按 text、why、alternatives（带原话）、body、原话顺序显示", async () => {
  const own = join(dir, "kd-remember");
  mkdirSync(own, { recursive: true });
  const bodyFile = join(dir, "kd-body.md");
  writeFileSync(bodyFile, "过期 300 秒\n\n回滚：切回单机缓存。\n");
  const r = ab(["remember", "--confirmed", "--kind", "decision", "--text", "缓存层用 Redis", "--why", "单机内存扛不住峰值", "--summary", "缓存选型",
    "--body-file", bodyFile, "--alternative", "继续单机内存::多实例下不一致", "--alternative", "上嵌入式 KV::运维要多装一套"], alpha, own);
  assert.equal(r.code, 0, `out=${r.out} err=${r.err}`);
  const id = r.out.match(/\[([0-9a-f]{8})\]/)![1];
  const { Store } = await import("./store.ts");
  const s = new Store(join(own, "store.db"), join(own, "index.db"));
  const p = [...s.project().props.values()].find((x) => x.id.startsWith(id))!;
  assert.equal(p.body, "过期 300 秒\n\n回滚：切回单机缓存。", "--body-file 原样存进 body");
  assert.deepEqual(p.alternatives, [{ option: "继续单机内存", rejected_because: "多实例下不一致" }, { option: "上嵌入式 KV", rejected_because: "运维要多装一套" }]);
  // 原话只有抽取会写：直接补一条带原话的决定，检查 ab get 的顺序和"时间未知"
  const pid = s.ensureProject("alpha");
  const withQuote = s.remember(pid, "s", false, { kind: "decision", text: "缓存层用 Redis（含引文）", why: "单机内存扛不住峰值", confirmed: true,
    source: { host: "pi", session_id: "s", transcript: null, anchor: "a", summary: "缓存选型" },
    body: "过期 300 秒",
    alternatives: [{ option: "继续单机内存", rejected_because: "多实例下不一致", evidence: 0 }, { option: "上嵌入式 KV", rejected_because: "运维要多装一套" }],
    evidence: [
      { anchor: "u1", role: "user", quote_sha256: "h1", quote: "单机内存扛不住峰值", said_at: "2026-10-30T10:00:00Z" },
      { anchor: "u2", role: "user", quote_sha256: "h2", quote: "那就上 Redis 吧" },
    ] });
  s.close();
  const g = ab(["get", withQuote.slice(0, 8), "--expand"], alpha, own);
  assert.equal(g.code, 0, g.err);
  const out = g.out;
  const order = ["过期 300 秒", "为什么: 单机内存扛不住峰值", "继续单机内存", "原话"];
  const at = order.map((x) => out.indexOf(x));
  assert.ok(at.every((i) => i >= 0), `缺内容：${out}`);
  assert.deepEqual([...at].sort((a, b) => a - b), at, `顺序不对：${out}`);
  assert.match(out, /继续单机内存：多实例下不一致（「单机内存扛不住峰值」）/);
  assert.match(out, /上嵌入式 KV：运维要多装一套$/m);
  assert.match(out, /\[user 2026-10-30T10:00:00Z\] 单机内存扛不住峰值/);
  assert.match(out, /\[user 时间未知\] 那就上 Redis 吧/);
});

test("§8.11 写入口：规则不能带正文、超长和密钥报错退出 1；correct 拿到同样的参数但不继承旧详情", async () => {
  const own = join(dir, "kd-reject");
  mkdirSync(own, { recursive: true });
  const bodyFile = join(dir, "kd-b2.md");
  writeFileSync(bodyFile, "正文");
  const rule = ab(["remember", "--confirmed", "--kind", "rule", "--text", "一行规则", "--summary", "x", "--body-file", bodyFile], alpha, own);
  assert.equal(rule.code, 1);
  assert.match(rule.err, /正文/);
  const huge = join(dir, "kd-b3.md");
  writeFileSync(huge, "长".repeat(40001));
  const tooLong = ab(["remember", "--confirmed", "--kind", "note", "--text", "事实", "--summary", "x", "--body-file", huge], alpha, own);
  assert.equal(tooLong.code, 1);
  assert.match(tooLong.err, /40000/);
  const secret = ab(["remember", "--confirmed", "--kind", "note", "--text", "事实", "--summary", "x", "--why", "key 是 sk-abcdefghijklmnopqrstuvwxyz0123"], alpha, own);
  assert.equal(secret.code, 1);
  assert.match(secret.err, /密钥/);
  const badAlt = ab(["remember", "--confirmed", "--kind", "rule", "--text", "r", "--summary", "x", "--alternative", "甲::乙"], alpha, own);
  assert.equal(badAlt.code, 1);

  const first = ab(["remember", "--confirmed", "--kind", "decision", "--text", "旧决定", "--summary", "x", "--body-file", bodyFile, "--alternative", "旧方案::旧原因"], alpha, own);
  assert.equal(first.code, 0, first.err);
  const oldId = first.out.match(/\[([0-9a-f]{8})\]/)![1];
  const corr = ab(["correct", oldId, "--text", "新决定", "--summary", "纠正"], alpha, own);
  assert.equal(corr.code, 0, corr.err);
  const newId = corr.out.match(/(?:已纠正|已写下更正) \[([0-9a-f]{8})\]/)![1];
  const g = ab(["get", newId], alpha, own).out;
  assert.doesNotMatch(g, /正文\n|旧方案|旧原因/, `纠正不继承旧详情：${g}`);
  const withBody = ab(["correct", oldId, "--text", "再改", "--summary", "纠正", "--body-file", bodyFile, "--alternative", "新方案::新原因"], alpha, own);
  assert.equal(withBody.code, 0, withBody.err);
  const g2 = ab(["get", withBody.out.match(/(?:已纠正|已写下更正) \[([0-9a-f]{8})\]/)![1], "--expand"], alpha, own).out;
  assert.match(g2, /正文/);
  assert.match(g2, /新方案：新原因/);
});

test("§8.11.4 search 不显示详情正文，正文在 ab get", async () => {
  const own = join(dir, "kd-search-body");
  mkdirSync(own, { recursive: true });
  const bodyFile = join(dir, "kd-b4.md");
  writeFileSync(bodyFile, "甲".repeat(400) + "\n尾巴不应出现");
  const r = ab(["remember", "--confirmed", "--kind", "decision", "--text", "详情检索样例", "--summary", "x", "--body-file", bodyFile], alpha, own);
  assert.equal(r.code, 0, r.err);
  const id = r.out.match(/\[([0-9a-f]{8})\]/)![1];
  const s = ab(["search", "详情检索样例"], alpha, own);
  assert.equal(s.code, 0, s.err);
  assert.doesNotMatch(s.out, /甲甲/, `search 不显示详情正文：\n${s.out}`);
  assert.match(s.out, new RegExp(`^\\[${id}\\] .*: 详情检索样例$`, "m"));
  assert.match(ab(["get", id], alpha, own).out, /甲{300}/, "详情正文在 ab get 里");
});

test("§8.11 ab get --expand：原对话不在时先列库里存的原话，再说原对话不可用", async () => {
  const own = join(dir, "kd-expand");
  mkdirSync(own, { recursive: true });
  const { Store } = await import("./store.ts");
  const s = new Store(join(own, "store.db"), join(own, "index.db"));
  const pid = s.ensureProject("alpha");
  const base = { confirmed: true, origin: "extract" as const, basis: "user_confirmed" as const };
  const gone = s.remember(pid, "s-gone", false, { ...base, kind: "decision", text: "缓存过期时间定 300 秒",
    why: "线上出现缓存雪崩", body: "超过 300 秒，回源就会打穿数据库",
    source: { host: "pi", session_id: "s-gone", transcript: join(dir, "kd-not-there.jsonl"), anchor: "u1", summary: "缓存讨论" },
    evidence: [{ anchor: "u1", role: "user", quote_sha256: "h1", quote: "300 秒就够了", said_at: "2026-10-30T09:00:00Z" }] });
  // 追加来源也带原话
  s.commit([{ kind: "evidence", project_id: pid, session_id: "s2", target_id: gone,
    body: { source: { host: "codex", session_id: "s2", transcript: null, anchor: "u9", summary: "再确认" },
      basis: "user_directive", evidence: [{ anchor: "u9", role: "user", quote_sha256: "h2", quote: "对，就这样" }], window_id: "w" } }], () => {});
  s.close();
  const g = ab(["get", gone.slice(0, 8), "--expand"], alpha, own);
  assert.equal(g.code, 0, g.err);
  const out = g.out;
  const i = out.indexOf("--- 原对话已不可用");
  assert.ok(i > 0, out);
  const tail = out.slice(i);
  assert.match(tail, /--- 原对话已不可用：.*下面是库里存的原话 ---/);
  assert.match(tail, /\[user 2026-10-30T09:00:00Z\] 300 秒就够了/);
  assert.match(tail, /\[user 时间未知\] 对，就这样（来源 codex:s2）/);
});

test("§8.11 抽取入口：写 L1 的同一处拒绝含密钥的条，界面报错说人话", async () => {
  const { Store } = await import("./store.ts");
  const s = new Store(":memory:", ":memory:");
  const src = { host: "pi" as const, session_id: "s", transcript: null, anchor: null, summary: "x" };
  assert.throws(() => s.commit([{ kind: "remember", project_id: null, session_id: "s", target_id: null,
    body: { kind: "note", text: "外网调用用这个 key", confirmed: false, origin: "extract", source: src,
      body: "配置里写 api_key = sk-abcdefghijklmnopqrstuvwxyz0123" } }], () => {}), /密钥/);
  assert.equal(s.project().props.size, 0, "被拒绝的条一条都没写");
  s.close();
});

test("§8.11.3 归属显示：project_unresolved 的条目在 search、跨项目段、ab get 三处都标「[归属未定]」", async () => {
  const own = join(dir, "attr-unresolved");
  mkdirSync(own, { recursive: true });
  writeFileSync(join(own, "embedding.json"), JSON.stringify({ baseUrl: "https://embedding.invalid/v1", model: "cross" }));
  const { Store } = await import("./store.ts");
  const s = new Store(join(own, "store.db"), join(own, "index.db"));
  const alphaId = s.ensureProject("alpha");
  const betaId = s.ensureProject("beta");
  const srcOf = (summary: string) => ({ host: "pi" as const, session_id: "s", transcript: null, anchor: "a", summary });
  // 本项目：归属没定的条目
  const here = s.remember(alphaId, "s", false, {
    kind: "decision", text: "缓存层写法待定 SIM0.9", why: "当时没确认记到哪个项目", confirmed: false, origin: "extract",
    source: srcOf("缓存选型"), value: { flags: ["project_unresolved"] },
  });
  // 别的项目：归属未定的条目（跨项目段要标）
  const there = s.remember(betaId, "s", false, {
    kind: "note", text: "beta 的缓存笔记 SIM0.95", confirmed: false, origin: "extract",
    source: srcOf("缓存选型"), value: { flags: ["project_unresolved"] },
  });
  s.close();

  const search = ab(["search", "缓存层写法"], alpha, own);
  assert.equal(search.code, 0, search.err);
  assert.match(search.out, new RegExp(`^\\[${here.slice(0, 8)}\\].*\\[归属未定\\]`, "m"), search.out);
  const head = search.out.split("\n").indexOf("其他项目里相近的：");
  assert.ok(head >= 0, search.out);
  const crossLine = search.out.split("\n").slice(head + 1).find((l) => l.startsWith(`[${there.slice(0, 8)}]`));
  assert.ok(crossLine, search.out);
  assert.match(crossLine!, /\[归属未定\]/, `跨项目段也要标：${crossLine}`);

  const g = ab(["get", here.slice(0, 8), "--expand"], alpha, own);
  assert.equal(g.code, 0, g.err);
  assert.match(g.out, /\[归属未定\]/, g.out);
  assert.match(g.out, /会话在 alpha，抽取没能确认归属/, "ab get 要说清为什么标归属未定");
});

test("§8.11.3 归属显示：成功跨项目归属的条目，ab get 多一行「归属：会话在 X，抽取判定归属 Y」", async () => {
  const own = join(dir, "attr-cross");
  mkdirSync(own, { recursive: true });
  const { Store } = await import("./store.ts");
  const s = new Store(join(own, "store.db"), join(own, "index.db"));
  const alphaId = s.ensureProject("alpha");
  const betaId = s.ensureProject("beta");
  const cross = s.remember(betaId, "s", false, {
    kind: "decision", text: "缓存层用 Redis", why: "单机内存扛不住峰值", confirmed: true, origin: "extract",
    source: { host: "pi", session_id: "s", transcript: null, anchor: "a", summary: "缓存选型" },
    value: { session_project: "alpha", flags: [] },
  });
  // 会话项目 = 最终项目的条目不显示归属行
  const same = s.remember(alphaId, "s", false, {
    kind: "decision", text: "日志采样率 10%", why: "全量太贵", confirmed: true, origin: "extract",
    source: { host: "pi", session_id: "s", transcript: null, anchor: "a", summary: "采样" },
    value: { session_project: "alpha", flags: [] },
  });
  s.close();
  const g = ab(["get", cross.slice(0, 8), "--expand"], alpha, own);
  assert.equal(g.code, 0, g.err);
  assert.match(g.out, /^归属: 会话在 alpha，抽取判定归属 beta$/m, g.out);
  const g2 = ab(["get", same.slice(0, 8), "--expand"], alpha, own);
  assert.doesNotMatch(g2.out, /^归属: /, `同项目不显示归属行：${g2.out}`);
});
// ---------- round3：导入正文长度按脱敏后判、ab get 提示正文未入库 ----------

test("§8.11 导入：正文脱敏后超长只跳过正文并进报告，不让整个导入退出", () => {
  const own = join(dir, "pensieve-long-home");
  const r = repo("pensieve-long");
  mkdirSync(join(r, ".pensieve/knowledge/long"), { recursive: true });
  const head = "# 长正文边界\n\n## Summary\n正文边界。\n\n## Content\n";
  const tail = "a@b.co\n";
  const filler = "甲".repeat(39998 - head.length - tail.length);
  writeFileSync(
    join(r, ".pensieve/knowledge/long/content.md"),
    `---\nid: long-body\ntype: knowledge\ntitle: 长正文边界\nstatus: active\n---\n${head}${filler}${tail}`,
  );
  const s = ab(["import", "pensieve", r], alpha, own);
  assert.equal(s.code, 0, s.err);
  assert.match(s.out, /正文没写进库的文档 1 篇/, s.out);
  assert.match(s.out, /正文太长：40002 字/, "报告写脱敏后的长度");
  const found = ab(["search", "长正文边界"], r, own);
  const id = found.out.match(/\[([0-9a-f]{8})\]/)![1];
  const got = ab(["get", id], r, own);
  assert.match(got.out, /长正文边界/, "条目照常导入");
  assert.doesNotMatch(got.out, /正文:\n/, "只是不带正文");
});

test("§8.11 ab get：抽取时正文被拦下的条目提示「正文未入库」", async () => {
  const own = join(dir, "body-dropped-home");
  const { Store } = await import("./store.ts");
  const s = new Store(join(own, "store.db"), join(own, "index.db"));
  const id = s.remember(s.ensureProject("alpha"), null, false, {
    kind: "decision",
    text: "告警只发测试环境",
    confirmed: false,
    origin: "extract",
    source: { host: "claude", session_id: "x", transcript: null, anchor: null, summary: "x" },
    value: { flags: ["body_dropped"] },
  });
  s.close();
  assert.match(ab(["get", id.slice(0, 8)], alpha, own).out, /正文未入库/);
});

test("brief 放不下的整条跳过，不硬截断结尾", () => {
  const own = join(dir, "brief-budget");
  const line = (i: number) => `第${i}条长规则专门用来占满字数预算不要硬截断结尾提示还要更长一点`;
  const pit = (i: number) => `第${i}条长坑专门用来占满字数预算不要硬截断结尾提示还要更长一点`;
  const run = (args: string[], cwd: string) => {
    try {
      const out = execFileSync("node", ["--import", networkGuard, CLI, ...args], {
        cwd,
        encoding: "utf8",
        env: {
          ...process.env,
          AB_HOME: own,
          AB_REGISTRY: repos,
          HOME: fakeHome,
          PATH: `${bin}:${process.env.PATH}`,
          CLAUDE_CODE_SESSION_ID: "",
          CODEX_THREAD_ID: "",
          PI_SESSION_ID: SESSION,
        },
      });
      return { out, err: "", code: 0 };
    } catch (e) {
      const err = e as { stdout?: string; stderr?: string; status?: number };
      return { out: err.stdout ?? "", err: err.stderr ?? "", code: err.status ?? -1 };
    }
  };
  try {
    for (let i = 0; i < 60; i++) {
      const r = run(
        ["remember", "--confirmed", "--global", "--for-workers", "--kind", "rule", "--text", line(i), "--summary", "预算"],
        alpha,
      );
      assert.equal(r.code, 0, r.err);
    }
    for (let i = 0; i < 20; i++) {
      const r = run(
        ["remember", "--confirmed", "--kind", "pitfall", "--text", pit(i), "--summary", "预算"],
        alpha,
      );
      assert.equal(r.code, 0, r.err);
    }
    for (const args of [["brief"], ["brief", "--worker"]] as const) {
      const b = run([...args], alpha);
      assert.equal(b.code, 0, b.err);
      assert.ok(b.out.length <= 2000, `${args.join(" ")} 长度 ${b.out.length}`);
      assert.doesNotMatch(b.out, /已截断/);
      assert.match(b.out, /放不下/);
      assert.match(b.out, args.length === 1 ? /用户明确要你记时才用 ab remember --confirmed/ : /不写记忆/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ab search 默认页：主题最多 8 个、每主题 1 句最贴的总结和依据、没归主题最多 4 条原句、给出总结记 summary", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-cli-search-view-")));
  const own = join(base, "home");
  const cwd = join(base, "alpha");
  const reg = join(base, "repos");
  const fake = join(base, "fakehome");
  for (const d of [cwd, reg, fake]) mkdirSync(d, { recursive: true });
  writeFileSync(join(reg, "alpha.md"), `- 路径：\`${cwd}\`\n`);
  const run = (args: string[]) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, AB_HOME: own, AGENTBRAIN_HOME: own, AB_REGISTRY: reg, HOME: fake, PI_SESSION_ID: "", CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" } });
    return { out: r.stdout ?? "", err: r.stderr ?? "", code: r.status ?? -1 };
  };
  const s = new Store(join(own, "store.db"), join(own, "index.db"));
  const { relateInput } = await import("./l2.ts");
  const { publishKnowledge, publishSummary } = await import("./knowledge.ts");
  const pid = s.ensureProject("alpha");
  const src = { host: "claude" as const, session_id: null, transcript: null, anchor: null, summary: "搜索页" };
  const put = (text: string) => s.remember(pid, null, false, { kind: "note", text, confirmed: false, origin: "extract" as const, basis: "user_directive" as const, evidence: [], source: src });
  const join_ = (entry: string, theme: string, title?: string) => {
    const p = s.project().props.get(entry)!;
    s.commit([{ kind: "member", project_id: pid, session_id: null, target_id: entry, body: { theme, op: "join", project_id: pid, reason: "夹具", model: "fixture", prompt_version: "v0", input: relateInput(p), ...(title ? { title } : {}) } }], () => {});
  };
  // 一个带总结的主题：两句依据不同的成员，命中谁就选那句
  const m1 = put("独有总结词一"), m2 = put("独有总结词二"), m3 = put("独有总结词三");
  join_(m1, "th000001", "总结主题");
  join_(m2, "th000001");
  join_(m3, "th000001");
  publishKnowledge(s, "th000001", { fence: () => {} });
  const k1 = s.project().themes.get("th000001")!.knowledge!;
  publishSummary(s, "th000001", { lines: [{ text: "规则一", cites: [m1] }, { text: "规则二", cites: [m2] }], by: { model: "fixture", prompt_version: "p" } }, { fence: () => {}, run: "summarize-20261223000000-aaaa", basis: k1.basis });
  // 没有总结的主题：打印原句
  const plain = put("无总结主题词");
  join_(plain, "th000002", "原句主题");
  join_(put("无总结主题的另一成员"), "th000002");
  publishKnowledge(s, "th000002", { fence: () => {} });
  // 10 个主题抢 8 个位置
  for (let i = 0; i < 10; i++) {
    const id = `th00010${i}`;
    const e = put(`多主题搜索词 第${i}号`);
    join_(e, id, `多主题${i}`);
    join_(put(`补充成员 第${i}号`), id);
    publishKnowledge(s, id, { fence: () => {} });
  }
  // 没归主题的 6 条
  for (let i = 0; i < 6; i++) put(`未归主题搜索词 第${i}条`);
  s.close();

  const picked = run(["search", "独有总结词二"]);
  assert.equal(picked.code, 0, JSON.stringify(picked));
  assert.match(picked.out, /^主题和最贴的一条（总结是模型写的，方括号里是依据，拿不准就 ab get 打开；ab get <主题 id> 看更多）:$/m, picked.out);
  assert.match(picked.out, /^\[th000001\] 总结主题（3 条）$/m, picked.out);
  assert.match(picked.out, /^  - 规则二 \[[0-9a-f]{8}\]$/m, picked.out);
  assert.doesNotMatch(picked.out, /^  - 规则一/m, "按命中成员选依据里排名最高的那句");
  const db = new DatabaseSync(join(own, "store.db"));
  const summaryRows = db.prepare("SELECT prop_id FROM inject_log WHERE path='summary'").all() as { prop_id: string }[];
  db.close();
  assert.deepEqual(summaryRows.map((r) => r.prop_id), [m2], "给出总结句时依据条目各记一行 summary");

  const plainOut = run(["search", "无总结主题词"]).out;
  assert.match(plainOut, /无总结主题词.*（原句）/, plainOut);

  const many = run(["search", "多主题搜索词"]).out;
  const themeLines = many.split("\n").filter((l) => /^\[th/.test(l));
  assert.equal(themeLines.length, 8, `主题最多 8 个：\n${many}`);

  const before = new DatabaseSync(join(own, "store.db"));
  const searchBefore = (before.prepare("SELECT COUNT(*) AS n FROM inject_log WHERE path='search'").get() as { n: number }).n;
  before.close();
  const unthemed = run(["search", "未归主题搜索词"]);
  assert.equal(unthemed.code, 0, unthemed.err);
  assert.match(unthemed.out, /^没归主题的:$/m, unthemed.out);
  const rows = unthemed.out.split("\n").filter((l) => /^\[[0-9a-f]{8}\]/.test(l));
  assert.equal(rows.length, 4, `没归主题最多 4 条：\n${unthemed.out}`);
  const db2 = new DatabaseSync(join(own, "store.db"));
  const searchAfter = (db2.prepare("SELECT COUNT(*) AS n FROM inject_log WHERE path='search'").get() as { n: number }).n;
  db2.close();
  assert.equal(searchAfter - searchBefore, 4, "只记打印出来的原句条目，没打印的不记");
});

test("ab get 条目默认精简到原句/适用情形/详情/可信状态和六类警示，--expand 给全其余内容", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-cli-get-view-")));
  const own = join(base, "home");
  const cwd = join(base, "alpha");
  const reg = join(base, "repos");
  const fake = join(base, "fakehome");
  for (const d of [cwd, reg, fake]) mkdirSync(d, { recursive: true });
  writeFileSync(join(reg, "alpha.md"), `- 路径：\`${cwd}\`\n`);
  const run = (args: string[]) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { cwd, encoding: "utf8", env: { ...process.env, AB_HOME: own, AGENTBRAIN_HOME: own, AB_REGISTRY: reg, HOME: fake, PI_SESSION_ID: "", CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" } });
    return { out: r.stdout ?? "", err: r.stderr ?? "", code: r.status ?? -1 };
  };
  const s = new Store(join(own, "store.db"), join(own, "index.db"));
  const pid = s.ensureProject("alpha");
  const src = { host: "pi" as const, session_id: "s", transcript: null, anchor: "a", summary: "详情" };
  const rich = s.remember(pid, "s", false, {
    kind: "decision", text: "详情条目", why: "为什么在这里", trigger: "当要做这件事时", confirmed: true,
    body: "这里是正文详情", alternatives: [{ option: "旧方案", rejected_because: "不合适" }],
    source: src, evidence: [{ anchor: "u1", role: "user", quote_sha256: "h1", quote: "这是原话", said_at: "2026-12-01T00:00:00Z" }],
  });
  // 六类警示
  const c1 = s.remember(pid, "s", false, { kind: "rule", text: "冲突甲", confirmed: true, source: src });
  const c2 = s.remember(pid, "s", false, { kind: "rule", text: "冲突乙", confirmed: true, source: src });
  const pOld = s.remember(pid, "s", false, { kind: "rule", text: "旧规则", confirmed: true, source: src });
  const pNew = s.remember(pid, "s", false, { kind: "rule", text: "待确认新规则", confirmed: false, supersedes: pOld, source: src });
  const staleId = s.remember(pid, "s", false, { kind: "pitfall", text: "代码已变的坑", confirmed: true, source: src });
  const supOld = s.remember(pid, "s", false, { kind: "rule", text: "被替代旧规则", confirmed: true, source: src });
  const supNew = s.remember(pid, "s", false, { kind: "rule", text: "替代新规则", confirmed: true, supersedes: supOld, source: src });
  const expiredId = s.remember(pid, "s", false, { kind: "pitfall", text: "过期条目", confirmed: false, origin: "extract" as const, source: src });
  const d1 = s.remember(pid, "s", false, { kind: "rule", text: "疑似重复甲", confirmed: true, source: src });
  const d2 = s.remember(pid, "s", false, { kind: "rule", text: "疑似重复乙", confirmed: true, source: src });
  const relateEv = (from: string, to: string, outcome: string) => ({ kind: "relate" as const, project_id: pid, session_id: null, target_id: from, body: { outcome, target: to, reason: "夹具", model: "fixture" } });
  s.commit([
    relateEv(c2, c1, "conflicts"),
    relateEv(d2, d1, "duplicate"),
    { kind: "verify", project_id: pid, session_id: null, target_id: staleId, body: { outcome: "contradicted", head: "abcdef1234", refs: [{ path: "a.ts", line_start: 1, line_end: 1, quote: "x" }], model: "m" } },
  ], () => {});
  s.lifecycle("archive", expiredId, null, { reason: "expired" });
  const id8 = (x: string) => x.slice(0, 8);
  s.close();

  const g = run(["get", id8(rich)]);
  assert.equal(g.code, 0, JSON.stringify(g));
  assert.match(g.out, new RegExp(`^\\[${id8(rich)}\\]`), g.out);
  assert.match(g.out, /^触发: 当要做这件事时$/m);
  assert.match(g.out, /^正文:\n这里是正文详情$/m);
  assert.match(g.out, /^确认: 用户确认 /m);
  assert.doesNotMatch(g.out, /^为什么: /m, "来由放进 --expand");
  assert.doesNotMatch(g.out, /^否掉的方案:/m);
  assert.doesNotMatch(g.out, /旧方案/);
  assert.doesNotMatch(g.out, /^原话:/m, "原话放进 --expand");
  const linesOut = g.out.trimEnd().split("\n");
  const more = linesOut.find((l) => l.startsWith("更多用 ab get"))!;
  assert.ok(more, "有一行写明 --expand 能看到什么");
  assert.match(more, /--expand/);
  for (const piece of ["来由", "否掉的方案", "原话", "关联", "近邻", "当时对话"]) assert.ok(more.includes(piece), `要写 ${piece}：${more}`);
  assert.match(linesOut.at(-1)!, /^还没和代码核对过，用前先读代码；对不上就改：ab correct/, "末尾一行用前先核对代码");
  const exp = run(["get", id8(rich), "--expand"]);
  assert.equal(exp.code, 0, exp.err);
  for (const piece of ["为什么在这里", "旧方案", "不合适", "这是原话", "详情条目", "正文详情", "确认: 用户确认"]) assert.ok(exp.out.includes(piece), `--expand 不能少内容: ${piece}\n${exp.out}`);
  assert.match(exp.out, /^写入: /m);
  assert.match(exp.out, /^来源: /m);

  const expectations: [string, RegExp][] = [
    [c1, /冲突/],
    [pOld, /待确认的纠正/],
    [staleId, /与代码不符/],
    [supOld, /已被替代/],
    [expiredId, /到期未确认/],
    [d1, /疑似重复/],
  ];
  for (const [id, re] of expectations) {
    const out = run(["get", id8(id)]).out;
    assert.match(out, re, `默认输出警示 ${re}:\n${out}`);
    assert.match(out, /ab archive|ab confirm|ab verify|ab relate/, `默认输出要带操作提示:\n${out}`);
  }
  void pNew; void supNew;
});

test("ab get th… 默认最多 5 句，用户确认原句不截，--expand 给全部句子和成员原句；搜索提示语写看更多", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-cli-theme-open-")));
  const own = join(base, "home");
  const cwd = join(base, "alpha");
  const reg = join(base, "repos");
  const fake = join(base, "fakehome");
  for (const d of [cwd, reg, fake]) mkdirSync(d, { recursive: true });
  writeFileSync(join(reg, "alpha.md"), `- 路径：\`${cwd}\`\n`);
  const run = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], {
    cwd, encoding: "utf8", env: { ...process.env, AB_HOME: own, AGENTBRAIN_HOME: own, AB_REGISTRY: reg, HOME: fake, PI_SESSION_ID: "", CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" },
  });
  const s = new Store(join(own, "store.db"), join(own, "index.db"));
  const { relateInput } = await import("./l2.ts");
  const { publishKnowledge, publishSummary } = await import("./knowledge.ts");
  const pid = s.ensureProject("alpha");
  const src = { host: "claude" as const, session_id: null, transcript: null, anchor: null, summary: "打开主题" };
  const put = (text: string, confirmed = false) => s.remember(pid, null, false, { kind: "note", text, confirmed, ...(confirmed ? {} : { origin: "extract" as const }), basis: "user_directive" as const, evidence: [], source: src });
  const makeTheme = (id: string, title: string, count: number, lines: boolean, confirmed = false) => {
    const ids = Array.from({ length: count }, (_, i) => put(`${title}原句${i + 1}`, confirmed));
    ids.forEach((entry, i) => {
      const p = s.project().props.get(entry)!;
      s.commit([{ kind: "member", project_id: pid, session_id: null, target_id: entry, body: { theme: id, op: "join", project_id: pid, reason: "夹具", model: "fixture", prompt_version: "v0", input: relateInput(p), ...(i === 0 ? { title } : {}) } }], () => {});
    });
    publishKnowledge(s, id, { fence: () => {} });
    if (lines) {
      const basis = s.project().themes.get(id)!.knowledge!.basis;
      publishSummary(s, id, { lines: ids.map((entry, i) => ({ text: `句${i + 1}`, cites: [entry] })), by: { model: "fixture", prompt_version: "p" } }, { fence: () => {}, run: "summarize-20261223000000-aaaa", basis });
    }
    return ids;
  };
  makeTheme("th000001", "一句主题", 1, true);
  makeTheme("th000002", "五句主题", 5, true);
  makeTheme("th000003", "六句主题", 6, true);
  makeTheme("th000004", "七句用户确认主题", 7, false, true);
  s.close();

  const one = run(["get", "th000001"]);
  assert.equal(one.status, 0, one.stderr);
  assert.match(one.stdout, /^- 句1 \[/m, one.stdout);
  assert.doesNotMatch(one.stdout, /还有 \d+ 句/);
  assert.match(run(["get", "th000001", "--expand"]).stdout, /成员原句（1 条）:/);

  const five = run(["get", "th000002"]);
  assert.equal(five.status, 0, five.stderr);
  assert.equal((five.stdout.match(/^- /gm) ?? []).length, 5, five.stdout);
  for (let i = 1; i <= 5; i++) assert.match(five.stdout, new RegExp(`^- 句${i} \\[`, "m"));
  assert.doesNotMatch(five.stdout, /还有 \d+ 句/);
  const fiveExp = run(["get", "th000002", "--expand"]).stdout;
  assert.match(fiveExp, /成员原句（5 条）:/);
  assert.match(fiveExp, /五句主题原句5/);

  const six = run(["get", "th000003"]);
  assert.equal(six.status, 0, six.stderr);
  assert.equal((six.stdout.match(/^- /gm) ?? []).length, 5, six.stdout);
  assert.match(six.stdout, /^- 句5 \[/m);
  assert.doesNotMatch(six.stdout, /^- 句6 /m);
  assert.match(six.stdout, /还有 1 句：ab get th000003 --expand/);
  const sixExp = run(["get", "th000003", "--expand"]).stdout;
  assert.equal((sixExp.match(/^- /gm) ?? []).length, 6, sixExp);
  assert.match(sixExp, /^- 句6 \[/m);
  assert.match(sixExp, /成员原句（6 条）:/);
  assert.doesNotMatch(sixExp, /还有 1 句/);

  const seven = run(["get", "th000004"]);
  assert.equal(seven.status, 0, seven.stderr);
  assert.equal((seven.stdout.match(/^- /gm) ?? []).length, 7, seven.stdout);
  assert.doesNotMatch(seven.stdout, /还有 \d+ 句/);
  for (let i = 1; i <= 7; i++) assert.match(seven.stdout, new RegExp(`七句用户确认主题原句${i}`));
  assert.match(run(["get", "th000004", "--expand"]).stdout, /成员原句（7 条）:/);

  const search = run(["search", "五句主题原句1"]);
  assert.equal(search.status, 0, search.stderr);
  assert.match(search.stdout, /看更多/);
  assert.doesNotMatch(search.stdout, /看全部/);
});

test("ab search --scene 在 pm 目录只给全局规则并提示其他项目条数；--project 或项目目录给全局加该项目", () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-cli-scene-scope-")));
  const own = join(base, "home");
  const pmDir = join(base, "pm");
  const reg = join(pmDir, "repos");
  const alpha = join(base, "alpha");
  const beta = join(base, "beta");
  const fake = join(base, "fakehome");
  for (const d of [reg, alpha, beta, fake]) mkdirSync(d, { recursive: true });
  execFileSync("git", ["init", "-q", pmDir]);
  writeFileSync(join(reg, "alpha.md"), `- 路径：\`${alpha}\`\n`);
  writeFileSync(join(reg, "beta.md"), `- 路径：\`${beta}\`\n`);
  const s = new Store(join(own, "store.db"), join(own, "index.db"));
  const alphaId = s.ensureProject("alpha");
  const betaId = s.ensureProject("beta");
  const pmId = s.ensureProject("pm");
  const src = { host: null, session_id: null, transcript: null, anchor: null, summary: "场景范围" };
  const rule = (pid: string | null, text: string) => s.remember(pid, null, false, { kind: "rule", text, confirmed: true, scenes: ["code"], source: src });
  rule(null, "全局场景规则");
  rule(alphaId, "alpha 场景规则");
  rule(betaId, "beta 场景规则");
  rule(pmId, "pm 场景规则");
  s.remember(betaId, null, false, { kind: "rule", text: "beta review 规则", confirmed: true, scenes: ["review"], source: src });
  s.remember(alphaId, null, false, { kind: "rule", text: "alpha 按需 review 规则", confirmed: true, scenes: ["review"], on_demand: true, trigger: "当按需提示测试时", source: src });
  s.remember(alphaId, null, false, { kind: "pitfall", text: "alpha review 坑一", confirmed: true, scenes: ["review"], source: src });
  s.remember(alphaId, null, false, { kind: "pitfall", text: "alpha review 坑二", confirmed: true, scenes: ["review"], source: src });
  s.close();
  const run = (cwd: string, args: string[]) => spawnSync(process.execPath, [CLI, ...args], {
    cwd, encoding: "utf8", env: { ...process.env, AB_HOME: own, AGENTBRAIN_HOME: own, AB_REGISTRY: reg, HOME: fake, PI_SESSION_ID: "", CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" },
  });

  const pmOut = run(pmDir, ["search", "--scene", "code"]);
  assert.equal(pmOut.status, 0, pmOut.stderr);
  assert.match(pmOut.stdout, /全局场景规则/);
  assert.doesNotMatch(pmOut.stdout, /alpha 场景规则|beta 场景规则|pm 场景规则/);
  const lines = pmOut.stdout.trimEnd().split("\n");
  assert.match(lines[lines.length - 1], /^各项目自己的规则没列：alpha 1 条、beta 1 条、pm 1 条；加 --project <项目> 看$/, pmOut.stdout);
  const pmReview = run(pmDir, ["search", "--scene", "review"]);
  assert.equal(pmReview.status, 0, pmReview.stderr);
  assert.match(pmReview.stdout.trimEnd().split("\n").at(-1)!, /^各项目自己的规则没列：alpha 1 条、beta 1 条；加 --project <项目> 看$/);

  const named = run(pmDir, ["search", "--scene", "code", "--project", "alpha"]);
  assert.equal(named.status, 0, named.stderr);
  assert.match(named.stdout, /全局场景规则/);
  assert.match(named.stdout, /alpha 场景规则/);
  assert.doesNotMatch(named.stdout, /beta 场景规则|pm 场景规则/);
  assert.doesNotMatch(named.stdout, /各项目自己的规则没列/);

  const inAlpha = run(alpha, ["search", "--scene", "code"]);
  assert.equal(inAlpha.status, 0, inAlpha.stderr);
  assert.match(inAlpha.stdout, /全局场景规则/);
  assert.match(inAlpha.stdout, /alpha 场景规则/);
  assert.doesNotMatch(inAlpha.stdout, /beta 场景规则|pm 场景规则/);

  for (const [args, workerFlag] of [
    [["brief", "--scene", "review"], ""],
    [["brief", "--worker", "--scene", "review"], "--worker "],
  ] as const) {
    const briefOut = run(pmDir, [...args]);
    assert.equal(briefOut.status, 0, briefOut.stderr);
    const hintLine = briefOut.stdout.trimEnd().split("\n").find((l) => l.startsWith("各项目自己的规则没列："));
    assert.ok(hintLine, briefOut.stdout);
    assert.match(hintLine, new RegExp(`^各项目自己的规则没列：alpha 1 条、beta 1 条；用 ab brief <项目> ${workerFlag}--scene review 看$`), briefOut.stdout);
    const [, commandText] = hintLine.split("；用 ");
    const tokens = commandText.replace(/ 看$/, "").split(" ").map((t) => (t === "<项目>" ? "beta" : t));
    assert.equal(tokens[0], "ab");
    const followed = run(pmDir, tokens.slice(1));
    assert.equal(followed.status, 0, followed.stderr);
    assert.match(followed.stdout, /beta review 规则/);
  }
});

test("ab search 默认页主题句子超过 100 字只截正文加省略号；警示、依据编号和原句标完整；ab get 给全文", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-cli-search-clip-")));
  const own = join(base, "home");
  const cwd = join(base, "alpha");
  const reg = join(base, "repos");
  const fake = join(base, "fakehome");
  for (const d of [cwd, reg, fake]) mkdirSync(d, { recursive: true });
  writeFileSync(join(reg, "alpha.md"), `- 路径：\`${cwd}\`\n`);
  const run = (args: string[]) => spawnSync(process.execPath, [CLI, ...args], {
    cwd, encoding: "utf8", env: { ...process.env, AB_HOME: own, AGENTBRAIN_HOME: own, AB_REGISTRY: reg, HOME: fake, PI_SESSION_ID: "", CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "" },
  });
  const s = new Store(join(own, "store.db"), join(own, "index.db"));
  const { relateInput } = await import("./l2.ts");
  const { publishKnowledge, publishSummary } = await import("./knowledge.ts");
  const pid = s.ensureProject("alpha");
  const src = { host: "claude" as const, session_id: null, transcript: null, anchor: null, summary: "截断搜索页" };
  const put = (text: string) => s.remember(pid, null, false, { kind: "note", text, confirmed: false, origin: "extract" as const, basis: "user_directive" as const, evidence: [], source: src });
  const join_ = (entry: string, theme: string, title?: string) => {
    const p = s.project().props.get(entry)!;
    s.commit([{ kind: "member", project_id: pid, session_id: null, target_id: entry, body: { theme, op: "join", project_id: pid, reason: "夹具", model: "fixture", prompt_version: "v0", input: relateInput(p), ...(title ? { title } : {}) } }], () => {});
  };
  const stale = (id: string) => s.commit([{ kind: "verify", project_id: pid, session_id: null, target_id: id, body: { outcome: "contradicted", head: "abcdef1234", refs: [{ path: "a.ts", line_start: 1, line_end: 1, quote: "x" }], model: "m" } }], () => {});
  const a1 = put("百字查询词"), a2 = put("甲二"), a3 = put("甲三");
  stale(a1);
  join_(a1, "th000001", "百字总结主题");
  join_(a2, "th000001");
  join_(a3, "th000001");
  publishKnowledge(s, "th000001", { fence: () => {} });
  const b1 = put("百零一查询词"), b2 = put("乙二"), b3 = put("乙三");
  stale(b1);
  join_(b1, "th000002", "百零一总结主题");
  join_(b2, "th000002");
  join_(b3, "th000002");
  publishKnowledge(s, "th000002", { fence: () => {} });
  const c1 = put(`ORIG101 ${"三".repeat(93)}`);
  stale(c1);
  join_(c1, "th000003", "原句主题");
  join_(put("丙二"), "th000003");
  publishKnowledge(s, "th000003", { fence: () => {} });
  const basis1 = s.project().themes.get("th000001")!.knowledge!.basis;
  publishSummary(s, "th000001", { lines: [{ text: "一".repeat(100), cites: [a1] }], by: { model: "fixture", prompt_version: "p" } }, { fence: () => {}, run: "summarize-20261223000000-aaaa", basis: basis1 });
  const basis2 = s.project().themes.get("th000002")!.knowledge!.basis;
  publishSummary(s, "th000002", { lines: [{ text: "二".repeat(101), cites: [b1] }], by: { model: "fixture", prompt_version: "p" } }, { fence: () => {}, run: "summarize-20261223000000-bbbb", basis: basis2 });
  s.close();

  const s100 = run(["search", "百字查询词"]);
  assert.equal(s100.status, 0, s100.stderr);
  assert.match(s100.stdout, /^  - 一{100}\[与代码不符\] \[[0-9a-f]{8}\]$/m, s100.stdout);
  assert.doesNotMatch(s100.stdout, /一{100}…/);
  const s101 = run(["search", "百零一查询词"]);
  assert.equal(s101.status, 0, s101.stderr);
  assert.match(s101.stdout, /^  - 二{100}…\[与代码不符\] \[[0-9a-f]{8}\]$/m, s101.stdout);
  assert.doesNotMatch(s101.stdout, /二{101}/);
  const origFull = `ORIG101 ${"三".repeat(93)}`;
  const origCut = [...origFull].slice(0, 100).join("");
  const sOrig = run(["search", "ORIG101"]);
  assert.equal(sOrig.status, 0, sOrig.stderr);
  assert.ok(sOrig.stdout.includes(`  - ${origCut}…[与代码不符] [${c1.slice(0, 8)}]（原句）`), sOrig.stdout);
  assert.equal(sOrig.stdout.includes(origFull), false, "搜索页原句正文也截到 100 字");

  const gotFull = run(["get", "th000002"]);
  assert.equal(gotFull.status, 0, gotFull.stderr);
  assert.ok(gotFull.stdout.includes("二".repeat(101)), "ab get 主题给全文");
  assert.equal(gotFull.stdout.includes("二".repeat(100) + "…"), false);
  const gotExp = run(["get", "th000002", "--expand"]);
  assert.ok(gotExp.stdout.includes("二".repeat(101)));
  const gotOrig = run(["get", "th000003"]);
  assert.ok(gotOrig.stdout.includes(origFull), "ab get 主题原句给全文");
  const gotEntry = run(["get", c1.slice(0, 8)]);
  assert.ok(gotEntry.stdout.includes(origFull), "按编号打开给全文");
});

