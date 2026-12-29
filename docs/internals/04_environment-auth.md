# Environment authentication

The environment issues its own sessions and enforces their capabilities. Cloud identity and relay
credentials belong to a separate trust boundary, described in [T3 Connect](./06_t3-connect.md). A relay
token is never an environment login. See [SECURITY.md](../../SECURITY.md) for the overall threat
model.

## Scoped sessions and delegation

- **Narrowing only.** Pairing delegates a set of scopes. Exchanging a bootstrap credential can
  narrow a grant, never widen it. Client labels and device metadata have no authorization role.
- **`access:write` hands out what the session holds and revokes anything.** Every route that
  returns a credential to the caller requires `access:write` and every scope that credential
  carries: a pairing link, an MCP sign-in approval, a link code from a linked environment, and a
  guest link (which reads a thread). Revoking is not capped by the caller's scopes. Admitting a
  T3 Connect device is not delegation; see [T3 Connect](./06_t3-connect.md).
- **`browser-host:serve` is paired, never held.** It lets a browser extension take preview
  requests on its own socket and grants no RPC. No client grant includes it, so a client cannot
  pose as the user's browser by default. A session holding `preview:operate` may put it in a
  pairing link (`authScopeDelegatedBy`), since hosting browser automation is already part of
  operating previews. Its socket takes only a session with a proof key, and only through a
  `browser-host` ticket bound to that key: the upgrade has no token or cookie fallback, so a
  copied credential cannot serve as the user's browser. The id a host is known by is derived
  from its session, not taken from the browser: thread bindings name that id, so no other
  session can take a host's place or the threads bound to it, and a session that ends takes its
  bindings with it. For the same reason a browser that pairs again with its key continues its
  live session instead of getting a second one. What those browsers have open (tab titles, URLs) is read with
  `preview:operate`, not `orchestration:read`, so a read-only client never sees it.
- **A browser pairs on its own only with T3 Code on its own computer.** Any page can mark itself
  as T3 Code and offer a pairing link, so the extension takes a link only for the page's own
  server, and pairs without asking only when that server is on loopback, where no website can
  stand one up. A T3 Code on another machine waits for the user's answer in the popup. The
  `/pair-browser` page never redeems its token: it is for the extension, which reads it from the
  URL, and a sign-in there would hand the browser a session it did not ask for. That page may
  list pairing links for other environments (`also=`), which the extension takes without asking
  only after the page's own one-time token pairs: any site can send a browser to a loopback URL
  with a hash it wrote, and only this computer's T3 Code can mint that token.
- **Why the default grant includes management scopes.** `terminal:operate` and
  `orchestration:operate` already grant OS-user execution (which can invoke `t3 auth session issue`),
  so withholding access or relay management from the default grant would not be a real boundary.
  Narrower clients receive explicit scopes.
- **No recoverable secrets in read models.** Only the creation response returns a raw pairing
  credential; access listings expose metadata only.
- **A device key groups, it does not prove.** Access listings name the key a session is bound to
  (a hash of its public half), so a client can show one device's sessions on several environments
  together. Each environment reports its own keys and could name one that never connected to it.
  Clients therefore use a shared key only to group rows: a revoke goes to the environments the
  user confirmed by name and to no other. Revoking a session bound to a key ends every session of
  that key on that environment; one without a key ends alone.
- **DPoP binding.** Browser cookies, bearer tokens, and DPoP tokens share the scoped session model.
  DPoP binds tokens to a client proof key; an invalid proof must fail rather than fall back to
  bearer auth. Plain paired DPoP sessions renew in place so live sockets and Sharing & access rows
  stay stable; T3 Connect and CLI sessions never self-renew so revoking/unlinking cuts them off.
  The desktop app holds the host's local bootstrap secret and replaces an expiring or revoked local
  session automatically.
- **WebSocket tickets and per-RPC authorization.** Bearer and DPoP clients mint short-lived tickets
  over authenticated HTTP so long-lived tokens never appear in socket URLs. DPoP RPC and browser-host
  tickets stay proof-key bound at upgrade. A successful handshake grants no extra authority: every RPC declares
  and checks its required scope in [`RpcAuthorization.ts`](../../apps/server/src/auth/RpcAuthorization.ts).
