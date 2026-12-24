---
name: verify-agentbrain
description: "Verify agentbrain, the local agent-memory CLI (`ab` = node src/cli.ts). Use after changing src/*.ts or CLI behavior."
---

# verify-agentbrain

Every agent must use this to verify changes before calling them done. 改动必须先用本技能验证、附证据，才算完成。

## Launch
CLI, no server. Requires node >=22.18 (runs .ts natively). Isolate with scratch HOME, AB_HOME, AGENTBRAIN_HOME and AB_REGISTRY. Never point at ~/.agentbrain or real host session directories. `verify.sh run` sets all four before running tests and provides a fixture security command for local HTTP mocks.

A fully isolated HOME hides the keychain. The local embedding server in `verify.sh run` still reads `agentbrain-embedding` through `security`. Put a scratch `security` on PATH that returns `fixture-key` only for that service, following `src/llm.test.ts`. No real key is needed. Do not use this stub for real-model verification.

## Doctor
`.agents/skills/verify-agentbrain/verify.sh doctor` — read-only; JSON lines. Run first whenever anything looks off.

## Drive
`verify.sh run`: `npm test` (node --test src/*.test.ts), `npm run typecheck`, then drives the real CLI in isolated scratch environments:
- `cli-pi-shutdown` 用 Pi 扩展启动真实 `ab capture --hook --host pi`。核对 PID 1 接管、隔离 SQLite 的结束时间、正常路径无钩子错误、脚本缺失时仍返回 `missing`。见 [features/hosts.md](features/hosts.md)。
- `cli-status`: `status` and `status --line`, plus the 抽取模型 line from `status` under a scratch `extract.json` with and without a valid `extraBody`
- `cli-memory`: `remember` (confirmed and unconfirmed), `confirm`, `search`, `get`, and `get` after seeding an `evidence` event that carries `model` / `prompt_version` (asserts the 模型产出记录 block, and that a hand-written entry has none)
- `cli-conflicts`: `src/conflicts.test.ts` drives real `get`, `search`, `brief`, `status`, `archive`, and `archive --reactivate` against an isolated file-backed store. It asserts multi-pair visibility, reverse reassessment, and lifecycle counts. See [features/conflicts.md](features/conflicts.md).
- `work-drain`: `src/work-drain.test.ts`（A4）。假模型与可控时钟下：25 批待判一个 `--drain` 进程判完、持有者中途有新写入退出前会再判、释放租约后再查标记不丢（确定交错）、撞 20 分钟墙钟上限留标记、模型出错不空转、`kickWork` 有持有者不拉进程；末尾端到端真跑 ab 子进程：`ab relate --backfill` 不记标记不拉 worker，手工 `ab remember` 拉起 `ab work --drain` 把新条目判完、`work.log` 有记录。
- `themes`: `src/themes.test.ts` + `src/themes-cli.test.ts`（B1）。邮箱 5 条（e6cc360d、0e9af364、8c0429dc、279d766e、12d9ebd1 的正文做夹具）按四种写入顺序全部写完再排空、以及每写一条就排空的全部 120 种顺序，经 `ab work --drain` 的判定循环得到同样的两个主题、8c 同时在两个主题（`--limit 1` 分段回填同理）；M2 式回填判出的存量后台排空不写成员、`themes --backfill` 接着判且可撤销；撤销建题运行后无无标题主题；关系变了两端回到待判；向量没齐、失租、缺字段回复都不写；空目录 `--dry-run` 不建文件；归档后主题不再列它、恢复后回来；相同主题不重复新建；退出走 leave；带 `run` 的 member 事件被 `ab revert` 跳过；`ab themes --backfill`（dry-run 零调用零写库、`--limit` 续跑、忙、模型失败）。CLI 端到端真跑子进程：`ab relate --backfill` → `ab themes --backfill --json`（新建 2 个主题、单成员 0、一条进两个主题）→ `ab get <主题 id>` / `ab get <条目>`（所属主题）→ `ab revert <run>` 后成员集合为空。见 [features/work.md](features/work.md)。
- `backfill-concurrency`: `src/backfill-concurrency.test.ts` + `src/themes.test.ts` 末尾两条（pm 单 39）。`ab scenes|relate|themes --backfill --concurrency N`（默认 4，关系回填和主题回填默认 2，上限 8）和 `ab curate --concurrency N`：假模型手动放行，不 sleep。覆盖并发 4 与并发 1 写下的事件集合与顺序相同、第 3 批先回仍按 1、2、3 提交、在途时租约被接管不写任何一批且不再发新请求、某批模型出错不影响其他批、复核调用数与 token 在并发下对得上、报告记 `concurrency` 与 `wallMs`、`--concurrency` 非法值报错、curate 每家审稿人同时在途数跟着走。真实模型对照见任务卡汇报，不在 `run` 里跑。
- `summary`: `src/summary.test.ts` + `src/summary-cli.test.ts`（知识分层 C/D/E）。`src/summary.test.ts`：后台随版本写总结、坏输出重试、读时逐句判断与判 wrong 失效、`--summarize` 批量与撤销、标题/总结互不顶掉、钉回取被钉版本、清除无残留、`summary_checks` 按 prop_id 清除、`path='summary'` 不计入 lifecycle 采纳与注入次数。`src/summary-cli.test.ts` 真跑 ab 子进程（本机假网关）：`--summarize` → `--check-summaries` 拒绝同名评判、近 30 天给出优先、判 wrong 后 search/get 主题回原句（只对当前总结版本生效，换版恢复新总结，共享条目的别的主题不受影响）、评判看到全部总结句（7 句主题第 7 句说错能查出，不含「还有 N 句」）、同版同模型不再抽、`ab status` 主题总结行只数当前版本。
- `knowledge`: `src/knowledge.test.ts` + `src/knowledge-cli.test.ts`（B2）。原句知识：每个主题的要点引用、条件（trigger）、场景并集、冲突双方都在；条件覆盖校验拒收缺条件、条件挪位、引用不存在三种坏输出；六类变化追踪（例外条目入主题、一条进两个主题、归档再恢复、主题拆分、只改按需标签只写核对事件、重复组变化必须出新版）；成员全失效写空版；批量运行建立的存量主题后台不碰；邮箱 5 条经 `ab work --drain` 建出两个主题的知识且零额外模型调用。端到端真跑 ab 子进程：`relate --backfill` → `themes --backfill` → `knowledge --build`（dry-run 零写库、真跑 2 版 6 要点）→ `ab get <主题>` 知识在成员之上 → 改标签后 `ab work --drain` 只写核对 → `ab revert` 后知识清空。
- `review37-fixes`: `src/fix-review37.test.ts` + `src/fix-review37-knowledge.test.ts`（pm 单 44）。假模型、可控时钟：多目标题里复核改判 `unrelated` / 失败降 `unsure` 保留目标（旧 duplicate 被覆写、同题有未解 `unsure` 不清 `unreconciled`）、批量 `supersedes` 与复核 `duplicate` 交叉改判降 `unsure`、复核落备用渠道时 L1 记备用模型和复核提示词版本、`ab relate --backfill` 复核期间失租报告计数与 `work_budget` 一致、默认并发 2；撤销建题运行后双主题与迁移条目回到待判；主题回填失租仍落报告；真实 CLI `ab themes|knowledge --backfill|--build --dry-run --project nope`、`ab inbox nope` 后临时目录没有 `ab-*-ro-*` 残留；B2：撤销新版后核对事件不嫁接旧版（主题标脏、dry-run 待生成 1）、`ab knowledge --build` 失租仍写报告、`checkCoverage` 全覆盖与冲突保留、真实 CLI `ab knowledge --build` 不查钥匙串、`ab revert --list` 对知识运行报"涉及 N 主题"。
- `cli-stale-guard`: `src/stale-guard.test.ts` 检查四类确认来源的注入资格、警告预算、核验 `holds` 和草稿退场。`src/stale-cli.test.ts` 的独立 ab-1 顶层用例用隔离库、临时中文 Git 仓库与本地 `/chat/completions` 服务驱动真实 `remember`、`correct`、`confirm`、`brief`、`recall`、`search`、`get`、`status`、`verify [--ref|--stale [--limit]]`，覆盖 `ab correct` 直接替代/继承项目触发场景主题与归档恢复、模型替代挂“有更新”标记、用前核对与入队。回读 `verify_attempts`、`verify_queue`、`inject_log` 和 L2，断言决定不自动转正及脏工作区不变。证据为 `cli-stale-guard.log`、`stale-guard/cli-e2e.log`、`stale-guard/mock-requests.json`。`src/codeverify.test.ts` 覆盖 ref 工具、中文路径、文件大小及提交祖先边界。
- `cli-change-verify` / `cli-change-sweep`: `verify --changed <项目>` 扫描、预演、JSON 和持租约同步核验。`cli-change-verify` 只执行 `src/stale-cli.test.ts` 的独立 ab-2 顶层用例，不重复 ab-1。使用临时 Git 仓库、本地 HTTP mock 和隔离库，回读队列、核验记录及工作区，覆盖主干选择、机械预筛、非祖先三分支、20 条上限和默认关闭的每日扫描。证据为 `cli-change-verify.log`、`cli-change-sweep.log`、`change-verify/cli-e2e.log`、`change-verify/mock-requests.json`。见 [features/change-verify.md](features/change-verify.md)。
- `cli-anchors-verify` / `cli-anchors-*` / `cli-backfill-*`: 锚点契约、跨仓 `<repo>:<relpath>` 扫描与入队消费、决定核验不自动转正、以及离线 `scripts/backfill-decision-anchors.ts` 预览与确认写入。见 [features/anchors-decisions.md](features/anchors-decisions.md)。
- `synthesize-unit` / `cli-synthesize-e2e` / `cli-synthesize-*`: `ab synthesize <project> --spec <file>... [--diff-base <ref>] [--dry-run] [--json]` 隔离单测与 CLI 实测（`--dry-run` 零写库与正式写入 `confirmed === false`、`origin === "auto"`、零自动转正/归档）。见 [features/synthesize.md](features/synthesize.md)。
- `cli-lifecycle`: `correct` (old entry shows 已被替代), `archive` + `--reactivate`, `guidance` on/off with `recall --hook` showing and hiding the `<agentbrain-prefs>` block；生命周期规则不自动转正（`ab inbox --kind rule` 按引用次数排）、未使用且无争议的抽取草稿满 14 天归档，用过或有争议的按 30 天；使用只算 get 或引用
- `cli-brief`: `brief` before and after confirm, plus `brief --worker` (asserts unconfirmed text stays out until confirm)
- `cli-inbox-*`: `inbox` / `--json` / `--kind`（含 `rule` 规则转正）/ `--limit` / `--noise` 高信号清单、高注入低引用规则扫描与主会话 `brief` 前 5 条高信号展开、只读零写库（`events`/`inject_log`/`prop_usage` 零增量）。见 [features/inbox.md](features/inbox.md)。
- `cli-scene` & `truth-jit-unit`: 四场景（`design|code|test|review`）、专属性优先 `≤8` 条场景路由 + 按需触发器、坑也能带场景（场景段收规则和坑、决定只在 `search --scene` 里列、`--kind` 再筛）、`ab tag --on-demand`、`ab relate <id1> <id2> --coexist|--refines` 解除误报冲突。
- `cli-recall-hook` 与 `cli-recall-first-turn` 驱动真实 `recall --hook`。先传尚未创建的 Pi、Claude 转写路径并核对首轮偏好与引用说明，再写入转写并核对后续空上下文和 `recall_runs.cite=0`。同组覆盖超长首轮和 Claude 合成错误。`cli-agy-worker` 与 `cli-agy-session-state` 覆盖截断路径规范化、身份待定时的提问回退、brief 三态和头尾读取。见 [features/recall-hook.md](features/recall-hook.md)。
- `cli-recall-review` 走真实 CLI，验证无转写子代理后续轮、斜杠开场、静态调用幂等、后续命中计入看板，以及自动转正条目的用户确认与红线准入。`cli-recall-first-turn` 使用同一会话 id 验证 Claude 合成错误后的重试。
- `cli-brief-pm` 核对 `pm` 主仓的自身规则、场景规则、按需触发器和各项目概况。`cli-citations-before-lifecycle` 运行 `ab work --sweep` 和 `ab lifecycle --json`，回读引用与规则投影。
- `cli-opencode`: opencode SQLite session capture (`capture --hook --host opencode`) and `work --dry-run`
- `cli-agy-cli`: agy session capture from the truncated `transcript.jsonl` path in an isolated `~/.gemini/antigravity-cli`; reads `capture_sessions.transcript` back as `transcript_full.jsonl`, then `work --session … --dry-run` (待处理窗口 1) and `status` (`agy CLI: 日志 1（可抽 1），已登记 1，只靠 sweep`).
- `cli-agy-ide`: the same drive under `~/.gemini/antigravity` with a `conversation_summaries.db` row; asserts the hook registers the IDE root's full log, the dry-run window, and `status` showing `agy IDE:` with 日志 1、可抽 1、已登记 1.
- `cli-agy-t3`: two isolated `~/.t3/userdata/providers/antigravity/<实例>/antigravity-acp` roots, each with `brain/` and summaries; each capture plus dry-run line, and `status` lists one independent `agy T3 <前 8 位>:` line per instance (日志 1、已登记 1 each).
- `cli-agy-conflict`: the same id has full logs in both the CLI and IDE roots; `work --sweep` reports 在多处有完整日志，已跳过, `capture_sessions` stays at 0 rows, and `status` marks both root lines 冲突 plus a single 要处理 entry.
- `cli-agy-roots` drives the real `work --sweep` in isolated CLI, IDE and T3 directories, then asserts three capture rows and three dry-run windows. It also covers empty instances, missing metadata, unreadable databases, symlink escape, the seven-day window and cross-root conflicts. `cli-agy-status` drives real `status`, `doctor` and `status --line` in four isolated roots. It checks per-root counts, plugin sources, zero-registration warnings, deleted and unregistered directories, missing metadata, unreadable logs and databases, conflicts, and unchanged source files and capture rows. `cli-agy-locate` covers root hints, unique candidates, conflicts, unwritten canonical paths and IDE process-chain replay. It drives real no-path capture and `remember --from-worker` / `get --expand` in isolated directories; a real IDE tool shell still needs a separate run (see [features/agy-host.md](features/agy-host.md)). `cli-agy-path-pin` drives real capture hooks, manual capture and `get --expand` in isolated roots. It asserts unchanged session fields and no `work.log` after conflicting hooks, first-path pinning under concurrent registration, and citation scans using the registered path.
- `cli-agy-denoise`: agy 去噪与唯一定位点回归，包含真实 CLI 在隔离 CLI、IDE、T3 三处根的 `remember --from-worker` 和 `get --expand`。断言评论取代助手引用、完成通知不进用户轮、`76#2` 来源定位与原始行计数，以及回跳工具配对隔离。
- `cli-agy-gui-hook`: reads the repository hook manifest and drives `PreInvocation` with only `/usr/bin:/bin` on PATH. It verifies brief and recall on turn one, silence and `cite=0` on turn two, and one `missing_ab` entry with matching top alerts in `status` and `doctor`. See [features/agy-host.md](features/agy-host.md).
- `cli-agy-plugin`: `node --test src/agy-plugin.test.ts` 通过 stdin 跑仓库插件。假 ab 覆盖三态、pending 重试、失败和空输出、根与 id 去重；真实 CLI 在隔离 CLI、IDE 目录回读 capture_sessions、inject_log、recall_runs，确认首轮与恢复不重复 brief、待定重试不重复偏好。所有入口隔离 HOME、AB_HOME、AB_REGISTRY、PLUGIN_DATA，不安装测试插件，不改真实 IDE 或 T3 配置。
- `cli-curate`: `review`（过期口径只认 get/cited，不认 prop_usage / 列出来过）and `audit worker-quotes`
- `cli-detail`: `remember --body-file/--alternative` → `get` shows body + rejected options → `search` body hint → rule-with-body rejected → `correct` does not copy detail (see [features/detail.md](features/detail.md))
- `cli-cross-*`: cross-project section in `ab search` (other projects' similar entries, sim >=0.65, max 3) using a mock embedding endpoint; asserts it is suppressed for `--project` / `--all` / pm dir / `--scene`, records delivery in `inject_log`, and explains itself when vectors are unavailable (see [features/cross-project.md](features/cross-project.md))
- `cli-attr-*`: attribution display (see [features/attribution.md](features/attribution.md)) — a `project_unresolved` entry is marked 「[归属未定]」 in `ab search` and `ab get`, and `ab get` spells out 「会话在 X，抽取判定归属 Y」 for a successful cross-project attribution
- `cli-view`: `view --no-open --out <evidence>/view.html`
- `cli-backup*` / `cli-restore*` / `cli-purge-refused` / `cli-admin-status` / `cli-admin-perms` / `cli-usage-scoped`: `backup` → `restore` preview → `restore --yes`, `purge` refused without a terminal, the new `status` lines (要处理 / 代码 / 库 / 备份 / 失败窗口), 0700 / 0600 permissions, and per-command usage on a bad flag (see [features/admin.md](features/admin.md))
- `cli-staging-report`: `scripts/staging-report.ts` on a seeded legacy candidate event

Run all: `.agents/skills/verify-agentbrain/verify.sh run` (`--dry-run` prints the commands without running).

## Real hosts

改钩子、托管块或集成脚本时，`run` 验证仓库脚本与 CLI 合同。需要证明实际宿主加载脚本或模型收到上下文时，再用 `hosts`。现有 `hosts` 会使用部分真实宿主会话目录，并只读检查正式库。任务要求全程隔离或禁止访问正式库时，记录真实宿主步骤 blocked。`hosts` 的宿主名单不含 agy。

`.agents/skills/verify-agentbrain/verify.sh hosts [claude codex pi opencode]` runs `.agents/skills/verify-agentbrain/hosts.ts` against the real hosts with an isolated test store. It asserts per scenario: host exit code, `memory_reports` status / queried, `memory_report_ids` verified, plus a read-only `sqlite3` check that none of this run's session ids reached `~/.agentbrain/store.db`. Scenarios: `search-used`, `preference`, `unused`, `unreported`, `empty-search`, and (Pi only) `progress-then-model-error` via a local mock provider. Hosts that are not logged in, or that hit quota, are reported BLOCKED rather than FAIL. Evidence: `~/.cache/verify-evidence/agentbrain/<timestamp>-hosts/`. Details and gotchas in [features/hosts.md](features/hosts.md).

## Real hosts, one full round
`.agents/skills/verify-agentbrain/verify.sh team [pi codex claude]` runs `team.ts`: one real session per host against a copy of the production store (brief → build failure → search + get → status → answer), then asserts injection, read-path labels, extraction into the copy with operator and machine on the new events, the new `status` lines, and that nothing reached `~/.agentbrain/store.db`. Costs real model quota. Details in [features/team.md](features/team.md).

## Evidence
Logs per step + JSON status lines land in `/Users/hejiayuan/.cache/verify-evidence/agentbrain/<timestamp>/`. Cite that path. Proof standards: drive the real user path (CLI/HTTP/UI), not internal setters; capture action + resulting state; check side effects; mock only at existing production boundaries (repo fakes). Never use real secrets or prod endpoints from this skill.

## Not locally verifiable (stays unverified until a real-target run)
- Embedding / LLM paths (embed.ts, llm.ts, curate review, work extraction) need real model keys — not run. The model-metadata paths (`model` / `prompt_version` on remember / evidence / relate / verify, and `ab get` showing them) are covered by `src/prompt-version.test.ts`, which drives real `runWork` / `importPensieve` / `applyActions` with a fake chat and then the real `ab get`; `verify.sh run` only asserts the read side against a seeded event.
- Extraction has no request timeout by design (user 2026-10-30), so a hung `ab work` never exits on its own and relies on lease takeover — only observable against a real model endpoint.
- Host integrations beyond the `hosts` driver (installed launchd job, the user's real interactive sessions) — not run.

## Cleanup
`verify.sh run` removes its scratch directories on exit and keeps evidence. `.agents/skills/verify-agentbrain/verify.sh cleanup` removes scratch recorded by older runs; it never kills by process name.

## Feature map
See [features/README.md](features/README.md). Keep it in sync via `/maintain-verification-skill` (weekday daily pass).
