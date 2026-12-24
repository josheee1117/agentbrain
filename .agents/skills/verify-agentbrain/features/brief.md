# ab brief

## Sub-features
- 主会话开工记忆速览，展示全局规则与当前项目的坑
- 子代理模式 (`ab brief --worker`)，仅输出标记为 for_workers 的全局规则，排除未确认规则与项目坑，提示不写记忆
- 场景加载 (`ab brief --scene design,code,review,test`)：带场景的规则和坑不进通用段，一起进「场景规则与坑（<场景>）：」段；先列用户确认的规则原句（不受 8 条上限；全局的全列，每个项目最多 1000 字，放不下的在按需触发器行留线索），再用原 8 条 / 3000 字补其余条目，整段全文上限 7000 字，放不下的用户规则也写成线索、一条不丢，其余条目写明少了几条；决定和事实不进 brief；不带 `--scene` 的输出逐字不变，只多一行「场景条目：…」索引（按范围内全部种类计数，§11.10）。pm 目录且没指明项目时（含 `--worker --scene`），场景段只给全局规则，其他项目的规则一条不给，末尾一行写 `各项目自己的规则没列：<项目> N 条、…；用 ab brief <项目> --scene <场景> 看`（`--worker` 时带 `--worker`；只数该场景下用户确认的规则，含按需规则、不含坑，与 `ab search --scene` 同口径）；指明项目（位置参数）或在项目目录里给全局加该项目的，不给别的项目
- 知识要点（单 41，设计 §11.10"知识层读路径"）：全部引用都合格（主会话或 `--worker`、场景、已确认、非按需）的要点以 `- [条目短 ID] 原句（条件：…）（主题 thxxxxxx）` 一行出现并取代引用它的条目（行头是条目短 ID，采纳记录才对得上；红线规则不被要点挤掉），混了不合格依据的要点改交合格原文，按需条目经主题回流为 0；改按需标签立即生效。由 `verify.sh run` 的 `knowledge-read` 步骤覆盖（`src/knowledge-read.test.ts`）
- 冲突写 "与 [id] 冲突"，真正未确认的纠正写 "有待确认的纠正 [id]"。验收见 [conflicts.md](conflicts.md)。
- 智能预算控制，当条目总长超出字符上限时跳过整条条目，并在输出末尾提示使用 `ab search`

## How to get to it (user POV)
- 主会话开工第一步运行 `ab brief`
- 派发给子代理的任务提示词中运行 `ab brief --worker`
- 在 pm 主仓运行 `ab brief` 查看全局规则、pm 自身的坑和规则，以及各项目概况。

## Driving it with verify.sh
- `env AB_HOME="$AB_HOME" AGENTBRAIN_HOME="$AB_HOME" AB_REGISTRY="$AB_REGISTRY" node src/cli.ts brief`
- `env AB_HOME="$AB_HOME" AGENTBRAIN_HOME="$AB_HOME" AB_REGISTRY="$AB_REGISTRY" node src/cli.ts brief --worker`
- `env AB_HOME="$AB_HOME" AGENTBRAIN_HOME="$AB_HOME" AB_REGISTRY="$AB_REGISTRY" node src/cli.ts brief --worker --scene code`
- `cli-brief-pm` 断言 `scope="pm"`、全局规则与各项目概况，还核对 `--scene design` 只给全局规则并列出各项目未列条数，以及 `ab brief pm --scene design` 才带 pm 场景规则和动态触发器。

## Gotchas
- `ab brief` 待确认块已排除规则转正项，不再为它查询全库规则采纳统计；`Store.used()` 在命令内复用一份，看板整次生成共用同一份
- 超出预算时优先整条跳过，绝不硬截断句子结尾，末尾保留 search 建议行
- pm 主仓的各项目概况只占一行（`名字 坑/规则/决定`，只数已确认的），三项全为 0 的项目不列；省下的预算留给规则段（2000 字上限里逐行列 17 个项目曾挤到只剩 4 条规则）
- 未确认记忆不展示正文，仅以统计计数提醒
