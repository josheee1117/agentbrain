# ab work (后台自动抽取与代码核验)

## Sub-features
- 会话捕获与坐标登记 (`ab capture --hook`)，登记会话坐标与定位点，SessionEnd 异步拉起后台抽取
- Codex 压缩会话读时解析（§7.6）：`.jsonl.zst` 读取时解压、不迁移数据，解压前先查完整性（Node 对截断帧不报错），每次读都过准入
- 会话静置与结束抽取：基于 LLM（DashScope `qwen-plus`）提取候选命题，引文逐字核对，两次脱敏
- Claude 合成的用户轮：`readClaude` 只认 `turnOrigin === "host_synthetic"` 并给该轮标 `Turn.synthetic`（角色仍是 user、轮次保留）；`extract.ts` 证据校验把它与 worker 派活提示同按 `worker_prompt` 丢弃，同一会话后来 `human`/`sdk`/缺失来源的用户轮照常算证据。由 `src/transcript.test.ts`、`src/extract.test.ts`、`src/work.test.ts` 覆盖
- 代码只读核验与转正 (`ab work --sweep`)：只读检查代码仓库，验证未确认的坑与事实是否属实，对得上则自动转正
- 话题模式与断点续抽 (`ab work --session ... [--redo]`, `ab work --runs`, `ab work --undo`)
- 普通抽取窗口遇到非限流的 embedding 故障时，用 FTS 查近邻，按规范化标题和正文去重。有效候选入库后立即可搜，窗口完成。后一次 `ab work` 在服务恢复时补向量并继续关系判定。
- 额度限流自恢复：抽取、embedding、代码核验撞上 429/quota/rate limit 按 Retry-After 延后，不算失败尝试，额度恢复后接着做。单次延后最多 1 小时，历史上被写成几天后的 429 行也按延后满 1 小时算到期。单会话 hook 拉起的 `ab work` 顺带重试别的会话已到期的延后窗口
- 过期延后行退出：进度已越过 `to_anchor` 的 deferred 行标 `failed` / `superseded`（不删，到期由 prune 清）。清理在短写事务里复核租约并重读当前进度，旧进程被接管后恢复时不会误标别人的正常排队行；它不算抽取失败（`report.windows.failed`、`ab status` 的「失败」与 `status --line` 的 `work_failed` 都排除 `error_code='superseded'`，但「未完成原因」照常列出）。Codex 换了 transcript 文件、旧数字进度不在新文件里、且新文件第一轮 ordinal 更大时，从第一轮接着切，窗口 `from` 仍是旧进度
- 换文件后的重放不重记证据：用户编辑 Codex 旧消息也会换文件，新文件首轮会把已抽过的原话再送一遍。给已有条目追加来源时，同宿主同会话里 `quote_sha256` 已经记过的证据跳过；整条来源都跳掉就不写事件。跨会话同原话照常追加（那是印证，有意义）
- 话题模式的 `topic_cooldown:<host>` 判到期不查库：新版本写入已按 `MAX_DEFER_MS` 封顶一小时，截止时间比「现在 + 一小时」还远的只可能是旧版本未封顶的原值，按到期处理（`src/intake.ts` 的 `cooldownDue`）。不再按同宿主任意 429 行的 `MAX(updated_at)` 重新起算，别的会话的 429 挡不住已到期的历史冷却
- 模型产出留痕（§8.10）：普通抽取、一步式话题、重复追加证据、关系判定、代码核验写下的 L1 事件都带 `model` 与 `prompt_version`（实发系统提示词全文的 SHA-256 前 12 位），`ab get` 按事件逐条列出
- `ab work --sweep` 与 `ab lifecycle` 先对账，再应用四层生命周期。实盘采纳要求至少 1 个有真实会话坐标的会话在答复里引用过，且引用或主动读取过的会话 ≥2（只打开过 2 个会话不转正；同一个会话引用又打开只算 1 个）。`cite=on` 才允许零采纳降级，用户确认条目豁免。规则不自动转正（够原条件的列进 `ab inbox` 按引用次数排）；未确认的 `extract` 草稿没用过（只算 `ab get` 打开或 `cited=1` 引用，`prop_usage` 不参与）满 30 天归档，带用户原话、红线、替代过别人（`supersedes`）或有代码证据的不归档。

