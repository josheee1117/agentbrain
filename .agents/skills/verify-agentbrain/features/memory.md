# remember / search / get / correct

## Sub-features
- 显式记录记忆 (`ab remember --kind <rule|decision|pitfall|note> --text ... --summary ... [--confirmed] [--global] [--for-workers]`)
- 场景标签 (`ab remember ... --scene design,code` / `ab tag <id> --scene design,code|none`；四种 kind 都能打)，brief 按场景加载见 [scene.md](scene.md)
- 记忆纠正与替换 (`ab correct <id> --text ... --summary ... [--confirmed]`)：旧条目不是用户确认的、不是红线就直接变 `superseded`，不等新条目被确认，输出「已纠正 [新] 替代 [旧]: …」；旧条目是用户确认的或红线时旧条目仍有效，输出「已写下更正 [新]，旧条目 [旧] 是用户确认的/是红线，仍然有效；用户认可后 ab confirm [新] 才替代」，照旧等用户确认。新条目继承旧条目的项目、适用情形（trigger）、场景和主题，不继承正文与否掉的方案；归档新条目后旧条目恢复
- 混合检索 (`ab search <query> [--kind ...] [--project ...] [--archived]`)：默认页只列最多 8 个主题（按命中里排名最靠前的成员排序），每个主题一行标题加 1 句最贴的总结（依据里命中排名最高的那句）和方括号依据编号；没归主题的命中最多 4 条原句。原句标「（原句）」，有冲突、待确认纠正、与代码不符沿用现有标记；总结句依据里有挂了「有更新」标记的旧条目、且同一句没引用那条新条目时，句尾警示加「有更新，以 [新编号] 为准」；同一句已引用新条目的不加；总结句的依据里有范围外成员时换成范围内命中成员的原句，展示与记账共用这一份结果；带 `--kind` 或 `--archived` 时照旧列条目（前 8 条全文、第 9 至 16 条单行）。给出总结句时依据条目各记一行 `summary`，打印原句的条目记 `search`，没打印的不记
- 详情与关联查看 (`ab get <id 前缀>… [--expand]`)，一次可给多个编号，条目与主题编号（`th…`）可混用，重复的只出一次；找不到或前缀不唯一的编号在它的位置写一行说明，其余照常输出，最后退出码 1。条目默认只给编号行、原句、适用情形（触发/场景）、详情（正文）、可信状态（确认），以及到期、与代码不符、被替代、冲突、待确认纠正、疑似重复的警示和操作提示；同范围有更新的旧条目用「有更新，以 [新编号] 为准」标记（旧条目有效且不是用户确认的，同范围有有效新条目且这一对最新判定是模型判的 `supersedes` 就挂，多条取最新；新条目有没有确认、旧条目是否代码核对或印证/采纳转正、是不是同一题第二个目标都一样）；跨范围（全局/项目或两个项目）不挂标记、不隐藏，只在 `ab get <旧>` 默认页多一行「[新编号]（范围）有更新的说法：前 60 字」；打开新条目多一行「更新了 [旧编号]：旧内容前 60 字」；有项目的坑/事实/决定有效条目末尾多一行「用前先核对代码」提示（有代码依据：用 `citationStates` 逐条标「还在 / 已变」，沿用 `CITE_CHECK_BUDGET_MS` 时间预算，超时只列位置；没代码依据：与代码不符 →「上次核对和代码对不上，用前先读代码；」、证据不足（`inconclusive*`）→「核对过，没找到足够依据，用前先读代码；」、真没核对过 →「还没和代码核对过，用前先读代码；」，后半句不变；代码之外 `not_verifiable`、全局条目和规则不加这行），引用已变、从没核对过、证据不足或出错时放进现有 `verify_queue`（同一条不重复放，没有本地仓库的项目不入队）；来由（为什么、写入、来源、模型产出记录）、否掉的方案、原话、代码锚点与证据、所属主题、关联、近邻、当时对话放在 `--expand`，默认末尾一行写明 `--expand` 能看到什么（其后再接用前核对行）。主题 `ab get th…` 给标题、句子和依据编号，默认最多 `THEME_OPEN_LINES = 5` 句（顺序沿用 `summaryView`，用户确认过的原句在最前、永远不截，超过 5 条全给），截掉时末尾一行写 `还有 N 句：ab get th… --expand`，`--expand` 给全部句子加成员原句。搜索页主题提示语写「ab get <主题 id> 看更多」；关键词搜索默认页主题下面那句正文最多 `SEARCH_THEME_CHARS = 100` 字，超过截到 100 字加「…」，只截正文，警示、依据编号和「（原句）」照旧完整，`ab get th…`、`--expand` 和按编号打开的都给全文。展示待确认纠正、向量近邻与原始讨论出处
- 冲突按对双向列出，不混入待确认纠正。判定与归档恢复验收见 [conflicts.md](conflicts.md)。
- 生命周期操作包括 `ab confirm`、`ab archive [--reactivate]` 和 `ab guidance`。`ab tag --redline` 只接受用户确认的条目，最多 15 条有效红线。自动转正条目可用 `ab confirm` 更新为用户确认，再标红线。
- `ab lifecycle [--dry-run] [--json]` 应用或预览自动转正、按需降级和草稿归档。实盘采纳要求至少 1 个会话引用且引用或打开过的会话 ≥2。已确认机器条目的零采纳降级要求打开 `cite`。

