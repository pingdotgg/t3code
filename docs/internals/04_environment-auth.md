# Environment authentication

[The environment](../../SECURITY.md) owns authorization. Neither a [relay](06_t3-connect.md)
login nor a socket handshake authorizes an RPC. Check each method in
[RpcAuthorization](../../apps/server/src/auth/RpcAuthorization.ts).

## Scoped sessions and delegation

- Exchange can only narrow grants. Ignore retired scopes, reject empty results before consuming
  a link and never expand stored grants on upgrade. Preserve legacy scopes alongside exact permissions.
- Issuing credentials requires `access:write` **and every delegated scope**, including guest reads.
  Revocation and Connect device approval need only `access:write`. Execution scopes already confer
  OS-user authority. Return raw credentials only on creation.
- Device keys group listings across environments but prove nothing about another host.
  Revoke only on confirmed hosts, covering all sessions bound to that key there.
- Invalid DPoP proofs never fall back to bearer. Keep RPC tickets proof-bound. Never put
  long-lived credentials in URLs. Only send upgrade headers on verified direct routes when
  pending connections can be cancelled on network change. Start ticket fallback concurrently
  until [headers have worked at that address](../../packages/client-runtime/src/connection/headerAddressStore.ts).
  A later ticket request must check a plain HTTP address again first. Only the connect that made
  a check may rely on it, [before the check expires](../../packages/client-runtime/src/connection/driver.ts)
  (`ATTEMPT_CHECK_TTL_MS`) and on the same network.
  Plain pairings renew in place. CLI and Connect sessions cannot self-renew.
- Saving or using a secret reference requires `providers:manage` in addition to the method grant.
  Hide the picker without it. Plain typed answers need only the method grant.
- Saving project scripts requires both `settings:write` and
  `orchestration:operate` on every path. Keep gate scripts out of MCP scheduling.

## The encrypted tunnel and host keys

