# 局域网协作第二轮：分工与接口

本文件留作第二轮的分工记录；做完后的结果和规则以 `lan-group-design.md` 第 14 节为准。

需求和取舍见 `lan-group-design.md`（第一轮）和本文件。四条线从同一个提交（`feat/lan-group-round2` 上“接口先行”的提交）分出，各在自己的 worktree 里做，只改自己名下的文件；要改别人名下的文件或接口，先在交接里写清楚，由合并的人处理。

## 已经定好的接口（不要改形状，只能加可选字段）

- 契约 `packages/contracts/src/lanGroup.ts`：
  - 消息：`attachments`、`mentionSpans`（UTF-16 位置）；卡片 `job-request`。
  - 任务：`attachments`、`origin`（`dispatchedBy`、`parentTaskId`、`rootTaskId`、`depth`）、`aiModel`、`roundKind`（first / returned / retry）、`archivedAt`。
  - Job：`attachments`、`origin`、`aiModel`、`roundKind`。
  - `LanGroupJobRequest`（AI 等人处理的命令批准或提问）、`LanGroupJobRequestAnswer`、`LanGroupJobMessage`。
  - 快照 `jobRequests`；事件 `job.answered`、`job.message`（只发给跑这个 AI 的机器）、`job-request.upserted`。
  - 命令：`message.send` 加 `attachmentIds`、`mentionSpans`、`workPlan`（`sequential` / `parallel` 的多步），`text` 可为空；`group.update` 加 `groupAiModel`、`groupAiTrustedDispatchers`、`groupAiRequesterMayApprove`；新增 `task.create`、`task.assignToMyAi`、`task.retry`、`task.remove`、`job-request.upsert`、`job-request.answer`、`job.delegate`；`attachment.upload` 加 `purpose`（message / screenshot）。结果加 `taskIds`。
  - 群信息 `groupAi.modelSelection`、`trustedDispatchers`、`requesterMayApprove`。
  - 个人 AI 设置加 `modelSelection` 和 `groups`（按群：项目、模型、`requesterMayApprove`、`trustedDispatchers`，null 表示沿用默认）。
  - 上限常量：每条 4 个附件、每群 256 MiB、AI 派活每根任务 8 个、最深 3 层、可直接显示的图片类型（都已用上，`@public` 标记已去掉）。
- ports（`apps/server/src/lanGroup/ports/`）：
  - `LanGroupBoard`：命令多了 5 种（task.* 和 job.delegate）；`createTask` 可带 `attachments`、`origin`、`waitsOn`；新增 `createWorkPlan`。
  - `LanGroupBus`：`postMessage` 可带 `attachments`、`mentionSpans`；新增 `getMessage`、`readMessages(groupId, uptoSeq)`、`readAttachment`。
  - `LanGroupUplink`：新增 `fetchAttachment`；`registerLocal` / `registerRemote` 可带取附件的函数（本机已接 `bus.readAttachment`，成员一侧由 A 接 MemberLinks）。
  - `LanGroupAi`：`LanGroupJobEvent` 多了 `job.answered`、`job.message`，`isLanGroupJobEvent` 判断；新服务 `LanGroupJobRequests`（handleCommand / list / onHumanMessage）；`LanGroupAiChat.onHumanMessage` 多了 `workPlan` 参数。
- 已接好的路由（`host/dispatch.ts`）：新命令的权限表和去向都已写好，`group.update` 的群 AI 设置已存（`lan_group_groups.group_ai_settings_json`），快照带 `jobRequests`，人发的消息之后依次调 `aiChat.onHumanMessage(…, workPlan)` 和 `jobRequests.onHumanMessage`。
- 拆分：`ai/chat.ts` 只管群 AI 回答；“消息变任务”在 `ai/mentionTasks.ts`；`ai/requests.ts` 是 `LanGroupJobRequests` 的占位。
- 共用的自动选模型：`@t3tools/shared/providerDefaults` 的 `resolveAutomaticModelSelection`，界面的 `resolveProjectDefaultProviderModelSelection` 已改为调用它。
- 分线时的占位（看板的新命令和 `createWorkPlan`、`LanGroupJobRequests`、执行端收到 `job.answered` / `job.message`）已由各线实现。
- 合并后又加了：任务编辑和删除（`task.update` / `task.delete`）、AI 提议改任务（`task-change.*`、`LanGroupTaskChangeProposal`）、任务进度的 `accepted`（AI 已接下这一轮）。