- 后台判定排空（A4，设计 §5.7"依赖实时维护的落地写法"）：手工 `ab remember` / `correct` / `confirm` / `archive` / `tag` 提交后记 `work_meta.work_requested_seq` 并在没有存活持有者时拉起分离的 `ab work --drain`；`--session`、`--sweep` 跑完原有处理后同样排空；持有者释放租约后再读标记；单进程墙钟上限 20 分钟，到上限留标记。`ab relate --backfill`、`ab scenes --backfill` 不触发。由 `verify.sh run` 的 `work-drain` 步骤覆盖
- 知识层读路径（B4，单 41，设计 §8.11.4 / §11.10）：`ab inbox` 多一段“知识更新”（最近 7 天出新版的主题，新增 / 去掉几个要点，`--json` 在 `knowledge_updates`）；`ab knowledge revert <主题 id>` 把主题钉回上一版（写 `derive` 事件，依据下次变化时后台自动重算，不是永久钉住）。由 `knowledge-read` 步骤覆盖
- 代码变更核验只在巡检里做（单 56，设计 §5.7）：`--sweep` 顺序是会话抽取 → 关系→主题→知识排空 → 变更扫描 → 核验（一次，最多 10 条，到排空截止时间为止）→ 引文刷新 → 生命周期 → prune；关系还有没判完的（出错或撞墙钟）时跳过生命周期并在 problems 里说明，待判草稿不被先归档，扫描与核验照做；关系判完、只是后面的主题或知识没做完，生命周期照跑；核验或生命周期真写了事件才补跑一次关系→主题→知识，同一次巡检里受影响主题出新 `derive`；`ab work --drain` 与 `--session` 不碰核验队列、不核验。时延表述是入队后下一次巡检（约 30 分钟）开始处理，每轮最多 10 条，积压按巡检轮次消化。核验和生命周期失租后旧进程写 0 条事件。由 `verify.sh run` 的 `verify-sweep` 步骤覆盖（`src/verify-sweep.test.ts`、`src/fix-recheck25.test.ts`）
- 主题与成员（B1，设计 §5.7"主题与成员"）：关系判定判空之后，同一租约里 `themePass` 给"已判过关系、`themed.input` 不等于当前输入或判过之后关系变了"的 active 条目归主题（后台只判新增或内容变更，`ab relate --backfill` 判出的存量留给 `ab themes --backfill`）（候选 = 有关系的邻居所在主题 ∪ 向量近邻所在主题），写 `member` 事件（join / leave，带模型、提示词版本、判定时的 `input`）；`ab themes --backfill [--project <名>] [--limit N] [--dry-run] [--json]` 是存量批量版，事件带运行 id，`ab revert <run>` 整次撤销。`ab get <主题 id>` 列标题、范围、成员，`ab get <条目>` 多一行"所属主题"。代码里的"主题"一律叫 theme，和 `topic.ts` 的话题（会话切段）无关。由 `verify.sh run` 的 `themes` 步骤覆盖
- 自动更新复审修复：规则跨会话印证不写 `confirm`（只追加证据，够条件进 `ab inbox --kind rule`）；抽取的 `conflicts`/`supersedes` 只写 `relation`，投影按模型建议处理，确认新条目不改旧条目状态；`ab correct` 的 remember 与继承主题同一事务；`ab verify --stale --limit N` 跳过缺仓库条目、取够能核的 N 条，模型失败记 `verify_attempts` 时间；`ab verify --changed --run` 只有 `holds` 也唤醒后台
- 知识版本（B2，设计 §5.7"知识版本（原句）"）：`themePass` 判空之后同一租约里 `knowledgePass` 给脏主题（没有知识、成员集合或成员 `fp` 与依据快照不同、重复分组变了）用成员原句重算，零模型；内容没变只写 `points: null` 的核对事件；批量运行建立、从没有过知识的存量主题后台不碰，留给 `ab knowledge --build`（`derive` 事件带运行 id，`ab revert` 整次撤销）。`ab get <主题>` 在成员之上列知识，标脏标“更新中”。
- 失败原因存库（§12.6.6）：`capture_windows.error_detail` 是 HTTP 状态码加脱敏后的上游报错；`ab work` 输出末尾有「出错明细」
- 钩子拉起的 `ab work --session` 输出追加到 `<AB_HOME>/work.log`（超过 5 MB 轮转一份）
- 窗口用完重试次数时，多于一轮且超过 8000 字就对半拆开重试（原窗口记 `failed/split`，不算失败）；401/403 和没配密钥一样延后不计次数
- 代码核验（§12.6.12）：「无法核验」只核一次；「证据不足」要等提交变了，再按 1、2、4、8 天退避。出错照旧下次重试。从没核过的排在重核前面

## How to get to it (user POV)
- 系统守护进程（如 launchd `agentbrain.work`）或宿主 SessionEnd 事件在后台自动调用 `ab work`
- 用户可手动运行 `ab work --sweep` 核验待定记忆，或通过 `ab work --dry-run` 预览积压情况

