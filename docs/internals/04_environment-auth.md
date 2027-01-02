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
- No client grant includes `browser-host:serve`. A session holding `preview:operate` may delegate
  it in a pairing link. Its socket takes only a proof-bound `browser-host` ticket, with no token or
  cookie fallback. Derive a host's id from its session: thread bindings name that id, so no other
  session may take its place, and re-pairing with the same key continues the live session. Tab
  titles and URLs need `preview:operate`.
- An extension pairs without asking only with a loopback server's own page, where no website can
  stand one up. `/pair-browser` never redeems its token. Take its `also=` links only after that
  page's own token pairs, since any site can open a loopback URL with a hash it wrote.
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

## The user's own browser

- A paired browser holds the user's sign-ins and may run on another machine, so full access to
  the environment does not imply it. Only a turn with a person behind it, in this environment's own
  thread, reaches one: never outside MCP clients, linked environments, workflows or scheduled runs,
  nor turns those started elsewhere ([`runOrigin.ts`](../../apps/server/src/mcp/runOrigin.ts)). Fail
  closed when that cannot be read, and refuse rather than silently use the built-in preview.
- The extension decides what an agent may load; the environment only asks. It acts in tabs it
  opened or the user handed over, never on T3 Code's own pages (an agent could answer its own
  approvals), and on the browser's private network only while the user allows it for that
  environment ([`PagePolicy.ts`](../../apps/browser-extension/src/background/PagePolicy.ts)). A
  loopback pairing address starts that on but proves nothing: a forwarded port looks the same.
- `autoAllowOrigins` waives only the per-site question, so pairing trusts an environment with every
  public site. Sites the user allowed belong to the paired address, never to an id it claims.
- Request rules cannot see what a public name resolves to. The extension reads each response's
  address and blanks the tab when it is private, after the request was sent. Service and shared
  worker requests escape both checks. A browser without both checks (Safari) serves only
  environments allowed on the local network.
- Watching an agent's tab there is preview access: `preview:operate` on top of the stream's read
  scope. The browser captures only while someone watches or an agent records a tab a thread holds,
  and never while the user has it.

## Computer Use

- Permission follows whoever is behind the turn, not the thread. Full access runs an app unasked
  only with a person behind it. Scheduled, workflow, linked or unreadable origins need a standing
  grant. A turn an outside client started is asked about in the thread, even in full access.
- An outside client's own calls ask by elicitation
  ([`makeClientApprovals`](../../apps/server/src/computer/ComputerControlService.ts)), and that
  answer is weaker than one in T3 Code's signed-in UI. Decide hard denies, plan mode and the remote
  switch first and never ask about them. Keep its approvals in memory, per session, app and tier.
  After a stop or takeover only an explicit `request_resume` asks. Never ask after an action has
  run, since a sessionless client answers by calling again.

## The environment is the filesystem boundary

`filesystem:read` covers the OS user's readable files. [Writes](../../apps/server/src/workspace/WorkspaceFileSystem.ts)
must stay under the workspace root after resolving symlinks.

[Signed assets](../../apps/server/src/assets/AssetAccess.ts) remain valid until expiry after revocation.
Recheck canonical file identity on serve. Only workspace HTML may load additional files beneath
its folder. Exclude hidden paths and links escaping the folder.