- **Secret references need `providers:manage`.** A request that names a secret for the server to
  read needs `providers:manage` on top of its method's scope, whether the reference is saved in
  settings or used once, as in a secret request answered with a reference. Typed values need only
  the method's scope. Clients hide the secret provider picker from sessions without it.
- **Project scripts need `orchestration:operate`.** The host runs a saved project script itself,
  on worktree creation and on settle, so saving one needs `orchestration:operate` on top of
  `settings:write`, whether it arrives in a settings patch or a project update. A scheduled
  task's gate script is the same kind of host command and rides on the task's
  `orchestration:operate` save; agents cannot set one because MCP `schedule_task` omits it.
- **Backward-compatible scope evolution.** Token exchange intersects requested scopes with the
  pairing grant, dropping retired/unknown names and failing before consuming a link if none remain.
  Stored grants are never expanded when scopes split. Auth responses preserve legacy `scopes`
  alongside exact `permissions` so older clients and servers stay compatible.

## Non-standard principals

- **Guest links are not sessions.** [GuestShareService](../../apps/server/src/guest/GuestShareService.ts)
  issues HMAC tokens bound to one share in the thread projection—never `SessionStore` rows—so no
  RPC, WebSocket, or MCP route can accept one. Closing, replacing, or archiving the share revokes
  every token. Guest routes also require T3 Connect to still serve the link's hostname (never rely
  on the request `Host` header alone).
