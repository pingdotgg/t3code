# 局域网协作（LAN group）设计

本文件是四条并行开发线的共同依据。界面以原型为准：`C:\Users\a1823\.t3-folders\scratch\2026-11-27-t3code-fork-8c48039d\prototype-v2` 的 6 个页面（01 群聊、02 群看板、03 验收、04 个人 AI、05 设置与邀请、06 浏览器入群）。

## 1. 范围

- 群放在群主自己的 T3 Code 上；侧边栏单独一栏“局域网协作”；群页面顶部切换 聊天 / 群看板 / 设置与邀请。
- 群聊：回复、@人；被 @ 的人有未读数、@ 标记、消息高亮、系统通知。成员列表：人 在线/离线，AI 空闲/干活中/离线。
- 两种 AI：群 AI（群主电脑、群主账号）、某人的 AI（那人电脑、那人账号），同一套接单流程。AI 发的消息不叫醒别的 AI。
- @群AI 拆任务 → 聊天里出任务草稿 → 群主确认后放上群看板。AI 干活在聊天里只有一张会更新的进度卡片：开工 → 开合并请求（带检查状态）→ 等验收。
- 群看板沿用现有看板四列；卡片写交给谁、等哪个任务；验收是分给某个人的任务，在任务详情里“通过”或“退回并写原因”（原因交给干活的 AI）。
- 个人 AI 规则在“设置 → 个人 AI”设一次，对所有群生效：绑定在哪个项目干活；谁派的活不用我同意。群设置：复制邀请链接、移出成员、群 AI 绑定项目、谁能直接指挥群 AI。
- 局域网通信加密；桌面版自动信任群主证书；浏览器第一次点“继续访问”，填名字进群，只看到群页面。
- 不做：飞书、手机端、费用、圈选多条消息建卡、确认人字段、卡片讨论串、单独的“我的今日”页、决定和纪要、验收待复核、下班时间、逐条批准命令、群 AI 上限、免打扰和 @全体、群文件夹。

## 2. 可复用的现有代码

