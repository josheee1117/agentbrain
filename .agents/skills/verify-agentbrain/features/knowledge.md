# 知识层与主题标题

## 范围

- 主题（theme）：一组讲同一件事的 L2 条目；知识版本 = derive 事件（`mode: "verbatim"`，要点是成员原句）。生成、早停、标脏、`ab knowledge --build`、`ab knowledge revert` 的细节读 `src/knowledge.ts`、`src/knowledge-build.ts`，测试 `src/knowledge.test.ts`、`src/knowledge-cli.test.ts`。
- 主题标题跟着成员走（单 63、65）：derive 事件可带 `title`（≤40 字）、`title_by`（模型、提示词版本）、`title_failed`（本来要换标题但模型失败）。只改标题不复制要点：`ab knowledge --retitle` 写核对形状的事件（`points: null`、`of` = 当前知识版本 id），要点、时间、钉回标记都留在版本上。`Theme.title` = 当前有效版本链里最近一个带 `title`、没被清除的事件的标题（版本本身，或 `of` 指向该版本的标题事件），没有就用建主题那条 join 的标题；钉回版没有标题时沿着 `pinned` 取那一版现在有效的标题。版本被撤销或清除，挂在它上面的标题一起失效。
- 主题总结（知识分层 C）：`DeriveBody.summary = { lines: { text, cites, hint? }[], by: { model, prompt_version } }`，`Theme.knowledge.summary` 另带写总结事件的 `basis`。取总结只认当前版本自己的事件或 `of` 指向当前版本的最近一个带总结的事件；钉回版取被钉那一版；不往更早版本找。只改标题的事件不顶掉总结，反之亦然。
- 读时判断（`src/summary.ts` 纯函数，`summaryView(theme, proj)`）：按顺序输出用户确认原句、仍有效的总结句、失效句换成其依据里还在的原句、未覆盖成员原句；同一条目原句只出一次；没有总结时也把用户确认的原句排在最前（其余成员按主题成员顺序）。每项带 `source`（原句/总结/提示）和 `cites`。

## 行为