- **MCP clients (`mcp-client`) are a separate audience.** Outside agents authenticate on `/mcp` via
  PKCE OAuth ([McpOAuth](../../apps/server/src/auth/McpOAuth.ts)), with stateless client
  registration so unauthenticated callers cannot grow server state. Users grant read-only access or
  a runtime-mode ceiling rather than raw scopes. Every non-`/mcp` HTTP and WebSocket route rejects
  `mcp-client` sessions (except the read-only thread relay and client-pairing routes restricted to
  [peer links](./05_remote.md#peer-links)). Every MCP tool must statically declare its access level in
  [`McpToolAccess.ts`](../../apps/server/src/mcp/McpToolAccess.ts), and thread-only tools must still
  refuse outside callers in handlers—hiding from tool listings is only discovery. A workflow run
  picks its own modes, so only a caller at the broadest mode a thread may run in here (full access,
  or an administrator's ceiling below it) can start or change runs, change what workflows store, or
  read webhook paths. Narrower callers can still read runs.
- **Local MCP commands belong to one provider session.** Only its current credential can use its
  gateway routes. Worktrees of the same project share discovery replies on disk. Keep credentials,
  command arguments and environment settings out of those files.
- **A project's worktree layout commands run only as a person approved them.** The commands come
  from the project folder's `t3.json` and run as the server's OS user, so each runs only after a
  client session holding `terminal:operate` approved its exact text for that project.
  [`TaskFolders`](../../apps/server/src/workspace/TaskFolders.ts) is the only place they run and
  checks the approval, managed policy, and who asked at every run. Recording an approval is a
  client RPC only: `t3code/no-layout-command-approval-writes` keeps the write side out of every
  other module, MCP tools included. For an agent's own worktree request, a thread below Full access
  gets neither these commands nor the project's setup script, approved or not. The asking thread's
  modes are read when each is about to run, a thread recorded above the administrator's
  `maxRuntimeMode` is not in Full access, and neither is an asking thread that can no longer be
  read. A command that waited for another one's turn is checked again, who asked, file and
  approval, before it starts; one refused then ran nothing, so the project's `remove` does not run
  for it either.
- **A repository's push hooks run for an agent below Full access only as a person approved
  them.** `pull_request_create` pushes as the server's OS user, and Git would run the checkout's
  `pre-push` and `reference-transaction` hooks, which the agent may have written. By the rule
  above for who is in Full access, a thread below it gets every Git command of that call with
  hooks off (`GitVcsDriver.RepositoryHooks`), except the push itself once a person approved the
  hooks by a digest of their contents. Hooks are the files in the hooks directory and the ones
  Git's configuration defines (`hook.<name>.command` with `hook.<name>.event`, which Git 2.54 and
  later run, read from every configuration file Git reads and whatever those include). Off means
  `-c core.hooksPath=/dev/null` on the command line, which every supported Git honors, and
  `hook.<name>.enabled=false` for each configured hook. The driver reads the hooks again as its
  last step before starting that push. If they are not the approved ones, nothing is pushed and
  the person is asked about the hooks as they are now; if none is left to run, the push goes ahead
  with hooks off and no request. A hook file or a setting that cannot be read (anything but a
  missing file) fails the push: unknown never counts as no hook.
  The approved push gets a hooks directory of its own for as long as it runs, made under
  `push-hooks` in the server's state directory (outside every checkout, and not the system temp
  directory), holding one launcher per approved hook that starts the hook by its own path (so
  husky's `$0`-relative lookups still work); a file that appears among the repository's hooks
  during the push is not run, and every configured hook but the approved ones is disabled. Git
  skips a hook file it may not execute and pushes without it, so before Git starts the driver
  writes one more script there the same way and runs it. Unless that script ran and exited 0
  (the directory is on a `noexec` mount, the run was refused, or it did not end in time), nothing
  is pushed and the tool says the hooks could not be started. That is checked for the launchers
  only: a hook the launcher cannot start in turn fails the push in Git, as any failing hook does.
  Windows has no such permission and is not checked. The digest covers what it names and no more: each configured
  hook's name, command and the points of the push that start it, each hook file Git starts and, where that file is the shim husky 9
  and Vite+ install (`. "$(dirname "$0")/h"`), the runner `h` beside it and the script of the
  hook's name one directory up, such as `.husky/pre-push`. A named file edited after that last
  read and before Git starts it runs as edited, as does a configured hook added in that time.
  Only hooks are limited: other programs Git's configuration can name for a push, such as
  `core.sshCommand`, a credential helper or a remote helper, run as configured.
  The tool asks by MCP elicitation
  ([`McpClientInput`](../../apps/server/src/mcp/McpClientInput.ts)): a sessionless client is
  answered with the request and calls the tool again with the reply, so a handler that asks must
  be safe to run from the start twice. It reads that reply before any push
  (`McpClientInput.answered`): a decline pushes nothing, whatever the hooks are by then. A call
  asks at most three times; the request's state carries the count, so it holds across a
  sessionless client's calls. A client that cannot be asked gets the push with hooks off.
  The Claude and Codex adapters never answer a request T3 Code's own tool made, whatever the
  turn's runtime mode and whatever was allowed for the session: it always reaches the person.
  In those threads the approval is the person's answer in the app, not the client's reply. The
  request is kept with the thread's MCP session under an id of its own and the state it was
  asked for; the adapter, which receives the person's pending-request response, leaves the
  answer with the thread's requests that ask that message; and the tool pushes only when the
  request the reply names (by the id in its state) holds an approval for that state. That reads
  the request once and ends it. A reply of "accept" for a request the person did not approve,
  or one that is gone because the server restarted or the thread's session was replaced, pushes
  nothing: the tool fails saying T3 Code has no approval from the person, and the next call
  asks again. A decline or cancel in the reply pushes nothing whatever the app recorded.
  For a client T3 Code shows no request for (an outside MCP client that declared elicitation,
  or a provider whose adapter does not pass on the person's answer), the client's reply is all
  there is and is taken as the person's answer.
  What those files go on to run, such as a package script or a file they source, is not part of
  the digest, so an approval is for the named files and not for everything the push executes.
- **An outside MCP client's Computer Use approval is whatever answers at that client.** Workflows
  and scheduled runs still need a standing grant, but an outside client follows the default
  permission profile and is otherwise asked by elicitation
  ([`makeClientApprovals`](../../apps/server/src/computer/ComputerControlService.ts)). That answer
  is weaker than a person in T3 Code's own signed-in UI, so hard denies, plan mode and the remote
  switch are decided first and never asked about, and an approval covers that client session's
  app at that tier or below, in memory until the server restarts, never as a saved grant.
  A client has no run to tell a new request from the one the user just stopped, so after a stop or
  takeover only an explicit `request_resume` asks, and its answer counts for that pause alone. A
  sessionless client answers by calling again, so nothing may ask after an action has run.
- **Computer Use in a T3 thread answers to whoever is behind the turn, not to the thread.**
  [`runOrigin.ts`](../../apps/server/src/mcp/runOrigin.ts) follows a turn back through the agents
  that started or steered it. Full access runs an app unasked only with a person behind the turn. A
  scheduled task, workflow or linked machine behind it, or an unreadable origin, needs a standing
  grant, and what the user allowed for the thread does not count. An outside MCP client behind it
  is asked about in the thread even in full access, since approving there is a person's decision;
  the default profile applies as it does to that client's own calls, and so does the limit on asking
  after a stop.
- **The user's own browser serves only this environment's threads.** A paired browser carries the
  user's signed-in sessions and may run on another machine, so full access to this environment's
  OS user does not imply it. A preview call reaches one only from a turn in a thread of this
  environment with a person behind it, including subagents and turns their agent started: never from
  an outside MCP client, a thread a linked environment started (unless adopted), a workflow, or a
  scheduled run, and never when that cannot be read. Nor from a turn one of those started or
  steered in another thread, until the user writes there: every message names the thread that sent
  it, so [`runOrigin.ts`](../../apps/server/src/mcp/runOrigin.ts) follows the senders back instead
  of anything being stamped at launch. Such a turn in a thread bound to the user's browser is refused
  rather than moved to the built-in preview without saying so, and it cannot change where the
  thread's later calls go. The check runs on every call in
  [`browserHost.ts`](../../apps/server/src/mcp/toolkits/preview/browserHost.ts); the broker routes
  to an external browser only when a call names it.
- **A view of the user's browser is preview access, and exists only while watched.** What an
  agent's tab there shows travels as binary pictures on the extension's own socket into
  [`SurfaceMediaHub`](../../apps/server/src/surface/SurfaceMediaHub.ts), never over `/ws`. A stream
  named for an external browser takes `preview:operate`, the scope that reads its tabs and drives
  it, on top of the read scope every surface stream takes. The gateway asks a browser for
  pictures only of a tab that browser reports a thread has, and only while the hub has a
  subscriber for it, so a stream id that names no such tab carries nothing, and a tab the user
  handed over that no thread took is never shown. A thread gets a tab there only through `externalBrowserAccess`,
  so no linked, workflow or scheduled thread has one to watch. The extension captures nothing
  otherwise, sends nothing while the agent has handed the tab to the user, and drops a request
  for a tab that is not that environment's.
- **The browser extension is its own judge of what an agent may load.** The environment asks; the
  extension ([`apps/browser-extension`](../../apps/browser-extension)) decides, because a paired
  browser may belong to a different machine and holds the user's signed-in sessions. It acts only
  in tabs it opened for a thread and in a tab the user handed over from its popup, which the
  environment can list but never ask for: the first thread to name one keeps it, and letting go of
  it never closes it. It refuses in every case a page that is not http(s), T3 Code's
  own pages (an agent there could answer its own approvals), and the browser's loopback and
  private network, tailnets included, unless the user allows that network for the environment
  ([`PagePolicy.ts`](../../apps/browser-extension/src/background/PagePolicy.ts)). That setting is
  the user's, shown in the popup, and starts on only for a pairing through a loopback address: a
  forwarded port looks like a local environment and is not one, so the address alone decides
  nothing for good. It is permission to reach the browser's network and no claim about where the
  environment runs: the extension reports `loopbackShared`, which sends the environment's own
  `localhost` pages to this browser, only when the setting is on and the pairing address is
  loopback. Only the per-site question is
  the environment's to waive, through `autoAllowOrigins`; a paired environment is therefore
  trusted with every public site, and pairing is the decision that grants it. Pairing from an
  open tab believes the hosted app, or a page that offers its own origin, and nothing else.
- **Keeping an agent tab off the local network has two halves, and the second is after the
  fact.** Request rules block by the URL's text before anything is sent. A public name that
  resolves to a private address passes them, and no WebExtension API can refuse a request by the
  address it resolves to. So the extension reads the address each response in a protected tab
  came from and, when it is private, blanks the tab and refuses every later request on it. The
  request was already sent and the page's own script may have read the answer; what is prevented
  is the agent reading it. Responses the worker was not running for go unseen, as do requests a
  page's service or shared worker makes, which belong to no tab and so match neither the rules
  nor the watcher, and behind a local
  proxy the browser reports the proxy's address, which stops every tab until the user allows the
  local network. A browser without both halves (Safari) serves only an environment the user
  allowed on the local network.
- **What a user allowed belongs to the address they allowed it for.** An environment names
  itself, so the extension refuses to pair an address that claims the id of an environment it
  already holds at another origin, before sending it a credential. Otherwise a look-alike
  server would take over the real one's entry and its "always allow" sites.
- **Peer-link client pairing.** Only a full-access peer link may mint a one-time client pairing on
  the linked environment (since full-access agents can already run `t3 auth pairing create`). The
  linked side enforces this itself, and the operation stays a human-triggered RPC/HTTP route rather
  than an MCP tool. The same route mints a code that links another environment at a chosen access
  level, and the linking side's RPC requires the caller to hold that level's scopes.

### Desktop frontend selection

The [native picker](../../apps/desktop/src/window/DesktopFrontendPicker.ts) authorizes code and future edits to run with the desktop bridge and the existing app origin. Keep this decision outside renderer IPC, synced settings, deep links and agent tools. The desktop preference pins a canonical build folder or a development server origin and worktree public key. A URL alone cannot establish which checkout now owns a port.

The [Vite plugin](../../apps/web/vite/desktopFrontend.ts) keeps its signing key outside the served tree. The [desktop proxy](../../apps/desktop/src/electron/FrontendServer.ts) verifies fresh proofs for the connection and assets before serving them on the desktop origin. Vite hot reload notifications use the normal WebSocket, so use a trusted network. After a disconnect, the desktop keeps the override and reconnects only to the same pinned key. Once it installs the new instance, new requests reject the old one; per-request challenges already stop replayed proofs. The renderer can check whether an override is active and restore the bundled frontend. Only the native picker can select a new source.

### Reusable dev credential

Web development servers can accept a fixed `T3CODE_DEV_AUTH_TOKEN` across worktrees and ports on one
hostname (see the [development runbook](../operations/00_development.md#reusable-dev-credential)). It
grants administrative access and is ignored by desktop and non-development servers.

Each environment hashes the value into its own database record and keeps independent SQLite state,
signing keys, and revocation state. Normal credentials always take precedence: a rejected normal
credential never falls back to the reusable dev credential.

## The environment is the filesystem boundary

Projects are organizational boundaries, not filesystem sandboxes. `filesystem:read` permits reading
any file the server's OS user can read (for example, artifacts an agent writes in a temp directory,
or a folder a worktree links in from outside it). Writes stay inside the workspace root, symlinks
included; see [`WorkspaceFileSystem.ts`](../../apps/server/src/workspace/WorkspaceFileSystem.ts).

Signed asset URLs are bearer credentials for a single canonical file, rechecked by device/inode
identity on serve ([`AssetAccess.ts`](../../apps/server/src/assets/AssetAccess.ts)). They never
grant access to sibling files, with one exception: the URL of an HTML page opened from a workspace
also serves the files that page loads (styles, scripts, images, media, fonts and other pages) from
the page's own folder and the folders below it. It serves no hidden file, and no file that a link
in that folder points to outside it. Because `filesystem:read` is checked only at mint time, an
issued URL remains valid until it expires even if the session or grant is revoked.
