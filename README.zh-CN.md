<h1 align="center">
  <img src="./assets/prod/black-macos-1024.png" alt="AgentVela" width="56" valign="middle" /> AgentVela
</h1>

<p align="center">
  <a href="https://github.com/redwolf2019/AgentVela/stargazers"><img src="https://img.shields.io/github/stars/redwolf2019/AgentVela?style=flat&amp;label=%E2%98%85&amp;color=2563eb" alt="GitHub stars" /></a>
  <a href="https://github.com/redwolf2019/AgentVela/releases/latest"><img src="https://img.shields.io/github/v/release/redwolf2019/AgentVela?style=flat&amp;label=release&amp;color=0891b2" alt="Latest release" /></a>
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-MIT-2563eb?style=flat" alt="License: MIT" /></a>
  <img src="https://img.shields.io/badge/macOS%20%7C%20Windows%20%7C%20Linux%20%7C%20Android%20%7C%20iOS-334155?style=flat" alt="支持平台：macOS、Windows、Linux、Android、iOS" />
</p>

<p align="center">
  <sub><a href="./README.md">English</a> · <strong>简体中文</strong></sub>
</p>

<h2 align="center">在一个工作台里管好你的 AI 编程 Agent</h2>

<p align="center">
  开源、自托管优先的跨端工作台，覆盖桌面端、Web 与移动端。直接驱动本机已登录的 Claude Code、Codex、Cursor、DeepSeek Harness 或 ACP 智能体，在独立的 Git Worktree 中并行工作，不带内置遥测。
</p>

<h3 align="center">
  <a href="https://github.com/redwolf2019/AgentVela/releases/latest"><ins>下载最新版本</ins></a>
  &nbsp;·&nbsp;
  <a href="./docs/user/README.md"><ins>使用指南</ins></a>
  &nbsp;·&nbsp;
  <a href="./docs/operations/02_connect-setup.md"><ins>自建中继部署 →</ins></a>
</h3>

<p align="center">
  <img src="./assets/screenshots/hero.webp" alt="AgentVela 桌面端工作台：多 Agent 线程、语法高亮 Git Diff、跨模型上下文交接以及实时同步的移动端界面" width="960" />
</p>

## 核心特性

<table>
<tr>
<td width="46%" valign="middle">

### 多 Agent 工作台与上下文交接

在同一界面并行管理 Claude Code、Codex、Cursor、DeepSeek Harness、Antigravity、OpenCode 以及任意 ACP 智能体。会话中途可以带着上下文直接切换 Provider 或模型，也可以把复杂任务拆给多个子 Agent 并行处理。

[子 Agent 与任务委派](./docs/user/subagents.md) · [便携上下文交接](./docs/user/portable-handoffs.md)

</td>
<td width="54%">
  <img src="./assets/screenshots/feature-multi-agent.webp" alt="AgentVela 多 Provider 模型切换器、推理强度设置与跨 Agent 上下文交接" width="100%" />
</td>
</tr>
<tr>
<td width="46%" valign="middle">

### 并行 Git Worktree 与行内 Diff 审查

为每个任务分配独立的 Git 分支与 Worktree，多个 Agent 同时改代码互不干扰。界面内直接查看每轮变更的语法高亮 Diff、按行批注反馈给 Agent，并处理 GitHub、GitLab、Forgejo、Bitbucket、Azure DevOps 与 Linear 的提交、PR 栈和 Issue。

[Diff 与工作区文件](./docs/user/diffs.md) · [源码管理与 PR](./docs/user/source-control.md)

</td>
<td width="54%">
  <img src="./assets/screenshots/feature-worktrees-diff.webp" alt="隔离 Git Worktree 中的语法高亮 Diff 审查界面" width="100%" />
</td>
</tr>
<tr>
<td width="46%" valign="middle">

### 内置预览浏览器与元素拾取

在对话旁边直接打开本地开发服务。点选页面 DOM 元素、附加带标注的截图或导入已有浏览器 Cookie，也可以通过 MCP 让 Agent 自己打开、检查并操作预览页面。

[内置浏览器](./docs/user/browser.md) · [实时设备面板](./docs/user/devices.md)

</td>
<td width="54%">
  <img src="./assets/screenshots/feature-browser-preview.webp" alt="对话右侧的 AgentVela 内置预览浏览器，正在检查本地结账页面元素" width="100%" />
</td>
</tr>
<tr>
<td width="46%" valign="middle">

### 自托管与多机远程控制

代码与提示词留在你自己的机器上，不绑定专有云服务，也不带内置遥测。支持局域网、SSH、Tailscale 或自建 [AgentVela Connect](./apps/relay) 中继服务器，并支持多路由自动切换与多主机互联。

[远程访问指南](./docs/user/remote-access.md) · [AgentVela Connect 部署](./docs/operations/02_connect-setup.md)

</td>
<td width="54%">
  <img src="./assets/screenshots/feature-remote-selfhosted.webp" alt="AgentVela 共享与访问设置页，展示版本状态、AgentVela Connect、MCP 地址与预览隧道" width="100%" />
