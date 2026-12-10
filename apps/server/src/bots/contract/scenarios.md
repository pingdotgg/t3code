# DD-778 M2 场景索引

[DD-778 的 Testing Decisions](https://linear.app/erplus/issue/DD-778) 定义 S1–S22 的预期。这里登记逐票归属和共享检查入口。

| 票     | 场景                                       | 共享入口                                                     |
| ------ | ------------------------------------------ | ------------------------------------------------------------ |
| DD-779 | 合同桩、首次启动、CLI 与 MCP 发现、侧栏 n1 | `services.test.ts`、`entrypoints.test.ts`、M1a/M1c 插件检查  |
| DD-780 | S1、S2、S15                                | BotRegistry、TemplateLoader、parseCredentialRef、隔离 Web    |
| DD-781 | S10（总线主责）、S12、S17（总线项）        | TopicBus、CLI/MCP emit                                       |
| DD-782 | S3、S4、S5、S6、S11、S17、S18（Run 数据）  | BotRunService、Agent 环境、CLI Run 回执与触发                |
| DD-783 | S19                                        | BotConversations、Bot 主目录、首轮引导、删除后只读与闲置清理 |
| DD-784 | S7、S8、S9、S18（页面主责）                | BotRunService、Schedule 与运行列表                           |
| DD-785 | S20、S21                                   | BotThreadGuard、现有会话 MCP 工具                            |
| DD-786 | S13、S17（主责）                           | BuiltInDesk、CLI probe                                       |
| DD-787 | S14、S22                                   | BuiltInDesk、Inbox 和来源路由                                |
| DD-788 | S16、S10（插件读取与订阅）                 | 插件激活上下文                                               |

DD-786 的 S13 覆盖并发撤销、分页筛选和提交后的订阅通知。S17 的服务夹具使用真实消息总线与裁决表，分别验证全项通过和单独缺少记忆记录的输出。CLI 入口验证忙碌的 Probe 会报告失败项并以 1 退出。真实插件订阅接线由 DD-788 提供。

DD-780 在 `services.test.ts` 验证 S1 的定义、启停和实时列表，S2 的停用门槛、Run 历史与主目录保留，以及 S15 的引用名校验和 SQLite、日志读回。S15 的实际 Run 回执和 Agent 环境由 DD-782 的 Run 接线验收。

DD-782 在 `run/BotRunService.test.ts` 验证 S3、S4、S5、S6、S11 及 S17 的触发、成功收尾和拒收。S18 的运行列表按 `threadState` 读取会话状态：`opened` 可使用 `threadId` 打开会话，`not_started` 显示「未开线程」，`deleted` 保留原线程 ID 并显示「线程已删除」。

DD-784 在 `run/BotRunService.test.ts` 用 TestClock 和线程测试 Layer 验证 S7、S8、S9。S18 从隔离 Web 实例的 Bots 运行页签进入现有线程页，并在现有线程详情里打开 Lineage。

DD-785 在 `services.test.ts` 验证用户转交、发起重试与 Bot 身份，在 `entrypoints.test.ts` 用隔离 Replay 实例走 S20/S21。用真实 MCP 和用户 WebSocket 读回消息发送方、原生 Settled 状态、恢复后的历史与经手关系，以及越权拒绝、运行中禁止收起和普通会话回归。Web 从 Settled 打开会话并验证转交折叠行和恢复。

DD-787 在 `desk/inbox.test.ts` 验证 S14 的单次裁决、理由校验、实时待决定数和完整的宿主通知，以及 S22 的来源解析、权限、已删除状态和裁决不变量。`entrypoints.test.ts` 从 `refresh_bots` 读回 Inbox 列表。
