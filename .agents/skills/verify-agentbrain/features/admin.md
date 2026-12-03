# 数据安全：purge / backup / restore / 库版本 / 权限

设计 §12.6.1–§12.6.5。代码在 `src/admin.ts`（编排、文件面）和 `src/store.ts`（事务）。

## Sub-features
- `ab backup [--list]`：`VACUUM INTO` 写到 `<AB_HOME>/backups/ab-backup-<时间>.db`（0600），写完核对完整性和事件数，只留最近 14 份自己命名的；`ab work --sweep` 距上次超过 24 小时自动做一次
- `ab restore <文件> --yes`：先核对备份，把现库另存成 `pre-restore-<时间>.db`，一个事务里换表内容，索引重建；现库里已声明清除的会话（声明内容在换表前取出、重放时带过去）对恢复出来的内容重做清除。不加 `--yes` 只预览
- `ab purge --session <宿主:会话id> [--drop-backups]`：只在终端里由人输入会话 id 前 8 位确认后执行；清 L1 正文（含关系另一端的理由、主题归属理由与标题、依赖它们的知识版本原句，见设计 §5.7“清除反查”）、统计表、全文索引与向量，两个库 `VACUUM` 加 WAL 截断，删 `view.html` 和该会话的调试文件，抹 `runs/` 报告里的理由和主题标题；逐面报告（成功 / 部分 / 失败 / 不在范围）
- 库版本号：`PRAGMA user_version`（现在是 1）。库比代码新时这个连接只读，写入报「库版本 N 比代码支持的 M 新，拒绝写入」
- 不认识的事件种类不改条目状态，计入 `ab status` 的「不认识的事件」
- 每条新事件带 `actor`（登录名）和 `machine`（主机名），`ab get` 的「写入」「确认」两行显示
- 数据目录和 `backups/` 0700，`store.db`、`index.db`、`work.log` 0600，每次打开库时收紧

## How to get to it (user POV)
- 备份和恢复：`ab backup`，`ab restore <文件> --yes`
- 用户发现某次会话把不该记的东西记进去了：自己在终端运行 `ab purge --session claude:<id>`

## Driving it with verify.sh
- `verify.sh run` 的 `cli-backup*`、`cli-restore*`、`cli-purge-refused`、`cli-admin-status`、`cli-admin-perms`、`cli-usage-scoped`
- `node --test src/admin.test.ts`：清除后两个库文件里搜不到明文、重跑不重复声明、恢复后已清除的内容不回来、库比代码新时拒绝写入
- `node --test src/fix-recheck53.test.ts`：旧事件近邻不截前 3、用户裁决不推断；`runs/` 读不了修好后重跑补清；旧版声明且有未抹旧关系时关系面报“部分”；备份→清除→恢复不误抹无关理由和用户裁决；幂等三场景（新版连清两次、孤立空主题 leave、骨架置空顺序）
- `node --test src/fix-recheck57.test.ts`（单 56 追加，修单 54 复审阻断 1）：同会话独占主题（有 / 无 derive）在 `runs/` 首次不可读、恢复权限后重跑清除，退出 0 且 `runs/themes-*.json`、`runs/knowledge-*.json` 无标题残留、`debug/theme-<id>.log` 被删，别会话主题标题不动；`collectDerives` 对声明里已清和本次命中的 `derive` 恢复 `themes` / `titleThemes`，`scrubRunReports` 先扫 `runs/themes-*.json` 把被清条目判定里 `created` 的主题 id 并入。
- 真 CLI 幂等验收（隔离副本，purge 要 pty）：① 清会话后 `relate` 里被抹理由在 `runs/*.json` 的残留为 0；② `ab backup` → `ab purge` → `ab restore --yes`，非空关系理由数只减被清相关的、用户裁决条数不变；③ `runs/*.json` 先 `chmod 000` 清一次（退出 2），恢复权限重跑退出 0 且残留 0；④ 同一会话连清两次都退出 0
- `node --test src/purge-knowledge.test.ts src/fix-review49.test.ts`：知识层清除反查（关系理由按展示候选、旧事件按近邻推断、归属理由与固定标题、连续清除两个会话后 `ab get` 不含第二个会话原句、旧版清除后补清、知识原句、按命中判定清运行报告、空主题 id、`ab get` / search / 回退、备份恢复重放）
- Proof: 备份日志有「已核对完整性」；恢复后搜不到备份之后写的条目；非终端下 purge 打印「没有执行：清除只能由人在终端里发起」且内容还在

## Gotchas
- 清除要走真执行路径得有终端。脚本里用 `script -q /dev/null node src/cli.ts purge --session <id>`，输入要晚几秒再送（等 readline 就绪），否则确认读不到
- 清除压实库文件需要独占：有别的进程正在读库时 WAL 截断不了，那一面报「失败」，等它们结束重跑同一条命令
- 清除碰不到手工复制的库副本和宿主的会话文件，只报告路径；`--drop-backups` 只删含这个会话正文的库副本
- 恢复不动库文件本身（事务内换表），别的进程开着也安全；但备份之后的写入会从现库消失，所以要先关掉其他会话
- 这次之前的旧代码不查版本号，仍会往新库写。版本保护从本版本起生效
