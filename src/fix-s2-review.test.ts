/**
 * 修 S2/修复 20 审查重要 1–3 与次要（任务卡 22）。运行：node --test src/fix-s2-review.test.ts
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { backup, restore } from "./admin.ts";
import { Store } from "./store.ts";
import type { Chat, ChatMessage } from "./llm.ts";
import type { RememberBody } from "./l2.ts";
import { revertRun } from "./runs.ts";
import { formatSceneBackfill, runSceneBackfill, type SceneBackfillOptions } from "./scene-backfill.ts";
import { modelDuplicatesOfConfirmed } from "./visibility.ts";
import type { WorkDeps } from "./work.ts";

const base = realpathSync(mkdtempSync(join(tmpdir(), "ab-fixs2-")));
process.env.HOME = base;
process.env.AB_REGISTRY = join(base, "repos");
mkdirSync(process.env.AB_REGISTRY);
let n = 0;
const source: RememberBody["source"] = { host: "claude", session_id: null, transcript: null, anchor: null, summary: "修 S2" };

/** 假模型：按条目标签（正文里的 [Lxx]）查表回答，表里没有的回 []。 */
function fakeChat(table: Record<string, unknown> = {}): Chat {
  return (async (msgs: ChatMessage[]) => {
    const qs = msgs[1].content!.split("## ").slice(1);
    const results = qs.map((q, i) => {
      const label = /\[(L\d+)\]/.exec(q)![1];
      return { id: `q${i + 1}`, scenes: label in table ? table[label] : [] };
    });
    return { message: { role: "assistant", content: JSON.stringify({ results }) } as ChatMessage, tokens: 3 };
  }) as Chat;
}

function env() {
  const dir = join(base, `e${n++}`);
  mkdirSync(dir);
  const store = new Store(join(dir, "store.db"), join(dir, "index.db"));
  const pid = store.ensureProject("alpha");
  const put = (label: string, confirmed = false): string =>
    store.remember(pid, null, false, confirmed
      ? { kind: "note", text: `条目 [${label}] 写绝对路径`, confirmed: true, source }
      : { kind: "note", text: `条目 [${label}] 写绝对路径`, confirmed: false, origin: "extract", basis: "user_directive", evidence: [], source });
  const deps = (chat: Chat): WorkDeps => ({
    store, now: () => new Date(), chat: { chat, model: "fake-llm" }, embedder: null,
    registry: [], registryDir: dir, resolveProject: () => null, projectId: (name) => store.ensureProject(name),
  });
  const run = (chat: Chat, opts: Partial<SceneBackfillOptions> = {}) => runSceneBackfill(deps(chat), { dryRun: false, home: dir, ...opts });
  const pending = async () => (await run(fakeChat(), { dryRun: true })).pending;
  const relate = (from: string, to: string, outcome: string) =>
    store.commit([{ kind: "relate", project_id: pid, session_id: null, target_id: from, body: { outcome, target: to, reason: "假模型", model: "fixture", input: "i" } }], () => {});
  const verify = (id: string) =>
    store.commit([{ kind: "verify", project_id: pid, session_id: null, target_id: id, body: { outcome: "verified", head: "h", refs: [], model: "fixture" } }], () => {});
  const tagEvents = () => store.workDb.prepare("SELECT target_id, body FROM events WHERE kind='tag' ORDER BY seq").all() as { target_id: string; body: string }[];
  return { store, dir, pid, put, deps, run, pending, relate, verify, tagEvents };
}

// ---------- 重要 1：判过只认库里的事件 ----------

test("重要 1：空场景条目也写 tag { scenes: [], run }，下次不再判", async () => {
  const e = env();
  e.put("L01");
  e.put("L02");
  const r = await e.run(fakeChat({ L01: ["code"] }));
  assert.deepEqual([r.tagged, r.empty], [1, 1]);
  const bodies = e.tagEvents().map((x) => JSON.parse(x.body));
  assert.deepEqual(bodies.map((b) => b.scenes).sort(), [[], ["code"]]);
  assert.ok(bodies.every((b) => b.run === r.run && Object.keys(b).sort().join() === "run,scenes"));
  assert.equal(await e.pending(), 0);
  const again = await e.run(fakeChat());
  assert.deepEqual([again.run, again.pending], [null, 0]);
  e.store.close();
});

test("重要 1：ab revert 一个全空场景的运行：撤得掉，条目回到待判", async () => {
  const e = env();
  e.put("L01");
  e.put("L02");
  const r = await e.run(fakeChat());
  assert.equal(r.tagged, 0);
  assert.equal(await e.pending(), 0);
  revertRun(e.store, r.run!, "测试");
  assert.equal(await e.pending(), 2);
  e.store.close();
});