## 四条线

**A 聊天内容与群 AI**

- 文件：`host/HostStore.ts`、`host/schema.ts`、`host/GroupPort.ts`、`host/MemberLinks.ts`、`host/dispatch.ts` 里 `message.send` 和 `attachment.upload` 两段、`ai/chat.ts`、`ai/logic.ts` 里 `chatPrompt` / `parseChatAnswer`；`packages/provider-core` 文字生成加可选图片；web `lanGroup/shell/` 的 `LanGroupChat`、`LanGroupComposer`、`mentions`、`browserClient`、`rpcClient`；服务端给桌面界面取附件的接口（`apps/server/src/http.ts` 一带）。
- 做：消息存附件和 @ 位置；聊天文件上传（暂存只对上传者可见，24 小时不用就删，限额按常量）、发送时同一事务核对绑定；只有核对过真实类型的图片直接显示，其余下载；桌面成员经本机服务端取附件（顺带让桌面能看 AI 截图）；成员一侧 `fetchAttachment`；Markdown 渲染（复用 `ChatMarkdown` 的纯渲染，链接新窗口，不开本机文件能力）；输入框粘贴、拖入、选文件、缩略图、失败重试；切走再回来草稿不丢（每群存本机，含 @ 和附件）；一条消息 @ 多个 AI/人且有“做完后/然后/then”等词时，发送前显示“按顺序 / 同时”预览，确认后带 `workPlan` 发；所有带 @ 的消息都带 `mentionSpans`；连不上群主时中文说明原因和检查办法，发不出去的留在输入框；群 AI 回答用 `bus.readMessages` 读全部记录（超约 20 万字只留最新并说明读到哪）加看板现状，提示词要求只按看到的回答、不说“我去查一下”；@群 AI 带图时把图给模型，看不了就直说。

**B 派活与流转**

- 文件：`board/*`、`ai/offers.ts`、`ai/mentionTasks.ts`、`ai/logic.ts` 里 `taskFromMention`；web `lanGroup/board/*`、`lanGroup/ai/LanGroupMessageCardView.tsx`（进度卡和草稿卡）、`lanGroup/shell/LanGroupMembersPanel.tsx`、群页顶部“待我处理”（新组件，`LanGroupView.tsx` 里只加一行引用）。
- 做：看板实现 `task.create`（看板“新建任务”和任务详情“做完后交给…”）、`task.assignToMyAi`（负责人交给自己的 AI，当场选模型和思考强度，存 `aiModel`）、`task.retry`（只接当前失败轮次；AI 的主人、发起人或群主可点；round+1、`roundKind: retry`，重新按接单规则）、`task.remove`（失败且没人等它，发起人或群主；`archivedAt`，不放行下游）、`job.delegate`（核对父 job 是当前轮次且在跑；同一 `callId` 只建一次；按 `rootTaskId` 计数，最多 8 个、深度 3，不能派回链上已有的 AI；`origin` 记下来；`afterParent` 决定等不等父任务）、`createWorkPlan`（一个事务建好，顺序模式依次等上一个，上一个有验收就等验收）；失败任务回“待办”并标红，`readyAiTasks` 不再派失败、拒绝、移出的任务；`offers.ts` 区分重试和打回，job 带 `attachments`、`origin`、`aiModel`、`roundKind`；`taskFromMention` 优先按 `mentionSpans` 去 @，没有时认全各语言的“某某 的 AI”写法（含空格）；进度卡上就地显示该谁做什么（接单的“同意/拒绝”调本机 `personalAi.decide`，只给 AI 的主人；完成、验收、重试、移出），写明“等张三接单/等小李验收/等任务 X”；“待我处理”条；成员栏下“工作任务”（本群最近 10 条，点开详情）。

