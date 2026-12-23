# Stale 护栏与草稿退场

## 用户结果

用户确认或跨会话印证的 stale 条目仍注入，正文带 `[与代码不符@<短sha>，待用户核实]`。代码核验转正或未确认的 stale 条目不注入。`brief` 在固定预算内提示可见范围的待核实数量，`status` 报全库活跃待核实数量。

`ab confirm <id>` 清除 stale，并在能解析本地项目 HEAD 时，同事务记录 `verify_attempts` 并清理 `verify_queue`。旧 confirm 事件不清 stale。

`ab verify <id> [--ref <git-ref>]` 强制重核。`--ref` 只读目标提交树，不切分支或修改脏工作区。决定、待确认纠正和关系未判定的条目核出 verified 时只写代码证据和清 stale，不自动转正。撤销过自动转正的条目仍不保存新代码证据。规则、非 active 条目和全局记忆不能核验。非法 ref、缺仓库和模型 HTTP 错误只输出一行报错。证据不足在 `verify_attempts.outcome` 中从 `inconclusive:1` 递增。无模型配置明确报错。变更扫描见 [change-verify.md](change-verify.md)。

核验结论五选一：新增 `holds`（核心还成立，只是名字/行号/数值变了或代码已照它修好）清掉“与代码不符”、记下代码位置、不转正；`contradicted` 只在照这条做会做错或核心事实不成立时给。`ab verify --stale [--limit N]` 是一条显式命令（不自动开跑），按 `verify_attempts.at` 上次核对时间从早到晚（没核对过的最前，同时间按 seq）扫描带“与代码不符”标记的 active 项目条目，仓库路径与 HEAD 按项目只解析一次；缺仓库/无法解析 HEAD 的条目打印跳过且不占名额，取够 N 条能核的为止；模型失败用 `verify_attempts` 记错一次时间，下次排到后面；同时核 4 条（代码常量 `STALE_VERIFY_CONCURRENCY`），每条各自记录实际用到的模型名，一条失败不影响别的；`--limit N` 分批推进，核完的条目按新时间排到后面，连跑不重复；沿用项目工作区，不读分支历史；`--stale` 不能和 `--changed`、`--ref`、位置参数、`--json` 等同用，`--limit` 只配 `--stale`。`ab verify --changed --run` 只有 `holds` 也登记后台工作标记。

新建或更新归因：模型判出来的替代（`supersedes_by_relate`）不改旧条目状态；旧条目不是用户本人确认的就不进 `ab inbox`/`ab status` 待确认纠正，旧条目有效、有同范围有效新条目且这一对最新判定是模型判的 `supersedes` 就挂「有更新，以 [最新新编号] 为准」的 `superseded_draft` 标记（不进 brief 和每轮提醒）；新条目有没有确认、旧条目是不是代码核对或采纳/印证转正、是不是同一题里的第二个目标都一样，多条取最新；用户确认过的旧条目照旧问。跨范围（全局/项目或两个项目）不挂标记、不隐藏，只在 `ab get <旧>` 默认页加一行「[新编号]（范围）有更新的说法：前 60 字」。`ab correct` 写下的更正（origin manual、非模型关系判定）：旧条目不是用户确认的、不是红线就直接变 `superseded`，不等新条目被确认，输出「已纠正 [新] 替代 [旧]: …」；用户确认过的、红线旧条目照旧等用户定，输出「已写下更正 [新]，旧条目 [旧] 是用户确认的/是红线，仍然有效；用户认可后 ab confirm [新] 才替代」；归档该更正后旧条目恢复。

有 `superseded_draft` 标记的旧条目不进入召回、每轮条件提醒、brief 待确认数和到期清单，看板候选池同口径排除，搜索和详情仍能看到它。归档替代条目后旧条目恢复或回退到仍有效的最新新条目。用户确认条目不挂标记（照旧进待确认）；跨范围条目不挂标记。标记以最新关系判定为准：这一对已有更新的非替代判定（如 `refines`/`conflicts`）时不再从旧 `supersedes` 字段回填。`ab get <新>` 的「更新了 [旧]」按有效 `supersedes` 关系列出全部目标；看板旧条目详情带「有更新，以它为准」指向新条目。被有效更正替代的旧条目 `ab get` 提示「要恢复就归档那条更正：ab archive <更正>」，对它执行 `ab archive --reactivate` 拒绝并给同一条命令（退出码 1）。`ab get` 的 `ab verify <id>` 提示只在该条目真能核验（有项目、有效、非规则、非有更新、有本地仓库）时出现。

## 入口与证据

生产入口在 `src/l2.ts`、`src/visibility.ts`、`src/present.ts`、`src/brief.ts`、`src/recall.ts`、`src/expiry.ts`、`src/status.ts`、`src/codeverify.ts`、`src/cli.ts` 和 `src/work.ts`。

运行 `.agents/skills/verify-agentbrain/verify.sh run`。其中 `stale-guard` 执行 `node --test src/stale-guard.test.ts src/codeverify.test.ts`，`cli-stale-guard` 执行 `node --test --test-name-pattern="^ab-1" src/stale-cli.test.ts`。ab-1 与 ab-2 的顶层用例各有独立隔离环境。

- `stale-guard.test.ts` 断言四类来源、worker 与 pm 范围、注入日志、预算、旧事件兼容和草稿恢复。新增规则、归档、待确认纠正及未判定关系的自动转正边界；`holds` 清标记记位置不转正。真实 `runWork({ sweep: true })` 使用落盘 SQLite 和临时 Git 仓库，断言首次及已入队的退场草稿均不核验。三段替代链只认最终 active 的草稿，覆盖活跃竞争者回退及归档最终条目后恢复。
- `stale-cli.test.ts` 使用隔离 HOME、AB_HOME、AGENTBRAIN_HOME、AB_REGISTRY、临时 Git 仓库和本地模型替身。命令输出和数据库查询写入 `stale-guard/cli-e2e.log`，模型收到的工具输出写入 `stale-guard/mock-requests.json`。覆盖规则和归档拒绝、纠正和未判定关系不转正、错误不泄露堆栈、证据不足计数递增、`ab verify --stale [--limit N]` 当场重核并写 `holds`；独立顶层用例覆盖按上次核对时间分批（`--limit 3` 连跑两批不重复）、同时核 4 条（假模型每次等 1 秒，8 条约 2 秒完成）和每条记录实际模型名（主渠道失败走备用渠道）。`cli.test.ts` 覆盖有更新标记（新条确认/旧条代码或印证转正/第二目标/多条取最新/跨范围 get 行/用户确认照旧）与 `ab correct` 三种输出；`verify-sweep.test.ts` 夹具全部用假时钟、按 30 天过期。真实 `ab correct`、`get` 和 `search` 覆盖纠正直接替代、继承项目/触发/场景/主题与归档恢复。
- `codeverify.test.ts` 在另一分支的脏工作区读取目标 ref，检查中文路径、大小限制、符号链接、提交祖先和所有只读工具。

本地模型替身只证明调用接线、确定性证据核对和状态变化，不证明真实模型的判断准确率。变更扫描、每日 sweep、锚点和需求提炼不在本单验证范围。