## Driving it with verify.sh
- `env AB_HOME="$AB_HOME" AGENTBRAIN_HOME="$AB_HOME" node src/cli.ts work --dry-run`
- `env AB_HOME="$AB_HOME" AGENTBRAIN_HOME="$AB_HOME" node src/cli.ts work --session opencode:ses_verify1 --dry-run`（verify.sh 里 `cli-opencode-work`）
- 压缩会话：隔离 HOME 放 `~/.codex/sessions/…/rollout-…-<id>.jsonl.zst`，`capture --hook --host codex` 不带 transcript 也能登记，`work --session codex:<id> --dry-run` 报出待处理窗口（verify.sh 里 `cli-codex-zst-capture`、`cli-codex-zst-work`，读时解压、不开盘缓存）
- `cli-citations-before-lifecycle` 在隔离库从转写回读一条引用，再用 SQLite 和投影核对两个 CLI 入口都保留了对应规则。
- B1 端到端（`themes` 步骤，`src/themes-cli.test.ts`）：隔离库写入邮箱 5 条夹具，跑 `ab relate --backfill`、`ab themes --backfill --dry-run --json`（待判 4、预计调用 1、零写库）、`ab themes --backfill --json`（新建主题 2、单成员主题 0、一条进两个主题）、`ab get <主题 id>`、`ab get <条目>`、`ab revert <run>`，撤销后 `ab get <主题 id>` 报"找不到主题"。真实模型的全库演练归数据线 M3，不在本技能里跑。
- 不卡住的判定（`themes` 步骤，`src/themes.test.ts`）：项目条目遇到后写入的全局条目时，全局条目看不到它，由项目条目自己当主语判关系，再判主题；旧关系记录没记内容指纹、近邻都是判过的后来者时，`ab themes --backfill` 直接判主题，水位线之前的后台不碰。
- B2 端到端（`knowledge` 步骤，`src/knowledge-cli.test.ts`）：隔离库写入邮箱 5 条夹具，跑 `relate --backfill`、`themes --backfill`，`ab knowledge --build --dry-run --json`（待处理 2、零写库）、`--build --json`（新版 2、要点 6、不调模型）、`ab get <主题>`（知识 3 个要点、条件逐条在、在成员列表之上）、`ab tag --on-demand` 后 `ab work --drain`（只写 1 条核对事件、模型调用数不变）、`ab revert <run>`（知识清空）。
- 真服务故障恢复验收。隔离 HOME、库和项目清单，配置实际抽取模型。把临时 `embedding.json` 指向本机未监听端口，执行 `ab capture --hook --host claude` 和 `ab work --session claude:<id>`。回读窗口为 `done`、L1 有本会话的新条目，`ab search --project` 立即搜到。恢复原 embedding 地址，再跑同一条 `ab work`，核对向量补齐、关系判定执行且窗口未重复抽取。`verify.sh run` 的离线校验不调用真实模型。

