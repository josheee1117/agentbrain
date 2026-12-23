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

test("端到端：--check-summaries 拒绝同名评判、近 30 天给过的优先、判 wrong 后 search/get 主题回退原句、同版同模型不再抽", async () => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-summary-check-")));
  const home = join(base, "store");
  const homeEnv = join(base, "home");
  const reg = join(base, "repos");
  const binDir = join(base, "bin");
  for (const d of [home, homeEnv, reg, binDir]) mkdirSync(d, { recursive: true });
  writeFileSync(join(binDir, "security"), "#!/bin/sh\necho fixture-key\n");
  chmodSync(join(binDir, "security"), 0o755);
  const repo = join(base, "alpha");
  mkdirSync(repo);
  writeFileSync(join(reg, "alpha.md"), `- 路径：\`${repo}\`\n`);
  let judgeCalls = 0;
  const srv = createServer(async (req: IncomingMessage, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    res.setHeader("content-type", "application/json");
    const system = body.messages?.[0]?.content ?? "";
    const user = body.messages?.[1]?.content ?? "";
    if (req.url === "/v1/chat/completions" && system.includes("你给一个知识主题写短总结")) {
      const title = /^标题：(.*)$/m.exec(user)?.[1] ?? "";
      const rows = [...user.matchAll(/^m(\d+) \[[^\]]+\] (.*)$/gm)].map((m) => ({ label: `m${m[1]}`, text: m[2] }));
      const keyLabel = rows.find((r) => /ALPHA|BETA/.test(r.text))?.label ?? rows[0]?.label ?? "m1";
      const content = JSON.stringify({
        rules: [{ text: `规则-${title}`, cites: [keyLabel] }],
        more: rows.filter((r) => r.label !== keyLabel).map((r) => ({ hint: `提示-${title}-${r.label}`, cites: [r.label] })),
      });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content } }], usage: { total_tokens: 5 } }));
    } else if (req.url === "/v1/chat/completions" && system.includes("能按编号打开原条目看细节")) {
      judgeCalls++;
      const title = /主题（[^）]*）: ([^\n]+)/.exec(user)?.[1] ?? "";
      const rows = [...user.matchAll(/^m(\d+) \[[^\]]+\] (.*)$/gm)].map((m) => ({ label: `m${m[1]}`, text: m[2] }));
      const key = rows.find((r) => (title.includes("主题乙") ? /BETA/ : /ALPHA/).test(r.text))?.label ?? "m1";
      const diveLabel = title.includes("主题乙") ? rows.find((r) => r.label !== key)?.label : undefined;
      const content = JSON.stringify({
        items: rows.map((r) => ({ id: r.label, v: r.label === key ? (title.includes("主题乙") ? "wrong" : "miss") : r.label === diveLabel ? "dive" : "enough" })),
      });
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content } }], usage: { total_tokens: 5 } }));
    } else res.writeHead(404).end("{}");
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as AddressInfo).port;
  const run = (args: string[]) => new Promise<{ out: string; err: string; code: number }>((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: repo,
      env: { ...process.env, AB_HOME: home, AGENTBRAIN_HOME: home, AB_REGISTRY: reg, HOME: homeEnv, PATH: `${binDir}:${process.env.PATH}` },
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    child.on("close", (code) => resolve({ out, err, code: code ?? -1 }));
    child.stdin.end("");
  });
  try {
    const seed = new Store(join(home, "store.db"), join(home, "index.db"));
    const pid = seed.ensureProject("alpha");
    const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "总结抽查端到端" };
    const put = (text: string) => seed.remember(pid, null, false, { kind: "note", text, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
    const join_ = (entry: string, theme: string, title?: string) => {
      const p = seed.project().props.get(entry)!;
      const body: MemberBody = { theme, op: "join", project_id: pid, reason: "夹具", model: "fixture", prompt_version: "v0", input: relateInput(p), ...(title ? { title } : {}) };
      seed.commit([{ kind: "member", project_id: pid, session_id: null, target_id: entry, body }], () => {});
    };
    const themes = [
      { id: "th0000a1", title: "主题甲", words: ["甲一关键词 ALPHA", "甲二", "甲三"] },
      { id: "th0000b2", title: "主题乙", words: ["乙一关键词 BETA", "乙二", "乙三"] },
    ];
    const memberIds: Record<string, string[]> = {};
    for (const t of themes) {
      const ids = t.words.map((w) => put(w));
      ids.forEach((id, i) => join_(id, t.id, i === 0 ? t.title : undefined));
      memberIds[t.id] = ids;
      publishKnowledge(seed, t.id, { fence: () => {} });
    }
    seed.close();
    writeFileSync(join(home, "knowledge.json"), JSON.stringify({ baseUrl: `http://127.0.0.1:${port}/v1`, model: "fake-summary", keyService: "agentbrain-knowledge-test", timeoutMs: 20000, concurrency: 4 }));
    const sum = await run(["knowledge", "--summarize", "--json"]);
    assert.equal(sum.code, 0, sum.err);
    assert.equal(JSON.parse(sum.out).written, 2);
    const same = await run(["knowledge", "--check-summaries", "--judge", "fake-summary"]);
    assert.notEqual(same.code, 0);
    assert.match(same.err, /同名|写总结的模型/);
    assert.equal(judgeCalls, 0, "同名拒绝不调评判模型");

    const db = new Store(join(home, "store.db"), join(home, "index.db"));
    db.workDb.prepare("INSERT INTO inject_log(ts,host,session_id,prop_id,path,cited,failed) VALUES(?,?,?,?,?,?,0)")
      .run(new Date().toISOString(), "pi", "seed", memberIds["th0000b2"][0], "summary", 0);
    db.close();

    const checked = await run(["knowledge", "--check-summaries", "--judge", "fake-judge", "--sample", "6", "--json"]);
    assert.equal(checked.code, 0, checked.err);
    const rep = JSON.parse(checked.out) as { selected: number; items: number; enough: number; dive: number; miss: number; wrong: number; failed: number; themes: { theme: string }[] };
    assert.deepEqual([rep.selected, rep.items, rep.enough, rep.dive, rep.miss, rep.wrong, rep.failed], [2, 6, 3, 1, 1, 1, 0]);
    assert.deepEqual(rep.themes.map((t) => t.theme), ["th0000b2", "th0000a1"], "近 30 天给出过的先抽");
    assert.equal(judgeCalls, 2);
    const after = new Store(join(home, "store.db"), join(home, "index.db"));
    const rows = after.workDb.prepare("SELECT prop_id,verdict,judge FROM summary_checks ORDER BY prop_id,verdict").all() as { prop_id: string; verdict: string; judge: string }[];
    after.close();
    assert.equal(rows.length, 6);
    const betaId = memberIds["th0000b2"].find((id) => rows.some((r) => r.prop_id === id))!;
    assert.ok(rows.some((r) => memberIds["th0000b2"].includes(r.prop_id) && r.verdict === "wrong" && r.judge === "fake-judge"));
    assert.ok(rows.every((r) => r.judge === "fake-judge"));
    void betaId;

    const st = await run(["status"]);
    assert.equal(st.code, 0, st.err);
    assert.match(st.out, /^主题总结: 应有 2 个，已有 2 个；近 30 天给出 1 次，之后打开原条目 0%，引用 0%；抽查 6 条：够用 3 \/ 要打开 1 \/ 看不出 1 \/ 说错 1$/m, st.out);
    const lines = st.out.split("\n");
    const at = lines.findIndex((l) => l.startsWith("主题总结:"));
    assert.match(lines[at + 1], /th0000b2/);

    const search = await run(["search", "BETA"]);
    assert.equal(search.code, 0, search.err);
    assert.match(search.out, /^主题和最贴的一条（总结是模型写的，方括号里是依据，拿不准就 ab get 打开；ab get <主题 id> 看全部）:$/m, search.out);
    assert.match(search.out, /^\[th0000b2\] 主题乙（3 条）$/m, search.out);
    assert.match(search.out, /乙一关键词 BETA.*（原句）/, search.out);
    assert.doesNotMatch(search.out, /规则-主题乙/, "判 wrong 后引用它的总结句换成原句");

    const got = await run(["get", "th0000b2"]);
    assert.equal(got.code, 0, got.err);
    assert.match(got.out, /乙一关键词 BETA/);
    assert.doesNotMatch(got.out, /规则-主题乙/);
    assert.match(got.out, /提示-主题乙-m\d/);
    const gotA = await run(["get", "th0000a1"]);
    assert.match(gotA.out, /规则-主题甲/, "没判错的总结照常显示");
    const gotAExp = await run(["get", "th0000a1", "--expand"]);
    assert.match(gotAExp.out, /成员原句（3 条）:/);
    assert.match(gotAExp.out, /甲一关键词 ALPHA/);

    const searchA = await run(["search", "ALPHA"]);
    assert.equal(searchA.code, 0, searchA.err);
    assert.match(searchA.out, /规则-主题甲/);
    const db2 = new Store(join(home, "store.db"), join(home, "index.db"));
    const alphaRow = db2.workDb.prepare("SELECT prop_id FROM inject_log WHERE path='summary' AND prop_id IN (" + memberIds["th0000a1"].map(() => "?").join(",") + ")").all(...memberIds["th0000a1"]);
    db2.close();
    assert.ok(alphaRow.length >= 1, "给出总结句时依据条目各记一行 summary");

    const again = await run(["knowledge", "--check-summaries", "--judge", "fake-judge", "--sample", "6", "--json"]);
    assert.equal(again.code, 0, again.err);
    const rep2 = JSON.parse(again.out) as { selected: number; items: number };
    assert.deepEqual([rep2.selected, rep2.items], [0, 0], "同版同评判模型查过不再抽");
    assert.equal(judgeCalls, 2);
  } finally {
    srv.close();
  }
});
