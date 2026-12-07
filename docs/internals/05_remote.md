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

- **The receiving side owns the link's level.** A link's token is never reissued, so the level it
  was paired at sits in the session row as well as the token's claims, and the row wins: changing
  it in Sharing & access (or `t3 auth session access`) takes effect on the link's next request. The
  linking side keeps a copy only to show and to skip calls the peer would refuse; it refreshes it
  from `T3-Link-Access` on every `/mcp` answer and from the link's own session when listing.
  Threads a link already started keep the `linkOrigin` level they were stamped with.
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
- **Clients read linked threads as standard thread streams.**
  [`PeerThreadRelay`](../../apps/server/src/peer/PeerThreadRelay.ts) proxies the same stream format
  read-only so there is no second transcript schema to maintain.

## Forwarded linked environments

An environment forwards each machine it links to under
[`/peers/<environmentId>/`](../../apps/server/src/peer/PeerEnvironmentForward.ts) on its own origin, so
a client that reaches only it (a phone on the public address, a laptop through a tunnel) still
connects to those machines as environments of its own. Clients try the linked machine's own
addresses first and pair at the forward only when none answers.

- **Two sessions, never one credential reused.** The client pairs with the forwarding environment
  at that path and holds a session of the forwarding environment, which authenticates every
  forwarded request. The forwarding environment calls the linked one with a client session of its
  own there, redeemed from a pairing code the linked environment's owner minted with the scopes
  they allow (`t3 pair --scope ...`), and kept in the secret store. The link only names and finds
  the linked environment, at any access level; its agent credential never travels, and the
  forwarding environment never mints the session itself. Clients get exactly that session's
  scopes, and a client session holding fewer is refused, so the forward never grants more than
  either side allows. When the linked environment refuses the session, the forward asks for a new
  code.
- **Only the descriptor and signed asset URLs pass without a session**, since each environment
  serves them publicly. The client's cookies, tickets and DPoP proofs end at the forwarding
  environment; nothing of them goes on.
- **Session endpoints answer at the path too.** Token exchange, renewal, session state and socket
  tickets are the forwarding environment's own, served again under the prefix, so a client treats
  the forward as any environment at a base URL. DPoP proofs are checked against the path the client
  sent, before a prefixed route takes its prefix off.
- **A base URL keeps only this path.** Clients reduce any other URL path to the origin's root, so a
  pasted pairing page URL still names its environment. A forwarded route never learns the linked
  machine's own addresses: those would receive the forwarding environment's credential.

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