| 用途                 | 位置                                                                                                                                                                                                                                                              | 怎么用                                                                                                                         |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 新增 RPC             | `packages/contracts/src/rpc.ts`（`WS_METHODS`、`Rpc.make`、`WsRpcGroup`）；`apps/server/src/ws.ts`（`ServerWsRpcGroup.of` 里的 handler）；`apps/server/src/auth/RpcAuthorization.ts`（每个方法必须有权限）；`apps/server/src/observability/RpcInstrumentation.ts` | 本次已全部接好 `lanGroup.*` 九个方法                                                                                           |
| 服务组装             | `apps/server/src/orchestration-v2/runtimeLayer.ts` 的 `layerProduction`                                                                                                                                                                                           | 已加入 `lanGroup/layer.ts`，并提供 ProjectionStore、ProjectStore、TextGeneration、ThreadLaunch、ThreadManagement、Orchestrator |
| 建表                 | `apps/server/src/board/boardSchema.ts`（`CREATE TABLE IF NOT EXISTS` + `PRAGMA table_info` 补列），在服务 `make` 里 `yield* ensureXSchema`                                                                                                                        | 各线在自己目录里照做，表名统一 `lan_group_` 前缀                                                                               |
| 第二个监听端口       | `apps/server/src/cloud/CliTokenManager.ts:533`（`HttpRouter.serve` + `NodeHttpServer.layer`）；主服务 `server.ts:385`                                                                                                                                             | 群端口用 `node:https` 的 `createServer({ key, cert })` 照此搭；仓库里没有现成的 HTTPS 和证书库                                 |
| 网页静态资源         | `apps/server/src/http.ts:845` `layerStaticAndDevRoute`                                                                                                                                                                                                            | 群端口复用它给浏览器成员发网页                                                                                                 |
| 访客链接（同类先例） | `apps/server/src/guest/`（签名邀请、HttpOnly Cookie、只读视图、待批准消息）；`apps/web/src/guestPage.ts` 及其在 `__root.tsx`、`connection/runtime.ts`、`mainAppLocation.ts`、`appInit.tsx` 的特殊处理                                                             | 群的浏览器页已照这几处接好                                                                                                     |
| 签名凭证             | `apps/server/src/auth/PayloadSigner.ts`（`make(secretName)` → `sign`/`verify`）；`GuestShareService.ts:241-290` 的令牌写法                                                                                                                                        | 成员凭证、浏览器 Cookie                                                                                                        |
| 存密钥               | `apps/server/src/auth/ServerSecretStore.ts`（`get/set/create/getOrCreateRandom`）                                                                                                                                                                                 | 证书私钥、签名密钥                                                                                                             |
| 开会话干活           | `apps/server/src/board/BoardAutoAdvanceReactor.ts:286-319`：`ThreadLaunchService.launch({ commandId, projectId, workspaceStrategy: { type: "worktree", baseRef }, initialMessage, ... })`；`ThreadLaunchService.ts:1432` 按 `commandId` 去重                      | AI 接单开工；`commandId` 用任务和轮次算出，重复派送不重复开工                                                                  |
| 合并请求和检查       | 会话外壳 `linkedPullRequest` / `pullRequests[].snapshot.checksState`（`orchestrationV2.ts:514`、`threadPullRequest.ts:53`）；事件 `thread.pull-request-link-updated`、`thread.pull-request-synced`                                                                | 进度卡片的合并请求链接和检查状态                                                                                               |
| 一轮结束             | `Orchestrator.streamDomainEvents` 中 `run.updated` 且 `status === "completed"`（`IdleCompactionService.ts:135`）                                                                                                                                                  | 进度回报“等验收”                                                                                                               |
| 让模型出结构化结果   | `apps/server/src/board/BoardBrief.ts:216-223`（`generateTranscriptionPostProcessing` + 解析 JSON）                                                                                                                                                                | 群 AI 回复和拆任务草稿                                                                                                         |
| 看板外观             | `apps/web/src/components/board/`：`BOARD_COLUMN_ORDER`（`board.logic.ts:123`）、`useBoardColumnLabels.ts`、`BOARD_COLUMN_DOT`；组件绑定个人看板数据，不能直接复用                                                                                                 | 群看板仿照样式自建组件                                                                                                         |
| 系统通知             | `apps/web/src/components/ThreadNotificationCoordinator.tsx:205-230`（`new Notification`、点击跳转、窗口在前台时改用 toast）；`threadNotifications.ts` 的 `hasDesktopNotifications(mode)`                                                                          | 被 @ 的通知，遵守用户现有的通知开关                                                                                            |
| 设置页               | `routes/_chat.settings.*.tsx`、`components/settings/settingsSearch.ts`、`SettingsSidebarNav.tsx`                                                                                                                                                                  | 已加好“个人 AI”入口                                                                                                            |
| 文案翻译             | gt-react：组件里 `gt("English")` / `<T>`，组件外 `m(msg())`；`apps/web/src/i18n/translations/zh.json` 按哈希存中文                                                                                                                                                | 各线只写英文源文案，联调时统一生成目录并补中文                                                                                 |

## 3. 总体结构

```
群主电脑（T3 服务端）                         成员电脑（T3 服务端）           浏览器成员
┌───────────────────────────────┐            ┌────────────────────────┐
│ 群服务：群、成员、消息、事件日志 │◀── HTTPS ──│ 成员连接（固定证书指纹）│
│ 群看板：草稿、任务、验收         │    + WSS    │ 个人 AI 执行端          │
│ 群 AI：回复、拆草稿、执行端       │            └──────────▲─────────────┘
│ 群端口（单独端口，只放群功能）   │◀──────── HTTPS + Cookie ────────────────── 浏览器页
└──────────────▲────────────────┘                       │ 本机 RPC
               │ 本机 RPC                          成员自己的界面
         群主自己的界面
```

- 群数据只存在群主电脑。群主自己的界面通过本机 RPC 直接读写；桌面成员的界面也只连自己的 T3 服务端，由它连到群主（凭证、证书固定、断线补消息都在服务端），界面不直接碰群主。
- 浏览器成员打开群主群端口上的网页，直接用群协议，凭 HttpOnly Cookie。
- 群端口只提供群接口和网页，不提供任何现有的 T3 接口，所以群成员碰不到群主的私人会话、终端和文件。

服务端模块（`apps/server/src/lanGroup/`），按这个顺序组装（`lanGroup/layer.ts`），没有循环依赖：

