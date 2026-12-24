# ab status / doctor

## Sub-features
- 数据库摘要与 active 记忆计数 (`ab status`)
- 当前冲突对数、最老等待天数和期间注入行数，零冲突写 "冲突 0 对"。口径与副本验收见 [conflicts.md](conflicts.md)。
- 宿主与清单接线自检、向量与抽取模型连通诊断 (`ab doctor`)
- 单行 JSON 状态输出供宿主状态栏使用 (`ab status --line`)

- 最近 24 小时的有效钩子错误出现在「要处理」首条，列出总次数、宿主分布、最新错误与 `hook-errors.jsonl` 路径。AGY 的旧插件命令仍裸调 `node` 时也会告警。
- 开头是「要处理」清单（没有就写「要处理: 没有要处理的事」）：库比代码新、不认识的事件、抽取模型不可用、近 7 天失败窗口、备份缺失或超过 48 小时、代码有未提交文件、冲突、到期待复审、向量不可用、钩子漏登记
- `代码:` 提交号、分支、未提交文件数（只看 src、integrations、package.json）；`库:` 版本、事件数、不认识的事件数；`备份:` 最近一次和份数；`失败窗口:` 最近 5 个失败或延后窗口的时间、宿主、错误码、字数和原因
- 「主题总结: 应有 A 个，已有 B 个；近 30 天给出 C 次，之后打开原条目 D%，引用 E%；抽查 F 条：够用 a / 要打开 b / 看不出 c / 说错 d」：应有 = 去掉用户确认成员后还有 ≥3 条的有效主题，已有 = 其中有当前总结的；C 是近 30 天 `inject_log` 的 `path='summary'` 行数，D 是这些行之后同会话同条目出现 `get` 的比例，E 是之后出现引用的比例；F 是当前总结版本的 `summary_checks` 行数（`event_id` 等于某主题当前 `summary_event_id` 的行，四种结果之和）；有说错的另起一行列主题编号，只数当前版本判错且被当前总结句引用的主题，历史行不删也不计
- 孤立项目超过 3 个折成一行
- agy 的“要处理”只列用户能处理的（无法读取、冲突、零登记等）；缺元数据、目录已删、无工作区只出现在 `agy <根>:` 明细行，见 [agy-host.md](agy-host.md)

## How to get to it (user POV)
- CLI 执行 `ab status` 或 `ab doctor`，查看当前库容量、活跃条目数和宿主诊断
- 宿主状态栏（如 Pi 状态栏扩展）调用 `ab status --line`，输出 `{"review": 0, "work_failed": 0}` 等轻量结构

## Driving it with verify.sh
- `env AB_HOME="$AB_HOME" AGENTBRAIN_HOME="$AB_HOME" node src/cli.ts status`
- `env AB_HOME="$AB_HOME" AGENTBRAIN_HOME="$AB_HOME" node src/cli.ts status --line`
- Proof: 退出码 0，输出包含 active 计数和诊断行，`status --line` 输出合法的单行 JSON
- `cli-agy-gui-hook` 用缺失的 `AGENTBRAIN_AB` 触发真实钩子错误，回读账本并核对 `status`、`doctor` 的首条告警。隔离 HOME 中安装一份旧清单，核对裸 `node` 告警。

## Gotchas
- 空库输出 "active: 无" 属于预期状态
- 未配置 embedding.json 时 status 会如实诊断向量不可用，系统自动降级为纯全文检索
- 有 `verify.json`（核对代码单独配模型）时多一行「核验模型: …」，写坏了进「要处理」；没有这份就不出这一行
- 「抽取模型」行的三种状态：正常打印 `<模型> @ <主机>（key: 钥匙串 <service>）`；`extract.json` 不存在或不是合法 JSON 时打「不可用（<错误>）」；`extraBody` 不是对象时也在这里报「extraBody 必须是对象」，不另外报错
- 固定统计行的一条已验证口径：`关系未判定积压（§9.4.4）` 计数状态有效（active）且 `unreconciled` 的条目；`到期待复审` 只算未确认条目，计时起点取「来源时间」与「最近一次被注入」中较晚的那个（来源时间 = `said_at`，没有就用来源会话开始时间，再没有才用写入时间），过期不会自动归档，要 `ab review --archive`