- 配置 `<AB_HOME>/knowledge.json`（baseUrl、model、keyService、可选 extraBody、timeoutMs 默认 300000、concurrency 默认 8）。**文件不存在 = 不改标题**，排空行为和没有这个功能时完全一样。提示词是 C1 评测过的整理（tidy）那一份（`src/consolidate.ts`，`src/consolidate.test.ts` 固定 sha256），只取 `title`，`split` 忽略。
- `ab work --drain` 和 `ab work --sweep` 整理可见的脏主题。两条成员的主题只写原句，沿用现标题。至少三条成员且需要出新版才调标题模型，不在核对事件里调。模型请求在事务外并行，提交仍按主题顺序。写入前核对依据快照，变更的主题留待下次。剩余时间少于 `timeoutMs` 就不发新的模型请求。
- 搜索、开工摘要、看板、状态和待生成列表隐藏少于两条现行成员的主题。同范围成员完全相同时只显示 id 最小的主题。仅被包含的主题不隐藏。隐藏不写库，成员仍可单独查看，主题 id 仍可用 `ab get` 打开。 整理或批量构建提交时会再次检查可见性。入队后变成隐藏的主题不写新版本。
- `ab knowledge --retitle [--project <名>] [--limit N] [--concurrency N] [--dry-run] [--json]`：对已有知识的主题（不脏的也做）并发调模型（默认 8），每个结果回来就逐主题短事务提交（验租、写前复核成员 fp），写只改标题的核对事件（`points: null`、`of`、basis / groups 照当前版，`title` 换新，带运行 id `retitle-…`）；模型成功但标题没变也写（带 `title_by`，重跑据此跳过）；模型失败写 `title_failed` 事件（不带标题，重跑重试，`ab status` 的失败数算进去），报告落 `<AB_HOME>/runs/<run>.json`，`ab revert <run>` 整次撤销。重跑跳过已经用同一模型和提示词改过的主题；单次失败重试 1 次后记失败；失租停止派发，在飞的结果丢弃；有失败或丢弃（成员变了）时退出码非 0。排空和 `--retitle` 的标题调用都记进当日用量（只记录）。
- `ab knowledge revert`：上一版有标题就一起钉回，没有就不带（标题回到更早版本的或建主题时的）。
- 清除反查：derive 事件被抹成骨架时 `title`、`title_by` 一并删掉，标题回落到更早的未清除来源或建主题标题。标题模型读着现标题写新标题，所以新事件的 `sessions` 并入现标题来源事件的 `sessions`，后代标题也能被清除追到；`retitle-*` 运行报告里受影响主题的 `old`、`title`、`reason` 和问题行一并抹掉。
- 总结提示词在 `src/summary.ts`（逐字固定），模型和标题共用 `<home>/knowledge.json`；单句 ≤200 字、非空、cites 非空且都对应成员、正文不含 `m数字`；不过重试一次，再不过不写总结。交给总结模型的成员 = 有效成员去掉 `trustOf === "user"`，不到 3 条不调用。
- 后台排空出新版时标题和总结用 `Promise.all` 同时调，一边失败不影响另一边（总结失败照常写新版、没有总结），两次调用都记当日用量；租约、写前复核沿用标题。
- `ab knowledge --summarize [--project <名>] [--limit N] [--concurrency N] [--dry-run] [--json]`：处理不脏、可总结成员 ≥3、且没有总结或模型/提示词版本不同、有句子已失效或当前总结版本有被判 `wrong` 的依据的主题；脏主题跳过留给后台。写核对形状的总结事件（`points: null`、`of`、成员依赖 `sessions`、带运行 id `summarize-…`），`ab revert <run>` 整次撤销；运行报告不放总结正文。和 `--retitle` 共用 `runModelBatch` 循环。
- 清除反查会把依赖被清会话的 derive（含总结事件）抹成骨架，总结一起消失；清除时按 `prop_id` 一起删 `summary_checks` 行。
- 显示（方案 D）：`ab search 词` 默认页列最多 8 个主题（按命中里排名最靠前的成员排序），每个主题一行 `[th…] 标题（N 条）` 加 1 句最贴的总结（依据里命中排名最高的那句，`SEARCH_THEME_LINES = 1`，提示类也可选中）和 `[依据短 id]`，来源是原句的句尾标「（原句）」，这句正文最多 `SEARCH_THEME_CHARS = 100` 字（超过截到 100 字加「…」，只截正文，警示、依据编号和原句标完整）；没归主题的命中最多 4 条原句；标题行带固定说明「总结是模型写的，方括号里是依据，拿不准就 ab get 打开」；冲突、待确认纠正、与代码不符沿用现有标记。带 `--kind` 或 `--archived` 照旧列条目。`ab get th…` 默认给标题、句子和依据编号，最多 `THEME_OPEN_LINES = 5` 句（用户确认过的原句在最前、永远不截，超过 5 条全给），截掉时末尾一行 `还有 N 句：ab get th… --expand`；`--expand` 给全部句子加成员原句。搜索页和 `ab get th…` 的总结句依据条目挂了「有更新」标记且同一句没引用那条新条目时，句尾警示加「有更新，以 [新编号] 为准」，已引用新条目的不加。搜索页主题提示语写「看更多」。`ab search` 默认页与 `ab get th…` 的记账：打印原句的条目记 `search`/`get`，给出总结或提示句时依据条目各记一行 `summary`，没打印的不记；`lifecycle.ts` 的采纳与注入次数统计排除 `path='summary'`，引用扫描取交付行时非 `summary` 优先再按时间取最近。
- 看准不准（方案 E）：新表 `summary_checks(event_id, prop_id, judge, verdict, ts)`，主键前三列。`ab knowledge --check-summaries --judge <模型> [--sample N] [--json]`（N 默认 30，条目数）：先抽近 30 天给出过的当前总结，再抽其余；跳过 `theme.dirty` 的主题（等后台重算后再抽）；同一版总结同一评判模型查过的不再抽；地址、密钥和 extraBody 用 `knowledge.json`，只换模型名，和写总结的模型同名就拒绝；可见内容是主题标题加全部总结句（不受 5 句上限，不含「还有 N 句」提示，也不含 `--expand` 的成员原句），原条目是主题里交给总结模型的成员；提示词在 `src/summary-check.ts` 逐字固定；判定写 `summary_checks`。被任一评判模型判 `wrong` 的条目只对 `summary_checks.event_id` 等于该主题当前 `knowledge.summary_event_id` 的那版总结有效：读时经 `summaryView` 把引用它的总结句按失效处理换成依据原句；总结重写成新版本后恢复显示新总结，历史抽查行留着不删、不影响别的主题。
- `ab inbox` 的知识更新显示新标题（只改标题不出新版，不进通知）；`ab brief` 的知识要点行只带「（主题 id）」下钻入口（本来就不显示标题）。
- `ab status` 加一行「知识标题: 近 7 天改标题 N 次，标题失败 M 次」（N+M ≥ 10 且失败率 > 20% 列进「要处理」）和「主题总结: 应有 A 个，已有 B 个；近 30 天给出 C 次，之后打开原条目 D%，引用 E%；抽查 F 条：够用 a / 要打开 b / 看不出 c / 说错 d」（抽查四种结果和说错的主题只数当前版本，即 `summary_checks.event_id` 对应当前 `summary_event_id` 的行，历史行不删也不计；说错的另起一行列主题编号；应有 = 去掉用户确认成员后还有 ≥3 条的主题，已有 = 其中有当前总结的）。

