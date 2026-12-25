# Outside agents

Connect external agents (Claude Code or Codex in your terminal, ChatGPT, or any OAuth-capable MCP client) to your T2 Code environment over MCP to read projects/threads, launch and message threads, and monitor events.

## Quick setup

Open the command palette (`Cmd/Ctrl+K`) and run **Use T2 Code in another app (MCP)** (or open **Settings → Sharing & access**), pick your app, and follow the prompts.

- Cloud assistants (like ChatGPT or Claude) require **T2 Connect** enabled on the environment.
- To also reach other machines through the same connection, [link them](./remote-access.md#link-another-environment).
- On a headless host, run `t2 mcp url` to print the running server's MCP endpoint. Use `t2 mcp url --json` to also see whether the URL uses T2 Connect.
- To copy the raw MCP endpoint (`https://<environment-address>/mcp`) of the machine you are on, use **MCP URL** in **Settings → Sharing & access**: it is the T2 Connect address when the tunnel is on, otherwise a `localhost` or `https://` address. For a saved remote environment, open its menu in **Settings → Environments → Copy MCP URL**. OAuth requires `https://` or `localhost` (plain `http://` LAN/Tailscale addresses cannot complete OAuth).

### CLI clients and ChatGPT

- **Claude Code**:
  ```sh
  claude mcp add --transport http t2 https://<environment-address>/mcp
  claude mcp login t2   # add --no-browser on headless hosts
  ```
- **Codex**:
  ```sh
  codex mcp add t2 --url https://<environment-address>/mcp
  codex mcp login t2    # add --no-browser on headless hosts
  ```
- **ChatGPT / other OAuth MCP clients**: Add a custom remote MCP server pointing to `https://<environment-address>/mcp` with **OAuth** authentication (no client ID or secret needed).

## Approve access and permissions

The first time an outside agent connects, approve its sign-in page (via your T2 Connect account, an already-authorized browser, or a one-time pairing code from **Settings → Sharing & access** / `t2 auth pairing create`).

- **Read only**: Inspect projects, threads, providers, and models.
- **Supervised → Full access**: Also launch, message, and stop threads up to the granted permission mode. Managing [workflow runs](./workflows.md) or using approval-skipping agent modes requires **Full access** (or your policy's maximum mode).
- Sign-ins last **30 days**; revoke anytime in **Settings → Sharing & access**.

## Available tools and limits

Tools that act as a running T2 thread (`delegate_task`, `create_threads`, `request_secret`, `html_render`, `preview_*`, `device_*`, `t2_worktree_handoff`) only work for agents running **inside** T2 Code.

- Use `t2_thread_launch` + `t2_thread_wait` / `t2_thread_read` to run and follow work.
- If a launch reply is lost, call `t2_thread_list` from the same session with the original `clientRequestId`, project and environment. Use `allProjects: true` for Scratch. An empty list can mean the launch is still in flight. Retrying `t2_thread_launch` can start work if the first request never arrived.
- Pass `projectId` or `threadId` explicitly (or `allProjects: true` on `t2_thread_list`).
- **MCP Events (`io.modelcontextprotocol/events`)**: Bots can poll, stream, or subscribe via HTTPS webhooks (up to 1-hour leases; latest 1,000 milestones buffered in memory) for turn, approval, guest, PR watch, and workflow events. For local webhook testing, set `T2CODE_MCP_WEBHOOK_ALLOWED_HOSTS=localhost,127.0.0.1` on the server.

## Host scripts (`t2code thread`)

On the server machine itself, drive threads directly without OAuth:

```sh
id=$(t2code thread start . "Find why the tests are slow")
t2code thread send "$id" "Now fix it" --wait
t2code thread send "$id" "Start over: review the diff" --fresh
t2code thread show "$id"
t2code thread configure "$id" --provider codex --model gpt-5.5
t2code thread settle "$id"
t2code thread list
```

- Pass `--worktree <base-branch>`, `--title` / `--generate-title`, `--provider <id> --model <slug>`, `--option id=value` (e.g. `reasoningEffort=high` for Codex, `effort=high` for Claude), or `-` to read the prompt from stdin.
- `--wait` prints the reply and exits `1` on failure/stop or `2` when waiting for user input. Add `--json` for structured output including the thread ID.
- `t2code thread configure` prints a thread's provider and model. With `--provider` and `--model` (and `--option`), it saves them right away, as the `t2_thread_configure` tool does. A running turn keeps its model, and the next turn uses the new one. A running turn blocks a provider change.
- To start a fresh provider session in the same thread, pass `--fresh` to `t2code thread send`. The composer's `/clear` does not work here: `t2code thread send` passes it to the provider as ordinary message text.
- `t2code thread list` shows a thread that asked a question as `needs input`. `t2code thread send` answers that question instead of queuing a new turn. With `--fresh` it exits with an error until the question is answered.
- `t2code thread settle` moves a finished thread out of the active list, as Settle does in the app. A new message brings it back, or run `t2code thread unsettle`.
- `t2code thread show --json` gives each message `createdBy` (`user`, `agent`, or `system`), `creationSource`, and `senderThreadId`. `creationSource` records how the message reached the thread (`web`, `mobile`, `mcp`, `provider`, or `server`). For messages sent from the composer, the web and desktop apps use `web` and the mobile app uses `mobile`. The Nitro mobile trial uses `mobile` for new chats and `web` for follow-ups. `mcp` covers sends from another thread, an outside agent, or a `t2code thread` command. A person's answer to an agent's question can have `creationSource` set to `server`. A `null` `createdBy` or `creationSource` means that detail is unknown. A `null` `senderThreadId` means no thread on this machine is recorded as the sender. A sender on a linked machine is not shown.

## Spaces

Enable **Spaces** in **Settings → Labs** on the destination environment. A connected
agent with Spaces access can search, read pages and blocks, resolve their current
locations and capture bounded context. Read-only clients can inspect content and
ready media; they cannot create or change documents, reserve uploads or finalize
them. Editing requires a client allowed to write. If another editor changes the
same revision, inspect the returned conflict and current content before choosing a
new change. An uncertain write should be checked by its receipt before retrying.
Edits an outside client makes are shown as edited by that client's name on the page, and the page owner can review them block by block and reject some. Agents can also add **Run agent** buttons to a database, which you click to start a session on a row.

For an image, PDF or video, ask the agent to prepare a staged upload, then POST the
original bytes to the returned relative URL on that environment's HTTP address.
The upload needs the exact Content-Length; file bytes and server filesystem paths
are not MCP arguments. Keep the same agent sign-in for upload creation, status and
finalization. Reuse the same request ID for a retry of the same upload, check its
status and finalize it before using the ready asset in a page. Finalization does
not insert a block automatically. Upload grants expire after ten minutes, and the
server enforces file-type, size and storage limits.

Ready media can return metadata or a signed read URL, resolved against that same
environment's HTTP address. Signed reads support downloads and byte ranges. Keep
these bearer links private: anyone holding one can use it until it expires or the
resource becomes unavailable. Revoking the agent's sign-in does not cancel an
already issued link. Disabling Spaces or removing media can make a link unavailable
before expiry. These links and context snapshots do not retain deleted media.

For chat selection scope and child-page opt-in, see [Spaces context](./spaces.md#use-a-page-or-block-in-chat).
