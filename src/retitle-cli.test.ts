/**
 * ab knowledge --retitle 端到端（单 63）：真跑 ab 子进程（隔离 AB_HOME / HOME，标题模型是本机假网关，钥匙串用假 security），
 * 走 --retitle --dry-run → --retitle → ab search / ab brief / ab get 显示新标题 → ab status 新行 → ab revert 标题回到原来。
 * 运行：node --test src/retitle-cli.test.ts
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Store } from "./store.ts";
import { publishKnowledge } from "./knowledge.ts";
import { relateInput, type MemberBody, type RememberBody } from "./l2.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "ab-retitle-e2e-")));
const abHome = join(dir, "store");
const fakeHome = join(dir, "home");
const repos = join(dir, "pm/repos");
const bin = join(dir, "bin");
for (const d of [abHome, repos, bin, fakeHome]) mkdirSync(d, { recursive: true });
writeFileSync(join(bin, "security"), "#!/bin/sh\necho fixture-key\n");
chmodSync(join(bin, "security"), 0o755);
const repo = join(dir, "alpha");
mkdirSync(repo);
writeFileSync(join(repos, "alpha.md"), `- 路径：\`${repo}\`\n`);

let titleCalls = 0;
const server = createServer(async (req: IncomingMessage, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  res.setHeader("content-type", "application/json");
  if (req.url === "/v1/chat/completions") {
    titleCalls++;
    const current = /^现标题：(.*)$/m.exec(body.messages[1].content)![1];
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify({ title: `新标题·${current}`, split: null }) } }], usage: { total_tokens: 7 } }));
  } else res.writeHead(404).end("{}");
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const port = (server.address() as AddressInfo).port;
after(() => server.close());

const CLI = join(import.meta.dirname, "cli.ts");
const ENVIRON = { ...process.env, AB_HOME: abHome, AB_REGISTRY: repos, HOME: fakeHome, PATH: `${bin}:${process.env.PATH}` };
function ab(args: string[]): Promise<{ out: string; err: string; code: number }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: repo, env: ENVIRON });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ out, err, code: code ?? -1 }));
    child.stdin.end("");
  });
}
const titles = (): string[] => {
  const s = new Store(join(abHome, "store.db"), join(abHome, "index.db"));
  try { return [...s.project().themes.values()].map((t) => t.title).sort(); } finally { s.close(); }
};

test("端到端：ab knowledge --retitle（没配置先报错）→ dry-run → 改标题 → search / brief / get 显示新标题 → status → revert 回到原来", async () => {
  const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "单 63 端到端" };
  const seed = new Store(join(abHome, "store.db"), join(abHome, "index.db"));
  const pid = seed.ensureProject("alpha");
  const put = (text: string) => seed.remember(pid, null, false, { kind: "rule", text, confirmed: true, origin: "manual", basis: "user_directive", evidence: [], source });
  const join_ = (entry: string, theme: string, title?: string) => {
    const p = seed.project().props.get(entry)!;
    const body: MemberBody = { theme, op: "join", project_id: pid, reason: "夹具", model: "fixture", prompt_version: "v0", input: relateInput(p), ...(title ? { title } : {}) };
    seed.commit([{ kind: "member", project_id: pid, session_id: null, target_id: entry, body }], () => {});
  };
  const a = put("取邮箱字段用 biz_mail 不用 email"), b = put("biz_mail 在测试库覆盖 86 条");
  join_(a, "th0000a1", "旧标题甲");
  join_(b, "th0000a1");
  const c = put("发布流程里 releasezone 先灰度");
  join_(c, "th0000b2", "旧标题乙");
  for (const t of ["th0000a1", "th0000b2"]) publishKnowledge(seed, t, { fence: () => {} });
  seed.close();

  const missing = await ab(["knowledge", "--retitle"]);
  assert.notEqual(missing.code, 0);
  assert.match(missing.err, /knowledge\.json/, "没有配置：报错，不改标题");
  assert.deepEqual(titles(), ["旧标题乙", "旧标题甲"]);

  writeFileSync(join(abHome, "knowledge.json"), JSON.stringify({ baseUrl: `http://127.0.0.1:${port}/v1`, model: "fake-title", keyService: "agentbrain-knowledge-test", extraBody: { reasoning_effort: "max" }, timeoutMs: 20000, concurrency: 4 }));
  const dry = await ab(["knowledge", "--retitle", "--dry-run", "--json"]);
  assert.equal(dry.code, 0, dry.err);
  assert.deepEqual([JSON.parse(dry.out).pending, JSON.parse(dry.out).selected], [2, 2]);
  assert.equal(titleCalls, 0, "dry-run 不调模型");

  const run = await ab(["knowledge", "--retitle", "--limit", "5", "--concurrency", "2", "--json"]);
  assert.equal(run.code, 0, run.err);
  const report = JSON.parse(run.out);
  assert.match(report.run, /^retitle-\d{14}-[0-9a-f]{4}$/);
  assert.deepEqual([report.changed, report.failed, report.errors, report.calls, report.concurrency], [2, 0, 0, 2, 2]);
  assert.deepEqual(titles(), ["新标题·旧标题乙", "新标题·旧标题甲"]);

  const search = await ab(["search", "biz_mail"]);
  assert.match(search.out, /新标题·旧标题甲/, `ab search 显示新标题: ${search.out}`);
  assert.doesNotMatch(search.out, /(?<!新标题·)旧标题甲/, "搜索里没有旧标题");
  // ab brief 的知识要点行只带主题 id（（主题 thxxx）下钻入口），本来就不显示标题；下钻的 ab get 显示新标题
  const brief = await ab(["brief", "alpha"]);
  assert.match(brief.out, /（主题 th0000a1）/, `brief 保留主题下钻: ${brief.out}`);
  const get = await ab(["get", "th0000a1"]);
  assert.match(get.out, /主题（[^）]*）: 新标题·旧标题甲/, `ab get 显示新标题: ${get.out}`);
  assert.match((await ab(["status"])).out, /^知识标题: 近 7 天改标题 2 次，标题失败 0 次$/m);

  const again = await ab(["knowledge", "--retitle", "--json"]);
  assert.deepEqual([JSON.parse(again.out).skipped, JSON.parse(again.out).selected, titleCalls], [2, 0, 2], "重跑跳过已改过的，不再调模型");

  assert.equal((await ab(["revert", report.run])).code, 0);
  assert.deepEqual(titles(), ["旧标题乙", "旧标题甲"], "撤销后标题回到原来");
  assert.match((await ab(["get", "th0000a1"])).out, /主题（[^）]*）: 旧标题甲/);
});
