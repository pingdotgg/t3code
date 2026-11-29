# Codey

Use [Codey](https://github.com/yaoshining/codey) as a separate provider from Pi. T3 Code starts Codey on the server where your project lives, including when you connect from another device.

1. Install Codey on that server. Use the `codey` executable; the `codey-t3` compatibility wrapper isn't needed.
2. On the server, run `codey auth login <provider>` (or `codey auth login <provider> --api-key`). Sign in with the same agent configuration directory you plan to use in T3 Code.
3. In web or desktop **Settings → Providers**, enable **Codey** and refresh its status. Select **Codey** and a model when starting a thread, including from the mobile app.

Set **Binary path** if `codey` isn't on the server's `PATH`. **Agent configuration directory** defaults to Codey's `~/.codey/agent`; **Session directory** follows Codey's configuration unless you override it. Both paths refer to the server. An instance can also set environment variables, launch arguments, and custom model IDs in `provider/model` format. When configuring a separate account, use a separate agent configuration directory. T3 Code does not copy Pi credentials or sessions into Codey.

Use the directory fields instead of `--agent-dir` or `--session-dir` in launch arguments. T3 Code manages the RPC mode and session selection; the standalone Codey sandbox is not supported by this integration. Choose **Codey default** to let Codey use its configured model. Background discovery skips extensions and MCP; a model registered only by an extension can be entered as a custom model for use in live threads.

For updates, rerun Codey's installer with the release or revision you want, then refresh the provider status. T3 Code checks the bundled Pi runtime through `codey --pi-version` and displays the Codey release version.

If Codey returns unrelated results when searching again for `link_pull_request` or `watch_pull_request`, update to a revision that includes [Codey's already-loaded tool search fix](https://github.com/yaoshining/codey/pull/53). Older versions can leave a tool out of search results even while it is still callable.

Codey **Auto** sessions intentionally run without T3 MCP tools. In modes with T3 MCP, a delegated child can link a PR, but watching must be started from a top-level thread.
