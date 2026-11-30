# recall-hook (宿主每轮钩子与上下文注入)

## Sub-features
- `ab recall --hook` 在首轮发送偏好。`cite=on` 时也发送引用说明。会话账本和转写共同判断是否已交付。后续轮次只在窄域高区分词命中时给 `ab get` 线索。
- 已提供的布尔 `worker` 优先，否则先读取规范转写中的身份。转写未落盘时，首轮偏好按当前提问判断子代理。会话状态仍保留身份待定 `null`。
- 文本检索保留：`ab recall <文本>` 仍支持按关键词和向量召回记忆（供手动查或对照评测使用）
- 钩子由 Claude Code、Codex、Pi、opencode 和 agy 调用。
- 结果格式化输出：生成 `<agentbrain-recall>` 与 `<agentbrain-prefs>` 注入块，不再输出 `want_count`
- 容灾与静默退出机制：未命中、超时或内部异常时自动接住，以退出码 0 静默退出，绝不阻断宿主正常对话

## How to get to it (user POV)
- 用户在宿主（Claude Code、Pi、Codex）中发送消息时，宿主钩子自动以 stdin 管道调用 `ab recall --hook`，将常驻偏好与按需查询提醒注入系统提示或上下文区

## Driving it with verify.sh
- `printf '{"prompt":"验证规范","cwd":"%s"}\n' "$REPO" | env AB_HOME="$AB_HOME" AGENTBRAIN_HOME="$AB_HOME" AB_REGISTRY="$AB_REGISTRY" node src/cli.ts recall --hook`
- `cli-recall-first-turn` 首次调用前确认 Pi、Claude 转写不存在。核对首轮偏好和引用说明，写入首轮消息后核对静默，以及 SQLite 中后续 `cite=0`。超长首行和 Claude 合成错误也走真实 CLI。

## Gotchas
- 钩子内部必须自我 swallow 异常，异常逃逸会导致宿主阻断，因此必须保证 exit code 0
- Pi 扩展的异步回调（状态栏刷新）拿到的 ctx 可能在 newSession / reload 后失效，读 sessionManager 要包 try/catch，否则整个 Pi 进程崩掉
- 钩子不再自动检索历史坑与规则；模型遇到陌生模块、踩坑或需查历史决定时，由模型主动调用 `ab search` 或 `ab get` 查询
- 斜杠命令（以 `/` 开头）与审稿子进程环境下钩子静默不输出
