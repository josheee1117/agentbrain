import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Store } from "./store.ts";
import * as intake from "./intake.ts";
import type { ChatMessage } from "./llm.ts";

const CLI = join(import.meta.dirname, "cli.ts");

for (const suite of ["ab-1", "ab-2", "ab-3", "ab-4"]) test(`${suite} 真实 CLI：${suite === "ab-4" ? "ab synthesize 收口综合沉淀" : suite === "ab-3" ? "锚点、跨仓扫描与决定核验" : "stale 确认与变更重核"}`, async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ab1-cli-")));
  const home = join(dir, "home"), ab = join(dir, "ab"), repos = join(dir, "pm/repos"), repo = join(dir, "repo"), bin = join(dir, "bin");
  for (const p of [home, ab, repos, repo, bin]) mkdirSync(p, { recursive: true });
  writeFileSync(join(repos, "testrepo.md"), `- 路径：\`${repo}\`\n`);
  writeFileSync(join(bin, "security"), '#!/bin/sh\ncase "$*" in *agentbrain-extract*|*agentbrain-embedding*) printf fixture-key;; *) exit 1;; esac\n');
  chmodSync(join(bin, "security"), 0o755);
  const env = { ...process.env, HOME: home, AB_HOME: ab, AGENTBRAIN_HOME: ab, AB_REGISTRY: repos, PATH: `${bin}:${process.env.PATH}`, PI_SESSION_ID: "ab1-fixture", PI_SESSION_FILE: "", PI_INTERCOM_SESSION_ID: "", CLAUDE_SESSION_ID: "", CODEX_SESSION_ID: "", NODE_OPTIONS: "", GEMINI_HOME: "", ANTIGRAVITY_APP_DATA_DIR: "", ANTIGRAVITY_CONVERSATION_ID: "" };
  const evidence = process.env.AB1_EVIDENCE;
  if (evidence) mkdirSync(evidence, { recursive: true });
  const logs: string[] = [];
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { env, encoding: "utf8" });
  git("init", "-q");
  writeFileSync(join(repo, "中文.ts"), "const CACHE_LIMIT = 42;\n");
  git("add", "."); git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "目标缓存限制");
  git("branch", "target");
  const target = git("rev-parse", "HEAD").trim();
  git("checkout", "-qb", "other");
  writeFileSync(join(repo, "中文.ts"), "const CACHE_LIMIT = 99;\n");
  git("add", "."); git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "另一分支");
  writeFileSync(join(repo, "中文.ts"), "const CACHE_LIMIT = 999;\n");
  const current = git("rev-parse", "HEAD").trim(), dirty = git("status", "--porcelain=v1");
  let verdict = "verified", quote = "CACHE_LIMIT = 42", evidencePath = "中文.ts", httpStatus = 200;
  let synthReply: unknown = { candidates: [] };
  const requests: { messages: ChatMessage[] }[] = [];
  const server = createServer(async (req, res) => {
    assert.equal(req.url, "/v1/chat/completions");
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload: { messages: ChatMessage[] } = JSON.parse(body);
    requests.push(payload);
    if (httpStatus !== 200) { res.writeHead(httpStatus); res.end("fixture model failure"); return; }
    const isSynth = payload.messages.some(m => m.role === "system" && (m.content ?? "").includes("综合沉淀"));
    const tools = payload.messages.filter(m => m.role === "tool");
    const message: ChatMessage = isSynth
      ? { role: "assistant", content: JSON.stringify(synthReply) }
      : tools.length ? { role: "assistant", content: JSON.stringify({ verdict, evidence: [{ path: evidencePath, line_start: 1, quote }] }) }
      : { role: "assistant", content: null, tool_calls: [{ id: "read", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: evidencePath }) } }] };
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({ choices: [{ message }], usage: { total_tokens: 10 } }));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  writeFileSync(join(ab, "extract.json"), JSON.stringify({ baseUrl: `http://127.0.0.1:${address.port}/v1`, model: "ab1-fixture" }));
  const run = async (...args: string[]) => {
    const r = await new Promise<{ status: number | null; out: string; err: string }>((resolve, reject) => {
      const child = spawn(process.execPath, [CLI, ...args], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
      let out = "", err = "";
      child.stdout.on("data", b => out += b); child.stderr.on("data", b => err += b);
      child.on("error", reject); child.on("close", status => resolve({ status, out, err }));
    });
    logs.push(`node ${CLI} ${args.join(" ")}\nexit ${r.status}\n${r.out}${r.err}`);
    return r;
  };
  const ok = async (...args: string[]) => { const r = await run(...args); assert.equal(r.status, 0, r.err); return r.out; };
  const remember = async (kind: string, text: string, confirmed = false, global = false) => {
    const out = await ok("remember", "--kind", kind, "--text", text, "--summary", "stale 回归", ...(confirmed ? ["--confirmed"] : []), ...(global ? ["--global"] : []));
    const id = /已记住 \[([0-9a-f]{8})\]/.exec(out)?.[1]; assert.ok(id); return id;
  };
  const store = new Store(join(ab, "store.db"), join(ab, "index.db"));
  const prop = (prefix: string) => { const p = [...store.project().props.values()].find(p => p.id.startsWith(prefix)); assert.ok(p); return p; };
  // ab remember / verify <id> 会拉起真实的 ab work --drain。逐步断言队列和模型请求数前，先等后台退出，别和它抢租约；
  // ab verify --changed 只入队、不拉后台；断言入队结果前先 settle，别和之前命令拉起的后台抢租约
  const settle = async () => {
    // 判定出错时标记会一直留着（pending 不会变假），所以只看租约：连续几次都没人持有，才算后台退出了
    let free = 0;
    for (let i = 0; i < 150 && free < 4; i++) {
      await new Promise(r => setTimeout(r, 150));
      free = intake.leaseHeld(store.workDb, new Date()) ? 0 : free + 1;
    }
    if (free < 4) throw new Error("后台排空没有退出");
  };
  const stale = (id: string) => {
    const p = prop(id);
    store.commit([{ kind: "verify", project_id: p.project_id, session_id: null, target_id: p.id, body: { outcome: "contradicted", head: current, refs: [], model: "fixture" } }], () => {});
    store.queueReverify([p.id], new Date());
  };
  try {
    if (suite === "ab-4") {
    await t.test("ab-4 真实 CLI：ab synthesize 预演零写库、写库不转正、跨仓锚点、supersedes 与草稿清理提示", async () => {
      const repo2 = join(dir, "repo2");
      mkdirSync(repo2, { recursive: true });
      const git2 = (...args: string[]) => execFileSync("git", ["-C", repo2, ...args], { env, encoding: "utf8" });
      git2("init", "-qb", "main");
      writeFileSync(join(repo2, "共享.ts"), "export const SHARED = 1;\n");
      git2("add", "."); git2("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "repo2 init");
      writeFileSync(join(repos, "testrepo.md"), `- 路径：\`${repo}\`\n- 主干：\`target\`\n`);
      writeFileSync(join(repos, "repo2.md"), `- 路径：\`${repo2}\`\n- 主干：\`main\`\n`);

      try {
        const pid = store.ensureProject("testrepo");
        const oldConfirmed = await remember("decision", "既有已确认决定", true);
        const oldDraft = store.remember(pid, null, false, { kind: "decision", text: "既有过程草稿决定", origin: "extract", confirmed: false, source: { host: null, session_id: null, transcript: null, anchor: null, summary: "ab4" } });
        const spec1 = join(dir, "spec1.md");
        const spec2 = join(dir, "spec2.md");
        writeFileSync(spec1, "# 收口定谱\n缓存阈值更新为 99。\n");
        writeFileSync(spec2, "# 跨仓契约\n同步对齐 repo2:共享.ts。\n");

        synthReply = {
          candidates: [
            {
              kind: "decision",
              text: "ab4 收口决定一：缓存阈值固定为 99",
              why: "结合 spec 与 diff 落定",
              anchors: ["./中文.ts", "repo2:共享.ts", "不存在.ts"],
              alternatives: [{ option: "保持 42", rejected_because: "容量不足" }],
              supersedes: oldDraft.slice(0, 8),
            },
            {
              kind: "decision",
              text: "ab4 无效锚点应跳过",
              anchors: ["../escape.ts"],
            },
          ],
        };

        const eventsBefore = store.eventCount();
        const dryJson = JSON.parse(await ok("synthesize", "testrepo", "--spec", spec1, "--spec", spec2, "--diff-base", "target", "--dry-run", "--json"));
        assert.equal(dryJson.project, "testrepo");
        assert.equal(dryJson.dryRun, true);
        assert.equal(dryJson.created.length, 1);
        assert.equal(dryJson.created[0].confirmed, false);
        assert.equal(dryJson.created[0].origin, "auto");
        assert.deepEqual(dryJson.created[0].anchors, ["中文.ts", "repo2:共享.ts"]);
        assert.equal(dryJson.created[0].supersedes, oldDraft);
        assert.equal(dryJson.skipped.length, 1);
        assert.ok(dryJson.draftHints.some((h: { id: string }) => h.id === oldDraft));
        assert.equal(store.eventCount(), eventsBefore);

        const out = await ok("synthesize", "testrepo", "--spec", spec1, "--spec", spec2);
        assert.match(out, /ab confirm [0-9a-f]{8}/);
        assert.match(out, /ab archive <id>/);
        const createdId = /\[([0-9a-f]{8})\] 决定\[未确认·收口提炼\]/.exec(out)?.[1];
        assert.ok(createdId, out);
        const createdProp = prop(createdId);
        assert.equal(createdProp.confirmed, false);
        assert.equal(createdProp.confirmed_by, null);
        assert.equal(createdProp.origin, "auto");
        assert.equal(createdProp.anchor_head, current);
        assert.deepEqual(createdProp.anchors, ["中文.ts", "repo2:共享.ts"]);
        assert.equal(createdProp.supersedes, oldDraft);
        assert.equal(prop(oldConfirmed).confirmed, true);
        assert.equal(prop(oldConfirmed).state, "active");
        assert.equal(prop(oldDraft).state, "active");
        assert.equal(prop(oldDraft).confirmed, false);

        const getOut = await ok("get", createdId, "--expand");
        assert.match(getOut, /未确认（收口提炼）/);
        assert.match(getOut, new RegExp(`代码锚点（基准 ${current.slice(0, 10)}）: 中文\\.ts；repo2:共享\\.ts`));
        assert.match(getOut, /模型产出记录/);

        // 错误参数单行/非 0 退出且不留堆栈
        for (const badArgs of [
          ["synthesize", "missing", "--spec", spec1],
          ["synthesize", "testrepo"],
          ["synthesize", "testrepo", "--spec", join(dir, "missing.md")],
        ]) {
          const r = await run(...badArgs);
          assert.notEqual(r.status, 0, badArgs.join(" "));
          assert.doesNotMatch(r.err, /\n\s+at |Node\.js v/);
        }
      } finally {
        writeFileSync(join(repos, "testrepo.md"), `- 路径：\`${repo}\`\n`);
        rmSync(join(repos, "repo2.md"), { force: true });
      }
    });
    } else if (suite === "ab-3") {
    await t.test("ab-3 真实 CLI：--anchor 写入、继承、tag 清空、全局拦截、ab get 与跨仓 verify --changed --run", async () => {
      const repo2 = join(dir, "repo2");
      mkdirSync(repo2, { recursive: true });
      const git2 = (...args: string[]) => execFileSync("git", ["-C", repo2, ...args], { env, encoding: "utf8" });
      git2("init", "-qb", "main");
      writeFileSync(join(repo2, "共享.ts"), "export const SHARED = 1;\n");
      git2("add", "."); git2("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "repo2 init");
      const r2Head = git2("rev-parse", "HEAD").trim();
      writeFileSync(join(repos, "testrepo.md"), `- 路径：\`${repo}\`\n- 主干：\`target\`\n`);
      writeFileSync(join(repos, "repo2.md"), `- 路径：\`${repo2}\`\n- 主干：\`main\`\n`);

      try {
        // 1. remember --anchor（规范化 + 自动解析 trunk-ref 作为 anchor_head）
        const remOut = await ok("remember", "--kind", "decision", "--text", "ab3 锚点决定", "--summary", "锚点", "--anchor", "./中文.ts", "--anchor", "repo2:共享.ts");
        const decId = /已记住 \[([0-9a-f]{8})\]/.exec(remOut)?.[1];
        assert.ok(decId);
        assert.deepEqual(prop(decId).anchors, ["中文.ts", "repo2:共享.ts"]);
        assert.equal(prop(decId).anchor_head, target);

        // get 展示锚点与 10 位基准 sha
        const getOut = await ok("get", decId, "--expand");
        assert.ok(getOut.includes(`代码锚点（基准 ${target.slice(0, 10)}）: 中文.ts；repo2:共享.ts`), getOut);

        // 2. remember 拒绝 --anchor none、全局裸路径、未登记项目、非法路径、超 5 个
        for (const args of [
          ["remember", "--kind", "decision", "--text", "x", "--summary", "s", "--anchor", "none"],
          ["remember", "--global", "--kind", "decision", "--text", "x", "--summary", "s", "--anchor", "中文.ts"],
          ["remember", "--kind", "decision", "--text", "x", "--summary", "s", "--anchor", "unknownrepo:a.ts"],
          ["remember", "--kind", "decision", "--text", "x", "--summary", "s", "--anchor", "../bad.ts"],
          ["remember", "--kind", "decision", "--text", "x", "--summary", "s", "--anchor", "a", "--anchor", "b", "--anchor", "c", "--anchor", "d", "--anchor", "e", "--anchor", "f"],
        ]) {
          const r = await run(...args);
          assert.notEqual(r.status, 0, args.join(" "));
        }

        // 全局条带跨仓锚点成功并解析该外部仓 trunk-ref
        const gOut = await ok("remember", "--global", "--kind", "decision", "--text", "ab3 全局跨仓决定", "--summary", "跨仓", "--anchor", "repo2:共享.ts");
        const gId = /已记住 \[([0-9a-f]{8})\]/.exec(gOut)?.[1];
        assert.ok(gId);
        assert.deepEqual(prop(gId).anchors, ["repo2:共享.ts"]);
        assert.equal(prop(gId).anchor_head, r2Head);

        // 3. correct：默认继承、--anchor none 不继承、--anchor 混用 none 报错
        const corInherit = await ok("correct", decId, "--text", "ab3 继承锚点", "--summary", "纠正");
        const corId1 = /已纠正 \[([0-9a-f]{8})\]/.exec(corInherit)?.[1];
        assert.ok(corId1);
        assert.deepEqual(prop(corId1).anchors, ["中文.ts", "repo2:共享.ts"]);
        assert.equal(prop(corId1).anchor_head, target);

        const corNone = await ok("correct", corId1, "--text", "ab3 清空锚点", "--summary", "纠正", "--anchor", "none");
        const corId2 = /已纠正 \[([0-9a-f]{8})\]/.exec(corNone)?.[1];
        assert.ok(corId2);
        assert.deepEqual(prop(corId2).anchors, []);
        assert.equal(prop(corId2).anchor_head, null);

        assert.notEqual((await run("correct", decId, "--text", "bad", "--summary", "s", "--anchor", "none", "--anchor", "中文.ts")).status, 0);

        // 4. tag：不带 --scene 时允许 decision/guidance 改锚点；--anchor none 清空；同时带 --scene 和 --anchor 写同一条 tag
        await ok("tag", corId2, "--anchor", "中文.ts");
        assert.deepEqual(prop(corId2).anchors, ["中文.ts"]);
        assert.equal(prop(corId2).anchor_head, target);
        await ok("tag", corId2, "--anchor", "none");
        assert.deepEqual(prop(corId2).anchors, []);
        assert.equal(prop(corId2).anchor_head, null);

        const guidRule = await remember("rule", "ab3 偏好规则", true, false);
        await ok("guidance", guidRule);
        await ok("tag", guidRule, "--anchor", "中文.ts");
        assert.deepEqual(prop(guidRule).anchors, ["中文.ts"]);
        assert.equal(prop(guidRule).guidance, true);

        const sceneRule = await remember("rule", "ab3 场景规则", true, false);
        const beforeTagCount = store.workDb.prepare("SELECT count(*) AS n FROM events WHERE target_id=? AND kind='tag'").get(prop(sceneRule).id)!.n;
        await ok("tag", sceneRule, "--scene", "code", "--anchor", "中文.ts");
        const afterTagCount = store.workDb.prepare("SELECT count(*) AS n FROM events WHERE target_id=? AND kind='tag'").get(prop(sceneRule).id)!.n;
        assert.equal(Number(afterTagCount) - Number(beforeTagCount), 1);
        assert.deepEqual(prop(sceneRule).scenes, ["code"]);
        assert.deepEqual(prop(sceneRule).anchors, ["中文.ts"]);

        assert.notEqual((await run("tag", decId)).status, 0);
        assert.notEqual((await run("tag", gId, "--anchor", "裸路径.ts")).status, 0);

        // 5. 跨仓 verify --changed --run：repo2 改动 共享.ts，跨仓有效条目 gId 命中 anchor 并消费，决定不自动转正；
        // 被 correct 直接替代的 decId / corId1 不再进扫描
        assert.equal(prop(decId).state, "superseded");
        assert.equal(prop(corId1).state, "superseded");
        writeFileSync(join(repo2, "共享.ts"), "export const SHARED = 42;\n");
        git2("add", "."); git2("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "repo2 update");
        const r2New = git2("rev-parse", "HEAD").trim();
        verdict = "verified"; quote = "SHARED = 42"; evidencePath = "共享.ts";
        const dryScan = JSON.parse(await ok("verify", "--changed", "repo2", "--dry-run", "--json"));
        assert.equal(dryScan.head, r2New);
        assert.deepEqual(dryScan.items.map((i: { id: string; priority: string }) => [i.id, i.priority]), [
          [prop(gId).id, "anchor"],
        ]);
        const runScan = JSON.parse(await ok("verify", "--changed", "repo2", "--run", "--json"));
        assert.equal(runScan.enqueued, 1);
        assert.equal(runScan.run.verified, 1);
        assert.equal(intake.queuedReverify(store.workDb).size, 0);
        for (const id of [gId]) {
          assert.equal(prop(id).confirmed, false);
          assert.equal(prop(id).confirmed_by, null);
          assert.equal(prop(id).code_evidence?.head, r2New);
        }
        // get 基准缺失时显示「基准 未记」
        const noHeadId = store.remember(prop(decId).project_id, null, false, {
          kind: "decision",
          text: "无 anchor_head 决定",
          confirmed: false,
          anchors: ["中文.ts"],
          source: { host: null, session_id: null, transcript: null, anchor: null, summary: "s" },
        });
        assert.match(await ok("get", noHeadId.slice(0, 8), "--expand"), /代码锚点（基准 未记）: 中文\.ts/);
      } finally {
        evidencePath = "中文.ts"; quote = "CACHE_LIMIT = 42"; verdict = "verified";
        writeFileSync(join(repos, "testrepo.md"), `- 路径：\`${repo}\`\n`);
        rmSync(join(repos, "repo2.md"), { force: true });
      }
    });
    } else if (suite === "ab-2") {
    await t.test("ab-2 真实 CLI：扫描、预演、JSON、租约、3 条消费和主干确认", async () => {
      writeFileSync(join(repos, "testrepo.md"), `- 路径：\`${repo}\`\n- 主干：\`target\`\n`);
      const ids: string[] = [];
      try {
        for (let i = 0; i < 5; i++) {
          const id = await remember("decision", `ab2 缓存限制决定 ${i}`);
          await ok("verify", id, "--ref", "target"); ids.push(prop(id).id);
        }
        await settle();
        git("update-ref", "refs/heads/target", current);
        const before = requests.length;
        const dry = JSON.parse(await ok("verify", "--changed", "testrepo", "--dry-run", "--json"));
        assert.equal(dry.head, current); assert.equal(dry.trunkRef, "target");
        assert.equal(dry.hits, 5); assert.equal(dry.enqueued, 5);
        assert.equal(intake.queuedReverify(store.workDb).size, 0);
        assert.equal(requests.length, before);
        const holder = intake.acquireLease(store.workDb, new Date()); assert.ok(holder);
        try {
          const busy = await run("verify", "--changed", "testrepo", "--run");
          assert.notEqual(busy.status, 0); assert.match(busy.err, /忙|运行|租约/);
          assert.equal(intake.queuedReverify(store.workDb).size, 0);
        } finally { intake.releaseLease(store.workDb, holder); }
        const queued = (await settle(), JSON.parse(await ok("verify", "--changed", "testrepo", "--json")));
        assert.equal(queued.enqueued, 5); assert.equal(intake.queuedReverify(store.workDb).size, 5);
        assert.equal(requests.length, before);
        const otherPid = store.ensureProject("other");
        const other = store.remember(otherPid, null, false, { kind: "decision", text: "其他项目决定", confirmed: false, source: { host: null, session_id: null, transcript: null, anchor: null, summary: "fixture" } });
        store.queueReverify([other], new Date());
        quote = "CACHE_LIMIT = 99";
        const first = JSON.parse(await ok("verify", "--changed", "testrepo", "--run", "--json"));
        assert.equal(first.run.verified, 3);
        assert.equal(ids.filter(id => intake.lastVerify(store.workDb, id)?.head === current).length, 3);
        assert.equal(ids.filter(id => intake.queuedReverify(store.workDb).has(id)).length, 2);
        assert.equal(intake.queuedReverify(store.workDb).has(other), true);
        assert.ok(requests.slice(before).filter(r => r.messages.some(m => m.role === "tool")).every(r => r.messages.filter(m => m.role === "tool").some(m => /99/.test(m.content ?? "") && !/999/.test(m.content ?? ""))));
        httpStatus = 500;
        const failed = JSON.parse(await ok("verify", "--changed", "testrepo", "--run", "--json"));
        assert.equal(failed.run.errors, 2);
        assert.equal(ids.filter(id => intake.queuedReverify(store.workDb).has(id)).length, 2);
        assert.equal(store.workDb.prepare("SELECT count(*) AS n FROM work_lease").get()!.n, 0);
        httpStatus = 200;
        const second = JSON.parse(await ok("verify", "--changed", "testrepo", "--run", "--json")); assert.equal(second.run.verified, 2);
        assert.ok(ids.every(id => prop(id).confirmed === false));
        assert.equal(store.workDb.prepare("SELECT count(*) AS n FROM work_lease").get()!.n, 0);
        intake.dequeueReverify(store.workDb, other);
        git("update-ref", "refs/heads/target", target);
        const explicit = await remember("decision", "ab2 显式 ref 无证据决定");
        ids.push(prop(explicit).id); store.queueReverify([prop(explicit).id], new Date());
        await settle(); // 上一条 remember 拉起的后台排空可能还占着租约
        const explicitRun = JSON.parse(await ok("verify", "--changed", "testrepo", "--ref", "other", "--run", "--json"));
        assert.equal(explicitRun.head, current); assert.equal(explicitRun.run.verified, 1);
        assert.equal(prop(explicit).code_evidence?.head, current); assert.equal(prop(explicit).confirmed, false);
        const confirmation = await remember("decision", "ab2 主干确认"); stale(confirmation);
        await ok("confirm", confirmation);
        assert.equal(intake.lastVerify(store.workDb, prop(confirmation).id)?.head, target);
        assert.equal(intake.queuedReverify(store.workDb).has(prop(confirmation).id), false);
        const output = await ok("verify", "--changed", "testrepo", "--dry-run");
        for (const label of ["trunk-ref", "命中", "跳过", "平移", "预筛", "入队", "截"]) assert.ok(output.includes(label), label);
        const snapshot = JSON.stringify(store.workDb.prepare("SELECT * FROM verify_attempts ORDER BY prop_id").all());
        await ok("verify", "--changed", "testrepo", "--ref", "target", "--dry-run", "--json");
        assert.equal(JSON.stringify(store.workDb.prepare("SELECT * FROM verify_attempts ORDER BY prop_id").all()), snapshot);
      } finally {
        git("update-ref", "refs/heads/target", target); quote = "CACHE_LIMIT = 42"; httpStatus = 200;
        writeFileSync(join(repos, "testrepo.md"), `- 路径：\`${repo}\`\n`);
        for (const id of ids) { intake.dequeueReverify(store.workDb, id); store.lifecycle("archive", id, null); }
      }
    });
    await t.test("ab-2 真实 CLI：错误参数、缺项目、缺路径、无效 ref 单行拒绝", async () => {
      for (const args of [["--run"], ["--dry-run"], ["--json"], ["--changed"], ["--changed", "testrepo", "--run", "--dry-run"], ["--changed", "missing"], ["--changed", "testrepo", "--ref=missing"], ["--changed", "testrepo", "--ref=-invalid"], ["--changed", "testrepo", "--ref=bad ref"]]) {
        const before = requests.length;
        const r = await run("verify", ...args);
        assert.notEqual(r.status, 0, args.join(" "));
        assert.equal(r.err.trim().split("\n").length, 1, r.err);
        assert.doesNotMatch(r.err, /\n\s+at |Node\.js v/); assert.equal(requests.length, before);
      }
      const id = await remember("decision", "ab2 无目录确认"); stale(id);
      writeFileSync(join(repos, "testrepo.md"), `- 路径：\`${join(dir, "missing-repo")}\`\n`);
      try {
        const r = await run("verify", "--changed", "testrepo", "--ref", "target");
        assert.notEqual(r.status, 0); assert.match(r.err, /仓库.*不可用/); assert.equal(r.err.trim().split("\n").length, 1);
        await ok("confirm", id);
        assert.equal(intake.queuedReverify(store.workDb).has(prop(id).id), false);
      } finally { writeFileSync(join(repos, "testrepo.md"), `- 路径：\`${repo}\`\n`); }
    });
    await t.test("ab-2 真实 CLI：证据不足退避到期后重查删除与断裂，非法路径单条隔离", async () => {
      git("checkout", "-f", "target");
      writeFileSync(join(repo, "deleted.ts"), "const CACHE_LIMIT = 42;\n");
      git("add", "."); git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "H1 evidence");
      const h1 = git("rev-parse", "HEAD").trim();
      const ids: string[] = [];
      for (const path of ["deleted.ts", "中文.ts"]) {
        const id = prop(await remember("decision", `ab2 退避重查 ${path}`)).id;
        ids.push(id);
        store.commit([{ kind: "verify", project_id: prop(id).project_id, session_id: null, target_id: id, body: { outcome: "verified", head: h1, refs: [{ path, line_start: 1, line_end: 1, quote: "CACHE_LIMIT = 42" }] } }], () => {});
      }
      rmSync(join(repo, "deleted.ts"));
      writeFileSync(join(repo, "中文.ts"), "const CACHE_LIMIT = 99;\n");
      git("add", "."); git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "H2 invalidates evidence");
      const h2 = git("rev-parse", "HEAD").trim();
      verdict = "inconclusive";
      const attempt = JSON.parse(await ok("verify", "--changed", "testrepo", "--run", "--json"));
      assert.equal(attempt.run.inconclusive, 2);
      for (const id of ids.slice(0, 2)) {
        assert.equal(intake.lastVerify(store.workDb, id)?.outcome, "inconclusive:1");
        assert.equal(prop(id).code_evidence?.head, h1);
        intake.recordVerify(store.workDb, id, h2, "inconclusive:1", new Date(Date.now() - 2 * 86_400_000));
      }
      writeFileSync(join(repo, "unrelated"), "H3\n");
      git("add", "."); git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "H3 unrelated");
      const h3 = git("rev-parse", "HEAD").trim(), before = requests.length;
      writeFileSync(join(repo, "中文.ts"), "const CACHE_LIMIT = 999;\n");
      const dirty = git("status", "--porcelain=v1");
      for (const dryRun of [true, false]) {
        const r = (await settle(), JSON.parse(await ok("verify", "--changed", "testrepo", ...(dryRun ? ["--dry-run"] : []), "--json")));
        assert.equal(r.head, h3);
        assert.deepEqual(r.items.map((item: { id: string; priority: string }) => [item.id, item.priority]), [[ids[0], "deleted"], [ids[1], "broken"]]);
        assert.equal(r.skipped.untracked_path, 0);
        assert.equal(r.skipped.unchanged, 0);
        for (const id of ids) assert.equal(intake.queuedReverify(store.workDb).has(id), !dryRun);
        assert.equal(requests.length, before);
        assert.equal(git("rev-parse", "HEAD").trim(), h3);
        assert.equal(git("status", "--porcelain=v1"), dirty);
        assert.equal(readFileSync(join(repo, "中文.ts"), "utf8"), "const CACHE_LIMIT = 999;\n");
      }
      for (const id of ids) intake.dequeueReverify(store.workDb, id);
      const invalid = prop(await remember("decision", "ab2 非法路径隔离")).id;
      store.commit([{ kind: "verify", project_id: prop(invalid).project_id, session_id: null, target_id: invalid, body: { outcome: "verified", head: h1, refs: [{ path: "-dash.ts", line_start: 1, line_end: 1, quote: "CACHE_LIMIT = 42" }] } }], () => {});
      const mixed = (await settle(), JSON.parse(await ok("verify", "--changed", "testrepo", "--json")));
      assert.equal(mixed.skipped.untracked_path, 1);
      assert.deepEqual(mixed.items.map((item: { id: string; priority: string }) => [item.id, item.priority]), [[ids[0], "deleted"], [ids[1], "broken"]]);
      assert.equal(intake.queuedReverify(store.workDb).has(invalid), false);
    });
    } else {
    for (const mode of ["rule", "archived"]) {
      await t.test(`ab verify 拒绝 ${mode}`, async () => {
        const id = await remember(mode === "rule" ? "rule" : "pitfall", `不可核验${mode}`);
        if (mode === "archived") await ok("archive", id);
        const before = requests.length;
        const r = await run("verify", id, "--ref", "target");
        assert.notEqual(r.status, 0);
        assert.match(r.err, mode === "rule" ? /规则不走代码核验/ : /只能核验仍有效的记忆.*archived/);
        assert.equal(requests.length, before);
        assert.equal(prop(id).confirmed, false);
        assert.equal(intake.lastVerify(store.workDb, prop(id).id), undefined);
      });
    }
    await t.test("ab correct 直接替代没确认过的旧条目；ab verify 拒绝已被替代的旧条目", async () => {
      const pid = store.ensureProject("testrepo");
      const old = store.remember(pid, null, false, { kind: "pitfall", text: "不可复活的旧草稿", origin: "extract", confirmed: false, source: { host: null, session_id: null, transcript: null, anchor: null, summary: "回归" } });
      const newer = /已纠正 \[([0-9a-f]{8})\]/.exec(await ok("correct", old.slice(0, 8), "--text", "未确认的替代草稿", "--summary", "回归"))?.[1];
      assert.ok(newer);
      assert.equal(prop(newer).project_id, pid);
      assert.equal(prop(newer).confirmed, false);
      assert.equal(prop(old).state, "superseded");
      assert.equal(prop(old).superseded_by, prop(newer).id);
      const before = requests.length;
      const r = await run("verify", old.slice(0, 8));
      assert.notEqual(r.status, 0);
      assert.match(r.err, /只能核验仍有效的记忆.*superseded/);
      assert.equal(requests.length, before);
      assert.equal(prop(old).confirmed, false);
      assert.equal(prop(old).state, "superseded");
      assert.equal(intake.lastVerify(store.workDb, old), undefined);
      assert.doesNotMatch(await ok("brief"), /不可复活的旧草稿/);
    });
    for (const mode of ["supersedes", "unreconciled", "demoted"]) {
      await t.test(`ab verify 对 ${mode} 只核验不自动转正`, async () => {
        const pid = store.ensureProject("testrepo");
        const old = store.remember(pid, null, false, { kind: "pitfall", text: "退场草稿", origin: "extract", confirmed: false, source: { host: null, session_id: null, transcript: null, anchor: null, summary: "回归" } });
        const id = mode === "supersedes"
          ? /已纠正 \[([0-9a-f]{8})\]/.exec(await ok("correct", old.slice(0, 8), "--text", "缓存限制纠正", "--summary", "回归"))?.[1]
          : store.remember(pid, null, false, { kind: "pitfall", text: `缓存限制${mode}`, confirmed: false, unreconciled: mode === "unreconciled", source: { host: null, session_id: null, transcript: null, anchor: null, summary: "回归" } });
        assert.ok(id);
        if (mode === "demoted") store.lifecycle("unconfirm", prop(id).id, null, { reason: "worker_prompt" });
        const out = await ok("verify", id.slice(0, 8), "--ref", "target");
        assert.equal(prop(id).confirmed, false);
        assert.equal(prop(id).confirmed_by, null);
        assert.match(out, /不自动转正/);
        assert.equal(prop(id).code_evidence?.head ?? null, mode === "demoted" ? null : target);
        assert.equal(intake.lastVerify(store.workDb, prop(id).id)?.outcome, "verified");
        if (mode === "supersedes") assert.equal(prop(old).state, "superseded", "ab correct 直接替代没确认过的旧条目");
      });
    }
    const errorsId = await remember("decision", "核验失败场景");
    for (const ref of ["missing", "-invalid", "bad ref"]) {
      await t.test(`ab verify ref 错误不输出堆栈：${ref}`, async () => {
        const r = await run("verify", errorsId, `--ref=${ref}`);
        assert.notEqual(r.status, 0);
        assert.match(r.err, /--ref/);
        assert.equal(r.err.trim().split("\n").length, 1);
        assert.doesNotMatch(r.err, /\n\s+at |Node\.js v/);
      });
    }
    await t.test("ab verify 仓库目录缺失不输出堆栈", async () => {
      writeFileSync(join(repos, "testrepo.md"), `- 路径：\`${join(dir, "missing-repo")}\`\n`);
      try {
        const r = await run("verify", errorsId);
        assert.notEqual(r.status, 0);
        assert.match(r.err, /仓库.*不可用/);
        assert.equal(r.err.trim().split("\n").length, 1);
        assert.doesNotMatch(r.err, /\n\s+at |Node\.js v/);
      } finally { writeFileSync(join(repos, "testrepo.md"), `- 路径：\`${repo}\`\n`); }
    });
    await t.test("ab verify --ref HEAD 优先报告仓库目录缺失", async () => {
      writeFileSync(join(repos, "testrepo.md"), `- 路径：\`${join(dir, "missing-repo")}\`\n`);
      try {
        const before = requests.length;
        const r = await run("verify", errorsId, "--ref", "HEAD");
        assert.notEqual(r.status, 0);
        assert.match(r.err, /本地项目仓库不可用/);
        assert.doesNotMatch(r.err, /无法解析 --ref/);
        assert.equal(requests.length, before);
      } finally { writeFileSync(join(repos, "testrepo.md"), `- 路径：\`${repo}\`\n`); }
    });
    await t.test("ab verify 模型 HTTP 500 不输出堆栈", async () => {
      httpStatus = 500;
      try {
        const r = await run("verify", errorsId, "--ref", "target");
        assert.notEqual(r.status, 0);
        assert.match(r.err, /核验失败.*500/);
        assert.equal(r.err.trim().split("\n").length, 1);
        assert.doesNotMatch(r.err, /\n\s+at |Node\.js v/);
      } finally { httpStatus = 200; }
    });
    await t.test("ab verify 证据不足从 1 次递增到 2 次", async () => {
      verdict = "inconclusive";
      try {
        for (const n of [1, 2]) {
          await ok("verify", errorsId, "--ref", "target");
          assert.equal(intake.lastVerify(store.workDb, prop(errorsId).id)?.outcome, `inconclusive:${n}`);
        }
      } finally { verdict = "verified"; }
    });
    await t.test("ab verify --stale [--limit N]：显式重核带与代码不符标记的条目", async () => {
      const one = await remember("pitfall", "带标记的坑一", false);
      const two = await remember("pitfall", "带标记的坑二", false);
      stale(one); stale(two);
      for (const bad of [
        ["verify", "--stale", "--changed", "testrepo"],
        ["verify", "--stale", one, "--json"],
        ["verify", "--stale", "--limit", "0"],
        ["verify", "--stale", "--limit", "abc"],
      ]) {
        const r = await run(...bad);
        assert.notEqual(r.status, 0, bad.join(" "));
      }
      verdict = "holds"; quote = "CACHE_LIMIT = 999"; evidencePath = "中文.ts";
      try {
        const before = requests.length;
        const out = await ok("verify", "--stale", "--limit", "1");
        assert.match(out, /核验 \[[0-9a-f]{8}\] holds/);
        assert.ok(requests.length > before, "当场调用模型重核");
        const done = prop(one).stale === null ? one : two;
        const left = done === one ? two : one;
        assert.equal(prop(done).stale, null);
        assert.equal(prop(done).confirmed, false);
        assert.equal(prop(done).code_evidence?.head, current);
        assert.equal(intake.lastVerify(store.workDb, prop(done).id)?.outcome, "holds");
        assert.ok(prop(left).stale, "limit 之外的还带着标记");
        const out2 = await ok("verify", "--stale");
        assert.match(out2, /核验 \[[0-9a-f]{8}\] holds/);
        assert.equal(prop(left).stale, null);
        assert.match(await ok("verify", "--stale"), /没有带与代码不符标记的条目/);
      } finally {
        verdict = "verified"; quote = "CACHE_LIMIT = 42"; evidencePath = "中文.ts";
      }
    });
    const matrix: { id: string; trust: string | null }[] = [];
    for (const trust of ["user", "corroboration", "code", null]) {
      const id = await remember("rule", `缓存守卫规则${trust ?? "未确认"}`, trust === "user", true);
      if (trust && trust !== "user") store.lifecycle("confirm", prop(id).id, null, { by: trust });
      await ok("guidance", id);
      stale(id);
      matrix.push({ id, trust });
    }
    const matrixBrief = await ok("brief");
    const matrixRecall = await ok("recall", "缓存守卫规则");
    const matrixStatus = await ok("status");
    assert.match(matrixBrief, /与代码不符 2 条/);
    assert.match(matrixStatus, /与代码不符 2 条（待用户核实）/);
    for (const { id, trust } of matrix) {
      const warning = trust === "user" || trust === "corroboration";
      const text = prop(id).text;
      assert.equal(matrixBrief.includes(text), warning);
      assert.equal(matrixRecall.includes(text), warning);
      if (warning) {
        assert.ok(matrixBrief.includes(`[与代码不符@${current.slice(0, 7)}，待用户核实] ${text}`));
        assert.ok(matrixRecall.includes(`[与代码不符@${current.slice(0, 7)}，待用户核实] ${text}`));
      }
      assert.equal(Number(store.workDb.prepare("SELECT count(*) AS n FROM inject_log WHERE path='brief' AND prop_id=?").get(prop(id).id)!.n) > 0, warning);
      await ok("archive", id);
    }
    for (const confirmed of [false, true]) {
      const id = await remember("pitfall", `stale确认${confirmed}`, confirmed);
      stale(id);
      assert.match(await ok("confirm", id), /清除.*与代码不符/);
      assert.equal(prop(id).stale, null); assert.equal(prop(id).confirmed_by, "user");
      assert.equal(intake.lastVerify(store.workDb, prop(id).id)?.head, current);
      assert.equal(intake.lastVerify(store.workDb, prop(id).id)?.outcome, "verified");
      assert.ok(!intake.queuedReverify(store.workDb).has(prop(id).id));
      assert.match(await ok("confirm", id), /已是确认状态/);
    }
    const id = await remember("decision", "缓存限制决定");
    stale(id);
    assert.match(await ok("verify", id, "--ref", "target"), /不自动转正/);
    assert.equal(prop(id).confirmed, false); assert.equal(prop(id).confirmed_by, null);
    assert.equal(prop(id).code_evidence?.head, target); assert.equal(prop(id).stale, null);
    assert.equal(intake.lastVerify(store.workDb, prop(id).id)?.head, target);
    assert.ok(!intake.queuedReverify(store.workDb).has(prop(id).id));
    assert.match(requests.at(-1)!.messages.find(m => m.role === "tool")!.content!, /42/);
    const calls = requests.length;
    await ok("verify", id, "--ref", "target"); assert.ok(requests.length > calls, "同 head 强制重核");
    verdict = "contradicted"; quote = "CACHE_LIMIT = 999";
    await ok("verify", id);
    assert.equal(prop(id).stale?.head, current); assert.equal(prop(id).confirmed, false);
    for (const outcome of ["not_verifiable", "inconclusive"]) {
      verdict = outcome;
      store.queueReverify([prop(id).id], new Date());
      await ok("verify", id, "--ref", "target");
      const recorded = intake.lastVerify(store.workDb, prop(id).id)?.outcome;
      if (outcome === "inconclusive") assert.match(recorded!, /^inconclusive:/);
      else assert.equal(recorded, outcome);
      assert.ok(!intake.queuedReverify(store.workDb).has(prop(id).id));
      assert.equal(prop(id).stale?.head, current);
    }
    const g = await remember("rule", "全局不可核验", true, true);
    assert.match((await run("verify", g)).err, /全局记忆/);
    assert.equal(JSON.parse(await ok("verify", "--changed", "testrepo", "--dry-run", "--json")).project, "testrepo");
    assert.notEqual((await run("verify", id, "--ref", "missing")).status, 0);
    rmSync(join(ab, "extract.json"));
    assert.match((await run("verify", id)).err, /模型.*不可用|模型.*配置/);
    const old = store.remember(prop(id).project_id, null, false, { kind: "pitfall", text: "自动旧草稿", origin: "extract", confirmed: false, source: { host: null, session_id: null, transcript: null, anchor: null, summary: "回归" } });
    const newer = /已纠正 \[([0-9a-f]{8})\]/.exec(await ok("correct", old.slice(0, 8), "--text", "新草稿", "--summary", "回归"))?.[1]; assert.ok(newer);
    assert.equal(prop(old).state, "superseded");
    assert.match(await ok("search", "自动旧草稿", "--archived"), /已被替代/);
    assert.match(await ok("get", old.slice(0, 8)), /已被替代.*新草稿/);
    assert.match(await ok("get", old.slice(0, 8)), new RegExp(`要恢复就归档那条更正：ab archive ${newer}`));
    const pendingBefore = await ok("brief"); assert.doesNotMatch(pendingBefore, /自动旧草稿/);
    await ok("recall", "自动旧草稿"); await ok("status");
    await ok("archive", newer);
    assert.equal(prop(old).state, "active");
    assert.doesNotMatch(await ok("get", old.slice(0, 8)), /已被替代/);
    await ok("archive", newer, "--reactivate");
    assert.equal(prop(old).state, "superseded");
    assert.match(await ok("search", "新草稿"), /新草稿/);
    assert.doesNotMatch(await ok("search", "自动旧草稿"), /自动旧草稿/);
    assert.equal(git("rev-parse", "HEAD").trim(), current); assert.equal(git("status", "--porcelain=v1"), dirty);
    assert.equal(readFileSync(join(repo, "中文.ts"), "utf8"), "const CACHE_LIMIT = 999;\n");
    }
    logs.push(JSON.stringify({ verify_attempts: store.workDb.prepare("SELECT * FROM verify_attempts").all(), inject_log: store.workDb.prepare("SELECT * FROM inject_log").all(), verify_queue: store.workDb.prepare("SELECT * FROM verify_queue").all(), projection: [...store.project().props.values()], git: { target, current, dirty }, schema: store.schema }, null, 2));
  } finally {
    if (evidence) { writeFileSync(join(evidence, "cli-e2e.log"), logs.join("\n")); writeFileSync(join(evidence, "mock-requests.json"), JSON.stringify(requests, null, 2)); }
    store.close(); await new Promise<void>((resolve, reject) => server.close(e => e ? reject(e) : resolve())); rmSync(dir, { recursive: true, force: true });
  }
});