## Gotchas
- 手工写命令现在会在后台拉 `ab work --drain`：在隔离环境里跑 `ab remember` 等命令后，要等 `work_meta` 的 `work_requested_seq` 追平 `work_done_seq` 且租约放掉，再数行或拷库（模型没配时这个进程立即退出，标记留着）
- 会话一律写成 `host:<session_id>`，首个冒号之后整段都算 session id（子代理 id 带冒号也能用）；`capture` / `work --session` / `remember --from-worker` 各自的报错文案不同，都不接受未知宿主或空 id
- 真实的抽取沉淀依赖远程大模型 API key（`~/.agentbrain/extract.json`）；代码核验有 `verify.json` 就只用它（写法同 extract.json，写坏了报错、不退回），没有才用 `extract.json`；核验渠道登录失效（401/403）或限流时本轮停在第一条，条目留队
- 本地无真实 key 时真实模型调用受限，通过 `--dry-run` 验证调度与积压扫描逻辑。429 封顶、被越过的延后行退出、Codex 换文件后续切，都用 `src/work.test.ts` 覆盖。真实额度恢复未在本技能里跑
- 自动抽取和 agent 自记都直接写成有效的未确认条目（不再进候选区），代码核验转正或用户 confirm 才变已确认
- `.jsonl.zst` 只在 Codex 会话目录里被放行（§7.6）；Claude、Pi 的压缩文件照旧拒绝。全文解压上限 256 MB；开头只读压缩文件前 256 KB，与全文共用 256 MB 解压上限，按字节截取。坏文件不阻断扫描，缺失文件报 source_unavailable，进度不动。`--dry-run` 不写库，处理和来源展开不改登记路径。回归测试在 `src/transcript-file.test.ts` 和 `src/work.test.ts`。
- 模型产出段与版本口径只用单测覆盖（`src/prompt-version.test.ts` 用假 chat 跑真实的 `runWork` / `importPensieve` / `applyActions`，再调真实 `ab get`）。`ab work --dry-run` 不调模型，驱动不出这段，要看真实输出用 `ab get`
- `ab curate --apply` 改写的条目本次不带 `model` / `prompt_version`，`ab get` 显示「未记录」，属已知范围例外（§8.10）
- `extract.json` 可加 `extraBody`（对象，如 `{"reasoning_effort":"medium"}`）原样带进 chat 请求；写了非对象时 `ab status` / `ab doctor` 的「抽取模型」行显示「不可用（…/extract.json 的 extraBody 必须是对象）」
- 抽取请求不设超时（用户 2026-10-30）：租约过期由别的进程接管，写库前复核租约，不会重复写；因此挂住的 `ab work` 不会自己退，靠租约接管——这条只能在真实模型调用里观察，本技能不跑
- 话题一步式的 `prompt_version` 改成只 hash 实发的系统提示词（worker 说明在 user 消息里，不再混进 hash）；旧 `topic.prompt_version` 保留原口径，不回填
- `superseded` 只是窗口的 `error_code` 取值，没有新的窗口状态、事件类型或配置键；`WindowErrorCode` 类型把它和 `WorkError` 分开，状态栏统计靠 `error_code!='superseded'` 排除
- 重放去重的边界就三条：同一条目、同宿主同会话、同 `quote_sha256`。不解析 Codex 的 `history_base` / `edit_user_message`，`codexContinues` 的判定没改（只看首轮 ordinal 是否更大），去重放在 `admit` 里
- 关系判定覆盖（A2）：第 2 层判全部来源和确认状态的 active 条目，条件是水位（`work_meta.relate_watermark_seq`，第一次 `ab work` 时记下，之后不变）之后新写且没判过、或判过后内容（`relateInput`）变了；水位之前的存量不自动判。两端任一已确认的 duplicate 只记关系（不并入、不归档）；模型建议的 supersedes 不改旧条目状态，只给用户本人确认过的目标进 `pending_corrections`（其余不打扰用户）；用户 `ab relate` 裁决过的对不被模型覆盖。关系判定提示词由代码按 `said_at ?? ts` 写明先后（如「N 晚 3 天」「N 晚 2 小时」），批量与复核一致：互斥或同一件事且 N 更晚判 `supersedes`，看不出改口才判 `conflicts`。这一对最新判定是 `supersedes` 时，`relate.ts` 和 `curate.ts` 的合并拒绝并写理由。`ab get <新编号>` 多一行「更新了 [旧编号]：旧内容前 60 字」。覆盖由 `src/relate-coverage.test.ts` 的确定性假模型夹具验证，`verify.sh run` 的离线校验不调用真实模型。
- 批量回填并发（pm 单 39）：`ab scenes|relate|themes --backfill --concurrency N`（默认 4，关系回填和主题回填默认 2，上限 8）同时发多批、按批次顺序提交，结果与串行一致；某批模型出错只记 `errors`、其他批照常（此前整次停下）；`runs/<run>.json` 记 `concurrency`、`wallMs`，主题回填另记 `answered` / `invalidated`（提交前视图变了作废重判的条数）。测试靠手动放行的假模型，不 sleep；真实模型的耗时对照看任务卡汇报。
- 单 44 修复（修单 35/36 复审与 B2 向内审查）：关系复核改判 `unrelated`、失败降 `unsure` 带着被复核的目标写下（旧 duplicate 立刻被覆写；同题有未解的 `unsure` 时不清 `unreconciled`）；批量与复核在 `duplicate` / `supersedes` 间交叉改判降为 `unsure`；复核走备用渠道时 relate 事件记备用模型和 `RECHECK_PROMPT_VERSION`；`ab relate --backfill` 默认并发 2、失租时报告的调用数和 token 与 `work_budget` 一致；撤销建题运行后双主题、迁移条目回到待判；`ab themes --backfill` 失租仍写报告；`ab themes|knowledge --dry-run` 和 `ab inbox` 报错不留 `ab-*-ro-*` 快照；`derive` 核对事件带 `of`（撤销新版后不嫁接旧版）；`ab knowledge --build` 失租仍写报告、不查钥匙串；`ab revert --list` 对知识运行报"涉及 N 主题"；三个回填遇鉴权失败、限流、在途窗口全是传输失败就停发新批，调用数、token 与 `work_budget` 同口径，手工 `relate --coexist`、`curate --undo` 带 `--concurrency` 报错。用例在 `src/fix-review37.test.ts`、`src/fix-review37-knowledge.test.ts`（`verify.sh run` 的 `review37-fixes`）。
