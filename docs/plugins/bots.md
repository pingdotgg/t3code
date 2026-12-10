# Bot 与主题总线

Refresh 服务运行时，插件可通过 `activate(ctx)` 里的 `ctx.bus` 和 `ctx.bots` 使用主题总线和 Bot。`@t3tools/contracts` 导出 `PluginBotBus`、`PluginBots`、`TopicMessage` 和相关 Bot 类型。如果插件在激活时会调用这些能力，请在 Refresh 服务运行时安装或启用它。

## ctx.bus

- `publish(topic, payload, { dedupeKey? })` 校验主题和 JSON 负载，单条消息上限为 64 KB。来源为 `{ kind: "plugin", pluginId }`。同一插件、主题和去重键重复发布会返回首条消息。省略去重键时，宿主按规范化的 JSON 内容计算。
- `subscribe(topic, handler)` 只推送订阅后落库的消息，返回取消函数。处理函数可返回 Promise。抛出异常或 Promise 被拒绝时，宿主会记录警告，其他订阅者和后续消息仍照常处理。
- `read(topic, { afterSeq?, limit? })` 按 `seq` 升序读取历史，默认最多返回 100 条。插件可保存最后处理成功的 `seq`，重启后用 `afterSeq` 补读。

插件卸载、停用、进入安全模式或重新激活时，宿主会取消该次激活的全部订阅。Bot、Schedule、历史 Run 和已落库的消息会保留。

## ctx.bots

- `list()` 列出 Bot。`openConversation(botId)` 打开或复用原生 Bot 对话，返回 `{ threadId }`。
- `importTemplate(dir)` 将插件提供的 Template 目录复制到 Refresh，返回导入后的 manifest。插件卸载后仍可使用已导入的 Template。
- `create(input)` 从 Template 或手工配置创建 Bot，可在输入中配置 Schedule。新建的 Schedule 初始为停用。
- `setEnabled(botId, enabled)` 启停 Bot。`runNow(botId, input?)` 立即触发一轮 Run，返回当前的 Run。`getRun(runId)` 读取进度或终态。

这些方法沿用界面和 CLI 的 Bot 服务。`create` 和 `runNow` 记录来源 `{ kind: "plugin", pluginId }`。插件可管理已有 Bot。
