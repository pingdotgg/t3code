# T3 Code 增强版

[![Fork macOS, Linux and Android release](https://github.com/uiliugang/t3code/actions/workflows/fork-release.yml/badge.svg)](https://github.com/uiliugang/t3code/actions/workflows/fork-release.yml)

基于 [pingdotgg/t3code](https://github.com/pingdotgg/t3code) 的个人增强分支，面向中文使用、多仓库协同开发和美团内部研发流程。在上游 Web、Electron 桌面端和 React Native 移动端架构之上，扩展 Bot 持久主控助理、服务端托管 SSH 桥接、外部浏览器桥接、需求管理与美团研发集成、Skills 声明式管理、统一 MCP 子智能体编排、跨机线程转移、用量与额度统计及移动端体验对齐。

代理运行在你自己的电脑或远程服务器上，客户端通过同一个环境管理项目、对话、终端、代码变更和任务。使用已有的代理订阅或自行配置的 API 服务；本项目不提供模型服务。

本分支仓库：[uiliugang/t3code](https://github.com/uiliugang/t3code)。下列能力以当前仓库代码为准，各端支持范围以对应使用指南为准。

## 项目功能

- **多代理开发**：接入 Codex、Claude Code、Cursor / Grok Build、OpenCode、Antigravity、Pi 与 ACP Registry 等代理，在对话中完成开发、执行命令和审查代码。
- **持久助理 Bot**：为环境提供无项目常驻主控会话，负责需求分诊、拉起独立工作树线程、按需或全局监督编码任务、跟进 PR 交付与看门狗巡检，并支持微信消息接入。
- **项目与任务管理**：按项目或跨仓库工作区组织对话，使用独立 Git Worktree 隔离任务，支持跨项目迁移会话与恢复缺失工作区目录，查看每轮变更、检查点并恢复文件。
- **代码协作与预览**：查看差异、提交和推送代码，创建、评审、关联、自动合并及跟踪 PR；在内置或外部浏览器、源码与 Markdown 预览中直接引用选区或添加行内评论与图像标注。
- **远程访问与跨机协作**：从浏览器、桌面或手机连接运行代理的环境，支持局域网直连、Tailscale、T3 Connect、服务端托管 SSH 桥接以及跨环境关联与线程转移。
- **自动化、MCP 与子智能体**：通过 **Settings → Tools** 统一管理与导入 MCP 服务器并借助 MCP Gateway 向全部代理共享已登录工具；支持定时任务、零 Token 门控脚本、Webhook 工作流与多档位子智能体委派。

以上能力继承或扩展自 T3 Code。下面列出本分支增加或强化的部分。

## 相比原版 T3 Code 的增强

| 方向                | 本分支增加或强化的能力                                                                                                                                                                                                                                         |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 中文与外观          | 仅保留英文与简体中文界面并补齐常用翻译；代理生成的提交与 PR 文案遵循界面语言；提供主题、Claude Desktop 主题下的 GoLand 代码配色与差异颜色设置；支持隐私展示模式（局部隐藏标题与消息）及自定义隐藏侧栏或底栏导航入口。                                          |
| Bot 持久助理        | 独立无项目主控会话（`scratch/bot`），支持自定义名称与宠物图标、独立监督模型、`@` 按需督导或全量监督、右侧任务掌控台（待决策收件箱、活跃线程与交付、记忆与指令）、停滞看门狗巡检与可选微信绑定；移动端提供专属 Bot 底栏 Tab。                                   |
| 托管 SSH 桥接与连接 | 支持在服务端托管内网 SSH 主机并开启单端口 SSH 桥接共享，让其他设备或已关联服务端经中继访问内网/离线机器；优化局域网直连路由与 SSH 运行时下载失败时的中转回退。                                                                                                 |
| 外部浏览器桥接      | 在内置预览浏览器之外，支持连接外部 Chromium CDP 浏览器及 Zen/Firefox 桥接扩展，提供 Zen WAL 热导入与自动同步 Cookie，并与代理 `preview_*` 工具协同。                                                                                                           |
| 多仓库工作区        | 将前端、后端等仓库组成工作区，为各仓库创建独立 Worktree、选择主仓库、配置仓库上下文与脚本范围；支持 Codex、Claude 和 Antigravity 多仓库任务，统一单项目和分组侧栏并按仓库展示变更与关联需求。                                                                  |
| 项目导入            | 批量选择本地文件夹导入项目，识别已有项目和重复仓库；支持单仓库分组，优化分组标识与项目展示。                                                                                                                                                                   |
| 需求管理与交付      | 统一浏览 MEP ONES 和 GitHub Issues，支持看板与列表、项目和负责人筛选、新建、详情及状态变更；支持为已推送分支关联需求，PR 支持 CI 通过后自动合并并结束。                                                                                                        |
| 美团研发集成        | 通过 **Settings → Labs** 实验功能硬门禁按环境启用；集成页支持美团代码平台、OIDC 统一授权、CLI 一键安装更新、本地轻量美团 SSO MCP、大象授权及评审链接推送，美团需求 PR 合并后支持手动创建 MCM 或跳过发布。                                                      |
| Skills 管理         | 声明式技能管理、去重拉取与独立任务存储；统一管理共享安装包与各代理目录链接，支持行内查看技能文件与打开目录、每日更新检查、更新策略、版本恢复，以及目录冲突备份和原位置恢复。                                                                                   |
| 模型与子智能体      | 支持 Codex（Responses 与本地代理转换的 Chat Completions 双协议）及 Claude BYOK、自定义模型 ID、同步 API 模型目录与工具调用检查；模型选择器支持 `Cmd/Ctrl` 多选与长按拖拽排序；支持统一 MCP 子智能体委派（默认 `mcp`，可切回 `native`）与文本生成备用模型冷却。 |
| 跨机线程转移        | 支持跨环境迁移线程结构化上下文、附件与工作区变更，提供目标机能力预检、前置体检以及目标机模型自动映射与兜底策略。                                                                                                                                               |
| 用量与额度统计      | 按代理实例授权读取多提供商历史用量，支持动态绑定多个 Provider 的 HTTP 配额来源卡片、OpenAI Costs 直连、Gemini 输出速度统计及按窗口切换查看。                                                                                                                   |
| 移动端对齐与优化    | 移动端支持专属 Bot 标签页、环境与项目筛选、新建多项目任务、可折叠会话分组与自定义四区会话菜单、直接新增 API 提供商与编辑模型参数、HTTP 额度卡片、最近搜索记录与行布局自定义；专项打磨 Android 视觉与交互。                                                     |
| Git 与 Worktree     | 默认限制新 Worktree 基于 main/master；合并后安全快进本地主分支，可选清理已合并分支和 Worktree；支持按组手动清理与重建。                                                                                                                                        |
| 日常体验与性能      | 支持聊天右侧竖向悬浮快捷栏与自动隐藏、独立会话弹出窗口、差异与文件浏览器上下布局、Markdown 预览选区引用与行内评论、侧栏底部省略菜单进入「已归档」按需浏览与恢复、macOS `.t3` 目录排除 Spotlight 及多项巡检与内存优化。                                         |
| 配置迁移与发行      | 导入、导出客户端偏好、主题、快捷键、模型配置及项目设置并在另一环境克隆恢复；支持稳定版与 Nightly 双通道构建，发布 macOS Apple Silicon、Linux 与 Android 安装包，支持 macOS Nightly 自签原地更新及 Android OTA / Nightly APK 应用内更新。                       |

## 安装与启动

### 使用本分支构建包

正式安装包包括 macOS Apple Silicon（arm64）DMG、Linux x64/arm64 AppImage 与 DEB、macOS arm64 和 Linux x64/arm64 CLI，以及 Android arm64 APK。[下载最新正式版](https://github.com/uiliugang/t3code/releases/latest)

本分支的原生桌面端与服务端面向 macOS 和 Linux，不提供原生 Windows 版本或桌面托管 WSL。Windows 用户可用浏览器连接受支持的主机，也可在 WSL 发行版内自行运行 Linux CLI，再按普通远端连接。移动端仅分发 Android APK，不跟踪上游官方 App Store iOS 客户端兼容。

- macOS 正式版采用 ad hoc 签名，未经过 Apple 公证，首次打开可能需要在系统安全设置中明确允许；正式版通过「设置 → 关于」查找新版安装包，不自动安装。Nightly 预发布在配置自签证书后支持桌面端应用内原地更新与 CLI 自签，见 [macOS 自签证书说明](apps/desktop/certs/README.md)。
- Linux AppImage 和 DEB 支持应用内更新。仍关闭更新功能的旧版需要先手动安装一次新版。
- Android 使用独立包名 `com.uiliugang.t3code`。稳定版在配置签名证书时支持自托管 OTA 热更新，Nightly Android APK 支持独立应用内自动更新；安装 APK 前需要系统确认，不接收上游 Android OTA 更新。

每个正式 Release 附带 `SHA256SUMS`。手动下载时，可将安装包或 CLI 压缩包与该文件放在同一目录，使用 `shasum -a 256 <文件名>`（macOS）或 `sha256sum <文件名>`（Linux）计算摘要，并与清单中对应文件的值核对。Android 升级应使用本仓库同一签名的 APK，不要卸载旧版来规避升级失败，以免丢失本地设置。

本分支提供稳定版与每日构建（Nightly）两个独立通道，已发布的版本以 [Releases](https://github.com/uiliugang/t3code/releases) 为准。如果桌面或 CLI 已安装历史预发行版 `v0.1.9`，请手动安装最新正式版，版本比较可能将它判为较早的版本。Android 正式版从 `v0.0.19` 起使用更高的安装序号，使用同一签名的 APK 可保留数据升级。

上游的 `npx t3@latest`、应用商店和包管理器入口分发的是上游版本，不包含本分支的增强。要安装本分支的 CLI，请使用[本仓库的安装脚本](docs/user/install.md#command-line)。

macOS Apple Silicon 和 Linux x86_64/arm64 桌面应用也可以通过同一条命令安装或更新。先退出 T3 Code，再运行：

```bash
curl -fsSL https://raw.githubusercontent.com/uiliugang/t3code/main/scripts/install-desktop.sh | sh
```

脚本自动识别系统和架构，校验后安装对应的 DMG 或 AppImage。macOS 默认安装到 `/Applications`，Linux 默认安装到 `~/Applications`，不修改用户数据；对于不含 `app-update.yml` 的 macOS 安装包（例如当前正式版）不会启用应用内自动更新。指定版本、安装目录及更新方式见[桌面安装说明](docs/user/install.md#install-or-update-with-curl)。

#### macOS 提示无法验证应用

没有 Apple 开发者账号时，本分支无法通过 Developer ID 签名和 Apple 公证消除首次打开的拦截。确认安装包来自可信来源后，将应用拖入「应用程序」文件夹，尝试打开一次，再前往「系统设置 → 隐私与安全性」选择「仍要打开」，按提示确认。

也可以在终端中移除该应用的下载隔离标记，然后重新打开：

```bash
xattr -dr com.apple.quarantine "/Applications/T3 Code.app"
open "/Applications/T3 Code.app"
```

如果应用安装在其他位置，请将两处路径替换为实际路径。此操作只移除指定应用的隔离标记，不代表应用通过了 Apple 验证，也不会关闭系统的 Gatekeeper。重新下载或更新后可能需要再次处理。

### 从源码运行本分支

在 macOS 或 Linux 上操作，需要 Git。仓库的 `./vp` 启动器会准备 [package.json](package.json) 指定的 Node.js 和 [Vite+](https://viteplus.dev/guide/)；已有匹配工具链时也可直接使用 `vp`。

```bash
git clone https://github.com/uiliugang/t3code.git
cd t3code
./vp i
./vp run dev
```

使用终端输出的地址访问 Web 客户端，不要假定固定端口。开发环境使用隔离的数据目录，首次启动可能复制本机已有 T3 数据的裁剪副本，详见 [开发指南](./docs/operations/00_development.md)。

启动桌面开发模式：

```bash
./vp run dev:desktop
```

开发模式通过同源代理访问服务端，无需设置 `VITE_HTTP_URL` 或 `VITE_WS_URL`。

### 准备代理

在**运行 T3 服务端的机器**上安装并认证至少一种代理，例如 Claude Code。其他代理的安装入口见 [安装与首次运行](./docs/user/install.md)。Antigravity 可在欢迎页或设置中安装并使用 Google 登录。

订阅账号和第三方 API 是不同的配置方式。使用自有 API 时，请按下方 BYOK 流程配置。

## 使用方式

### 开始一次开发任务

1. 在设置中选择界面语言、代理和默认模型。Web 和桌面端的语言入口为 **Settings → General → Language**，移动端可在设置中搜索 **Language** 或 **语言**。仅支持 **English** 和 **简体中文**，选择保存在当前设备。
2. 按需配置外观与日常偏好：Web 和桌面端在 **Settings → General → 导航项（Navigation）** 隐藏不常用入口，移动端在 **设置 → 导航标签（Navigation tabs）** 调整；macOS 用户可在通用设置中将 `.t3` 目录从 Spotlight 索引排除；需要演示或录屏时可开启隐私展示模式局部隐藏标题与消息。
3. 添加项目，或通过 **Settings → Projects → Import folders** 批量导入本地仓库。
4. 新建任务，选择当前检出目录或新的 Worktree，再选择代理和模型并发送需求。已归档会话可从侧栏底部省略菜单（`...`）进入 **已归档** 按需搜索、只读浏览或恢复；侧栏与移动端溢出菜单均保留最近搜索记录。
5. 通过聊天右侧竖向悬浮栏打开差异、文件、浏览器或终端，也可将会话弹出到独立桌面窗口。在差异或 Markdown 文件预览中可直接选区引用与添加行内评论，完成提交、推送和 PR。

### 使用 Bot 持久助理与微信接入

Bot 默认开启，作为单环境的持久无项目主控会话运行在 `<t3-home>/scratch/bot` 中，不占用具体代码仓库。可在 **Settings → Bot**（移动端：**Settings → Agents → Bot**）自定义名称、宠物图标、主模型、独立监督模型、监督范围（默认仅 `@` 提及或 Bot 发起的线程，也可监督全部活跃线程）与自定义指令；如需关闭，可前往 **Settings → Labs → Bot**。

- **Web 与桌面端**：从侧栏或输入框快捷入口打开 `/bot`（再次点击返回上一会话）。右侧详情面板集中提供 **Needs your call**（审批、提问、交付卡点与新需求预分诊收件箱）、**Active & deliveries**（活跃监督线程、PR/交付进度、健康检查与快捷 Todo）以及 **Memory & instructions**（`MEMORY.md` 与常驻指令）。
- **移动端**：点击底栏专属 Bot 标签页；有待处理事项时，顶部提示条会打开同样的任务掌控台。
- **在任意线程唤醒 Bot**：在编码线程输入框输入 `@bot` 或自定义名称并发送，会自动将该线程纳入 Bot 监督并唤醒 Bot 跟进。
- **微信接入**：在 **Settings → Bot → WeChat** 开启后，于 **Settings → Sharing & access → WeChat** 扫码绑定；支持单聊续接目标线程、`/status`、`/stop`、`/help` 命令及任务结果推送。

详见 [Bot 使用指南](./docs/user/bot.md) 与 [微信接入](./docs/user/wechat.md)。

### 让代理同时修改多个仓库

从侧栏或命令面板选择 **Create group**，选择环境、仓库和主仓库。一个工作区组支持 1-16 个仓库；可在 **Settings → Projects → Repositories** 配置别名、上下文和路径。单项目与工作区组共享统一的侧栏与仓库视图。

目前多仓库任务支持 **Codex、Claude 和 Antigravity**。新任务选择 Worktree 后，各仓库分别准备检出目录和初始化脚本，全部准备完成才启动代理。项目动作的 **Run in repositories** 决定脚本在哪些仓库运行。现有任务保留创建时的仓库绑定。

在任务详情中选择对应仓库查看差异、提交、关联需求或打开终端；差异与文件浏览器支持上下布局或并排布局（**Settings → Diffs & pull requests**）。需要释放空间时，在 **Settings → Worktrees → Local worktrees** 选择单个 Worktree 或整组清理；分支、提交和对话历史保留，可重建目录，但被删除的忽略文件（如 `.env`）不能恢复。

详见 [多仓库项目](./docs/user/multi-repo-projects.md)、[差异与工作区文件](./docs/user/diffs.md) 和 [项目、仓库组与 Worktree 设置](./docs/user/project-settings.md)。

### 托管 SSH 桥接、关联环境与跨机转移

- **服务端托管 SSH 桥接**：在具备公网或 T3 Connect 访问能力的服务端（例如桌面主机）的 **Settings → Connections** 中添加或从桌面端导入托管 SSH 主机并开启共享。其他客户端或已关联服务端可通过该主机的单端口 SSH 桥接路由访问内网或受限网络中的 SSH 机器（单向调度）。
- **关联环境**：在连接拓扑图中点击或拖拽环境卡片的 `+` 按钮建立环境间关联，让当前环境的代理在另一台机器上启动和驱动线程。
- **跨机转移线程**：连接多个环境时，可将线程跨机转移至另一台运行 T3 服务端的机器。转移前执行目标机能力预检与工作区前置体检，完整迁移结构化上下文、附件及分支变更，并自动将源机模型映射到目标机可用实例与模型。

详见 [远程访问](./docs/user/remote-access.md) 与 [跨机交接](./docs/user/portable-handoffs.md)。

### 管理需求并关联开发分支

在 Web 或桌面侧边栏打开 **需求看板（Requirements board）**。**工作流**视图按环境、来源、项目和负责人筛选本地工作项和外部需求，可切换看板或列表。**需求（Issues）**视图按平台筛选外部 Issue。切换视图时，右侧已打开的详情仍然保留。移动端在需求看板查看工作项、按项目筛选、切换看板或列表并下拉刷新。

**Settings → Code → Issue management** 展示自动识别的仓库和 MEP 空间，可重新检测或手动覆盖；多个 MEP 空间 ID 使用逗号分隔。MEP 依赖服务端已安装并登录的 `ones2`，GitHub 使用源码管理中的认证。

推送开发分支后，在仓库详情的 **Linked issues** 添加需求链接；换绑前先解除当前关联。解除关联不会删除需求，GitHub 关联也不会在 PR 合并时自动关闭 Issue。对于已关联 PR 的线程，可配置在 CI 检查通过后自动合并并结束任务。

### 接入美团研发平台与大象

美团研发集成默认关闭。先在 **Settings → Labs** 按环境开启 **美团集成** 开关，开启后侧栏将出现 **Settings → Meituan** 独立入口，提供以下能力：

- **统一认证与 CLI 管理**：在美团集成页使用 MOA / OIDC 完成统一授权（支持登录过期自动续期与刷新），并可一键安装或更新 `code-cli`、`ones2` 等美团 CLI，同时内置轻量本地美团 SSO MCP。如需手动安装 `code-cli`（0.1.27 及以上版本），可在能访问美团网络的服务端执行：

```bash
npm install -g @ee/code-cli@latest --registry=http://r.npm.sankuai.com
code-cli auth login
code-cli auth status
```

- **大象授权与评审推送**：在美团集成页保存 MIS 完成大象授权（需服务端具备对应 CIBA 配置），并配置大象应用 Client ID 和 Client Secret（需具备员工查询及机器人发消息权限），随后在 PR 摘要中选择评审人并执行 **Send PR link**。
- **美团需求交付收口**：关联美团需求且 PR 合并后，支持手动创建 MCM 变更计划或跳过发布直接结束任务。

本构建启用 **GitHub、GitLab 和美团代码平台**，其他上游托管平台集成当前关闭。完整说明见 [源码管理](./docs/user/source-control.md)。

### 使用内置浏览器与外部浏览器桥接

在线程右侧面板打开 **Browser** 可直接预览本地或远端开发服务器，支持元素拾取、区域标注、录屏以及让代理通过 `preview_*` 工具自动化检查页面。

在 **Settings → Browser** 中还可以接入外部浏览器：

- **外部 Chromium CDP**：配置远程调试地址以复用本机已登录的 Chromium 浏览器会话。
- **Zen / Firefox 桥接扩展**：连接本仓库的浏览器桥接扩展，控制浏览器标签页与容器会话，并支持 Zen 运行中 WAL 热导入与按需开启的自动 Cookie 同步。

详见 [内置浏览器](./docs/user/browser.md) 与 [导入浏览器会话](./docs/user/browser-import.md)。

### 统一管理 Skills

打开 **Settings → Skills**，安装技能或将已有技能纳入管理，再选择共享目录及代理使用位置。Skills 采用声明式同步与独立任务存储，去重拉取远程源，托管技能通过目录链接分发，位置冲突时先备份原内容再替换，并支持行内查看技能文件与在文件管理器中打开目录。

为每个技能选择自动更新、手动更新或不更新；有本地修改时，自动应用会被阻止，需先确认处理方式。可以恢复早期版本、停止托管并保留文件、恢复原位置或卸载。Web、桌面和移动端共享所连接环境的管理结果。

详见 [Skills 管理与更新](./docs/user/skills.md)。

### 管理 MCP 工具与子智能体

- **MCP 服务器与网关**：在 **Settings → Tools** 添加、编辑或从本地已安装的代理导入 MCP 服务器；启用 **MCP Gateway** 后，可在 T3 内统一完成 OAuth 登录（并在过期前后台自动续期）并将服务暴露给各代理调用。详见 [工具与 MCP](./docs/user/tools.md)。
- **子智能体委派与默认子模型**：在 **Settings → Agents** 选择委派模式（默认 `mcp` 统一通过 `delegate_task` 编排，也可切回 `native`）。新增或首次启用任意提供商（含 Codex、Claude、Antigravity 等）时，会自动生成绑定该实例、默认继承主模型的子智能体配置，可按任务复杂度扩展多档位与角色分工。详见 [子智能体](./docs/user/subagents.md)。

### 使用 Codex、Claude BYOK 和自定义模型

在 **Settings → Providers** 先选择目标环境，再添加 Codex 或 Claude（移动端亦支持直接新增 API 提供商、编辑模型参数与同步目录）。提供商卡片支持长按拖拽排序，排序会同步到用量页；在会话模型选择器中可按住 `Cmd/Ctrl` 多选模型。**连接方式**决定账号或 API 凭据，**运行时来源**决定使用本地 CLI 还是 T3 托管安装。切换安装来源不等于切换账号；同一环境的同类提供商共享托管安装，但凭据、BYOK 状态和代理进程独立。

Codex 的 **API Key** 连接支持 **OpenAI Responses** 和 **OpenAI Chat Completions** 两种协议。填写服务商基础 URL（保留 `/v1` 等前缀，不包含 `/responses` 或 `/chat/completions`）、密钥或密钥引用，以及准确的模型 ID；在 Chat Completions 模式下，T3 Code 会在环境内自动运行本地协议转换代理。已有 CLI 登录和 API 连接分别保存配置，不覆盖原有 CLI 认证。模型目录变化后可执行 **Sync models from provider**，手动添加的模型及选项会保留。详见 [Codex 连接与 API 配置](./docs/user/providers-codex.md)。

在 **Settings → Providers** 添加 **Claude**，创建后将连接方式切换为 **API 密钥**，填写服务商地址、协议（**Anthropic Messages API** 或 **OpenAI Chat Completions**）和凭据，添加准确且区分大小写的模型 ID。账号与 API 连接分别保存配置，切回时恢复。服务端仍需安装 Claude Code，或指定其可执行文件。详见 [Claude 账号、自定义 API 与 BYOK](./docs/user/providers-claude.md)。

保存后先执行 **Check connection**；需要验证实际推理和工具调用时，在对应模型旁执行 **Test model & tools**，后者会发送请求并产生 API 用量。密钥保存在所选环境，远程场景中的 `localhost` 指服务端机器。文本生成模型支持配置备用模型与主模型出错冷却，避免标题或摘要生成阻塞。

配置目录和可执行文件路径都属于选中的服务端环境，而不是当前浏览器或手机。排查账号或模型不一致时，先核对连接方式及高级设置中的路径；不要复制整个代理配置目录来共享账号。

### 查看用量与额度来源

在侧栏或移动端打开 **用量（Usage）** 查看跨环境多提供商的 Token、估算费用与输出速度统计。T3 Code 仅读取已启用且经你授权的代理本地历史，首次打开用量页时会询问要包含的代理，之后可在 **Settings → Providers → Usage access** 按实例随时调整。

支持在 **Settings → Providers → Usage providers** 配置自定义 HTTP 额度来源（可动态绑定一个或多个 Provider 实例）、CLIProxyAPI Hub 或 OpenAI Costs 直连，在 Web、桌面与移动端统一查看额度窗口。详见 [用量统计](./docs/user/usage.md)。

### 使用语音输入

在 **Settings → Voice** 选择转写位置，支持按设备关闭听写。Web 和桌面端需要选择环境；移动端可使用设备语音服务或明确选择已连接环境。听写支持 PCM16 流式上传，支持音频输入的模型也可以直接接收输入框录音。环境转写需要下载或选择支持的模型（支持手动卸载释放内存），录音会发送给该环境处理；云端转写另需对应 API 配置，可能产生费用。

转写结果先进入草稿，确认发送后才交给代理。可随时取消录音；选定环境离线时不会自动改用其他环境。详见 [语音输入](./docs/user/voice-input.md)。

### 迁移配置与开启预测消息

- Web / 桌面：在 **Settings → General → Import and export** 导出或导入配置；移动端入口为 **Settings → About → Client Storage**。需要在新机器恢复项目时，选择克隆仓库和创建项目或工作区组。导出不包含账号凭据和对话历史，但动作命令及自定义指令按原样导出，分享前请检查。
- 在 **Settings → Chat → Show predicted messages** 控制下一条消息预测（默认开启，会消耗文本生成模型用量）；建议可先放入草稿编辑后再发送。

## 文档与开发

- [文档索引](./docs/README.md)
- [安装与首次运行](./docs/user/install.md) · [Bot 持久助理](./docs/user/bot.md) · [微信接入](./docs/user/wechat.md)
- [远程访问与 SSH 桥接](./docs/user/remote-access.md) · [后台服务](./docs/user/background-service.md) · [跨机交接](./docs/user/portable-handoffs.md)
- [多仓库项目](./docs/user/multi-repo-projects.md) · [差异与工作区文件](./docs/user/diffs.md) · [内置浏览器](./docs/user/browser.md)
- [权限模式](./docs/user/permission-modes.md) · [工具与 MCP](./docs/user/tools.md) · [子智能体](./docs/user/subagents.md) · [外部代理与 MCP](./docs/user/outside-agents.md)
- [主题与语言](./docs/user/appearance.md) · [快捷键](./docs/user/keybindings.md) · [用量统计](./docs/user/usage.md)
- [项目设置、配置迁移与清理](./docs/user/project-settings.md)
- [架构概览](./docs/internals/01_architecture.md) · [开发指南](./docs/operations/00_development.md)

修改代码前请阅读 [AGENTS.md](./AGENTS.md) 和 [CONTRIBUTING.md](./CONTRIBUTING.md)。提交前运行 `vp run check:changed`，检查本次变更涉及的文件。

本项目沿用上游 [LICENSE](./LICENSE)，感谢 T3 Code 及其贡献者。上游文档中的发行入口、平台支持和默认行为可能与本分支不同，请结合本文及当前实现使用。
