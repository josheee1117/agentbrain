# 场景标签与按需路由（scene）

## Sub-features
- 条目按四场景打标签：`design`（设计）/ `code`（开发）/ `test`（测试）/ `review`，可多选；空表示不分场景（设计 §11.10）。2026-12-01 起规则、坑、决定、事实四种 kind 都能打（原来只有规则能打）
- 写入与修改：`ab remember --kind <rule|pitfall|decision|note> --scene design,code ...`，`ab tag <id 前缀> --scene design,code,test|none`（整组替换，`none` 清空）；抽取、`ab work` 入库、`ab synthesize` 收口对四种 kind 都保留模型给的场景
- 按需加载降级：`ab tag <id 前缀> --on-demand`（恢复用 `--no-on-demand`）将低频情境规则移出 `brief` 自动注入，保留在 `ab search` / `ab search --scene`（标 `[按需]`）
- 开工渐进式披露：`ab brief --scene code`（子代理通用全局段上限 8 条）在「场景规则与坑」段按专属性优先 `(a.scenes.length - b.scenes.length) || (b.seq - a.seq)` 最多注入 `8` 条（3000 字预算），收范围内带该场景的已确认规则和坑（决定和事实本来不进 brief，带场景后也不进），附各场景 `按需触发器` 提示何时主动跑 `ab search`；不带 `--scene` 时只输出一行「场景条目：…」索引（按范围内全部种类计数）
- 互补误报冲突解除与噪音巡检：`ab relate <id1> <id2> --coexist|--refines [--reason ...]` 显式写入人工共存/补充关系覆盖关系判定误报冲突；`ab inbox --noise [--json]` 只读列出近 30 天高注入低引用规则
- 按场景列举：`ab search --scene code` 直接遍历投影列出范围内该场景的全部条目（四种 kind，含 `[未确认]` 与 `[按需]` 标记；全文、seq 倒序），不走混合检索；配 `--kind <种类>` 再按种类筛
- 互斥与继承：带场景的条目不能标成常驻偏好（`ab guidance`、`ab tag --scene`，四种 kind 同样检查）；`ab correct`、`ab curate` 改写与 Pensieve 重导复制旧条目的场景，`ab correct` 同步继承 `on_demand`

## How to get to it (user POV)
- 主会话写方案前：`ab search --scene design`；测试设计前：`ab search --scene test`；验收 review 前：`ab search --scene review`
- 被派活的子代理开工：`tools/dispatch` 按派活单类别自动加 `ab brief --worker --scene code|test|review|design,review`
- 改场景或转按需：`ab tag <id 前缀> --scene test`、`ab tag <id 前缀> --on-demand`；解误报冲突：`ab relate <id1> <id2> --coexist`

## Driving it with verify.sh
- `node --test src/truth-jit.test.ts` + `src/scene.test.ts`
- `env AB_HOME="$AB_HOME" ... node src/cli.ts remember --confirmed --global --for-workers --kind rule --text "..." --summary "..." --scene design`
- `env AB_HOME="$AB_HOME" ... node src/cli.ts tag <id> --scene design,code`
- `env AB_HOME="$AB_HOME" ... node src/cli.ts brief`（无场景：只有「场景条目：…」索引行，带场景的正文不出现）
- `env AB_HOME="$AB_HOME" ... node src/cli.ts brief --worker --scene code`（含该条与按需触发器，头标签 `worker scene="code"`，段名「场景规则与坑（开发）：」）
- `env AB_HOME="$AB_HOME" ... node src/cli.ts remember --confirmed --kind pitfall --scene test ...` + `brief --scene test`（坑进场景段、不在通用段）
- `env AB_HOME="$AB_HOME" ... node src/cli.ts remember --confirmed --kind decision --scene test ...` + `brief --scene test`（决定不进 brief）
- `env AB_HOME="$AB_HOME" ... node src/cli.ts search --scene code`、`search --scene test --kind pitfall`
- `env AB_HOME="$AB_HOME" ... node src/cli.ts scenes --backfill --dry-run --json`（S2：只报待判数，零写库、不建 `runs/`）；`scenes` 不带 `--backfill` 退出 1。真实模型回填不在隔离环境跑，用正式库副本的 `AB_HOME`（见 `src/scene-backfill.test.ts` 的假模型单测与设计 §11.10.2）
- 修复 22（`src/fix-s2-review.test.ts`，随 `npm test` 跑）：空场景条目也写 `tag { scenes: [], run }`；待判只认库里未撤销的 `scenes-*` 运行写的 tag 事件，`ab backup` → 回填 → `ab restore`、删 `runs/`、报告截断都不影响待判数；全空场景运行 `ab revert` 撤得掉。真实 CLI 复现用正式库副本加本地假模型服务：`--dry-run` 待判数 → `backup` → 回填 → `restore` → `--dry-run`，数字必须回到回填前。
- Proof: 四场景合法校验（未知值报 `必须是 design|code|test|review`，未知 `--kind` 退出 1）；`≤8` 条专属性优先截断与触发器；`--on-demand` 不进 `brief` 但进 `search`；坑和规则同段、决定和事实只进索引行与 `search`；`ab relate --coexist|--refines` 消除冲突对；`inbox --noise` 零写库

## Gotchas
- 取值只在 CLI 边界校验，内部只用 `Scene[]`；`--scene none` 只对 `ab tag` 有效
- 场景不再限规则：旧断言「`--scene` 只能用于规则」已删；存量条目的场景由数据线 M1 用 `ab scenes --backfill` 回填（S2 已交付命令，正式库上由数据线跑）
- brief 不读环境变量定场景：场景只来自 `--scene` 参数
- 先定范围再筛场景：项目目录 / 显式项目名取全局 + 本项目；pm 目录与未登记目录只取全局；`--worker` 时全局规则要求 `for_workers` 且上限 8 条
- `markUsed` / `inject_log` 只记最终实际注入的 id
