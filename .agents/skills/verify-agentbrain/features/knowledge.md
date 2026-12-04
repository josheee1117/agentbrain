# 知识层与主题标题

## 范围

- 主题（theme）：一组讲同一件事的 L2 条目；知识版本 = derive 事件（`mode: "verbatim"`，要点是成员原句）。生成、早停、标脏、`ab knowledge --build`、`ab knowledge revert` 的细节读 `src/knowledge.ts`、`src/knowledge-build.ts`，测试 `src/knowledge.test.ts`、`src/knowledge-cli.test.ts`。
- 主题标题跟着成员走（单 63、65）：derive 事件可带 `title`（≤40 字）、`title_by`（模型、提示词版本）、`title_failed`（本来要换标题但模型失败）。只改标题不复制要点：`ab knowledge --retitle` 写核对形状的事件（`points: null`、`of` = 当前知识版本 id），要点、时间、钉回标记都留在版本上。`Theme.title` = 当前有效版本链里最近一个带 `title`、没被清除的事件的标题（版本本身，或 `of` 指向该版本的标题事件），没有就用建主题那条 join 的标题；钉回版没有标题时沿着 `pinned` 取那一版现在有效的标题。版本被撤销或清除，挂在它上面的标题一起失效。

## 行为

- 配置 `<AB_HOME>/knowledge.json`（baseUrl、model、keyService、可选 extraBody、timeoutMs 默认 300000、concurrency 默认 8）。**文件不存在 = 不改标题**，排空行为和没有这个功能时完全一样。提示词是 C1 评测过的整理（tidy）那一份（`src/consolidate.ts`，`src/consolidate.test.ts` 固定 sha256），只取 `title`，`split` 忽略。
- 排空（`ab work --drain`）里的知识步骤：一个脏主题算出来要出**新版**才调一次标题模型，只写核对事件的不调；模型调用在写事务外，写前重新算草稿，basis 和 groups 和快照不一致就丢弃（主题保持脏，下一轮再来）；模型失败或解析不过照常写原句新版、标题沿用、计一次标题失败（不进 problems）；剩余时间不够跑完一次调用（< timeoutMs）就不发起、也不写这个主题（保持脏）。
- `ab knowledge --retitle [--project <名>] [--limit N] [--concurrency N] [--dry-run] [--json]`：对已有知识的主题（不脏的也做）并发调模型（默认 8），每个结果回来就逐主题短事务提交（验租、写前复核成员 fp），写只改标题的核对事件（`points: null`、`of`、basis / groups 照当前版，`title` 换新，带运行 id `retitle-…`）；模型成功但标题没变也写（带 `title_by`，重跑据此跳过）；模型失败写 `title_failed` 事件（不带标题，重跑重试，`ab status` 的失败数算进去），报告落 `<AB_HOME>/runs/<run>.json`，`ab revert <run>` 整次撤销。重跑跳过已经用同一模型和提示词改过的主题；单次失败重试 1 次后记失败；失租停止派发，在飞的结果丢弃；有失败或丢弃（成员变了）时退出码非 0。排空和 `--retitle` 的标题调用都记进当日用量（只记录）。
- `ab knowledge revert`：上一版有标题就一起钉回，没有就不带（标题回到更早版本的或建主题时的）。
- 清除反查：derive 事件被抹成骨架时 `title`、`title_by` 一并删掉，标题回落到更早的未清除来源或建主题标题。标题模型读着现标题写新标题，所以新事件的 `sessions` 并入现标题来源事件的 `sessions`，后代标题也能被清除追到；`retitle-*` 运行报告里受影响主题的 `old`、`title`、`reason` 和问题行一并抹掉。
- `ab search` 先列的主题、`ab get <主题 id>`、`ab inbox` 的知识更新显示新标题（只改标题不出新版，不进通知）；`ab brief` 的知识要点行只带「（主题 id）」下钻入口（本来就不显示标题）。
- `ab status` 加一行「知识标题: 近 7 天改标题 N 次，标题失败 M 次」；N+M ≥ 10 且失败率 > 20% 列进「要处理」。

## 验证

- `verify.sh run` 的 `retitle` 步骤：`src/retitle.test.ts`（假模型只在边界）、`src/retitle-review.test.ts`（单 65 的复现改写）、`src/retitle-cli.test.ts`（真跑 ab 子进程 + 本机假网关）、`src/consolidate.test.ts`；`status.test.ts`、`purge-knowledge.test.ts` 各有一例。
- 真模型端到端：`verify.sh retitle-live [--limit N]`（正式库只读复制 → `--retitle --limit 20` → inbox 前后一致 → search/get → revert 全部回到原标题且要点还在 → 再跑 → 归档 5 个主题的成员、`ab work --drain` 量到新版可读的耗时 → 清除一个改过标题主题的成员会话（ab get 和运行报告无残留）→ status → 全量估算）。Magpie 网关不通记 blocked（退出码 75），不降级。证据在 `~/.cache/verify-evidence/agentbrain/<时间>/retitle-live/`。
- 评测复测（上线一周后）用 `scripts/eval-knowledge.ts` 的 `report` / `judge-themes` / `pick-title` / `export-baseline`；归纳、拆分原型在提交 `3c30625`（`scripts/knowledge-prototype.ts`、旧 `src/consolidate.ts`），可复现。