1. `ports/LanGroupUplink.ts`（契约自带实现）：本机以成员身份给某个群发命令。群主线在启动时登记两条路：本机托管的群走本地分发，加入的群走成员连接。AI 线用它回报接单。
2. `LanGroupBus`（群主线）：群、成员、消息、事件日志与推送。
3. `LanGroupBoard`（看板线）：草稿、任务、依赖、验收，用 Bus 发布变化。
4. `LanGroupJobs`、`LanGroupAiChat`、`LanGroupPersonalAi`（AI 线）：派活、接单执行、群 AI 回复、个人 AI 设置。
5. `LanGroupClient`（群主线）：给本机界面的 RPC，及群端口、成员连接、命令分发。

## 4. 连接、加密、身份

- **群端口**：默认 3774，可配置；只监听局域网网卡，只接受私有网段来源。第一次建群时生成自签证书（ECDSA P-256 或 RSA 2048，有效期 10 年，主题备用名写本机局域网地址和主机名），私钥和证书存 ServerSecretStore。地址变了用同一把私钥重签，指纹不变。仓库里没有证书库，由群主线加依赖（例如 `selfsigned`）；只有群主线可以改 `package.json` 和 `pnpm-lock.yaml`。
- **邀请链接**：`https://<群主地址>:3774/lan-group/join#code=<邀请码>&fp=<证书 SHA-256 指纹>`（格式见 `formatLanGroupInviteUrl`/`parseLanGroupInviteUrl`）。邀请码和指纹放在 `#` 后面，不进服务器日志。邀请码 24 小时有效，群主可“重新生成”使旧链接作废；每次有人入群，群里出一条“某某加入了群”。
- **桌面成员入群**：在“加入群”对话框粘贴链接、填名字。本机服务端先按链接里的指纹校验证书（不匹配就拒绝，这就是“桌面版自动信任”），再用邀请码换取成员凭证（PayloadSigner 签名，含群、成员、凭证版本），存在本机表 `lan_group_links`。
- **浏览器成员入群**：打开链接，浏览器第一次提示证书不受信任，点“继续访问”；填名字后换取群专用 HttpOnly、Secure、SameSite=Strict 的 Cookie（`lanGroupSessionCookieName`）。写请求和 WSS 校验 Origin。浏览器成员没有个人 AI。
- **移出成员**：凭证版本作废、断开连接、给他发 `you.removed`。每个请求都按成员当前状态校验。
- **断线补消息**：群主每次变化写入事件日志（每群保留最近约 2000 条）。订阅时带上次收到的序号，日志够就补发，不够就发 `resync.required`，客户端重新取快照。命令带 `requestId`，重复的返回第一次的结果。

## 5. 数据与存储

都在现有 SQLite（`userdata/statev2.sqlite`），表名前缀 `lan_group_`，各线只建自己的表：

- 群主线：`lan_group_groups`、`lan_group_members`、`lan_group_messages`、`lan_group_events`、`lan_group_invites`、`lan_group_attachments`、`lan_group_requests`（命令去重）；成员侧 `lan_group_links`（加入的群：地址、指纹、凭证、成员号、名字）。
- 看板线：`lan_group_tasks`、`lan_group_drafts`。
- AI 线：群主侧 `lan_group_job_offers`（每个任务每一轮派给谁、到了哪一步）；执行侧 `lan_group_ai_jobs`（收到的活、状态、会话号）、`lan_group_ai_settings`。

数据结构全部在 `packages/contracts/src/lanGroup.ts`：成员、消息（`mentions`、`replyTo`、`card`）、草稿、任务（`assignee`、`waitsOn`、`reviews`、`round`、`progress`）、派活 `LanGroupJob`、快照、事件、命令、RPC 输入输出。

## 6. 接口

**群协议**（群端口，前缀 `/lan-group/v1`；桌面成员用 `Authorization: Bearer <凭证>`，浏览器用 Cookie）：

