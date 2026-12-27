# Pipeline

Pipeline is a local workspace for running coding agents across repositories. It gives each task a thread and a checkout, with web, desktop, and mobile clients connected to the same server.

Pipeline 是面向多仓库的本地编码智能体工作台。每项任务都可以在独立会话和 Git worktree 中运行，网页、桌面与手机客户端连接同一台服务端。

**Independent MIT-licensed fork.** Pipeline is derived from the MIT-licensed [pingdotgg/t3code](https://github.com/pingdotgg/t3code) source code. Pipeline is an unofficial project and is not affiliated with or endorsed by T3 Tools, Inc. The Crystal and bidirectional reference graph designs are adapted from the MIT-licensed [yetone/alma](https://github.com/yetone/alma) project. See the [MIT license](LICENSE) and [upstream trademark policy](TRADEMARK.md).

**独立开源项目。** Pipeline 基于 MIT 许可的 T3 Code 源码。结晶系统与双链图谱的设计借鉴 MIT 许可的 Alma。Pipeline 与 T3 Tools, Inc. 无关联，也未获其背书。

## What you can use now

| Feature                                          | What it does                                                                                                                                                                                                 |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Multi-repo local agents and linked Git worktrees | Run Codex, Claude Code, Antigravity, OpenCode, Cursor, or other providers through ACP. Use a linked worktree to keep each task's branch and checkout isolated.                                               |
| Bitwarden Secrets Manager blind proxy and cards  | Search key names and notes, bind a `bws://KEY_NAME` reference to a request or attachment, and verify newly created keys in the card. Agents can make approved requests with server-side secret substitution. |
| Pull request review guides                       | Follow a generated reading order through the changes in a pull request.                                                                                                                                      |

## Roadmap · 路线图

- **Alma-parity Crystal system and bidirectional reference graph, with a 30-minute scratch tray.** Collect temporary notes and links in the scratch tray, then turn the material worth keeping into linked Crystals. 结晶系统与双链图谱把值得长期保存的材料变成双向链接，30 分钟暂存托盘承载临时记录。
- **PR and local-branch reading-chain review.** Extend the existing pull request guide workflow to local branch diffs. 阅读链路评审将已有的 PR 阅读顺序扩展到本地分支差异。
- **Thin-cloud Feishu bot sentinel.** Plan a lightweight `@t3tools/feishu-relay` and a real-time, read-only bridge to the local sandbox for intake and inspection. 飞书哨兵负责轻量接入，本地沙箱桥提供实时只读查询。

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

## Contributing · 参与开发

The fork runs CI on standard GitHub-hosted runners. Upstream publication, signing, and preview jobs are gated to the upstream repository. For a local check, run `vp run check:changed` and `vp run i18n:check`. See the [development guide](docs/operations/00_development.md) and [contribution instructions](CONTRIBUTING.md).