test("ab verify --stale：按上次核对时间从早到晚分批，limit 3 连跑两批不重复；同时核 4 条，假模型每次等 1 秒，8 条约 2 秒核完，每条记自己的模型名", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ab-stale-batch-")));
  const home = join(dir, "home"), ab = join(dir, "ab"), repos = join(dir, "pm/repos"), repo = join(dir, "repo"), bin = join(dir, "bin");
  for (const p of [home, ab, repos, repo, bin]) mkdirSync(p, { recursive: true });
  writeFileSync(join(repos, "testrepo.md"), `- 路径：\`${repo}\`\n`);
  writeFileSync(join(bin, "security"), '#!/bin/sh\ncase "$*" in *agentbrain-extract*|*agentbrain-embedding*) printf fixture-key;; *) exit 1;; esac\n');
  chmodSync(join(bin, "security"), 0o755);
  const env = { ...process.env, HOME: home, AB_HOME: ab, AGENTBRAIN_HOME: ab, AB_REGISTRY: repos, PATH: `${bin}:${process.env.PATH}`, PI_SESSION_ID: "", PI_SESSION_FILE: "", PI_INTERCOM_SESSION_ID: "", CLAUDE_CODE_SESSION_ID: "", CODEX_SESSION_ID: "", GEMINI_HOME: "", ANTIGRAVITY_APP_DATA_DIR: "", ANTIGRAVITY_CONVERSATION_ID: "" };
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { env, encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(repo, "store.ts"), "const CACHE_LIMIT = 42;\n");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  const head = git("rev-parse", "HEAD");
  let holdsMode = false, primaryFail = false, delayMs = 0, inFlight = 0, maxInFlight = 0;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body) as { model?: string; messages?: { role: string; content: string | null }[] };
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    try {
      const text = (payload.messages ?? []).map((m) => m.content ?? "").join("\n");
      if (primaryFail && payload.model === "stale-primary" && text.includes("主渠道失败条目")) { res.writeHead(500); res.end("primary failed"); return; }
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      const content = holdsMode
        ? JSON.stringify({ verdict: "holds", evidence: [{ path: "store.ts", line_start: 1, line_end: 1, quote: "CACHE_LIMIT = 42" }] })
        : JSON.stringify({ verdict: "inconclusive", evidence: [] });
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content } }], usage: { total_tokens: 10 } }));
    } finally { inFlight--; }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}/v1`;
  writeFileSync(join(ab, "extract.json"), JSON.stringify({ baseUrl, model: "stale-primary", fallbacks: [{ baseUrl, model: "stale-backup" }] }));
  const run = (...args: string[]) => new Promise<{ status: number | null; out: string; err: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (b) => (out += b));
    child.stderr.on("data", (b) => (err += b));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, out, err }));
  });
  const src = { host: null, session_id: null, transcript: null, anchor: null, summary: "stale batch" };
  const seed = (items: { text: string; at: string }[]): string[] => {
    const store = new Store(join(ab, "store.db"), join(ab, "index.db"));
    const pid = store.ensureProject("testrepo");
    const ids = items.map(({ text, at }) => {
      const id = store.remember(pid, null, false, { kind: "pitfall", text, origin: "extract", confirmed: false, basis: "agent_inference", evidence: [], source: src });
      store.commit([{ kind: "verify", project_id: pid, session_id: null, target_id: id, body: { outcome: "contradicted", head, refs: [], model: "fixture" } }], () => {});
      intake.recordVerify(store.workDb, id, head, "contradicted", new Date(at));
      return id;
    });
    store.close();
    return ids;
  };
  const short = (id: string) => id.slice(0, 8);
  const verifiedIds = (out: string): string[] => [...out.matchAll(/核验 \[([0-9a-f]{8})\]/g)].map((m) => m[1]);
  const base = Date.parse("2026-01-01T00:00:00Z");
  const ids = seed(Array.from({ length: 8 }, (_, i) => ({ text: `分批条目-${i}`, at: new Date(base).toISOString() })));
  const order = [3, 0, 7, 2, 5, 1, 6, 4];
  const store0 = new Store(join(ab, "store.db"), join(ab, "index.db"));
  order.forEach((idx, rank) => intake.recordVerify(store0.workDb, ids[idx], head, "contradicted", new Date(base + rank * 60_000)));
  store0.close();
  try {
    const out1 = await run("verify", "--stale", "--limit", "3");
    assert.equal(out1.status, 0, out1.err);
    assert.deepEqual([...verifiedIds(out1.out)].sort(), order.slice(0, 3).map((i) => short(ids[i])).sort(), out1.out);
    const out2 = await run("verify", "--stale", "--limit", "3");
    assert.equal(out2.status, 0, out2.err);
    assert.deepEqual([...verifiedIds(out2.out)].sort(), order.slice(3, 6).map((i) => short(ids[i])).sort(), out2.out);
    assert.equal(new Set([...verifiedIds(out1.out), ...verifiedIds(out2.out)]).size, 6, "两批编号不重复");
    holdsMode = true;
    primaryFail = true;
    delayMs = 1000;
    maxInFlight = 0;
    const batchIds = seed(Array.from({ length: 8 }, (_, i) => ({ text: i === 2 ? `主渠道失败条目：并发-${i}` : `并发条目-${i}`, at: new Date(Date.parse("2020-01-01T00:00:00Z") + i * 60_000).toISOString() })));
    const started = Date.now();
    const full = await run("verify", "--stale", "--limit", "8");
    const elapsed = Date.now() - started;
    assert.equal(full.status, 0, full.err);
    assert.deepEqual(new Set(verifiedIds(full.out)), new Set(batchIds.map(short)), full.out);
    assert.equal(verifiedIds(full.out).length, 8, full.out);
    assert.equal(maxInFlight, 4, `同时最多 4 条，实际 ${maxInFlight}`);
    assert.ok(elapsed >= 1500 && elapsed < 3800, `8 条并发核验应约 2 秒完成，实际 ${elapsed}ms`);
    const checkStore = new Store(join(ab, "store.db"), join(ab, "index.db"));
    try {
      batchIds.forEach((id, i) => {
        const row = checkStore.workDb.prepare("SELECT body FROM events WHERE kind='verify' AND target_id=? ORDER BY seq DESC LIMIT 1").get(id) as { body: string };
        assert.equal(JSON.parse(row.body).model, i === 2 ? "stale-backup" : "stale-primary", `第 ${i} 条记录实际用的模型`);
      });
    } finally { checkStore.close(); }
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("fix-branch-review：恢复提示、correct 单事务、verify --stale 推进、holds 唤醒、get 提示", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ab-fix-review-")));
  const home = join(dir, "home"), ab = join(dir, "ab"), repos = join(dir, "pm/repos"), repo = join(dir, "repo"), bin = join(dir, "bin");
  const ghost = join(dir, "ghost-missing");
  for (const p of [home, ab, repos, repo, bin]) mkdirSync(p, { recursive: true });
  writeFileSync(join(repos, "testrepo.md"), `- 路径：\`${repo}\`\n`);
  writeFileSync(join(repos, "ghost.md"), `- 路径：\`${ghost}\`\n`);
  writeFileSync(join(bin, "security"), '#!/bin/sh\ncase "$*" in *agentbrain-extract*|*agentbrain-embedding*) printf fixture-key;; *) exit 1;; esac\n');
  chmodSync(join(bin, "security"), 0o755);
  const env = { ...process.env, HOME: home, AB_HOME: ab, AGENTBRAIN_HOME: ab, AB_REGISTRY: repos, PATH: `${bin}:${process.env.PATH}`, PI_SESSION_ID: "", PI_SESSION_FILE: "", PI_INTERCOM_SESSION_ID: "", CLAUDE_CODE_SESSION_ID: "", CODEX_THREAD_ID: "", GEMINI_HOME: "", ANTIGRAVITY_APP_DATA_DIR: "", ANTIGRAVITY_CONVERSATION_ID: "" };
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { env, encoding: "utf8" }).trim();
  git("init", "-q");
  writeFileSync(join(repo, "store.ts"), "const CACHE_LIMIT = 42;\n");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init");
  const head0 = git("rev-parse", "HEAD");
  let verifyVerdict = "holds", verifyQuote = "CACHE_LIMIT = 42", failNeedle = "";
  const requests: { system: string; user: string }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const payload = JSON.parse(body) as { messages?: { role: string; content: string | null }[] };
    const msgs = payload.messages ?? [];
    const system = msgs[0]?.content ?? "";
    const user = msgs.map((m) => m.content ?? "").join("\n");
    requests.push({ system, user });
    res.setHeader("content-type", "application/json");
    if (system.includes("记忆关系判定器")) {
      const ids = [...user.matchAll(/^## (q\d+)/gm)].map((m) => m[1]);
      const results = ids.length ? ids.map((id) => ({ id, relation: "unrelated", target: null, reason: "fixture" })) : [];
      res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify({ results }) } }], usage: { total_tokens: 5 } }));
      return;
    }
    if (system.includes("代码核验员")) {
      if (failNeedle && user.includes(failNeedle)) { res.writeHead(500); res.end("fixture model failure"); return; }
      const tools = msgs.filter((m) => m.role === "tool");
      const message = tools.length
        ? { role: "assistant", content: JSON.stringify({ verdict: verifyVerdict, evidence: [{ path: "store.ts", line_start: 1, line_end: 1, quote: verifyQuote }] }) }
        : { role: "assistant", content: null, tool_calls: [{ id: "read", type: "function", function: { name: "read_file", arguments: JSON.stringify({ path: "store.ts" }) } }] };
      res.end(JSON.stringify({ choices: [{ message }], usage: { total_tokens: 10 } }));
      return;
    }
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: JSON.stringify({ rules: [], more: [] }) } }], usage: { total_tokens: 1 } }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  writeFileSync(join(ab, "extract.json"), JSON.stringify({ baseUrl: `http://127.0.0.1:${address.port}/v1`, model: "fix-review-model" }));
  const run = (...args: string[]) => new Promise<{ status: number | null; out: string; err: string }>((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "";
    child.stdout.on("data", (b) => (out += b));
    child.stderr.on("data", (b) => (err += b));
    child.on("error", reject);
    child.on("close", (status) => resolve({ status, out, err }));
  });
  const ok = async (...args: string[]) => { const r = await run(...args); assert.equal(r.status, 0, r.err); return r.out; };
  const store = new Store(join(ab, "store.db"), join(ab, "index.db"));
  const settle = async () => {
    let free = 0;
    for (let i = 0; i < 150 && free < 4; i++) {
      await new Promise((r) => setTimeout(r, 150));
      free = intake.leaseHeld(store.workDb, new Date()) ? 0 : free + 1;
    }
  };
  const prop = (prefix: string) => { const p = [...store.project().props.values()].find((x) => x.id.startsWith(prefix)); assert.ok(p); return p; };
  const short = (id: string) => id.slice(0, 8);
  const src = { host: null, session_id: null, transcript: null, anchor: null, summary: "fix-review" };
  try {
    await t.test("item2/4：抽取 relation supersedes 当建议；get 列全部更新目标", async () => {
      const pid = store.ensureProject("testrepo");
      const oldU = store.remember(pid, null, false, { kind: "pitfall", text: "用户确认旧条目应进待确认", confirmed: true, source: src });
      const newU = store.remember(pid, null, false, { kind: "pitfall", text: "抽取建议替代用户旧条目", confirmed: false, origin: "extract", relation: { type: "supersedes", target: oldU }, source: src });
      const oldGet = await ok("get", short(oldU));
      assert.match(oldGet, new RegExp(`采纳用 ab archive ${short(oldU)}`));
      assert.equal(prop(oldU).state, "active");
      await ok("confirm", short(newU));
      assert.equal(prop(oldU).state, "active", "确认建议方不改旧条目状态");
      assert.deepEqual(prop(oldU).pending_corrections, [prop(newU).id]);
      const oldA = store.remember(pid, null, false, { kind: "pitfall", text: "更新目标甲", confirmed: false, origin: "extract", source: src });
      const oldB = store.remember(pid, null, false, { kind: "pitfall", text: "更新目标乙", confirmed: false, origin: "extract", source: src });
      const newer = store.remember(pid, null, false, { kind: "pitfall", text: "一次更新两条的抽取条目", confirmed: false, origin: "extract", relation: { type: "supersedes", target: oldA }, source: src });
      store.commit([{ kind: "relate", project_id: pid, session_id: null, target_id: newer, body: { outcome: "supersedes", target: oldB, reason: "也替代乙", model: "fixture" } }], () => {});
      await settle();
      const got = await ok("get", short(newer));
      assert.match(got, new RegExp(`更新了 \\[${short(oldA)}\\]`));
      assert.match(got, new RegExp(`更新了 \\[${short(oldB)}\\]`));
    });

    await t.test("item5：被更正替代的旧条目不能 --reactivate，提示归档更正", async () => {
      const pid = store.ensureProject("testrepo");
      const old = store.remember(pid, null, false, { kind: "pitfall", text: "待更正的旧坑", origin: "extract", confirmed: false, source: src });
      const corrected = await ok("correct", short(old), "--text", "更正后的新坑", "--summary", "回归");
      const newer = /已纠正 \[([0-9a-f]{8})\]/.exec(corrected)?.[1];
      assert.ok(newer);
      await settle();
      const got = await ok("get", short(old));
      assert.match(got, new RegExp(`要恢复就归档那条更正：ab archive ${newer}`));
      assert.doesNotMatch(got, new RegExp(`ab archive --reactivate ${short(old)}`));
      const r = await run("archive", "--reactivate", short(old));
      assert.equal(r.status, 1);
      assert.match(r.err, new RegExp(`要恢复就归档那条更正：ab archive ${newer}`));
      assert.equal(prop(old).state, "superseded");
    });

    await t.test("item13：ab correct 写 remember 和 member 同一事务，失败整体回滚后可重试", async () => {
      const pid = store.ensureProject("testrepo");
      const old = store.remember(pid, null, false, { kind: "pitfall", text: "主题里的旧坑", origin: "extract", confirmed: false, source: src });
      const body = { theme: "th0000f1", op: "join" as const, project_id: pid, reason: "夹具", model: "fixture", prompt_version: "v0", input: "x", title: "主题一" };
      store.commit([{ kind: "member", project_id: pid, session_id: null, target_id: old, body }], () => {});
      assert.deepEqual(prop(old).themes, ["th0000f1"]);
      const counts = () => ({
        remember: Number(store.workDb.prepare("SELECT count(*) AS n FROM events WHERE kind='remember' AND body IS NOT NULL").get()!.n),
        member: Number(store.workDb.prepare("SELECT count(*) AS n FROM events WHERE kind='member' AND body IS NOT NULL").get()!.n),
      });
      const before = counts();
      store.workDb.exec("CREATE TRIGGER inject_fail_member BEFORE INSERT ON events WHEN NEW.kind='member' AND json_extract(NEW.body,'$.reason') LIKE 'ab correct%' BEGIN SELECT RAISE(ABORT,'inject member failure'); END;");
      const failed = await run("correct", short(old), "--text", "主题里的新坑", "--summary", "回归");
      assert.notEqual(failed.status, 0);
      assert.deepEqual(counts(), before, "两类事件都没写");
      assert.equal(prop(old).state, "active");
      store.workDb.exec("DROP TRIGGER inject_fail_member;");
      const okOut = await ok("correct", short(old), "--text", "主题里的新坑", "--summary", "回归");
      const newer = /已纠正 \[([0-9a-f]{8})\]/.exec(okOut)?.[1];
      assert.ok(newer);
      await settle();
      assert.equal(prop(old).state, "superseded");
      assert.deepEqual(prop(newer).themes, ["th0000f1"]);
      assert.deepEqual(counts(), { remember: before.remember + 1, member: before.member + 1 });
    });

    await t.test("item12：无总结用户确认原句排最前；get 只在能核对时给 verify 提示；help 说明现状", async () => {
      const pid = store.ensureProject("testrepo");
      const a = store.remember(pid, null, false, { kind: "note", text: "普通成员甲", confirmed: false, origin: "extract", source: src });
      const u = store.remember(pid, null, false, { kind: "note", text: "用户确认成员乙", confirmed: true, source: src });
      const b = store.remember(pid, null, false, { kind: "note", text: "普通成员丙", confirmed: false, origin: "extract", source: src });
      const join = (id: string, title?: string) => store.commit([{ kind: "member", project_id: pid, session_id: null, target_id: id, body: { theme: "th0000f2", op: "join", project_id: pid, reason: "夹具", model: "fixture", prompt_version: "v0", input: "x", ...(title ? { title } : {}) } }], () => {});
      join(a, "无总结主题"); join(u); join(b);
      const themeOut = await ok("get", "th0000f2");
      const firstBullet = themeOut.split("\n").find((l) => l.startsWith("- "))!;
      assert.match(firstBullet, /用户确认成员乙/);
      const globalStale = store.remember(null, null, false, { kind: "pitfall", text: "全局与代码不符不可核验", origin: "extract", confirmed: false, source: src });
      store.commit([{ kind: "verify", project_id: null, session_id: null, target_id: globalStale, body: { outcome: "contradicted", head: "abc1234", refs: [], model: "fixture" } }], () => {});
      const gs = await ok("get", short(globalStale));
      assert.doesNotMatch(gs, new RegExp(`ab verify ${short(globalStale)}`));
      const ruleStale = store.remember(pid, null, false, { kind: "rule", text: "规则与代码不符不可核验", origin: "extract", confirmed: false, source: src });
      store.commit([{ kind: "verify", project_id: pid, session_id: null, target_id: ruleStale, body: { outcome: "contradicted", head: head0, refs: [], model: "fixture" } }], () => {});
      const rs = await ok("get", short(ruleStale));
      assert.doesNotMatch(rs, new RegExp(`ab verify ${short(ruleStale)}`));
      const decisionStale = store.remember(pid, null, false, { kind: "decision", text: "决定与代码不符可核验", origin: "extract", confirmed: false, source: src });
      store.commit([{ kind: "verify", project_id: pid, session_id: null, target_id: decisionStale, body: { outcome: "contradicted", head: head0, refs: [], model: "fixture" } }], () => {});
      const ds = await ok("get", short(decisionStale));
      assert.match(ds, new RegExp(`ab verify ${short(decisionStale)} 重核`));
      store.lifecycle("archive", globalStale, null);
      store.lifecycle("archive", ruleStale, null);
      store.lifecycle("archive", decisionStale, null);
      const help = await ok("help");
      assert.match(help, /默认页：最多 8 个主题各给一句最贴的总结或原句/);
      assert.match(help, /--expand 再展开/);
    });

    await t.test("item14：verify --stale --limit 跳过缺仓库继续选到能核的；模型失败记尝试时间后移", async () => {
      const testPid = store.ensureProject("testrepo");
      const ghostPid = store.ensureProject("ghost");
      const staleSeed = (pid: string, text: string, at: string) => {
        const id = store.remember(pid, null, false, { kind: "pitfall", text, origin: "extract", confirmed: false, source: src });
        store.commit([{ kind: "verify", project_id: pid, session_id: null, target_id: id, body: { outcome: "contradicted", head: head0, refs: [], model: "fixture" } }], () => {});
        intake.recordVerify(store.workDb, id, head0, "contradicted", new Date(at));
        return id;
      };
      const ghosts = [0, 1, 2].map((i) => staleSeed(ghostPid, `缺仓库条目-${i}`, new Date(Date.UTC(2000, 0, 1, 0, i)).toISOString()));
      const runnable = staleSeed(testPid, "正常可核条目", new Date(Date.UTC(2000, 0, 10)).toISOString());
      verifyVerdict = "holds"; verifyQuote = "CACHE_LIMIT = 42"; failNeedle = "";
      const out = await ok("verify", "--stale", "--limit", "1");
      for (const g of ghosts) assert.match(out, new RegExp(`跳过 \\[${short(g)}\\]`), out);
      assert.match(out, new RegExp(`核验 \\[${short(runnable)}\\] holds`), out);
      assert.equal(prop(runnable).stale, null);
      const failFirst = staleSeed(testPid, "最旧失败条目", new Date(Date.UTC(2010, 0, 1)).toISOString());
      const second = staleSeed(testPid, "第二可核条目", new Date(Date.UTC(2010, 0, 2)).toISOString());
      verifyVerdict = "holds"; verifyQuote = "CACHE_LIMIT = 42"; failNeedle = "最旧失败条目";
      const failRun = await ok("verify", "--stale", "--limit", "1");
      assert.match(failRun, new RegExp(`核验 \\[${short(failFirst)}\\] 失败`), failRun);
      const failAt = intake.lastVerify(store.workDb, prop(failFirst).id);
      assert.match(failAt?.outcome ?? "", /^error:/);
      assert.ok(Date.parse(failAt!.at) > new Date("2021-01-01").getTime(), "失败记了当前时间");
      failNeedle = "最旧失败条目";
      const secondRun = await ok("verify", "--stale", "--limit", "1");
      assert.match(secondRun, new RegExp(`核验 \\[${short(second)}\\] holds`), secondRun);
      assert.doesNotMatch(secondRun, new RegExp(`核验 \\[${short(failFirst)}\\] 失败`));
    });

    await t.test("item15：verify --changed --run 只有 holds 也登记后台唤醒", async () => {
      const pid = store.ensureProject("testrepo");
      const id = store.remember(pid, null, false, { kind: "decision", text: "holds 唤醒决定", origin: "extract", confirmed: false, source: src });
      await settle();
      verifyVerdict = "verified"; verifyQuote = "CACHE_LIMIT = 42"; failNeedle = "";
      await ok("verify", short(id));
      await settle();
      assert.equal(prop(id).code_evidence?.head, head0);
      writeFileSync(join(repo, "store.ts"), "const CACHE_LIMIT = 99;\n");
      git("add", "."); git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "update limit");
      store.workDb.prepare("DELETE FROM work_meta WHERE key IN ('work_requested_seq','work_done_seq')").run();
      verifyVerdict = "holds"; verifyQuote = "CACHE_LIMIT = 99";
      const out = JSON.parse(await ok("verify", "--changed", "testrepo", "--run", "--json"));
      assert.ok(out.run.holds >= 1);
      assert.equal(out.run.verified + out.run.contradicted, 0, "只有 holds");
      const requested = store.workDb.prepare("SELECT value FROM work_meta WHERE key='work_requested_seq'").get() as { value: string } | undefined;
      assert.ok(requested && Number(requested.value) > 0, "holds 也登记后台工作标记");
      await settle();
    });
  } finally {
    store.close();
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
    rmSync(dir, { recursive: true, force: true });
  }
});