| 方法             | 路径                                | 说明                                                |
| ---------------- | ----------------------------------- | --------------------------------------------------- |
| POST             | `/join`                             | `LanGroupJoinRequest` → `LanGroupJoinResult`        |
| GET              | `/snapshot`                         | `LanGroupSnapshot`                                  |
| GET（WebSocket） | `/events?after=<seq>`               | 逐条 `LanGroupEventEnvelope`                        |
| POST             | `/command`                          | `LanGroupCommandEnvelope` → `LanGroupCommandResult` |
| GET              | `/attachments/<id>`                 | 截图等附件                                          |
| GET              | `/lan-group/join`、`/lan-group/app` | 浏览器页面（网页包）                                |

**命令谁能发**（群主线在分发处检查）：`message.send`、`read.mark` 所有成员；`draft.*`、`group.update`、`invite.renew`、`member.remove` 只有群主；`task.complete` 只有该任务交给的人；`review.pass/return` 只有验收任务交给的人；`ai.presence`、`job.decide`、`job.report`、`attachment.upload` 只有运行该 AI 的成员（群 AI 即群主）。

**本机 RPC**（界面 ↔ 自己的 T3 服务端，`lanGroup.*`）：`list`（流）、`create`、`join`、`leave`、`subscribe`（流：快照 → 事件，另有 `connection` 状态）、`command`、`personalAi.subscribe`（流）、`personalAi.update`、`personalAi.decide`。

## 7. 群看板规则（看板线）

- 群主确认草稿时，在一个事务里把草稿的任务全部落到看板，草稿标为已确认；之前不开工。
- 任务能开工：在“待办”，且 `waitsOn` 的任务都已“完成”。
- 人的任务：交给的人点“完成”即完成。
- AI 的任务：开工后“进行中”；AI 回报“等验收”时，如果有验收任务的 `reviews` 包含它，就进“待验收”，否则直接“完成”。
- 验收任务：等它 `waitsOn` 的任务（通常就是 `reviews`）。“通过”时验收任务和被验收的任务一起完成，下游放行；“退回”时被验收的 AI 任务回到“进行中”，`round + 1`，写上 `returnReason`，交给 AI 线重新派这一轮。
- 防止卡死：一个任务被验收任务 `reviews` 了，就不能再被其他非验收任务 `waitsOn`（确认草稿时校验，群 AI 拆任务时也按这个拆）。
- 旧轮次的回报一律忽略（`applyProgress` 比对 `round`）。
- 不复用个人看板的数据和 `blockerHolds`，群看板自己判断依赖。

## 8. AI 接单（AI 线）

1. **派活**（群主侧）：群主线每处理完一条命令都会调 `LanGroupJobs.offerReady(groupId)`。它取 `LanGroupBoard.readyAiTasks`，对每个任务的当前轮次只派一次：第一次派时在聊天里发一张进度卡片（`card: task-progress`，之后只更新任务，卡片跟着变）；群 AI 的活直接交给本机执行端；某人的 AI 的活用 `Bus.publish(job.offered, { to: 那个成员 })` 发给他的电脑。`baseBranch` 取它等的 AI 任务回报的分支。
2. **判断规则**（执行端，收到 `job.offered` 先落库再处理）：群 AI 看群设置的“谁能直接指挥群 AI”（群主总是可以）；个人 AI 看“谁派的活不用我同意”（按 群 + 成员 记录）。不在名单里的进“设置 → 个人 AI”的接单请求，并通知；拒绝则 `job.decide decline`，任务回到待办并显示“已拒绝”。没有绑定项目时一直等待。
3. **开工**：`ThreadLaunchService.launch`，`commandId = command:lan-group-job:<jobId>`（重复派送命中同一个启动记录），项目为绑定项目，`workspaceStrategy: { type: "worktree", baseRef: baseBranch ?? 默认分支 }`，权限模式用该项目新会话的默认值。提示词写任务、完成标准、退回原因，并要求提交、推送分支、开合并请求。
4. **回报**：盯这个会话：合并请求出现或检查状态变化 → `job.report pr-opened`（链接、标题、检查状态）；一轮结束 → `awaiting-review`（最后一条回复作摘要、分支、可选截图经 `attachment.upload`）；失败 → `failed`。群主侧 `LanGroupJobs.handleCommand` 交给 `LanGroupBoard.applyProgress`。
5. **退回**：同一任务的新一轮到了，如果执行端已有它的会话，就把退回原因作为新消息发进原会话接着干，不另开会话。
6. **AI 不叫醒 AI**：群主线只对作者是人的消息调用 `LanGroupAiChat.onHumanMessage`。
7. **群 AI 聊天**：被 @群AI 时，用近期消息和成员表让模型返回 `{ reply, draft? }`（照 BoardBrief 的写法），回复以群 AI 身份发出；有草稿就 `createDraft` 并发草稿卡片。不需要群主同意，因为草稿本身要群主确认才开工。
8. **@某人的 AI**：把这条消息直接变成一个交给那个 AI 的任务（`createTask`，`requestedBy` 为发消息的人），之后走同样的派活和规则。

