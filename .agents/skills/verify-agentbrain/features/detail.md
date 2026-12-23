# 详情正文、否掉的方案、原话（§8.11.2/§8.11.4/§8.11.5）

## Sub-features
- 详情正文 (`ab remember/correct ... --body-file <文件>`)，决定 / 事实 / 坑能带，规则不能；≤40000 字
- 否掉的方案 (`ab remember/correct ... --alternative "<方案>::<否掉的原因>"`，可重复)，只有决定能带，≤5 项
- `ab get` 一次可给多个编号（条目与主题混用，重复只出一次）；找不到或前缀不唯一时在该位置写一行说明，其余照常输出、退出码 1；`--expand` 对每条都生效；`inject_log` 只记打印出来的条目
- `ab get` 默认只给编号行、原句、适用情形（触发/场景）、正文详情、确认（可信状态）和六类警示（到期、与代码不符、被替代、冲突、待确认纠正、疑似重复）；末尾一行写明 `--expand` 能看到什么。`--expand` 再给来由（写入、为什么、来源、模型产出记录）、否掉的方案（每项附它引用的原话）、全部原话（带角色和时间，没时间写"时间未知"）、代码锚点与证据、归属、所属主题、关联、近邻和当时对话
- `ab get --expand` 原对话不在时，先列库里存的原话，再说明原对话不可用
- `ab search` 默认页列主题最贴的一句（含依据编号）和没归主题的原句，不展开正文；带 `--kind` 或 `--archived` 时照旧列条目（一条一行，结尾提示展开）
- 写入口统一脱敏：text / why / body / alternatives 命中密钥时 CLI 报错退出 1，导入不写该字段并在报告里列出
- Pensieve 导入把 md 正文存成 body（不截断）；重导时旧条目缺 body 的追加 `detail` 事件补上，不换 id、不动确认状态/场景/关联

## How to get to it (user POV)
- 记录一条决定并带上详情：`ab remember --kind decision --text ... --summary ... --body-file notes.md --alternative "旧方案::为什么不采用"`
- 事后补详情：Pensieve 重导（`ab import pensieve <仓库目录>`）
- 只看库里的内容还原背景：`ab get <id 前缀> [<id 前缀>…] [--expand]`

## Driving it with verify.sh
- `verify.sh run` 的 `cli-detail-*` 步骤：`--body-file`/`--alternative` 写入 → `ab get` 显示正文和否掉的方案 → `ab search` 一行输出与展开提示 → 规则带正文被拒 → `correct` 不继承详情
- Proof: `cli-detail-get-body` / `cli-detail-get-alt` / `cli-detail-search-hint` / `cli-detail-rule-body` / `cli-detail-correct-nocopy-text` 全 pass

## 单测
- `src/store.test.ts`：投影（quote/said_at/body/alternatives/ExtraSource.evidence/旧数据缺省）、detail 补详情与不覆盖、入口校验（种类/长度/密钥/下标越界）、向量文本含 body
- `src/pensieve.test.ts`：md 正文映射成 body、代码块里的密钥不写 body 并进报告、重导只补 body 不换 id、源文件变了的照旧带 body
- `src/cli.test.ts`：remember/correct 参数、get 顺序与 `--expand` 原话回退、search 正文提示、抽取入口拒绝含密钥的条
- `src/review.test.ts`：带 body 或 alternatives 的条目跳过改写

## Gotchas
- body 只给决定 / 事实 / 坑：规则必须一行说清，`--body-file` 配 `--kind rule` 直接报错退出 1
- 手写没有原话可指，`--alternative` 的 evidence 缺省；抽取写入时 evidence 是本文 `evidence[]` 的下标，下标越界的项在写入口被丢掉，不丢整条
- `ab correct` 不继承旧条目的 body 和 alternatives（标题改了，详情照搬会自相矛盾），要沿用就显式重给；旧详情在旧条目的 `ab get` 里还在
- 带 body 或 alternatives 的未确认条目 `ab curate` 不改写，只记进报告，避免自动改写丢掉详情
- Pensieve 里被映射成规则的 maxim 不带 body（规则必须一行说清），所以它们的 md 正文不会进库
- 因密钥或超长没写进 body 的文档会列在导入报告里，这些仓库的 `.pensieve/` 不能删

- `ab search` 先列主题（单 41 / 单 52）：`--scene` 的主题按读时引用条目逐要点判（全部 active、全部在范围内、实时场景含该场景），全局主题不把别的项目的要点带进来，成员归档后重算前不列失效要点；清除留下的 0 要点空骨架不当上一版、不进知识更新，钉回版带旧版会话并被清除按 `pinned` 链抹掉。由 `src/knowledge-read.test.ts` 的 exp1–exp5 用例覆盖。
