# Remote architecture

Each connection joins a client to one environment over HTTP and WebSocket. Direct access, Tailscale,
SSH, and T3 Connect change how the client reaches the server; they do not introduce a different
execution model.

## Identity is independent of the route

- An environment keeps its ID across restarts and endpoint changes. Repository identity can
  correlate clones across environments (preferring `upstream` for PR features, grouping forks by
  `origin`), but work never silently crosses environments.
- [Environment ID initialization](../../apps/server/src/environment/ServerEnvironment.ts) publishes
  atomically and retains repair state so concurrent initializers choose the same winner; do not
  sweep that recovery state as temp cleanup.
- **Routes are untrusted hints.** Only the connecting client can prove reachability. Never fall back
  to loopback when a shareable endpoint is unavailable (loopback names the client's own machine).
  Verify a direct or learned route answers as the expected environment before sending credentials,
  and never let a token paired over HTTPS downgrade to plain HTTP.
- Pull request routing trust covers the saved route set: adding or changing a route revokes trust;
  reordering does not.

## Peer links

A [peer link](../../apps/server/src/peer/PeerLinks.ts) lets one environment's agents work in another
by signing in to the target's `/mcp` as an ordinary OAuth client (`t3code-peer-link`). The receiving
side lists and revokes it in Sharing & access like any other session, and owns its expiry/renewal.

- **Mode ceilings always narrow.** Forwarded calls carry the calling agent's modes in
  `T3-Mode-Limit`, which the receiving `/mcp` can only intersect downward with the link's approved
  access.
- **Non-full-access links are fenced by `linkOrigin`.** Threads launched by a peer link (and their
  derived forks, subagents, and spawned threads) carry an immutable `linkOrigin` stamp enforced in
  shared access rules ([`mcp/linkOrigin.ts`](../../apps/server/src/mcp/linkOrigin.ts)). Below full
  access, linked work can mutate only threads with the same origin, cannot touch projects, settings,
  scheduled tasks, or further links, and skips project setup scripts and worktree layout commands
  (in a project that declares a layout, a worktree launch or handoff for such a thread fails;
  restoring a missing folder brings back plain checkouts). Full-access links are not fenced because
  their agents already run as the receiving OS user. Being unfenced only answers who asked: a
  layout command still runs only with a person's approval of its text, and for an agent only from
  a thread in Full access, both checked in
  [`TaskFolders`](../../apps/server/src/workspace/TaskFolders.ts) at every run.
- **Namespace idempotency keys.** All callers on the linking side share one session on the receiving
  side, so idempotency keys must be hashed with the caller's namespace before forwarding.
- **A delegated launch is kept before it is sent.**
  [`RemoteDelegation`](../../apps/server/src/peer/RemoteDelegation.ts) stores a task's launch with
  the caller namespace, key, link session, caller modes and checkout choice it leaves under. Every
  send names that checkout, because the receiving side gives a launch that names none its own
  new-thread default, which can be a worktree. The stored row is the
  claim: of the callers that ask for one launch at once, only the one whose row is kept sends it,
  and the others wait for that send and take its task. A lost reply can leave a thread running on
  the receiving side, so an open task's launch is asked again only under that same identity and
  never above those modes: a new key, another caller namespace, or a link made since (another
  session there) would start a second thread and lose the first. The modes are read as each tool
  request leaves, after its session is set up, since setup can outlast a change to the caller. A
  task that ended meanwhile, or whose launch was refused when asked again, is never launched
  again. Stop therefore ends a task that is still launching in its own commit, not in the effect
  that stops its other tasks, which would leave the launch open to be asked again until it runs.
  Asked again, an `orchestration_error` from this side or the route means no answer yet, as does a
  JSON-RPC internal error from the receiving side, which can follow a launch that started. Any
  code the tool there returns is the receiving side's answer. Returned as `orchestration_error`,
  that answer does not say whether the launch started: a launch can fail there after its thread
  is committed, and an older version repeats a refusal that way on every send. On any send, the
  first included, the launch is then not sent again and its thread is looked for. A first send
  whose thread is missing there started nothing, so its caller hears the refusal; otherwise its
  task fails as unconfirmed if no thread arrives. A refusal that every retry would repeat is
  therefore reported there under another code. The refusal is stored with the launch, so a restart
  keeps it, and the launch is forgotten only after its task has failed with that refusal. Its
  thread is only looked for, by the id the receiving side derives from the link session and the
  key, for as long as an earlier send may still arrive, then followed or stopped.
- **The linking side reads the receiving side's ids.** It takes the link session from the `sid`
  claim of the link token and derives the launch's thread id as
  [`launchCommandId`](../../apps/server/src/mcp/McpInvocationContext.ts) does. A receiving side
  that changes either makes those lookups miss, so change them only with a fallback. A token it
  cannot read refuses `delegate_task` over that link before anything is sent; it never grants or
  widens access.
- **Clients read linked threads as standard thread streams.**
  [`PeerThreadRelay`](../../apps/server/src/peer/PeerThreadRelay.ts) proxies the same stream format
  read-only so there is no second transcript schema to maintain.

## Hosted web is a client

The hosted web app stores its connection catalog in the browser and connects directly to each
environment without proxying traffic. A [hosted pairing URL](../../apps/web/src/hostedPairing.ts)
puts the backend target in the query and the pairing secret in the URL fragment so the secret never
reaches the hosted origin, then strips it from history.

## Desktop previews tunnel loopback

A desktop webview for a remote environment keeps `localhost` URLs and tunnels loopback connections
through `/api/preview/tunnel` on the environment's own origin:

- **Fixed SOCKS5 proxy, not PAC.** Chromium ignores PAC scripts for loopback hosts. Use a fixed
  proxy that routes only loopback through the tunnel (excluding link-local addresses) and never
  falls back directly—a failed or disabled tunnel must error rather than silently load the
  reviewer's own localhost.
- **Media tickets and local-owner check.** Desktop main holds no environment credentials, so the
  renderer supplies a media ticket per connection (also tracking route switches). Because Chromium
  cannot authenticate to SOCKS5 and a forwarded port is a plain local port, on Linux and macOS both
  listeners serve only connections the system attributes to the current OS user (`/proc/net/tcp`
  on Linux, `lsof` on macOS), and a connection whose owner cannot be read is refused. On Windows
  the listeners do not check the owner.

## Access and process ownership are separate

- Tailscale supplies an endpoint for normal pairing; auth remains the environment's responsibility.
- [SSH cleanup](../../packages/ssh/src/tunnel.ts) stops a remote server only if the launcher started
  it; a server discovered already running must survive client disconnect.
- Remote servers outlive client releases. Clients negotiate features via advertised capabilities
  rather than assuming version parity. Process replacement uses the
  [update protocol](./07_server-updates.md).