test("重要 1：删掉 runs/ 目录，待判数不变", async () => {
  const e = env();
  e.put("L01");
  e.put("L02");
  e.put("L03");
  await e.run(fakeChat({ L01: ["code"] }), { limit: 2 });
  assert.equal(await e.pending(), 1);
  rmSync(join(e.dir, "runs"), { recursive: true });
  assert.equal(await e.pending(), 1);
  e.store.close();
});

test("重要 1：backup → 回填 → restore 后待判恢复为回填前", async () => {
  const e = env();
  e.put("L01");
  e.put("L02");
  e.put("L03");
  assert.equal(await e.pending(), 3);
  const file = backup(e.store, e.dir, new Date()).path;
  await e.run(fakeChat({ L01: ["code"] }));
  assert.equal(await e.pending(), 0);
  restore(e.store, e.dir, file, new Date());
  assert.equal(await e.pending(), 3, "库回滚后，runs/ 里残留的报告不能让条目看起来判过");
  e.store.close();
});

test("重要 1：报告文件被截断或写坏，不影响下一次运行；写报告不留临时文件", async () => {
  const e = env();
  for (const l of ["L01", "L02", "L03"]) e.put(l);
  const first = await e.run(fakeChat({ L01: ["code"] }), { limit: 1 });
  writeFileSync(first.file!, '{"run": "scenes-', "utf8");
  writeFileSync(join(e.dir, "runs", "scenes-notes.json"), "{}", "utf8");
  const next = await e.run(fakeChat());
  assert.deepEqual([next.pending, next.judged, next.errors], [2, 2, 0]);
  assert.deepEqual(readdirSync(join(e.dir, "runs")).filter((f) => f.includes(".tmp")), []);
  e.store.close();
});

test("重要 1：purgeSession 清掉某条的 tag 后，同次运行里别的空场景条目仍判过", async () => {
  const e = env();
  e.put("L01");
  e.put("L02");
  const r = await e.run(fakeChat({ L01: ["code"] }));
  assert.equal(r.judged, 2);
  const tagged = e.tagEvents().filter((x) => JSON.parse(x.body).scenes.length > 0)[0].target_id;
  e.store.workDb.prepare("UPDATE events SET body=NULL WHERE kind='tag' AND target_id=?").run(tagged);
  assert.equal(await e.pending(), 1, "只有被清掉的那条回到待判");
  e.store.close();
});

// ---------- 重要 2：有争议的代码确认撤回挪到 supersedes 之前 ----------

test("重要 2：C(用户确认) ← T(代码确认，判为 C 的重复) ← X(判为 T 的重复)：撤回 T 后 X 不算有争议，投影与 modelDuplicatesOfConfirmed 一致", () => {
  const e = env();
  const c = e.put("C", true);
  const t = e.put("T");
  const x = e.put("X");
  e.verify(t);
  assert.equal(e.store.project().props.get(t)!.confirmed_by, "code");
  e.relate(t, c, "duplicate");
  e.relate(x, t, "duplicate");
  const P = e.store.project();
  assert.deepEqual([P.props.get(t)!.confirmed, P.props.get(t)!.disputed_by_duplicate], [false, true], "T 的代码确认被撤回");
  assert.equal(P.props.get(x)!.disputed_by_duplicate, false, "T 已不算已确认，X 不是 C 的重复");
  const disputed = [...P.props.values()].filter((p) => p.disputed_by_duplicate).map((p) => p.id).sort();
  assert.deepEqual(disputed, [...modelDuplicatesOfConfirmed(P)].sort());
  e.store.close();
});

test("重要 2：用户确认的 U 判为替代 T，T 是有争议的代码确认：撤回后模型判的替代不停用 T、也不是用户确认的不进待确认纠正", () => {
  const e = env();
  const c = e.put("C", true);
  const t = e.put("T");
  const u = e.put("U", true);
  e.verify(t);
  e.relate(t, c, "duplicate");
  e.relate(u, t, "supersedes");
  const P = e.store.project();
  assert.deepEqual([P.props.get(t)!.confirmed, P.props.get(t)!.state, P.props.get(t)!.pending_corrections], [false, "active", []]);
  e.store.close();
});

// ---------- 次要：没写事件的运行不印 ab revert ----------

test("次要：第 1 批就模型报错（没写任何事件）：不印 ab revert；全空场景运行写了事件，照常印", async () => {
  const e = env();
  e.put("L01");
  const broken = (async () => {
    throw new Error("模型挂了");
  }) as unknown as Chat;
  const failed = await e.run(broken);
  const out = formatSceneBackfill(failed, false);
  assert.ok(!out.includes("ab revert"), out);
  assert.match(out, /模型挂了/);

  const ok = await e.run(fakeChat());
  assert.match(formatSceneBackfill(ok, false), new RegExp(`ab revert ${ok.run}`));
  assert.ok(existsSync(ok.file!));
  e.store.close();
});