## 验证

- `verify.sh run` 的 `retitle` 步骤：`src/retitle.test.ts`（假模型只在边界）、`src/retitle-review.test.ts`（单 65 的复现改写）、`src/retitle-cli.test.ts`（真跑 ab 子进程 + 本机假网关）、`src/consolidate.test.ts`；`status.test.ts`、`purge-knowledge.test.ts` 各有一例。
- `verify.sh run` 的 `summary` 步骤：`src/summary.test.ts`（假模型跑真实 `runWork` 背景写总结/坏输出重试、读时六种判断与判 wrong 失效、`--summarize` 批量和撤销、标题/总结互不顶掉、钉回取被钉版本、清除后库文件无残留、`summary_checks` 按 prop_id 清除、`path='summary'` 不计入 lifecycle 采纳与注入次数）、`src/summary-cli.test.ts`（真跑 `ab knowledge --summarize` / `--check-summaries` / `ab revert` / search / get 子进程 + 本机假网关：同名评判拒绝、近 30 天给出优先、判 wrong 后回原句、同版同模型跳过）；`cli.test.ts` 覆盖搜索默认页与 `ab get` 精简/警示/展开，`telemetry.test.ts` 覆盖引用扫描优先非 summary 行，`status.test.ts` 覆盖主题总结行。
- 真模型端到端：`verify.sh retitle-live [--limit N]`（正式库只读复制 → `--retitle --limit 20` → inbox 前后一致 → search/get → revert 全部回到原标题且要点还在 → 再跑 → 归档 5 个主题的成员、`ab work --drain` 量到新版可读的耗时 → 清除一个改过标题主题的成员会话（ab get 和运行报告无残留）→ status → 全量估算）。Magpie 网关不通记 blocked（退出码 75），不降级。证据在 `~/.cache/verify-evidence/agentbrain/<时间>/retitle-live/`。
- 评测复测（上线一周后）用 `scripts/eval-knowledge.ts` 的 `report` / `judge-themes` / `pick-title` / `export-baseline`；归纳、拆分原型在提交 `3c30625`（`scripts/knowledge-prototype.ts`、旧 `src/consolidate.ts`），可复现。
