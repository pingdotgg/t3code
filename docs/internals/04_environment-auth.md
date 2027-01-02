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

## Encrypted tunnel and host keys

A hop that terminates TLS (Connect's tunnel, Cloudflare, a proxy) would read every token and prompt.
Native clients and [linked environments](05_remote.md#peer-links) therefore reach a remote host
through [`/api/e2e/tunnel`](../../apps/server/src/e2ee/E2eeTunnel.ts): each WebSocket carries one TLS
connection, which the host terminates and hands to its own HTTP listener.

- Tunnel connections, not requests. Wrapping each fetch, image, player and WebView would leak the one
  that was missed. Clients point their base URL at a loopback [forwarder](../../apps/desktop/src/e2ee/DesktopE2eeTunnel.ts)
  instead. Anything that sends a credential must use that address, never the host's own.
- Offer only X25519MLKEM768 and ML-DSA-65. Recorded traffic must stay unreadable if elliptic curves
  fall, and a later change of key algorithm would show every device a changed key. Platform TLS can't
  do both, so the mobile apps bundle OpenSSL and Conscrypt.
- Pin the hash of the host's public key. Ignore chain, name and expiry. Prove the key with a handshake
  before reading anything from the device or storing a pin.
- Trust a pairing link's pin (`kp`) first, then the stored one, then the descriptor's on first contact.
  Keep the pin when an environment is removed, or a hop could get a new key trusted on re-adding.
- A changed key blocks until the user compares fingerprints and trusts it. A reinstall and a hop in the
  middle look the same. A host that advertises the known key but answers with another gets no trust action.
- Roll out in two steps, because clients update before hosts. For now a host that offers no key and was
  never pinned is reached without the tunnel. Each connect looks for a key again. A relay can strip one
  it has never seen used, so a later release must refuse hosts without a key.
- Never downgrade a pinned host. Tunnel even when the descriptor has no key, and block if that fails.
  One that requires encryption but offers no key was stripped. Refuse it too.
- The host sees `http://127.0.0.1:<port>`, which DPoP proofs sign. The connection has no addresses.
  Read [`tunnelOrigin`](../../apps/server/src/e2ee/tunnelConnections.ts) for the client's, or a relayed
  client looks local.
- The device's end is plaintext on loopback. Keep proxies off loopback requests (Android and Node's
  `NODE_USE_ENV_PROXY` would use them). A stopped forwarder frees its port for any app, so check that
  it still listens before sending a token.
- Browsers can't run a forwarder. `requireEncryptedConnections` refuses them everywhere but this machine
  and the tailnet. Local proxies look like this machine, so any forwarding header that names another
  client counts as remote. Unreadable settings count as on.

### Device keys

Native apps also [prove an ML-DSA-65 key](../../packages/shared/src/e2eeTunnelNode.ts) when they open
the tunnel. DPoP proofs are ES256, which a quantum computer could forge from any proof it has seen.

- The DPoP key stays the device's identity: lists, approval and revocation name it. The tunnel key is
  a second requirement on the same session, never a replacement, so revoking by DPoP key reaches it.
- Check the session row, not the token. A session made before the app had a key is bound when it
  renews. Every token it already has must then stop working outside the tunnel, and sockets it opened
  before that must close.
- Take the key only from the TLS connection that carried the request. The certificate is a fixed
  envelope for it: names, dates and signature mean nothing, and no certificate is not an error.
- With Connect approval on, an approved device that proves another tunnel key, or none, needs approval
  again. Without it any device of the account gets in, so a changed key proves nothing.
- Devices keep only the 32-byte seed. All platforms must make the same key and certificate from it.
  Never replace a seed because reading it failed: hosts would refuse the device's sessions. Desktop
  replaces one that no longer decrypts, because its saved pairings are lost in the same case.
- The key proves the device, not the program. Any process on it can reach the loopback forwarder, but
  still needs the token and the DPoP key.
- Don't sign each request with ML-DSA instead. Such a proof is 8 KB, and two exceed Node's header limit.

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