</td>
</tr>
<tr>
<td width="46%" valign="middle">

### 桌面、Web 与移动端实时同步

单个 Node WebSocket 服务同时驱动 Electron 桌面端、Web 与 React Native 移动端。扫码配对手机后，离开电脑也能查看任务进展、审批权限请求并继续对话。

[移动端说明](./apps/mobile/README.md) · [后台服务配置](./docs/user/background-service.md)

</td>
<td width="54%">
  <img src="./assets/screenshots/feature-mobile.webp" alt="与桌面端实时同步的 AgentVela 移动端会话界面" width="100%" />
</td>
</tr>
</table>

**更多内置能力：**

- **[实时 iOS / Android 设备面板](./docs/user/devices.md)**：在 Agent 旁边实时串流 iOS 模拟器、Android 模拟器或实体 Android 设备，让 Agent 自己点击、输入并验收移动端改动。
- **[集成宿主机终端](./docs/user/terminal.md)**：在本地或远程环境的任意线程旁打开持久化终端。
- **[可视化回复与 MCP Apps](./docs/user/html-renders.md)**：在对话中直接渲染沙盒隔离的 HTML 图表、示意图、界面原型与交互式 MCP 应用。
- **[持久化工作流与定时任务](./docs/user/workflows.md)**：支持多阶段 TypeScript 工作流、定时调度与 Webhook 触发。
- **[分级权限模式与托管策略](./docs/user/permission-modes.md)**：按线程切换 Supervised、Auto-accept edits、Auto 或 Full access，也可以用 [Managed policy](./docs/user/managed-policy.md) 做整机统一配置。
- **[1Password 密钥与访客链接](./docs/user/secrets.md)**：按引用注入敏感凭证，界面不显示明文；也可通过临时 [访客链接](./docs/user/guest-links.md) 将进行中的会话分享给协作者。
- **[语音听写与窗口 SnapShots](./docs/user/voice-input.md)**：支持本地或云端语音转文字输入，以及附带无障碍文本树的桌面窗口 [SnapShots](./docs/user/snap-shot.md)。
- **[外部 Agent 接入（MCP &amp; CLI）](./docs/user/outside-agents.md)**：通过 MCP 或 [`agentvela` CLI](./docs/user/cli.md)，让外部 Agent 或脚本操作 AgentVela 线程、环境、浏览器与设备。

---

## 已支持的编程 Agent

自带订阅或 API Key，AgentVela 直接调用宿主机已安装的 Agent CLI，不转售 Token。内置 **11 个主流 Provider**，并兼容 **ACP Registry** 与任意本地 ACP 命令。

<p>
  <a href="./docs/user/providers-claude.md"><kbd><img src="./assets/icons/providers/claude.svg" alt="Claude Code" width="16" valign="middle" /> Claude Code</kbd></a> &nbsp;
  <a href="./docs/user/providers-codex.md"><kbd><img src="./assets/icons/providers/codex.svg" alt="Codex" width="16" valign="middle" /> Codex</kbd></a> &nbsp;
  <a href="./docs/user/cursor.md"><kbd><img src="./assets/icons/providers/cursor.svg" alt="Cursor" width="16" valign="middle" /> Cursor</kbd></a> &nbsp;
  <a href="https://deepseek-harness.github.io/deepseek-harness/"><kbd><img src="./assets/icons/providers/deepseek-harness.svg" alt="DeepSeek Harness" width="16" valign="middle" /> DeepSeek Harness</kbd></a> &nbsp;
  <a href="./docs/user/providers-grok.md"><kbd><img src="./assets/icons/providers/grok.svg" alt="Grok Build" width="16" valign="middle" /> Grok Build</kbd></a> &nbsp;
  <a href="./docs/user/providers-antigravity.md"><kbd><img src="./assets/icons/providers/antigravity.png" alt="Antigravity" width="16" valign="middle" /> Antigravity</kbd></a> &nbsp;
  <a href="./docs/user/providers-opencode.md"><kbd><img src="./assets/icons/providers/opencode.svg" alt="OpenCode" width="16" valign="middle" /> OpenCode</kbd></a> &nbsp;
  <a href="./docs/user/providers-kiro.md"><kbd><img src="./assets/icons/providers/kiro.svg" alt="Kiro" width="16" valign="middle" /> Kiro</kbd></a> &nbsp;
  <a href="./docs/user/providers-pi.md"><kbd><img src="./assets/icons/providers/pi.svg" alt="Pi" width="16" valign="middle" /> Pi</kbd></a> &nbsp;
  <a href="./docs/user/providers-muse.md"><kbd><img src="./assets/icons/providers/muse.svg" alt="Muse Code" width="16" valign="middle" /> Muse Code</kbd></a> &nbsp;
  <a href="./docs/user/providers-fx.md"><kbd><img src="./assets/icons/providers/fx.svg" alt="fx" width="16" valign="middle" /> fx</kbd></a> &nbsp;
  <a href="./docs/user/providers-acp.md"><kbd><img src="./assets/icons/providers/acp.svg" alt="ACP Registry" width="16" valign="middle" /> ACP Registry 与本地 ACP</kbd></a>
