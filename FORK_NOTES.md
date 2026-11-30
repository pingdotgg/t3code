# Fork: 每轮 token 消耗 / tps 显示

基于真实源码仓库 [pingdotgg/t3code](https://github.com/pingdotgg/t3code.git)（默认分支 `main`，基线 `2699c3e4`），
本地分支 `feat/per-turn-token-tps`。上一轮基于解包 `server.asar` 的补丁是闭源误判下的临时方案，这里全部重做。

## 改动

| 文件 | 说明 |
| --- | --- |
| `apps/web/src/lib/turnTokenStats.ts` | **新增**。`computeTurnTokenStats` / `buildTurnTokenStatsById` / `formatTurnTokenStats`。从后端已持久化的 `OrchestrationV2ProviderTurn.turnTokenUsage` + `startedAt`/`completedAt` 算出 input/output/cached/reasoning/子 agent 用量与 `tps = outputTokens ÷ 时长`；处理 `complete` / `partial` / `unavailable`、零或非法时长、脏数据。运行时零依赖（仅 type import）。 |
| `apps/web/src/components/chat/TurnTokenStatsBadge.tsx` | **新增**。`TurnTokenStatsByIdContext`（按 provider turn id 索引）+ 消息末尾的小徽标组件。 |
| `apps/web/src/components/chat/TimelineAssistantRows.tsx` | 在 `AssistantMessageMeta`（每条 assistant 回复末尾的 meta 行）里按 `projectedItem.item.providerTurnId` 查表并渲染徽标。 |
| `apps/web/src/components/ChatView.tsx` | `useMemo` 从 `serverProjection.providerTurns` 建索引，并在 `<ThreadTimeline>` 外提供 Context。 |
| `scripts/verify-turn-token-stats.mjs` | 独立单元测试（无需安装依赖）。 |

数据链路全部是仓库原有的：`packages/contracts/src/orchestrationV2.ts` 的
`OrchestrationV2ProviderTurn.turnTokenUsage`、`OrchestrationV2TurnItemBaseFields.providerTurnId`，
以及前端 `serverProjection.providerTurns`。

## 验证

```sh
node --experimental-strip-types --test scripts/verify-turn-token-stats.mjs
# 8/8 pass
```

仓库要求 `pnpm@12` + `node@26.13.1` + `vite-plus`，当前环境没有 `pnpm`、也没有 `node_modules`，
因此 `vp typecheck` / `vp test` / `vp build` 无法在此运行（见下方"限制"）。

## 完成 GitHub fork

当前 `gh` 2.106.0 已安装但**未登录**。已启动设备码登录，需要你打开
https://github.com/login/device 输入一次性码完成授权。之后：

```sh
cd C:\Users\zimuyi\AppData\Local\Temp\opencode\t3code-src
"C:\Program Files\GitHub CLI\gh.exe" auth status          # 确认已登录
"C:\Program Files\GitHub CLI\gh.exe" repo fork --remote-name myfork
git push myfork feat/per-turn-token-tps
```

`gh repo fork` 会在你的账号下创建 fork 并添加 remote；push 后即可开 PR。

## 限制

- `usageStatus: "unavailable"` 的轮次没有数值（取决于 agent 后端是否上报 usage）；`partial` 只显示已有字段。
- tps 用整轮墙钟时间，含工具调用等待，是"有效吞吐"而非纯解码速度。
- 徽标用技术标签（`tok/s`、`in`、`out`、`unavailable`），未接入 gt i18n；往正式 PR 合并前建议补翻译。
- 没有依赖安装，未跑仓库自带 typecheck / lint / build。