## 9. 网页结构（`apps/web/src/lanGroup/`）

- `client/`（契约）：`LanGroupClient` 接口、`reduce.ts`（快照 + 事件 → 界面状态，含未读计算）、`fakeClient.ts`（原型数据）、`hooks.ts`（`useLanGroupList`、`useLanGroupView`、`sendLanGroupCommand`、`usePersonalAiState`，并选择用哪个客户端）。
- 假数据：地址加 `?lanGroupFake=1`，或 `localStorage["t3.lanGroup.fake"] = "1"`；用 `localStorage["t3.lanGroup.fakeAs"] = "lisi" | "xiaowang"` 切换身份（默认张三）。三条界面相关的线都靠它先开发，不等服务端。
- `slots.ts`（契约）：群页面引用群看板页签和卡片消息的组件属性。
- 已接好的入口：侧边栏 `Sidebar.tsx` 在看板链接后渲染 `LanGroupSidebarSection`；路由 `/lan-group/$groupId`（`_chat.lan-group.$groupId.tsx`）、浏览器页 `/lan-group/join` 与 `/lan-group/app`、设置页 `/settings/personal-ai`；`routeTree.gen.ts` 已生成；浏览器页不建环境连接、不显示外壳。
- 通知：被 @ 时遵守用户现有的通知开关（`notificationMode`）；窗口在前台时用应用内提示。

## 10. 四条线的分工

每条线在自己的 worktree 和分支里开发（`C:\Users\a1823\code\t3code-lan\<线名>`，分支 `feat/lan-group-<线名>`），只改下面列出的目录；需要别的线的东西时用接口和假数据。共同规则：

- 不改 `packages/contracts/src/lanGroup.ts`、`apps/server/src/lanGroup/ports/`、`apps/server/src/lanGroup/layer.ts`、`apps/web/src/lanGroup/client/`、`apps/web/src/lanGroup/slots.ts`，以及本次已改的现有文件。非改不可时只能给自己实现的端口加方法、给契约加可选字段，并在交付说明里逐条列出。
- 只有群主线可以加依赖（`apps/server/package.json`、`pnpm-lock.yaml`）。
- 界面文案只写英文源文案（`gt()`/`<T>`/`msg()`），不改翻译目录；联调时统一生成并补中文。
- 每条线自带测试，交付前类型检查（`effect-tsgo tsrs --noEmit`）和 `vp lint` 通过。

| 线              | 独占目录                                                                     | 交付                                                                                                                                                                                                                                                                                   |
| --------------- | ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ① 群主线 server | `apps/server/src/lanGroup/host/`（含 `layer.ts` 的 `layerBus`、`layerHost`） | Bus、群端口（TLS、证书、群协议、静态网页）、邀请与入群、成员凭证与移出、消息与 @ 与未读、事件日志与补发、命令分发与权限、成员侧连接（指纹固定、重连、转发给本机界面、收到 job 事件交给 `LanGroupJobs.receive`）、登记 Uplink 两条路、`ai.presence`、附件、本机 RPC（`LanGroupClient`） |
| ② 界面线 ui     | `apps/web/src/lanGroup/shell/`                                               | 照原型 01、05、06：侧边栏一栏（含创建群、加入群对话框）、群页面和页签、聊天（回复、@ 选择、高亮、通知）、成员列表、设置与邀请页、浏览器入群页和浏览器群页面；`rpcClient.ts`（走本机 `lanGroup.*` RPC，用主环境）和 `browserClient.ts`（同源群协议）                                    |
| ③ 看板线 board  | `apps/server/src/lanGroup/board/`、`apps/web/src/lanGroup/board/`            | 第 7 节规则和 `LanGroupBoard` 全部方法；群看板页签和右侧任务详情（照原型 02、03：交给谁、等哪个任务、步骤进度、合并请求与检查、截图、验收标准、通过 / 退回写原因）                                                                                                                     |
| ④ AI 线 ai      | `apps/server/src/lanGroup/ai/`、`apps/web/src/lanGroup/ai/`                  | 第 8 节全部；`LanGroupMessageCardView`（草稿卡片：群主可确认/放弃；进度卡片；成员进出提示）、`PersonalAiSettingsPage`（照原型 04）                                                                                                                                                     |

