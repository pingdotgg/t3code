# 上游 Provider 适配追踪说明

本仓库现已转为独立演进分支，**不再全量合并 `pingdotgg/t3code` 上游提交**，仅按需参考并移植上游的 **Provider 适配变更**（如 Codex、Claude、Cursor / Grok Build、OpenCode、Pi、ACP Registry 及相关协议包）。

已移除的上游组件与提供商：

- 基础设施与官网站点：`infra/relay/`、`infra/task-cache/`、`apps/marketing/`、`packaging/aur/` 及上游官方发版/预览工作流。
- 不再维护的提供商：`kiro`、`fx`、`muse`（历史配置中的旧实例在契约层保持默认禁用，不影响启动）。
- 不再追踪官方 App Store iOS 客户端兼容。

## 查看上游 Provider 改动

```sh
./vp run sync:plan --fetch --since <上次查看的上游SHA>
./vp run sync:plan --since <SHA> --only provider
./vp run sync:plan --since <SHA> --json
```

脚本只读，不执行 `merge` 或 `cherry-pick`。规则位于 [`scripts/upstream-sync-rules.json`](../../scripts/upstream-sync-rules.json)，将上游提交分为三类：

| 分类       | 含义                                                 | 处理方式                          |
| ---------- | ---------------------------------------------------- | --------------------------------- |
| `provider` | 全部改动位于保留的 Provider 路径                     | 评估后按需移植或手动适配          |
| `mixed`    | 同时改动 Provider 路径与仓库其他区域                 | 仅审阅 `providerFiles` 并按需抽取 |
| `ignore`   | 与保留的 Provider 适配无关，或属于已退役的提供商路径 | 直接忽略                          |

## 保持 Provider 适配边界清晰

为了让后续移植上游 Provider 更新保持低成本，请守住两条约定：

1. **保持 `packages/provider-core` 契约与 `@t3tools/provider-*` 包结构兼容**：不随意重命名包名或破坏 `ProviderDriver` / `ProviderAdapter` 公共接口。
2. **适配器中的 fork 定制收口在 `Adapters/fork/`**：`ClaudeAdapter.ts` 与 `CodexAdapter.ts` 的 fork 专属逻辑（如 BYOK 隔离设置、Skills 调度、MCP 子智能体策略与连接校验）统一放在 [`apps/server/src/orchestration-v2/Adapters/fork/`](../../apps/server/src/orchestration-v2/Adapters/fork/)，适配器主文件仅保留最薄调用钩子，便于与上游 diff 对照。
