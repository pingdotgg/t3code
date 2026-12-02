# Codey

Use [Codey](https://github.com/yaoshining/codey) as a separate provider from Pi. T3 Code starts Codey on the server where your project lives, including when you connect from another device.

1. Install Codey on that server. Use the `codey` executable; the `codey-t3` compatibility wrapper isn't needed.
2. On the server, run `codey auth login <provider>` (or `codey auth login <provider> --api-key`). Sign in with the same agent configuration directory you plan to use in T3 Code.
3. In web or desktop **Settings → Providers**, enable **Codey** and refresh its status. Select **Codey** and a model when starting a thread, including from the mobile app.

Set **Binary path** if `codey` isn't on the server's `PATH`. **Agent configuration directory** defaults to Codey's `~/.codey/agent`; **Session directory** follows Codey's configuration unless you override it. Both paths refer to the server. An instance can also set environment variables, launch arguments, and custom model IDs in `provider/model` format. When configuring a separate account, use a separate agent configuration directory. T3 Code does not copy Pi credentials or sessions into Codey.

Use the directory fields instead of `--agent-dir` or `--session-dir` in launch arguments. T3 Code manages the RPC mode and session selection; the standalone Codey sandbox is not supported by this integration. Choose **Codey default** to let Codey use its configured model.

To use LiteLLM or another custom backend, configure it with `/provider` in Codey, then refresh the Codey instance in **Settings → Providers** and select the model in a new thread. Automatic discovery of saved `/provider` models requires a Codey build that includes [the offline catalog command](https://github.com/yaoshining/codey/pull/57) and uses Codey's default agent directory. Refreshing the catalog makes no requests to the backend. The live thread uses the backend configured in Codey.

With an alternate agent directory, T3 Code still discovers models exposed by Codey's ordinary RPC inventory, including models configured in that directory's `models.json`. Background discovery skips extensions and MCP. You can enter a model registered by another extension as a custom model for live threads.

For updates, rerun Codey's installer with the release or revision you want, then refresh the provider status. T3 Code checks the bundled Pi runtime through `codey --pi-version` and displays the Codey release version.

If Codey returns unrelated results when searching again for `link_pull_request` or `watch_pull_request`, update to a revision that includes [Codey's already-loaded tool search fix](https://github.com/yaoshining/codey/pull/53). Older versions can leave a tool out of search results even while it is still callable.

Codey **Auto** sessions intentionally run without T3 MCP tools. In modes with T3 MCP, a delegated child can link a PR, but watching must be started from a top-level thread.

## Plan in Codey Auto

In **Settings → Providers → Codey**, turn on **Enable Plan for new Auto chats**. The server must run macOS with Seatbelt and a Codey build that includes [native Auto Plan](https://github.com/yaoshining/codey/pull/69). This applies to new Codey chats using **Auto**. Existing chats keep their original mode and history, and Plan-enabled chats can still resume after you turn the setting off.

- Send `/plan` or `/plan <task>` to start. Follow-up messages stay in read-only Plan.
- Send `/plan cancel` to discard the draft and stay in Plan.
- Send `/plan execute` once you have a plan. In the question card, choose **Return to Auto** to leave Plan or **Stay in Plan** to keep planning. Confirming never starts execution. Send a separate message when you want Codey to act.

## Review in Codey Auto

In a native macOS Auto chat, send `/review` to review staged, unstaged, and untracked changes.
Send `/review <local-branch>` to review only committed changes from the merge base with that
local branch to the current commit. Use a Codey build that includes
[local base branch review](https://github.com/yaoshining/codey/pull/66).
Branch review does not fetch or include pending workspace changes.

Send `/review --commit <full 40-character SHA>` to review a single local non-merge commit.
Codey compares it with its parent, or with the empty tree for a root commit. This requires a
[Codey build with single-commit review in Auto](https://github.com/yaoshining/codey/pull/71).
Older Codey builds show an update prompt when you submit the command.