## How to get to it (user POV)
- 用户明确要求记录某条结论时执行 `ab remember --confirmed ...`
- 检索相关知识执行 `ab search <关键词>`（默认页列主题标题、条数（成员数，标脏时带“更新中”）、最贴的一句总结及依据；没归主题的列原句。`--scene` 不再列主题：不带 `--kind` 只列用户确认的规则原句，其余种类报条数；见 [scene.md](scene.md)。主题详情 `ab get <主题 id>`）
- 查看某条记忆的来源背景与邻近关联执行 `ab get <id 前缀> [<id 前缀>…]`
- 纠正已被推翻的旧记忆执行 `ab correct <id> ...`

## Driving it with verify.sh
- `env AB_HOME="$AB_HOME" AGENTBRAIN_HOME="$AB_HOME" node src/cli.ts remember --kind rule --text "测试全局规范：验证先于声明完成" --summary "验证规范" --global --confirmed`
- `env AB_HOME="$AB_HOME" AGENTBRAIN_HOME="$AB_HOME" node src/cli.ts search "验证规范"`
- `env AB_HOME="$AB_HOME" AGENTBRAIN_HOME="$AB_HOME" node src/cli.ts get <id>`
- `env AB_HOME="$AB_HOME" AGENTBRAIN_HOME="$AB_HOME" node src/cli.ts get <id>`（先往库里补一条带 `model` / `prompt_version` 的 `evidence` 事件），输出里的「模型产出记录」按事件列 `追加证据: <模型>，提示词版本 <版本>`
- `env AB_HOME="$AB_HOME" ... node src/cli.ts correct <id> --text ... --summary ... --confirmed`，再用 `get` 确认旧条目显示「（已被替代）」
- `env AB_HOME="$AB_HOME" ... node src/cli.ts archive <id>` / `archive <id> --reactivate`，`get` 相应出现、消失「（已归档）」
- `env AB_HOME="$AB_HOME" ... node src/cli.ts guidance <id>`，再用 `recall --hook` 确认出现在 `<agentbrain-prefs>`；`guidance <id> --off` 后消失
- Proof: remember 成功写入并投影至 L2，search 返回匹配条目，get 返回该条目正文与元数据；模型产出段的 kind 标签为 抽取 / 追加证据 / 关系判定 / 代码核验，缺字段显示「未记录」

## Gotchas
- agent 未带 `--confirmed` 的 remember 照常写入并生效（state=active），只标"未确认"：search 能看到（带 `[未确认]`），不进 brief，用户 `ab confirm` 后才进 brief；没争议的坑/规则/决定按 §21 2026-10-14 的规矩进每轮召回（每轮最多 1 条，标"未确认"）
- 2026-10-22 起没有候选区（§8.8）：`ab stage`、`ab audit agent-remember`、`ab remember --direct` 都已删除；旧库里的候选条目升级后就是有效的未确认条目
- 纯向量通道依赖 embedding API key，无 key 时自动降级为 FTS5 全文搜索
- 这一段按条件出现：手工 `ab remember` 的条目没有它；旧库缺字段的抽取条目、`ab curate --apply` 改写的条目有它但值显示「未记录」（不补造，§8.10）
- 提示词版本是实发系统提示词全文的 SHA-256 前 12 位；旧话题事件的 `topic.model` / `topic.prompt_version` 原样读出，不回填
- `ab get` 默认输出末尾有一行「更多用 ab get <id> --expand 看：来由、否掉的方案、原话、关联、近邻、当时对话」，有项目的有效坑/事实/决定再在其后加一行用前核对提示；原话、否掉的方案、锚点、模型产出记录、归属说明和所属主题都要 `--expand`
- 模型判出来的替代不改旧条目状态：抽取只写 `relation`（不再写 `body.supersedes`，`conflicts` 只记冲突）；投影把 `relation=supersedes` 当模型建议处理（`supersedes_by_relate`），确认新条目也不改旧条目状态。旧条目不进待确认纠正（用户确认过的照旧问）；旧条目有效且不是用户确认的，有同范围有效新条目且最新判定是模型 `supersedes` 就挂「有更新，以 [最新新编号] 为准」标记并沿用不进 brief/每轮提醒/到期清单的隐藏规则（旧条目是代码核对或印证/采纳转正、新条目已确认、同一题第二个目标都一样）；跨范围不挂标记不隐藏，只在 `ab get <旧>` 默认页提示；只有 `ab correct` 写下的更正直接替代没确认过、非红线的旧条目。历史事件里已有的 `body.supersedes` 不重新解释。`ab correct` 把 remember 与继承的 member 写在同一事务里，失败整体回滚。
- 引文核对逐条做（`citationStates`）：文件没了/片段不在是「已变」，commit 引文、超预算或读不了一律 `unchecked`（只列位置，不下结论）
- `inject_log` 的 `summary` 行只算送到过：`ab lifecycle` 的采纳与注入次数统计都排除它；引用扫描优先取非 `summary` 的交付行，再按时间取最近。`Store.used()` 在单个 Store 实例内按 `inject_log` 状态缓存（命令内只扫一次），`brief` 待确认块不算规则转正时跳过全库规则统计；全文索引版本升到 `4`（旧索引自动重建），`SCHEMA_VERSION` 不变
