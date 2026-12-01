# Outside agents

Connect external agents (Claude Code or Codex in your terminal, ChatGPT, or any OAuth-capable MCP client) to your Cove Code environment over MCP to read projects and threads, launch and message threads, and monitor events. Each agent signs in once, and you choose what it may do.

## Quick setup

Open the command palette (`Cmd/Ctrl+K`) and run **Use Cove Code in another app (MCP)** (or open **Settings → Sharing & access**), pick your app, and follow the prompts. To also reach other machines through the same sign-in, enable **Settings → Labs → Linked environments** and [link them](./remote-access.md#link-another-environment).

Cove Connect provides encrypted connections for Cove clients, not a public MCP endpoint for other apps. To connect an outside agent, use a direct address for the environment, as described below. An assistant running on another service needs its own route to that address.

## Get the MCP URL

Open an environment's menu in **Settings → Environments** and choose **Copy MCP URL**. The URL is the environment's direct address followed by `/mcp`, for example:

```text
https://<environment-address>/mcp
```

The copied URL uses a saved direct route. It is available only when the environment has such a route; the control-plane address is not an MCP server.

- **An agent on your own computers** can use `localhost` on the host or an `https` address such as [Tailscale HTTPS](./remote-access.md#tailscale-https). Signing in sends the agent's credentials to the environment, so agents require `https` or `localhost` to complete sign-in. A plain-`http` LAN or Tailscale address lets an agent find the environment but not finish signing in.
- **A hosted agent**, such as ChatGPT or a cloud bot, needs an HTTPS address it can reach from the internet. Cove Connect does not provide this address. A Tailscale address only works from your own tailnet.

## Approve access and permissions

The first time an outside agent connects, it opens the environment's sign-in page. That page names the agent and where its access goes:

- For an agent on your computer, approval returns to a `localhost` address on the computer that opened the page.
- For a hosted agent, approval goes to that service, such as `chatgpt.com`. Anyone who runs that service gets the access.

Only approve a sign-in you just started. On the environment's own page, enter a code from **Use Cove Code in another app (MCP)**, **Settings → Sharing & access**, or `cove auth pairing create` on the host. A browser already signed in to the environment with permission to manage access can approve without a code.

- **Read only**: Inspect projects, threads, providers, and models.
- **Supervised → Full access**: Also launch, message, and stop threads up to the granted permission mode. Managing [workflow runs](./workflows.md) or using approval-skipping agent modes requires **Full access** (or your policy's maximum mode).
- Sign-ins last **30 days**; revoke anytime in **Settings → Sharing & access**.

## Claude Code

```sh
claude mcp add --transport http cove https://<environment-address>/mcp
claude mcp login cove
```

`claude mcp login` opens the sign-in page in your browser. On a machine without a browser, add `--no-browser`, open the printed URL elsewhere, and paste the final URL back when asked. `claude mcp list` shows `cove` as connected once you approve.

## Codex

```sh
codex mcp add cove --url https://<environment-address>/mcp
codex mcp login cove
```

`codex mcp login --no-browser` prints the sign-in URL instead of opening it. `codex mcp list` shows `cove` with OAuth once you approve.

## ChatGPT

Add the environment as a custom MCP app in ChatGPT's apps settings:

1. Create a new app or plugin with a custom MCP server.
2. Set the server URL to `https://<environment-address>/mcp`, using a public HTTPS address that ChatGPT can reach. Cove Connect does not supply this address.
3. Choose **OAuth** for authentication. ChatGPT discovers the rest; you do not need a client ID or secret.
4. Create the app, then approve the sign-in page that opens.

## Other agents and bots

Any agent that supports remote MCP servers over HTTP with OAuth can connect. Give it the MCP URL and choose OAuth, and the agent finds the sign-in settings itself. Agents without OAuth support cannot connect.

## Available tools and limits

Tools that act as a running Cove Code thread (`delegate_task`, `create_threads`, `request_secret`, `html_render`, `preview_*`, `device_*`, `t3_worktree_handoff`) only work for agents running **inside** Cove Code. They still appear in an outside agent's tool list, but calling one returns an error.

- Use `t3_thread_launch` + `t3_thread_wait` / `t3_thread_read` to run and follow work.
- Pass `projectId` or `threadId` explicitly (or `allProjects: true` on `t3_thread_list`).
- **MCP Events (`io.modelcontextprotocol/events`)**: Bots can poll, stream, or subscribe via HTTPS webhooks (up to 1-hour leases; the latest 1,000 milestones are buffered in memory) for turn, approval, guest, PR watch, and workflow events. For local webhook testing, set `T3CODE_MCP_WEBHOOK_ALLOWED_HOSTS=localhost,127.0.0.1` on the server.

## Host scripts (`cove thread`)

On the server machine itself, drive threads directly without OAuth:

```sh
id=$(cove thread start . "Find why the tests are slow")
cove thread send "$id" "Now fix it" --wait
cove thread show "$id"
cove thread list
```

`.` means the project that contains the current folder, or a git worktree of its repository; a project id also works. A new thread uses the project's default model and permission mode, and runs in the project folder unless you pass `--worktree <base-branch>`. `send` never interrupts: a busy thread gets the message as its next turn. Pass `-` as the message to read it from stdin.

- Pass `--worktree <base-branch>`, `--title` / `--generate-title`, `--provider <id> --model <slug>`, `--option id=value` (e.g. `reasoningEffort=high` for Codex, `effort=high` for Claude), or `-` to read the prompt from stdin.
- `--wait` prints the reply and exits `1` on failure/stop or `2` when waiting for user input. Add `--json` for structured output including the thread ID.

## Remove an agent

Approved agents appear under **Settings → Sharing & access** like other clients. Revoke one there to cut off its access immediately. A sign-in lasts 30 days; after that the agent asks you to approve it again.
