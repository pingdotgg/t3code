# Pipeline

Pipeline is a local workspace for running coding agents across repositories. It gives each task a thread and a checkout, with web, desktop, and mobile clients connected to the same server.

Pipeline 是面向多仓库的本地编码智能体工作台。每项任务都可以在独立会话和 Git worktree 中运行，网页、桌面与手机客户端连接同一台服务端。

**Independent MIT-licensed fork.** Pipeline is derived from the MIT-licensed [pingdotgg/t3code](https://github.com/pingdotgg/t3code) source code. Pipeline is an unofficial project and is not affiliated with or endorsed by T3 Tools, Inc. The Crystal and bidirectional reference graph designs are adapted from the MIT-licensed [yetone/alma](https://github.com/yetone/alma) project. See the [MIT license](LICENSE) and [upstream trademark policy](TRADEMARK.md).

**独立开源项目。** Pipeline 基于 MIT 许可的 T3 Code 源码。结晶系统与双链图谱的设计借鉴 MIT 许可的 Alma。Pipeline 与 T3 Tools, Inc. 无关联，也未获其背书。

## Downloads & Releases / 安装包下载与自动构建

[Download from GitHub Releases / 前往 GitHub Releases 下载](https://github.com/carlye0304/pipeline-open/releases). Each release includes `SHA256SUMS.txt` for verifying its assets. 每个版本提供 SHA-256 校验文件。

[![Pipeline Release](https://github.com/carlye0304/pipeline-open/actions/workflows/pipeline-release.yml/badge.svg)](https://github.com/carlye0304/pipeline-open/actions/workflows/pipeline-release.yml)
[![CI](https://github.com/carlye0304/pipeline-open/actions/workflows/ci.yml/badge.svg)](https://github.com/carlye0304/pipeline-open/actions/workflows/ci.yml)

| Platform / 平台                        | Desktop / 桌面端                                                   | Standalone / 独立运行                    |
| -------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------- |
| macOS (Apple Silicon `arm64`)          | `Pipeline-<version>-arm64.dmg` or `Pipeline-<version>-arm64.zip`   | `pipeline-<version>-darwin-arm64.tar.gz` |
| Linux (`x86_64`)                       | `Pipeline-<version>-x86_64.AppImage` or `Pipeline-<version>-*.deb` | `pipeline-<version>-linux-x64.tar.gz`    |
| Feishu Cloud Sentinel / 飞书云端薄哨兵 |                                                                    | `pipeline-feishu-relay-<version>.tar.gz` |

For the ad-hoc signed macOS build, move Pipeline to Applications before first launch and run `xattr -cr /Applications/Pipeline.app` if macOS quarantines it. macOS 首次启动时，先将应用拖入「应用程序」。如遇隔离提示，运行同一命令后再打开。

Extract the CLI archive and run `./pipeline --help`. For the Feishu relay, follow the bundled quickstart. 解压命令行工具后运行 `./pipeline --help`。飞书哨兵请按包内双语说明启动。

## What you can use now

| Feature                                                                        | What it does                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Multi-repo local agents and linked Git worktrees                               | Run Codex, Claude Code, Antigravity, OpenCode, Cursor, or other providers through ACP. Give each task its own branch and checkout.                                                                                                   |
| Bitwarden Secrets Manager blind proxy and cards                                | Find key names and notes, attach `bws://KEY_NAME` references, and make approved requests with server-side secret substitution.                                                                                                       |
| Alma-style Crystals, bidirectional reference graph, and 30-minute Scratch tray | Capture temporary material, promote reviewed knowledge to formal Crystals, and navigate links in both directions. 在暂存托盘收集材料，将确认过的知识转为正式结晶，并查看双向引用。                                                   |
| PR and local-branch Reading Chains                                             | Review a GitHub PR or a local checkout in reading order. Pipeline tracks which hunks you reviewed and flags changes that need another look. 按阅读链评审 PR 和本地分支，变更后的代码块会提示重读。                                   |
| Feishu relay and Mac read-only bridge                                          | Answer Feishu Topics from local project evidence, queue questions while the Mac is offline, and turn intake tickets into linked multi-repo threads. Mac 离线时先回执并排队，上线后根据本地项目资料只读答复，也可从工单开启多仓会话。 |

## Visual Tour / 功能实测界面截图

These screenshots come from a live Pipeline server, two Git repositories (`miniapp-client` + `backend-api`) with a linked `feat/coupon-ledger` worktree, real authenticated `Codex` (`GPT-6.3-Astra`) turns, and a live local Feishu relay. 截图均采集自真实运行的 Pipeline 服务端、双 Git 仓库与独立 Worktree、真实 `Codex` (`GPT-6.3-Astra`) 多轮对话及本地飞书哨兵。

### Workspace / 多仓工作台与自动结晶材料捕获

Both `miniapp-client` and `backend-api` run in the same workspace; a real `Codex` cross-repo inspection turn automatically attaches as seed material for `优惠券账本`. 同一工作台同时挂载 `miniapp-client` 与 `backend-api`，真实 `Codex` 跨仓分析对话自动捕获为种子结晶材料。

![Pipeline multi-repo workspace with real Codex turn and auto-captured seed material](docs/screenshots/01-pipeline-workspace.png)

### Bitwarden key picker / Bitwarden 盲代理密钥选择

The picker searches metadata (`WECHAT_PAY_MCH_KEY` and its note) and collapses to a clean `bws://WECHAT_PAY_MCH_KEY` handle without exposing secret plaintext. 选择器按元数据检索键名与备注，选中后收敛为 `bws://WECHAT_PAY_MCH_KEY` 句柄，全程零明文暴露。

![Bitwarden key search in Add a secret](docs/screenshots/02a-bws-secret-search.png)

![Bitwarden key selected in Add a secret](docs/screenshots/02-bws-secret-picker.png)

### Alma-style AI Prefill & Formal Crystal Knowledge Card / AI 自动预填与正式结晶知识卡

`✨ AI prefill` synthesizes all 5 `Concept` fields (`Definition`, `Includes`, `Excludes`, `Examples`, `Source`) with human-readable turn provenance chips; confirming promotes it to a read-only Formal `Knowledge card` alongside active seed slots. `✨ AI prefill` 基于真实对话材料自动填满全部 5 个概念字段并附带可读出处胶囊，一键 `Confirm Formal` 升格为只读正式结晶卡片。

![Crystal checklist automatically prefilled across all 5 Concept fields by Codex](docs/screenshots/03a-crystal-ai-prefilled.png)

![Active seed slot, Formal Crystals list, and read-only Formal Knowledge card](docs/screenshots/03-crystal-formal.png)

### Reference graph and backlinks / 双链图谱与反向链接上下文高亮

The graph connects the incoming thread turn, the `优惠券账本` Crystal, and `WECHAT_PAY_MCH_KEY`, with ±90-character backlink excerpts and inline `@优惠券账本` chips in chat messages. 双链图谱连接会话入链、正式结晶与 BWS 密钥，展示前后 ±90 字符反向引用高亮，并在聊天消息气泡内渲染 `@优惠券账本` 内联引用胶囊。

![Coupon-ledger reference graph with highlighted backlink and Bitwarden outlink](docs/screenshots/04-reference-graph-backlinks.png)

### 30-minute Scratch tray / 30 分钟暂存托盘

An expiring `30m` capture and a permanent `Kept` snippet sit beside the composer's inline `@优惠券账本` reference chip. 暂存托盘同时展示 `30m` 倒计时摘录与已固化（`Kept`，不再过期）的永久片段，输入框内渲染 `@优惠券账本` 原子引用胶囊。

![Scratch tray 30m countdown and kept snippet beside inline Crystal chip](docs/screenshots/05-scratch-30m-tray.png)

### Reading Path / 阅读链路分支与 PR 评审

The worktree review opens directly on the first AST call-chain slice (`checkout.ts#prepareOrder` → `coupon.ts#computeCouponDiscount`, tested by `checkout.test.ts#verifyCheckout`), tracks read progress, renders a syntax-highlighted diff, and quotes `@miniapp-client · src/checkout.ts:10-12` as an inline chip. 阅读链路默认定位首个跨文件 AST 调用链切片，关联测试与链外变更，渲染语法高亮 Diff 并一键插入代码行引用胶囊。

![Reading Path with AST call tree, syntax-highlighted diff, and inline code chip](docs/screenshots/06-reading-path-review.png)

### Feishu intake / 飞书薄哨兵与本地只读沙箱桥

The Mac drains a queued offline Feishu question, replies from the read-only sandbox citing `结晶「优惠券账本」` and repository source files, and offers one-click `Start multi-repo thread`. Mac 上线后自动排空离线飞书工单，只读沙箱引用正式结晶「优惠券账本」与仓库源码作答，并支持一键拉起多仓会话。

![Feishu relay connected with an answered ticket citing Formal Crystal and source files](docs/screenshots/07-feishu-relay-intake.png)

## Run from source

Install [Vite+](https://vite.plus/) and an agent CLI on the machine that will run Pipeline. Sign in to the agent using its own CLI.

```sh
git clone https://github.com/carlye0304/pipeline-open.git
cd pipeline-open
vp install
vp run dev
```

Open the local URL printed by the development runner. Add a repository, choose a provider, and start a thread. Select the worktree option when the task should have its own checkout. Run `vp run dev:desktop` for the Electron client.

The server package exposes `pipeline` and `t3` as aliases. From a source checkout, `vp run --filter t3 build:bundle` builds the same CLI entry point, which you can invoke with `node apps/server/dist/bin.mjs --help`.

### Mobile

Start the local client from [apps/mobile](apps/mobile) using the [mobile development guide](docs/internals/13_mobile-development.md). Pair it with the Pipeline server from a reachable address. The Nitro client lives in [apps/mobile-nitro](apps/mobile-nitro).

### Bitwarden Secrets Manager

1. Install the [Bitwarden Secrets Manager CLI](https://bitwarden.com/help/secrets-manager-cli/) on the Pipeline server. Give its machine account access to the specific project it needs, and provide `BWS_ACCESS_TOKEN` through the server process environment.
2. In a secret request, **Add a secret**, or a secret setting on the web client, choose **Bitwarden Secrets Manager (BWS)**. Search keys or notes, select the key, and save the reference. If it is missing, create the named key in Bitwarden and choose **Verify in BWS**. You can optionally configure the project UUID and CLI executable in the web client's secret-provider settings.
3. For MCP HTTP requests, configure `PIPELINE_BWS_ALLOWED_ORIGINS` on the server as a comma-separated list of exact HTTPS origins you trust with the relevant credentials, such as `https://api.example.com`. A local full-access agent can call `bws_list_secret_keys` and `bws_http_request`. Put `{{SECRET:KEY_NAME}}` in the URL path, query, headers, or body. If a card or attachment names a provider, pass that ID in `provider`. For Basic authentication, `basicAuthKey` names a key containing `username:password`.

The authenticated picker endpoints return metadata. The proxy blocks known echo services and does not follow redirects. It masks resolved values and common URL and base64 encodings in the response. Keep Bitwarden notes suitable for display in a client or agent tool result.

### Knowledge and Reading Chains · 知识与阅读链

Open **Knowledge** from a thread to use **Crystals**, **Reference graph**, and **Scratch tray**. Type `@crystal:` or `@飞书:` in the composer to find an object and insert a link. Use **Reading path** from a PR or the thread's changes panel to select a PR or local branch, refresh its snapshot, and mark what you reviewed.

在会话右侧打开 **知识**，即可管理结晶、查看引用图谱，或把临时材料放入 30 分钟暂存托盘。在 PR 或会话变更面板打开 **阅读路径**，选择目标，刷新快照并标记已读。

### Feishu intake · 飞书工单

1. Enable the bot in a Feishu app and subscribe to `im.message.receive_v1` using a long connection. Give it permission to receive and reply in the intended chats and to download message images. For groups in `FEISHU_NO_MENTION_CHAT_IDS`, also grant the permission to receive messages without an @mention. [Feishu message documentation](https://open.feishu.cn/document/server-docs/im-v1/message/intro)
2. On the cloud host, inject `FEISHU_APP_ID`, `FEISHU_APP_SECRET`, `FEISHU_BOT_OPEN_ID`, and `PIPELINE_RELAY_TOKEN` into the relay process environment. Set `FEISHU_ALLOWED_CHAT_IDS` to the comma-separated group IDs and `FEISHU_OWNER_UNION_ID` for direct messages and owner alerts. The relay listens on `127.0.0.1:8787` by default. Put it behind an HTTPS proxy with WebSocket upgrades and bind `FEISHU_RELAY_DB` to a persistent SQLite path.

   ```sh
   vp run --filter @t3tools/feishu-relay build
   node apps/feishu-relay/dist/bin.mjs
   ```

3. Store the same relay token in Bitwarden Secrets Manager. On the Mac, open **Knowledge → Feishu intake → Relay settings**, enter the relay HTTPS origin, select the default multi-repo project, and save the `bws://PIPELINE_RELAY_TOKEN` reference. Use **Test connection** to check the Mac socket.
4. Send a question or screenshot to the configured Feishu group. The relay acknowledges messages while the Mac is offline and forwards the queue on reconnect. Replies use formal Crystals, saved project reviews, and bounded source excerpts. In the intake tab, **Reference** inserts the ticket link and **Start multi-repo thread** opens a linked worktree thread with an editable prompt.

在飞书开放平台启用机器人长连接。云端运行哨兵并保留 SQLite 队列，在 Mac 的 **知识 → 飞书工单 → Relay 设置** 里保存 HTTPS 地址、目标多仓项目和 BWS 引用，再测试连接。群聊可通过 @机器人提交问题，专用群可以设置免 @。开发者可以引用工单或开启带问题和截图链接的多仓会话。

For optional local synthesis, set `PIPELINE_FEISHU_LOCAL_MODEL_URL` to a credential-free OpenAI-compatible base URL on loopback, such as `http://127.0.0.1:11434/v1`, and set `PIPELINE_FEISHU_LOCAL_MODEL` to its model name. The endpoint receives the question and selected excerpts. If it is unavailable, Pipeline replies with the excerpts directly. 可选的本地模型只接收问题和筛选后的资料，模型不可用时直接返回匹配依据。

Optional screenshot mirroring uses `COS_BUCKET`, `COS_REGION`, `COS_SECRET_ID`, `COS_SECRET_KEY`, and optionally `COS_PUBLIC_BASE`. The relay forwards the authenticated upload and writes each mirrored object with `public-read` access. Without COS, the ticket retains the screenshot metadata. 可选的 COS 镜像会生成公开可读截图链接，未配置时工单保留截图元数据。 [COS object ACL](https://www.tencentcloud.com/document/product/436/7749)

## Contributing · 参与开发

The fork runs CI on standard GitHub-hosted runners. Upstream publication, signing, and preview jobs are gated to the upstream repository. For a local check, run `vp run check:changed` and `vp run i18n:check`. See the [development guide](docs/operations/00_development.md) and [contribution instructions](CONTRIBUTING.md).

To refresh the visual tour, install the bundled Playwright Chromium and run the showcase capture from the repository root. 更新实测截图时，可在仓库根目录运行以下命令。

```sh
node scripts/node_modules/playwright-core/cli.js install --only-shell chromium
node scripts/capture-pipeline-showcase.ts
```