A relay or tunnel that terminates TLS (T3 Connect's tunnel, Cloudflare, a reverse proxy) would
otherwise read every token, prompt and file. Desktop and mobile clients, and environments calling
a [linked environment](./05_remote.md#peer-links), therefore reach a remote environment through [`/api/e2e/tunnel`](../../apps/server/src/e2ee/E2eeTunnel.ts): each WebSocket
carries one TLS connection that the environment terminates itself, then hands to its own HTTP
listener as an accepted connection.

- **Connections, not requests.** Encrypting each request would mean wrapping every way a client
  makes one: fetch, sockets, images, players, WebViews, uploads. Each one missed would leak.
  Instead the client runs a loopback forwarder ([desktop main process](../../apps/desktop/src/e2ee/DesktopE2eeTunnel.ts),
  native module on mobile), and its base URL points at `127.0.0.1`. Everything above it runs
  unchanged, so new features are covered without thinking about it.
- **A pinned key, not a certificate authority.** The environment keeps an ML-DSA-65 key in its secret
  store and signs a throwaway certificate with it at startup. Clients pin the hash of its public
  key and ignore chain, name and expiry, so nothing needs renewing. The forwarder reads nothing
  from the device until the handshake proves that key, so a wrong key never sees a byte.
- **Post-quantum only, with no fallback.** Both ends offer one key exchange (X25519MLKEM768) and one
  signature (ML-DSA-65). Traffic recorded at a hop today must stay unreadable if elliptic curves
  fall, and changing the key's algorithm later would show every device a changed key. Platform TLS
  can't do both, so the mobile apps bundle OpenSSL and Conscrypt.
- **The request is still `http://127.0.0.1:<port>`.** The environment treats tunnel connections as
  unencrypted HTTP, because that is the URL the client addressed and signed its DPoP proofs for.
  A decrypted connection has no addresses, and a relay's headers stay on the outer upgrade, so code
  asking where a request came from must read
  [`tunnelOrigin`](../../apps/server/src/e2ee/tunnelConnections.ts), or a relayed client looks local.
- **How a device learns the pin.** A pairing link carries it (`#token=…&kp=…`), and that wins: it
  came from the environment itself. It is kept only once that pairing succeeds. Without one, the device trusts the pin the descriptor
  advertises on first contact, and keeps it per environment once a handshake proves it. For T3 Connect, the approval code also
  covers the pin (see [T3 Connect](./06_t3-connect.md)). The pin outlives
  removing the environment, so a hop can't get a new key trusted by making the user add it again.
- **No pin means no connection, except over Tailscale.** A descriptor without a pin looks the same
  whether the environment predates tunnels or a relay stripped it, so a native client refuses it
  on any route but loopback and the tailnet instead of falling back to plaintext. Environments
  update more often than clients, so the cost lands where updating is easiest.
- **The device's end is plaintext on loopback.** Anything that can divert or take over that address
  reads it, so no proxy may carry loopback requests (Android and Node's `NODE_USE_ENV_PROXY` would),
  and a client checks that its forwarder still holds the port before a request that carries a token.
- **A changed key blocks the connection.** A device whose stored pin differs from the one
  advertised stops with `host-identity-changed`. A reinstalled environment and a hop in the middle
  look identical from the device, so it never decides alone: it shows the offered key's
  fingerprint, the environment shows its own under Sharing & access, and "Trust new identity"
  stores the new pin only when the user chooses. A new pairing link replaces it too.
- **Each connect proves the key first.** Opening the forwarder runs one handshake with nothing sent
  over it. A host that passes on the real descriptor but answers the tunnel with another key then
  blocks the connection as `host-key-unverified`, with no trust action: there is no new key to
  trust, only something in the middle.
- **Browsers are out of scope.** A page cannot run a forwarder, and whoever serves its JavaScript
  could read its keys. Browser traffic stays as safe as the hops it crosses; see
  [SECURITY.md](../../SECURITY.md).
- **"Require encryption" turns browsers away.** With `requireEncryptedConnections`, a
  [router middleware](../../apps/server/src/e2ee/E2eeTunnel.ts) refuses requests that arrived
  any other way than the tunnel, this machine or the tailnet, except the tunnel, the descriptor
  and the relay's own routes. cloudflared connects from loopback, so relayed requests are told
  apart by Cloudflare's headers. The descriptor advertises the switch, so a client that cannot
  tunnel stops before it sends a code or a token. Unreadable settings count as on. Another local
  proxy looks like this machine as well, so any forwarding header rules that exemption out unless it
  names a loopback client. Turning the switch on closes the connections it would refuse.

## Non-standard principals

- [Guest shares](../../apps/server/src/guest/GuestShareService.ts) never authorize sessions, RPC,
  sockets or MCP. Require the active share and a hostname still served by Connect.
  Closing, replacing or archiving invalidates every token.
- [Outside MCP](../../apps/server/src/auth/McpOAuth.ts) uses PKCE and stateless registration.
  Reject this audience outside `/mcp` except dedicated [peer routes](05_remote.md#peer-links).
  Declare [tool access](../../apps/server/src/mcp/McpToolAccess.ts) and enforce thread-only access
  in handlers. Workflows choose their own modes, so mutations and webhook paths require the
  highest mode allowed here. Narrower callers may read runs.
- Local MCP credentials belong to one current provider session. Worktrees share discovery files.
  Never write credentials, arguments or environment settings there.
- [Layout commands](../../apps/server/src/workspace/TaskFolders.ts) require human approval of
  exact text per project via a `terminal:operate` client. Recheck caller, policy, file and approval
  after waiting. Never run cleanup for a refused creation. Below Full access, agents get neither
  layout nor setup scripts. Missing threads and modes above the administrative ceiling fail closed.
- Below Full access keep Git hooks disabled throughout PR creation except for a human-approved
  push. Cover configured and file hooks, including known shim inputs. Recheck the digest immediately
  before push. Ask again on changes and fail on unreadable inputs. Isolate approved launchers outside
  checkouts and verify executability where supported. Approval covers named inputs only.
- [Elicitation](../../apps/server/src/mcp/McpClientInput.ts) can restart a sessionless tool.
  Consume the reply before side effects. Decline or cancellation always stops the push.
  Where the app asks the person, require their recorded one-use answer for that exact request
  and state. Never accept an adapter's substitute. Without elicitation keep hooks off.

### Desktop frontend selection

Only the [native picker](../../apps/desktop/src/window/DesktopFrontendPicker.ts) may grant bridge access
to a new source. Pin a canonical folder or origin plus worktree key. A port can change hands.
[Verify fresh proofs](../../apps/desktop/src/electron/FrontendServer.ts) for connections and assets.
Keep signing keys outside the served tree. The renderer may restore the bundled frontend.

### Reusable dev credential

The [dev token](../operations/00_development.md#reusable-dev-credential) grants admin access on
web dev servers only. Keep signing and revocation independent per host. Never fall back to it
after another credential fails.

## The environment is the filesystem boundary

`filesystem:read` covers the OS user's readable files. [Writes](../../apps/server/src/workspace/WorkspaceFileSystem.ts)
must stay under the workspace root after resolving symlinks.

[Signed assets](../../apps/server/src/assets/AssetAccess.ts) remain valid until expiry after revocation.
Recheck canonical file identity on serve. Only workspace HTML may load additional files beneath
its folder. Exclude hidden paths and links escaping the folder.
