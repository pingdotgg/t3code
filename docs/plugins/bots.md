# Bot 与主题总线

`activate(ctx)` 中的 Bot 合同与插件合同一起从 `@t3tools/contracts` 导出。当前只提供接口，调用会得到 `BotNotImplementedError`。

## ctx.bus

`PluginBotBus` 声明主题的发布、历史读取和实时订阅。订阅接口返回取消函数；历史读取使用 `afterSeq` 游标。

## ctx.bots

`PluginBots` 声明 Bot 列出、Template 导入、创建、启停、打开对话、立即运行和读取 Run。合同保留创建者和触发来源供后续实施。
