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

## Milestone event webhooks

MCP Events (`io.modelcontextprotocol/events`, SEP-3415) delivers milestone
events — thread turns, run settlements, input requests, PR watch and workflow
events — three ways: `events/poll` (pull), `events/stream` (push over the MCP
connection), and HTTPS webhooks. Webhooks suit clients that cannot hold a
connection open or poll, such as serverless bots.

Events are only served to clients that speak protocol version `2026-07-28`
and advertise the events extension. Every events request carries:

- `Mcp-Method` and `Mcp-Name` headers (for example `events/subscribe` and
  `thread.run_settled`),
- `Mcp-Protocol-Version: 2026-07-28`,
- per-request `_meta` with `io.modelcontextprotocol/protocolVersion`,
  `io.modelcontextprotocol/clientInfo`, and
  `io.modelcontextprotocol/clientCapabilities` advertising
  `io.modelcontextprotocol/events`.

Call `server/discover` to list the event types and delivery modes the server
offers.

### Subscribe

Send `events/subscribe` with the event name and a webhook delivery:

```json
{
  "name": "thread.run_settled",
  "delivery": {
    "mode": "webhook",
    "url": "https://example.com/t3-events",
    "secret": "whsec_<base64-encoded secret>"
  },
  "cursor": null,
  "ttlMs": 900000
}
```

- `cursor` resumes from a previous position; `null` starts from now. Buffered
  events (the latest 1,000 milestones) replay from an older cursor.
- `arguments` optionally filters the event (for example
  `{ "projectIds": ["…"] }`); the shape depends on the event type.
- Only the outside client's own OAuth session can subscribe — threads and
  host scripts cannot. One client may hold at most 100 subscriptions.

Before the first event, the server verifies the endpoint: it POSTs
`{ "type": "verification", "challenge": "…" }`, signed like any other
delivery, and the endpoint must answer `200` with
`{ "challenge": "<same value>" }`. A failed check is remembered for
5 minutes.

The result is the subscription: `{ "id": "sub_…", "cursor": "…", "truncated": false }`.

### Refresh and unsubscribe

Subscriptions live in memory with a lease of 1 minute to 1 hour (`ttlMs`;
15 minutes by default). They do not survive a server restart. Refresh by
sending the same `events/subscribe` again before the lease expires — it
returns the same `id`, the current `cursor`, and a `deliveryStatus`
(`active`, `lastError`, `lastDeliveryAt`). To end a subscription, send
`events/unsubscribe` with the same `name` and `delivery`. Revoking or
expiring the client's sign-in ends its subscriptions with a final
`terminated` delivery.

### Receiving events

Each delivery is one event, POSTed in order; the next goes out only after the
current one resolves:

```json
{
  "eventId": "evt_…",
  "name": "thread.run_settled",
  "cursor": "…",
  "data": { "id": "…", "threadId": "…", "outcome": "completed" }
}
```

Headers include `webhook-id` (the event's ID), `webhook-timestamp`,
`webhook-signature`, and `x-mcp-subscription-id`. Failures retry up to
5 times over about 7.5 minutes (0 s, +30 s, +1 m, +2 m, +4 m); `410` and
`413` responses are not retried. Answer `2xx` once the event is stored.

### Verify signatures

Deliveries are signed with
[Standard Webhooks](https://www.standardwebhooks.com/). The signing key is
the base64-decoded secret with the `whsec_` prefix removed. A delivery is
authentic when any `v1,` entry in `webhook-signature` equals the base64
HMAC-SHA256 of:

```
<webhook-id>.<webhook-timestamp>.<raw request body>
```

Compare in constant time, and check the timestamp is recent. Rotating the
secret (refresh with a new one) signs with both secrets for 5 minutes.

### Endpoint requirements

- The URL must be `https` and resolve only to globally routable addresses;
  the server checks every resolved address before connecting and does not
  follow redirects. Plain HTTP and private addresses are refused.
- For local development, allowlist hosts on the server with
  `T3CODE_MCP_WEBHOOK_ALLOWED_HOSTS=localhost,127.0.0.1`.
- Keep responses small and fast: verification reads at most 8 KiB, event
  response bodies are ignored, and each request times out after 10 s.

## Host scripts (`t3 thread`)

On the server machine itself, drive threads directly without OAuth:

```sh
id=$(t3 thread start . "Find why the tests are slow")
t3 thread send "$id" "Now fix it" --wait
t3 thread show "$id"
t3 thread configure "$id" --provider codex --model gpt-5.5
t3 thread list
```

- Pass `--worktree <base-branch>`, `--title` / `--generate-title`, `--provider <id> --model <slug>`, `--option id=value` (e.g. `reasoningEffort=high` for Codex, `effort=high` for Claude), or `-` to read the prompt from stdin.
- `--wait` prints the reply and exits `1` on failure/stop or `2` when waiting for user input. Add `--json` for structured output including the thread ID.
- `t3 thread configure` prints a thread's provider and model. With `--provider` and `--model` (and `--option`), it saves them right away, as the `t3_thread_configure` tool does. A running turn keeps its model, and the next turn uses the new one. A running turn blocks a provider change.
- `t3 thread list` shows a thread that asked a question as `needs input`. `t3 thread send` answers that question instead of queuing a new turn.
