# Pipeline

Pipeline is a local workspace for running coding agents across repositories. It gives each task a thread and a checkout, with web, desktop, and mobile clients connected to the same server.

Pipeline 是面向多仓库的本地编码智能体工作台。每项任务都可以在独立会话和 Git worktree 中运行，网页、桌面与手机客户端连接同一台服务端。

**Independent MIT-licensed fork.** Pipeline is derived from the MIT-licensed [pingdotgg/t3code](https://github.com/pingdotgg/t3code) source code. Pipeline is an unofficial project and is not affiliated with or endorsed by T3 Tools, Inc. The Crystal and bidirectional reference graph designs are adapted from the MIT-licensed [yetone/alma](https://github.com/yetone/alma) project. See the [MIT license](LICENSE) and [upstream trademark policy](TRADEMARK.md).

**独立开源项目。** Pipeline 基于 MIT 许可的 T3 Code 源码。结晶系统与双链图谱的设计借鉴 MIT 许可的 Alma。Pipeline 与 T3 Tools, Inc. 无关联，也未获其背书。

## What you can use now

| Feature                                                                        | What it does                                                                                                                                                                                                                         |
| ------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Multi-repo local agents and linked Git worktrees                               | Run Codex, Claude Code, Antigravity, OpenCode, Cursor, or other providers through ACP. Give each task its own branch and checkout.                                                                                                   |
| Bitwarden Secrets Manager blind proxy and cards                                | Find key names and notes, attach `bws://KEY_NAME` references, and make approved requests with server-side secret substitution.                                                                                                       |
| Alma-style Crystals, bidirectional reference graph, and 30-minute Scratch tray | Capture temporary material, promote reviewed knowledge to formal Crystals, and navigate links in both directions. 在暂存托盘收集材料，将确认过的知识转为正式结晶，并查看双向引用。                                                   |
| PR and local-branch Reading Chains                                             | Review a GitHub PR or a local checkout in reading order. Pipeline tracks which hunks you reviewed and flags changes that need another look. 按阅读链评审 PR 和本地分支，变更后的代码块会提示重读。                                   |
| Feishu relay and Mac read-only bridge                                          | Answer Feishu Topics from local project evidence, queue questions while the Mac is offline, and turn intake tickets into linked multi-repo threads. Mac 离线时先回执并排队，上线后根据本地项目资料只读答复，也可从工单开启多仓会话。 |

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
