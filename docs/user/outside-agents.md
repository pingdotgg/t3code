# Outside agents

Connect external agents (Claude Code or Codex in your terminal, ChatGPT, or any OAuth-capable MCP client) to your T3 Code environment over MCP to read projects/threads, launch and message threads, and monitor events.

## Quick setup

Open the command palette (`Cmd/Ctrl+K`) and run **Use T3 Code in another app (MCP)** (or open **Settings → Sharing & access**), pick your app, and follow the prompts.

- Cloud assistants (like ChatGPT or Claude) require **T3 Connect** enabled on the environment.
- To also reach other machines through the same connection, [link them](./remote-access.md#link-another-environment).
- On a headless host, run `t3 mcp url` to print the running server's MCP endpoint. Use `t3 mcp url --json` to also see whether the URL uses T3 Connect.
- To copy the raw MCP endpoint (`https://<environment-address>/mcp`) of the machine you are on, use **MCP URL** in **Settings → Sharing & access**: it is the T3 Connect address when the tunnel is on, otherwise a `localhost` or `https://` address. For a saved remote environment, open its menu in **Settings → Environments → Copy MCP URL**. OAuth requires `https://` or `localhost` (plain `http://` LAN/Tailscale addresses cannot complete OAuth).

### CLI clients and ChatGPT

- **Claude Code**:
  ```sh
  claude mcp add --transport http t3 https://<environment-address>/mcp
  claude mcp login t3   # add --no-browser on headless hosts
  ```
- **Codex**:
  ```sh
  codex mcp add t3 --url https://<environment-address>/mcp
  codex mcp login t3    # add --no-browser on headless hosts
  ```
- **ChatGPT / other OAuth MCP clients**: Add a custom remote MCP server pointing to `https://<environment-address>/mcp` with **OAuth** authentication (no client ID or secret needed).

## Approve access and permissions

The first time an outside agent connects, approve its sign-in page (via your T3 Connect account, an already-authorized browser, or a one-time pairing code from **Settings → Sharing & access** / `t3 auth pairing create`).

- **Read only**: Inspect projects, threads, providers, and models.
- **Supervised → Full access**: Also launch, message, and stop threads up to the granted permission mode. Managing [workflow runs](./workflows.md) or using approval-skipping agent modes requires **Full access** (or your policy's maximum mode).
- Sign-ins last **30 days**; revoke anytime in **Settings → Sharing & access**.

## Available tools and limits

Tools that act as a running T3 thread (`delegate_task`, `create_threads`, `request_secret`, `html_render`, `preview_*`, `device_*`, `t3_worktree_handoff`) only work for agents running **inside** T3 Code.

- Use `t3_thread_launch` + `t3_thread_wait` / `t3_thread_read` to run and follow work.
- If a launch reply is lost, call `t3_thread_list` from the same session with the original `clientRequestId`, project and environment. Use `allProjects: true` for Scratch. An empty list can mean the launch is still in flight. Retrying `t3_thread_launch` can start work if the first request never arrived.
- Pass `projectId` or `threadId` explicitly (or `allProjects: true` on `t3_thread_list`).
- **MCP Events (`io.modelcontextprotocol/events`)**: Bots can poll, stream, or subscribe via HTTPS webhooks (up to 1-hour leases; latest 1,000 milestones buffered in memory) for turn, approval, guest, PR watch, and workflow events. For local webhook testing, set `T3CODE_MCP_WEBHOOK_ALLOWED_HOSTS=localhost,127.0.0.1` on the server.

## Host scripts (`t3 thread`)

```sh
claude mcp add --transport http t3 https://<environment-address>/mcp
claude mcp login t3
```

`claude mcp login` opens the sign-in page in your browser. On a machine
without a browser, add `--no-browser`, open the printed URL elsewhere, and
paste the final URL back when asked. `claude mcp list` shows `t3` as connected
once you approve.

## Codex

```sh
codex mcp add t3 --url https://<environment-address>/mcp
codex mcp login t3
```

`codex mcp login --no-browser` prints the sign-in URL instead of opening it.
`codex mcp list` shows `t3` with OAuth once you approve.

## ChatGPT

Add the environment as a custom MCP app in ChatGPT's apps settings:

1. Create a new app or plugin with a custom MCP server.
2. Set the server URL to `https://<environment-address>/mcp`, using the T3
   Connect address.
3. Choose **OAuth** for authentication. ChatGPT discovers the rest; you do not
   need a client ID or secret.
4. Create the app, then approve the sign-in page that opens.

## Muse and Grok Bot as threads

### Personal Muse in T4

If the host has a personal Muse connection, open its designated project,
start a thread and choose **Muse** in the model picker. Send a message or attach a file.
Each T4 thread uses its own Muse side chat. Send follow-ups in the same
thread to keep the conversation. The host keeps a separate signed-in browser
profile, so you can close the setup window. Keep the connector setup chat
in Muse so the host can verify the account before starting new chats.

T4 sends your text when you submit it. A delivery notice appears when
T4 sees your message in Muse. If you see a delay reminder, check Muse for
a confirmation before sending anything again. The reminder never repeats
your request. The connector can return one answer
to the active request. It cannot read your inbox or browse T4 files.
Muse can still ask for confirmation in its own app. T4 never accepts those prompts for you.

Your private Muse project is for your own conversations. To let agents use
the same account, open **Company**, select a project and turn on **Allow all
company agents to use Muse**. This covers current and future agents in that
project on this host. Ask an agent there to delegate to Muse. A separate
Muse thread receives the task. The parent agent gets the reply automatically.
Muse may remember information across conversations, including work for other
companies using this account.

- **Review replies before sharing** holds each new answer for the owner.
  Refresh the Muse section to see pending replies. Share or decline each one.
  A pending answer expires after 24 hours or when the host restarts. Turning
  off review does not release answers that are already waiting.
- **Allow this company to send attached files to Muse** starts off. Enabling
  it lets agents select files attached to the user message that started
  their current run by name with `delegate_task` and `museAttachmentNames`.
  Name the files you want the agent to send. Local paths and files on another
  machine are unsupported. You can also attach files directly in a Muse thread.
  File sharing controls attachments. An agent can still include information it
  knows in the task text.
- Send up to ten files, 10 MiB each and 20 MiB total. Use PNG, JPEG, GIF,
  WebP, PDF or UTF-8 TXT, MD or CSV. Keep terminal or editor context out of
  the message. Muse returns text through the connector.
- Turn off company access to cancel pending requests and discard held
  replies. Turning access back on starts with file sharing off again.
  Revoking access cannot remove previously uploaded files from Muse.

**Stop** stops T4 waiting for an answer. It cannot recall work already sent
to Muse. If a turn times out or the host restarts during a turn, check the
Muse conversation before sending again. Completed conversations stay linked.
To revoke replies, disconnect the matching **T4 Personal** connector in
Muse settings. To stop sending as well, disable the provider in T4.

#### Ask Muse about a signed-in page

On the machine that hosts Muse, open **T4 Website Access** and explicitly
allow a saved page to share text with your personal Muse. In that project's
Muse thread, start the message with the saved name on a line of its own.
An authorized company agent can use the same format when delegating.

```text
site:supplier
Which quote expires first?
```

T4 sends up to 12,000 characters of visible page text with this question.
Anyone allowed to use Muse in the project can request that excerpt. Check
what appears on the page before enabling sharing. The website session stays
on this machine. Muse gets no browser controls. Revoking access stops future
requests but cannot recall text already shared with Muse.

### Inbox connections

The standard **Muse** and **Grok Bot** providers let cloud agents pick up
work from an inbox. Once a bot is connected, a company's hub shows **New Muse
thread** and **New Grok Bot thread**, and the command palette has the same
actions. The thread stays running until the bot checks in, does the work, and
replies. Until a bot has checked in, its provider shows that it is waiting for
it to connect.

1. Give the environment an internet address with T3 Connect (`t3 up`; see
   [Remote access](./remote-access.md)) and copy its MCP URL as described
   above.
2. Connect the bot over OAuth. In the Grok app, add a custom connector with the
   MCP URL. Muse connects to the MCP URL as a remote MCP server.
3. Approve the sign-in with **Supervised** or higher. A read-only bot cannot
   collect or answer messages.
4. Ask the bot to check once for work. For Muse, say "Call
   `t3_bridge_inbox` once with agent `museBot`. Do each task. Reply with
   `t3_bridge_reply`, and set done when finished. Never answer with
   `t3_thread_send`." Use `grokBot` for Grok Bot. T3 refuses a bot's
   `t3_thread_send` to its own threads, since that would post as you.
   A bot only sees new threads when it checks in. A recurring routine is
   optional and consumes usage even when there is nothing to do. A running
   thread shows when the bot last checked in.

The built-in Muse inbox receives your message text, including links, along with
timestamps, the thread ID and whether the task was delivered before. It leaves
out attachment names, the thread title, project details and company files.
Grok Bot also receives project and thread details, attachment names and the
project's `company/BRAIN.md`, `company/CHANNELS.md` and `company/DESIGN.md`
when they exist.

If the bot collects a message but does not reply on that thread within 10
minutes, it can receive the message again on a later check-in. Messages you send
while a thread is running join its open task. Before a bot sends, publishes,
or pays for something, it can ask with `t3_bridge_request_approval`, and an
approval card appears in the thread. Approve or Decline it, adding a note if you
decline. The bot gets your decision the next time it checks in.
Stop ends the task, and the bot's
later replies to it are refused.

To see a conversation you had in the bot's own app, ask the bot to share it
with T3 Code, for example: "Share this conversation to T3 Everything with
`t3_bridge_share`, in project Bitty Construction." It appears as a thread on
that bot, and the bot does not receive it as new work. The bot gets a thread
id back; asking it to share again adds only the newer messages to the same
thread. To copy chats in regularly, add that to the bot's routine. The bot
decides what to share, so a chat it was not asked to share does not appear.
Sharing also hands the bot any new messages waiting for it, so a bot that shares
often answers sooner.

To have a coding agent finish what a bot started, choose **Send to Claude** or
**Send to Codex** from the thread's menu or the command palette. A new thread
opens in the same project with a link to the bot's thread, which the coding agent
reads before it starts. Add instructions before you send it.

Grok Bot tasks carry a `projectId`. With it, an authorized bot can read the company's inbox
with `t3_company_inbox` and `t3_company_message`, and draft replies and posts
with `t3_company_draft`; you send them from Settings → Company. See
[Company channels](./company-channels.md).

Open tasks survive a restart of the environment: each one reopens in its
thread with its unread messages and approval cards. To bridge another hosted
agent, add an **Agent bridge** provider in **Settings → Providers → Add
provider**. A bot that names an unknown agent is told the valid ids.

## Other agents and bots

Any agent that supports remote MCP servers over HTTP with OAuth can connect. Give
it the MCP URL and choose OAuth, and the agent finds the sign-in settings itself.
Agents without OAuth support cannot connect.

## Scripts on the host

On the machine that runs the environment, `t3 thread` uses the same tools
without a sign-in:

```sh
id=$(t3 thread start . "Find why the tests are slow")
t3 thread send "$id" "Now fix it" --wait
t3 thread send "$id" "Start over: review the diff" --fresh
t3 thread show "$id"
t3 thread configure "$id" --provider codex --model gpt-5.5
t3 thread settle "$id"
t3 thread list
```

- Pass `--worktree <base-branch>`, `--title` / `--generate-title`, `--provider <id> --model <slug>`, `--option id=value` (e.g. `reasoningEffort=high` for Codex, `effort=high` for Claude), or `-` to read the prompt from stdin.
- `--wait` prints the reply and exits `1` on failure/stop or `2` when waiting for user input. Add `--json` for structured output including the thread ID.
- `t3 thread configure` prints a thread's provider and model. With `--provider` and `--model` (and `--option`), it saves them right away, as the `t3_thread_configure` tool does. A running turn keeps its model, and the next turn uses the new one. A running turn blocks a provider change.
- To start a fresh provider session in the same thread, pass `--fresh` to `t3 thread send`. The composer's `/clear` does not work here: `t3 thread send` passes it to the provider as ordinary message text.
- `t3 thread list` shows a thread that asked a question as `needs input`. `t3 thread send` answers that question instead of queuing a new turn. With `--fresh` it exits with an error until the question is answered.
- `t3 thread settle` moves a finished thread out of the active list, as Settle does in the app. A new message brings it back, or run `t3 thread unsettle`.
- `t3 thread show --json` gives each message `createdBy` (`user`, `agent`, or `system`), `creationSource`, and `senderThreadId`. `creationSource` records how the message reached the thread (`web`, `mobile`, `mcp`, `provider`, or `server`). For messages sent from the composer, the web and desktop apps use `web` and the mobile app uses `mobile`. The Nitro mobile trial uses `mobile` for new chats and `web` for follow-ups. `mcp` covers sends from another thread, an outside agent, or a `t3 thread` command. A person's answer to an agent's question can have `creationSource` set to `server`. A `null` `createdBy` or `creationSource` means that detail is unknown. A `null` `senderThreadId` means no thread on this machine is recorded as the sender. A sender on a linked machine is not shown.
