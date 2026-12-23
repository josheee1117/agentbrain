/**
 * ab knowledge --summarize 端到端：真跑 ab 子进程（隔离 AB_HOME / AB_REGISTRY / HOME，本机假网关），
 * 走 --summarize --dry-run → --summarize → 重跑跳过 → ab revert <run> 总结消失而标题和要点不变。
 * 运行：node --test src/summary-cli.test.ts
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
import { relateInput, type DeriveBody, type MemberBody, type RememberBody } from "./l2.ts";

const dir = realpathSync(mkdtempSync(join(tmpdir(), "ab-summary-e2e-")));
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

let summaryCalls = 0;
const server = createServer(async (req: IncomingMessage, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  res.setHeader("content-type", "application/json");
  const system = body.messages?.[0]?.content ?? "";
  if (req.url === "/v1/chat/completions" && system.includes("你给一个知识主题写短总结")) {
    summaryCalls++;
    const user = body.messages[1].content as string;
    const labels = [...user.matchAll(/^m(\d+) \[/gm)].map((m) => `m${m[1]}`);
    const content = JSON.stringify({
      rules: [{ text: "按当前版本做", cites: [labels[0]] }],
      more: labels.slice(1).map((l) => ({ hint: "其余提示", cites: [l] })),
    });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content } }], usage: { total_tokens: 11 } }));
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
function snapshot(): { titles: string[]; points: Record<string, string>; summaries: Record<string, unknown> } {
  const s = new Store(join(abHome, "store.db"), join(abHome, "index.db"));
  try {
    const themes = [...s.project().themes.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
    return {
      titles: themes.map((t) => t.title),
      points: Object.fromEntries(themes.map((t) => [t.id, JSON.stringify(t.knowledge!.points)])),
      summaries: Object.fromEntries(themes.map((t) => [t.id, t.knowledge!.summary])),
    };
  } finally {
    s.close();
  }
}

test("端到端：ab knowledge --summarize（没配置报错）→ dry-run → 真跑写事件 → 重跑跳过 → ab revert 总结消失、标题和要点不变", async () => {
  const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "总结端到端" };
  const seed = new Store(join(abHome, "store.db"), join(abHome, "index.db"));
  const pid = seed.ensureProject("alpha");
  const put = (text: string) => seed.remember(pid, null, false, { kind: "note", text, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
  const join_ = (entry: string, theme: string, title?: string) => {
    const p = seed.project().props.get(entry)!;
    const body: MemberBody = { theme, op: "join", project_id: pid, reason: "夹具", model: "fixture", prompt_version: "v0", input: relateInput(p), ...(title ? { title } : {}) };
    seed.commit([{ kind: "member", project_id: pid, session_id: null, target_id: entry, body }], () => {});
  };
  const themes = [
    ["th0000a1", "旧标题甲", ["甲一", "甲二", "甲三"]],
    ["th0000b2", "旧标题乙", ["乙一", "乙二", "乙三"]],
  ] as const;
  for (const [id, title, texts] of themes) {
    texts.forEach((text, i) => join_(put(text), id, i === 0 ? title : undefined));
    publishKnowledge(seed, id, { fence: () => {} });
  }
  seed.close();

  const missing = await ab(["knowledge", "--summarize"]);
  assert.notEqual(missing.code, 0);
  assert.match(missing.err, /knowledge\.json/, "没有配置：报错");
  assert.equal(Object.values(snapshot().summaries).filter(Boolean).length, 0);

  writeFileSync(join(abHome, "knowledge.json"), JSON.stringify({ baseUrl: `http://127.0.0.1:${port}/v1`, model: "fake-summary", keyService: "agentbrain-knowledge-test", timeoutMs: 20000, concurrency: 4 }));
  const dry = await ab(["knowledge", "--summarize", "--dry-run", "--json"]);
  assert.equal(dry.code, 0, dry.err);
  assert.deepEqual([JSON.parse(dry.out).pending, JSON.parse(dry.out).selected, JSON.parse(dry.out).written], [2, 2, 0]);
  assert.equal(summaryCalls, 0, "dry-run 不调模型");
  assert.equal(Object.values(snapshot().summaries).filter(Boolean).length, 0, "dry-run 不写库");

  const before = snapshot();
  const run = await ab(["knowledge", "--summarize", "--limit", "5", "--concurrency", "2", "--json"]);
  assert.equal(run.code, 0, run.err);
  const report = JSON.parse(run.out);
  assert.match(report.run, /^summarize-\d{14}-[0-9a-f]{4}$/);
  assert.deepEqual([report.pending, report.selected, report.written, report.failed, report.errors, report.calls, report.concurrency], [2, 2, 2, 0, 0, 2, 2]);
  assert.equal(JSON.stringify(report).includes("按当前版本做"), false, "运行报告里不放总结正文");
  assert.equal(summaryCalls, 2);
  const after = snapshot();
  assert.deepEqual(after.titles, before.titles, "标题不变");
  assert.deepEqual(after.points, before.points, "要点不变");
  for (const [id] of themes) {
    const summary = after.summaries[id] as { lines: { text: string; cites: string[]; hint?: true }[]; by: { model: string }; basis: Record<string, string> } | null;
    assert.ok(summary);
    assert.equal(summary!.by.model, "fake-summary");
    assert.equal(summary!.lines.length, 3);
    assert.equal(summary!.lines[0].text, "按当前版本做");
    assert.ok(summary!.lines[0].cites.length === 1 && Object.keys(summary!.basis).includes(summary!.lines[0].cites[0]));
  }
  const check = new Store(join(abHome, "store.db"), join(abHome, "index.db"));
  try {
    const rows = check.workDb.prepare("SELECT body FROM events WHERE kind='derive' AND body IS NOT NULL ORDER BY seq DESC LIMIT 2").all() as { body: string }[];
    for (const row of rows) {
      const body = JSON.parse(row.body) as DeriveBody;
      assert.equal(body.points, null);
      assert.ok(body.of && body.summary && body.run === report.run);
      assert.ok(Array.isArray(body.sessions));
    }
  } finally {
    check.close();
  }

  const again = await ab(["knowledge", "--summarize", "--json"]);
  assert.equal(again.code, 0, again.err);
  assert.deepEqual([JSON.parse(again.out).skipped, JSON.parse(again.out).selected, JSON.parse(again.out).written], [2, 0, 0]);
  assert.equal(summaryCalls, 2, "重跑跳过已写过的，不再调模型");

  const rev = await ab(["revert", report.run]);
  assert.equal(rev.code, 0, rev.err);
  const reverted = snapshot();
  assert.deepEqual(reverted.titles, before.titles, "撤销后标题不变");
  assert.deepEqual(reverted.points, before.points, "撤销后要点不变");
  assert.equal(Object.values(reverted.summaries).filter(Boolean).length, 0, "撤销后总结消失");
});