**交界处**：聊天页遇到 `message.card` 就渲染 AI 线的 `LanGroupMessageCardView`；群页面的群看板页签渲染看板线的 `LanGroupBoardTab`；进度卡片上的“查看”调 `onOpenTask`，切到群看板并打开该任务详情。服务端三条线只通过 `ports/` 互相调用。

## 11. 联调顺序

1. 合并四个分支，去掉占位实现（`notImplemented.ts`、`shell/unbuiltClient.ts`）。
2. 桌面成员和浏览器成员入群、移出、断线重连补消息。
3. @群AI 拆任务 → 草稿 → 群主确认 → 看板；依赖放行、验收通过与退回。
4. 两个本机 T3 服务（不同数据目录和端口）模拟两台电脑：群 AI 和某人的 AI 各干一个活，同一轮只开工一次，聊天里每个任务只有一张进度卡片，验收后才放行下游。
5. 生成翻译目录并补中文，打桌面安装包。

## 12. 与 Codex 独立方案的合并

两份方案在整体结构上一致：群数据和服务在群主电脑；桌面成员只连自己的服务端，由它连群主；浏览器直连群端口；邀请带证书指纹，桌面端固定指纹自动信任；成员凭证按群签发、可撤销；HTTPS 写请求 + WSS 事件 + 按序号补发 + 请求号去重；AI 在执行机上用独立代码副本和确定的启动命令号防重复开工；AI 的消息不触发派活；验收通过后才放行下游；界面通过同一个客户端接口切换真连接和假数据；共享入口在第一步一次接好。

采纳 Codex 的：浏览器用 HttpOnly Cookie 并校验来源；群端口只听局域网网卡、限制私有网段；地址变化时用原私钥重签证书；验收通过时连同被验收的任务一起完成；执行端收到派活先落库再开工；旧轮次的回报不生效；提醒浏览器“继续访问”只建立加密、无法确认对方就是群主。

没有采纳的，及理由：

- **独立的 SQLite 文件** → 沿用现有数据库、表名加前缀。看板和文件夹都是这样做的，不用再管第二个数据库连接和迁移。
- **个人 AI 名单按设备公钥识别人** → 按“群 + 成员号”识别。成员号由群主签发并校验，第一版不需要跨群认出同一个人，设置页按“小王（导出改造小组）”显示。
- **命令带期望版本号做并发控制** → 只用请求号去重。所有写入都由群主一处按群串行处理，看板操作也简单，冲突概率低。
- **群 AI 的聊天回复和拆草稿也要走审批** → 不审批。草稿本身要群主确认才开工，回复只花群主很少的模型额度。

需要使用者定：

- **邀请链接**：Codex 主张一次性、短时有效；本设计采用 24 小时内可多人使用、群主可随时重新生成作废，每次有人入群都在群里提示。原型里一个群只有一个“复制邀请链接”，一次性链接意味着每邀请一个人都要单独复制一次。

## 13. 风险与待实测

- Windows 防火墙首次会拦群端口；浏览器对自签证书的“继续访问”体验各家不同，Edge/Chrome 需实测。
- 独立代码副本只隔离代码目录，AI 进程能碰哪些文件仍由 Claude/Codex 自己的权限设置决定。
- 跨电脑接力依赖大家能访问同一个代码仓库远端，推不上去时下游拿不到前一个分支。
- 群主电脑休眠或关闭 T3 Code 时群不可用；已在成员电脑开工的活继续干，群主回来后补报。
- 群 AI 拆任务的质量取决于模型；草稿必须由群主确认，避免直接开工。
- 使用者当前把系统通知关了，被 @ 时只会看到侧边栏标记和应用内提示。