**C 设置与提醒（只改界面）**

- 文件：`lanGroup/ai/PersonalAiSettingsPage.tsx`、`lanGroup/shell/LanGroupSettingsTab.tsx`、`lanGroup/shell/LanGroupSidebarSection.tsx`、`lanGroup/shell/LanGroupMentionNotifier.tsx`、`mentionAlerts.ts`、`groupStreams.ts`、新的右下角提示组件。
- 做：个人 AI 页加默认模型和思考强度；群设置页“我的 AI 在这个群”（项目、模型、思考强度各自可选“沿用默认”，显示最终值；“允许派活的人替我同意”；“信任谁的 AI 派活”），写进 `personalAi.update` 的 `groups`；群主在群设置里选群 AI 的模型和思考强度、群 AI 的信任名单和“派活的人可替我同意”（`group.update`）；模型选择复用 `ProviderModelPicker` 等现有组件，只列服务商支持的强度，换模型清掉不适用的；不在看这个群时每条别人的新消息在右下角弹（发送人、群名、一段纯文字，只有附件写类型和文件名，点开定位），进度卡更新不弹（轮到我时除外），重连补回的不弹只计未读，同一群短时间多条合并；每个群可设“只在 @我 时提醒”（存本机）；遵守现有通知设置；侧边栏“局域网协作”可折叠（存本机，折叠后仍显示未读、@ 和待接单数，“＋”照常可用）。

**D AI 会话和群联动（服务端执行一侧 + 会话界面）**

- 文件：`ai/executor.ts`、`ai/threadDefaults.ts`、`ai/aiSchema.ts`、`ai/requests.ts`、MCP 工具（`apps/server/src/mcp/toolkits/` 新增 `lan_group_delegate`）、web 会话右侧面板里的群任务（`apps/web/src/components/` 里右侧面板的看板页签一带，新组件放 `lanGroup/`）、`job-request` 卡片组件（`LanGroupMessageCardView.tsx` 里只把 `job-request` 那一行换成新组件）。
- 做：个人 AI 设置的存取（默认模型、按群设置）；取值顺序：本群设置 → 个人 AI 默认 → 项目默认（含用量回退）→ `resolveAutomaticModelSelection`；`job.aiModel` 优先；显式选的模型失效时说明是哪一项；群 AI 用群信息里的模型；接单规则：AI 派来的活默认要主人同意，除非在本群信任那个派活 AI 的主人；开会话时放进侧边栏以群名命名的文件夹；带图的 job 用 `uplink.fetchAttachment` 取图，作为首条消息附件（重试/打回的后续消息也一样）；重试在已有会话里接着说明，项目换了就开新会话；会话里等批准的命令和提问用 `job-request.upsert` 发到群里（`deciders` = AI 的主人，加发起人如本群允许），收到 `job.answered` 用现有待处理请求接口作答，在会话里自己处理了就把请求标 `closed`；`LanGroupJobRequests` 在群主一侧存请求、核对 `deciders`、发 `job.answered`、发卡片和 `job-request.upserted`；群里回复进度卡的消息（任何成员）经 `job.message` 发进会话，标明“某某在群里说”；`lan_group_delegate` 工具只给群任务开出的会话，按线程反查当前 job，经 `uplink.send(job.delegate)` 派活，`callId` 用工具调用的稳定 id；会话右侧面板显示对应的群任务（谁派的、要求、验收标准、打回原因、进度），和群实时同步，能就地验收、重试；`job-request` 卡片：写明要做什么、为什么，“同意 / 拒绝（可写原因）”或回答框，处理后标明谁、何时。

## 共同要求

- 只改自己名下的文件；测试跟着写在自己的目录里。
- 交付前在自己的 worktree 里跑：改到的包的类型检查（`effect-tsgo tsrs --noEmit`，警告也算失败）、相关单元测试和浏览器测试、`vp fmt`、`vp lint`、`vp run knip:check`。新界面文字走 gt，并补齐 10 个语言的翻译（中文用词：PR、打回）。
- 提交到自己的分支，交接写清：做了什么、改了哪些接口（若有）、没做什么。
