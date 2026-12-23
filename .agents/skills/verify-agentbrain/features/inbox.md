# ab inbox 与 brief 高信号待拍板展开

## Sub-features
- `ab inbox [项目名] [--all] [--kind stale|correction|synth|review|conflict|duplicate|rule] [--limit <n>] [--json]` 只读列出 7 类待用户拍板条目（6 类高信号加规则转正/疑似重复）
- 严格优先级：`stale` > `correction` > `synth` > `review` > `conflict`（含至少一条已确认的冲突对优先，其次最老在前）> `duplicate` > `rule`
- `rule`（规则转正）：够原来两种自动转正条件（干净未确认规则：跨会话印证 ≥2 个独立会话，或实盘采纳 ≥2 会话且 ≥1 个会话引用）的规则不再自动转正（后台抽取/关系合并遇到规则跨会话印证也只追加证据、不写 `confirm`），列进 inbox 按 `inject_log` 的 cited=1 引用次数降序排；处理为 `ab confirm` / `ab archive`；不进 `ab brief` 高信号块
- `correction` 只列用户确认过的旧条目的待确认纠正（模型建议替代已确认旧条目、主语已确认的也列）；旧条目不是用户确认的不进待确认纠正；处理是 `ab confirm` / `ab archive` 或 `ab relate --coexist` 不采纳
- 排除普通未确认 `extract`/`manual` 条目、已被 `superseded_draft` 替代的草稿，以及两端均为未确认自动抽取草稿（`origin === "extract"`）的后台草稿互撞冲突（仅保留涉及已确认或人工/收口条目的冲突）
- 作用域过滤对齐 `brief`（`--all` / `pm` 全库、项目目录全局 + 当前项目、未登记目录仅全局；按名查 `listProjects()` 不写 `projects` 表）
- 主会话 `ab brief`（`!worker`）附带前 `BRIEF_INBOX_MAX_ITEMS = 5` 条、总长 `<= BRIEF_INBOX_MAX_CHARS = 450` 的高信号展开（含已确认冲突，不含双未确认冲突），严守 `BRIEF_MAX_CHARS`、不挤死规则段、不计入 `used`/`inject_log`；生成该块时不计算规则转正统计
- `brief`（`conflictReminder` / `staleReminder`）与 `status` 待办行指向 `ab inbox --kind ...`

## How to get to it (user POV)
- `ab inbox` / `ab inbox <项目名>` / `ab inbox --all` 查看高信号待用户拍板清单
- `ab inbox --kind stale` / `--kind conflict` 等按类筛选，`--json` 给脚本消费
- 主会话 `ab brief` 直接查看最高优先级前 5 条与对应处理命令

## Driving it with verify.sh
- `verify.sh run` 中 `cli-inbox-*` 步骤使用独立隔离 `AB_HOME` / `AB_REGISTRY` / 临时 Git 仓库：
  - 写入普通未确认条目、`synth`（`origin: "auto"`）条目、含已确认冲突对与双未确认冲突对、一对含已确认条目的模型 duplicate 判定
  - 验证 `ab inbox --kind duplicate` 列出疑似重复双方和 `ab archive` 处理提示
  - 验证 `ab inbox --json` 排除普通未确认条目并按优先级排序
  - 验证 `ab inbox --kind conflict --limit 1` 与未建表项目查询不写库
  - 验证主会话 `ab brief` 展开 `synth` 与含已确认冲突、排除双未确认冲突、`brief --worker` 不展开
  - 回读 `store.db` 验证 `events`、`inject_log`、`prop_usage` 零增量

## Gotchas
- `ab inbox` 通过只读快照打开库（含 `-wal`/`-shm`），绝不写 `events`、`inject_log` 或 `projects`
- `ab status` 中「与代码不符 N 条（待用户核实）：ab verify ...」保留既有前缀，后附 `（ab inbox --kind stale 看清单）`