</p>

> 通过 [ACP Registry](./docs/user/providers-acp.md)，还可以在 **Settings → Providers** 中直接安装 GitHub Copilot、Devin、Goose、Cline、Kimi、Qwen Code 以及其他兼容 ACP 的编程 Agent。

---

## 安装方式

### 桌面端与移动端（预编译安装包）

前往 [**GitHub Releases**](https://github.com/redwolf2019/AgentVela/releases/latest) 下载对应平台安装包：

| 平台               | 安装包                                                 | 说明                                                           |
| ------------------ | ------------------------------------------------------ | -------------------------------------------------------------- |
| **macOS**          | `AgentVela-<version>-arm64.dmg`                        | Apple Silicon 桌面安装包（内置 `agentvela` CLI）               |
| **Windows**        | `AgentVela-<version>-x64.exe`                          | NSIS 安装包，支持 WSL 环境                                     |
| **Linux**          | `AgentVela-<version>-x86_64.AppImage`、`...-amd64.deb` | AppImage 加执行权限后直接运行；Debian/Ubuntu 可直接安装 `.deb` |
| **Android**        | `AgentVela-<version>-android-arm64-v8a.apk`            | 签名 APK，支持在 **Settings → About → Updates** 应用内更新     |
| **iOS / 源码构建** | 从源码构建                                             | 详见 [apps/mobile/README.md](./apps/mobile/README.md)          |

### 命令行与后台服务（`agentvela`）

安装独立的 `agentvela` 服务端与 CLI（脚本会自动对照 `release-manifest.json` 校验 `SHA256SUMS`）：

```bash
# macOS 与 Linux
curl -fsSL https://raw.githubusercontent.com/redwolf2019/AgentVela/main/scripts/install.sh | sh
```

```powershell
# Windows (PowerShell)
irm https://raw.githubusercontent.com/redwolf2019/AgentVela/main/scripts/install.ps1 | iex
```

常用命令（完整说明见 [安装手册](./docs/user/install.md)）：

```bash
agentvela                  # 启动服务端并打开 Web 界面
agentvela up               # 配置远程访问与后台常驻服务
agentvela service install  # 安装为系统后台服务
agentvela relay link       # 将本机接入自建的 AgentVela Connect 服务器
```

### 从源码构建运行

安装 [Vite+](https://viteplus.dev/guide/)（`vp` 会自动管理 `package.json` 中锁定的 Node.js 工具链），克隆后直接启动：

```bash
curl -fsSL https://vite.plus | bash
# Windows (PowerShell): irm https://vite.plus/ps1 | iex

git clone https://github.com/redwolf2019/AgentVela.git
cd AgentVela
vp i
vp run dev
```

> Windows 建议使用 `git clone -c core.longpaths=true https://github.com/redwolf2019/AgentVela.git` 以避免长路径问题。

启动后打开终端输出的配对链接（pairing URL）即可完成浏览器鉴权。其他常用开发目标：

- **桌面端（Electron）**：`vp run dev:desktop`
- **通过 Tailscale 远程共享**：`vp run dev --share`
- **本地打包桌面安装包**：`vp run dist:desktop:dmg`、`vp run dist:desktop:linux` 或 `vp run dist:desktop:win`（平台前置依赖见 [开发手册](./docs/operations/00_development.md)）

---

## 文档导航

- [使用指南与功能总览](./docs/user/README.md)
- [安装 AgentVela](./docs/user/install.md)
- [远程访问指南](./docs/user/remote-access.md) · [AgentVela Connect 部署手册](./docs/operations/02_connect-setup.md)
- [ACP Agent 接入](./docs/user/providers-acp.md) · [权限模式说明](./docs/user/permission-modes.md)
- [源码管理与 Git Worktree](./docs/user/source-control.md) · [外部 Agent 接入（MCP）](./docs/user/outside-agents.md)
- [架构总览](./docs/internals/01_architecture.md) · [开发与本地构建手册](./docs/operations/00_development.md)
- [全部文档目录](./docs/README.md)

## 参与贡献

欢迎提交 Issue、建议和 Pull Request：

- 提交代码前请阅读 [CONTRIBUTING.md](./CONTRIBUTING.md)，了解贡献规范、PR 范围与验证要求。
- 问题反馈与功能建议请前往 [GitHub Issues](https://github.com/redwolf2019/AgentVela/issues)。
- 提交 Pull Request 前请在本地运行 `vp run check:changed` 确保检查通过。

## 开源协议

本仓库源代码基于 [MIT License](./LICENSE) 开源。

## 致谢

AgentVela 独立维护，按需同步部分上游改进。项目最初基于 MIT 协议开源的 [T3 Code](https://github.com/pingdotgg/t3code) 代码库演化而来。
