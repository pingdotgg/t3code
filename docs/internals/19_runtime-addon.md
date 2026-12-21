# Runtime add-on

The public The Hub build carries no extension. People allowed to use Work get it as a signed add-on
that the server downloads, verifies and installs after it starts. An add-on is an extension in the
[build-time slot](18_extension-slot.md)'s layout and API, shipped apart from the app. There is one
add-on, Work, from one place: no marketplace, no third-party code, no sandbox. It runs with the
server's and the web app's full privileges, so its integrity is the whole defence.

## Boundaries

- **One registry.** `installedExtension()` in `packages/contracts/src/extension.ts` is filled once,
  by the build-time slot at import or by an add-on host after it has verified and registered an
  add-on. Readers get functions (`extensionRpcScope`, `isExtensionRpcMethod`, ...), never the state.
  Only the hosts write it, through `@t3tools/contracts/extensionHost`; the server's add-on loader
  also sets its availability gate there (see "The lease"). Tests reset it by importing
  `packages/contracts/src/testing/extension.ts` by path: no package entry exports it, so no app
  bundle can reach it. The capabilities listing and the web's mode read it when they run. Never copy
  it at import.
- **The host owns shared modules.** `ADDON_HOST_MODULES` in `packages/contracts/src/addon.ts` is the
  allowlist. The add-on build keeps exactly those specifiers out of its bundle and rewrites each into
  a read of the host's module map; the server and web publish their own instances
  (`extensions/addon/hostModules.ts` on each side, tested to match the list and the host's own
  modules). Everything else is bundled. An import of a host package outside the list fails the add-on
  build: a second copy of `effect` or `react` silently breaks services and context. Growing the list
  needs a new release of The Hub.
- **Exact pairing.** An add-on is built from the release's commit for one The Hub version and the
  current `EXTENSION_API_VERSION`, and loads into that version only. The web loads the add-on only
  from a server of its own version.
- **Signed, then checked, on both sides.** The manifest lists every file's SHA-256 and is signed
  with Ed25519 over its exact bytes. The server and web builds compile in the same public key from
  `TRUHUB_ADDON_PUBLIC_KEY`; a build without one loads no add-on. The server checks the signature,
  the pairing, the file list and every hash before it caches the files, again before it imports
  them, and imports the verified bytes themselves (a `data:` module). The renderer does not trust its
  server either: it fetches the manifest, signature, `web.js` and `web.css` of the generation the
  server advertises (by manifest SHA-256), checks all of it with WebCrypto, and imports the checked
  bytes as a `blob:` module. A compromised or impersonated backend can withhold Work, never run code.
- **No replay.** `<userdata>/addons/<id>/state.json`, outside the replaceable cache, keeps the highest
  accepted `addonVersion` and its manifest digest per app version. A lower version, or other bytes at
  the same version, is refused from the channel and from the cache. Versions order by semver, then
  by build metadata (`0.4.0+2` after `0.4.0+1`). The new floor is written durably (temporary file,
  fsync, rename) before a newly downloaded add-on runs; if it cannot be, the new one does not run.
  No state file is a first install. A state file that is unreadable, a link, too large or malformed
  is damaged: nothing loads from the cache, and only a fresh verified download (the channel serves one
  immutable add-on per The Hub version) may load and rewrite it. The renderer keeps its own floor per
  app version in `localStorage` and pins the add-on id (`work`) in its build, so a backend cannot
  hand it an older signed generation either. **To roll back, publish the old code under a higher
  `addonVersion`**; republishing an older one is refused by every client that saw the newer.
- **Access.** Downloads use the Work feed token (`WorkUpdateToken`), whose feed URL must be on the
  origin of the TruSphere that issued it; add-on URLs are built on that origin, and the redirect to
  storage is followed without the token. TruSphere's answers are read as the desktop's Work feed
  reads them (`DesktopWorkUpdateFeed`): a 403 from the token route or the feed is a refusal; a 401
  asks for a new token once and is a refusal if it repeats; a 404 from the feed is "not published";
  network errors and 5xx are an outage; and any failure from the storage host is an outage, never a
  refusal. The status is read from the headers before any body, so a refusal whose body breaks off
  is still a refusal. Only a refusal deletes the cache: every app version's, keeping the replay
  floor. The add-on turns off in memory first; if the cleanup or the state write fails it stays off
  and the cleanup is retried at every later check. What could not be moved aside stays owed entry by
  entry, whatever is granted since, except the app version a live lease grants. Under the cache's lock the refused copy is only
  renamed aside (`.revoked-*`); it is deleted after the lock is released, so a deletion Node could
  not stop (one past its deadline still runs on disk) never reaches a later download. A call that
  changes the cache under its lock runs to the end even when its caller is cut short, so the lock
  is held until Node's call has settled; callers wait for the lock, and for the work, only so long.
  Every check, and startup, deletes any `.revoked-*` left behind, whatever was granted since. The
  token route (`WorkUpdateToken`) needs the
  owner's scope like the add-on's RPCs; the loader asks TruSphere itself, never through that route.
- **The lease.** Work serves (web route, RPCs, agent tools, its context's signed client, secrets
  and settings) only while a fresh, positive, time-bounded authorization holds for the account
  bound now. Every other state is off; no stall, timeout, error or unknown leaves it on. The
  loader's authorizer never takes the cache's lock or waits for the host. It owns the bound account
  (read within `BINDING_DEADLINE`, 10 s), TruSphere's decision (feed token and manifest, within
  `DECISION_DEADLINE`, 90 s) and a lease (`LEASE_TTL`, 7 h, never past the binding's own expiry
  as `KevBinding.snapshot` reports it). Only a positive decision for the
  account still bound after it was asked grants or renews the lease (every 6 h). A refusal, no
  binding, another account, a binding read or decision with no answer in time, or a decision that
  broke revokes it at once; an outage does not renew it, so it runs out on its own (retried every
  5 minutes meanwhile). A server that starts offline serves nothing until TruSphere answers.
  - **The gate is the lease.** Every entry point checks it as each call is made: the lease is
    current (compared with the clock, so it runs out with no fiber running) and the host confirmed
    a registration of this lease generation. A registration's context works only while the
    generation it registered under holds, checked as each call starts and again as it settles.
  - **Generations.** A lease lost and granted again is a new generation, so nothing an earlier
    registration holds works under it. The gate opens in one step that checks the lease generation,
    the account and a host-switch counter are unchanged since the host was asked; a retired host
    switch that ends late moves that counter on and voids any opening in flight.
  - **Losing it detaches the host on a fiber of its own** (`reconcile`), apart from any check or
    cache work, every wait bounded: the host drops the registration, which ends the context it gave
    out. A host that cannot answer keeps the registration, inert.
  - **Supply.** The cache and the download only make the add-on available. They run after the
    decision, one at a time under `RESOLVE_DEADLINE`. A stall there only delays the first install;
    it never keeps Work on, and a lease with the add-on already in memory turns it back on without
    them, at the next minute's tick if a switch on did not take.
  - **First install.** The host's first install runs on a fiber of its own and is waited for
    `INSTALL_DEADLINE` (1 minute), so a registration stuck on a store write holds neither the
    first check nor shutdown. One that the host still completes after that is not trusted: the
    host is asked off, then on, before the gate can open.
  - **Signed requests are the lease's account's.** The add-on context's signed client asks the
    credential to sign as the lease's account (`SignedHttpClient.SigningAccount`); `KevBinding`
    refuses unless the binding it signs with, read as it signs, is that account. So does the
    decision itself: the feed token, and a token asked for again on a 401, are signed only as the
    account the check read, so an answer for anyone bound meanwhile is "unbound", never a grant.
  - **The binding's generation.** Every write or removal of the binding (a bind, a renewal, a dead
    renewal, `forget`, and the relay key's removal through `replaceKey`) runs under one lock in
    `KevBinding` and moves a generation on, as does a change of TruSphere's URL; `KevBinding.snapshot` reads the account with its generation, and
    fails rather than answer while a write runs across the read. A check grants only if the
    generation after TruSphere answered is the one it read first, and no write was told of in
    between: a binding written meanwhile voids the answer even if it names the same account again,
    and the next tick asks again. A renewal is stored only if no other write came since it
    began; then the binding is read again before anything is signed. A dead renewal is no binding: nothing is signed with it. The
    same holds for an automatic relay renewal (from the generation `needsRelayBind` judged it due
    at; a binding that can't be read is never judged due). TruSphere revokes another person's row
    on this key as it binds, so binds (Google and relay) reach it one at a time, from the generation
    check through the store: a superseded relay renewal sends nothing, and an answer is stored only
    while the generation and signing key it was asked at still hold. One TruSphere may have acted
    on but that isn't written (unreachable, cut short, or dropped) is told as "unknown". A dead
    code, on a renewal or on an
    ordinary request, removes the binding only while the refused token is still the one stored, or,
    for `KEV_BINDING_REVOKED`, any token naming the same binding row (the JWT's `jti`; TruSphere
    reuses the row and mints each renewal's token for it):
    one shared removal (`drop`) checks it as part of its write, and does nothing when the token
    known at the current generation is another; a check that can't read the token fails rather than
    count as written. A refused token is remembered in memory for the process and never signed with
    or counted as an account again, whatever the disk holds. A write runs on its own fiber: it waits at most
    `WRITE_WAIT` for the lock, then holds it, and keeps the binding unreadable, until the store's
    own calls settle, even when its caller is cut short. The caller waits at most `WRITE_WAIT` in
    all; a renewal whose write has not settled by then signs nothing, and listeners hear "unknown",
    for the same account too, even when the caller is gone. TeamRelay's relay-trust bind is bounded
    the same way: it waits at most a minute for the one before it and takes at most 45 s itself.
  - **Writes are told first.** Every path that may change, shorten or void the binding tells
    listeners (`onAccountChange`) before it takes the lock or calls the store: "unknown", or for
    the same account a binding that runs out sooner, its expiry. A write that stalls, or waits on
    one that stalled, never leaves the old lease serving. A write judged again under the lock tells
    what changed meanwhile. Then, from the write's own result, never by reading the binding again, the account it
    left (None for none), or "unknown" when it failed or the URL changed. Another account, none or
    unknown revokes the lease at once; the same account is told with its binding's expiry, which
    shortens the lease at once if it ends sooner, and asks again at the next tick. A write told of
    while TruSphere was asked keeps a check due at the next tick whatever the answer. Any write while no lease is held, even of
    the account last checked (a reconnect after a passing "unbound"), asks again at the next tick
    rather than at the next decision hours away. Nothing is read in the telling, so a
    store that hangs never holds the write, nor an interrupt or shutdown waiting on it.
  - **Every binding read acts.** All reads go through one function: no answer within
    `BINDING_DEADLINE`, wherever it was read (a check, supply, the gate, a tick, the watch),
    revokes the lease, and so does another account. One read runs at a time; a caller while one
    is under way waits on it, so a read that never ends is the only one and later callers get
    "no answer" at once.
  - **What is advertised.** The environment's capabilities read `isExtensionAvailable()`, which
    also asks the loader's gate (a live lease and a registration confirmed for it), so a host whose
    switch off hangs before it clears its own flag still advertises nothing. Whenever the gate
    opens or shuts the loader announces it (`ServerExtensionHost.announce`, no lock, no wait):
    sockets opened before then close, as for any change of the host, so a client that reconnected
    while the host registered the add-on but before the gate opened learns that Work is on.
- **The bound person.** Work acts as the TruSphere person bound to this server. `state.json` records
  a fingerprint of the binding the cache was granted to (`KevBinding.account`: TruSphere, relay key,
  and the Google `sub` or the email the relay attested; older bindings without either are known by
  the key alone). An expired binding counts as none. With no binding, or another one, the cache does
  not load. Access is decided again every 6 hours and within a minute of the binding changing; a binding
  written through `KevBinding` for someone else, or another TruSphere URL, revokes at once. Any
  change of person, including to none, revokes the lease before access is asked again, and an
  answer is dropped if the binding changed while it was being asked. The binding is also polled
  apart from the checks (every minute), each read bounded: another account, or no answer in time,
  revokes the lease at that poll whatever a check is doing. A refusal or a lost binding turns the running add-on off: its RPCs and agent tools refuse, what its registration started is
  interrupted (each registration runs in its own scope), the capability disappears so clients hide
  Work, and the web route serves nothing. Modules cannot be unloaded, so its code stays in memory
  until restart; nothing loads at the next start. Once a registration is released, the context it
  was given refuses: its secrets, settings and signed requests fail, and a result that settles after
  the release is dropped, never handed to the old worker. A write to its stores, once begun, runs
  to the end under a lock the host takes before it registers the add-on again, so it never lands in
  the next registration; if it has not settled within the cleanup deadline, Work stays off and is
  tried again. A fiber of it that never stops
  (an interrupt handler or finalizer that hangs) is waited for once, up to the cleanup deadline, and
  then left behind so the add-on can register again; it reaches nothing of the person's, and
  nothing routes to it, but it can still touch the add-on module's own state, which is shared. A
  new grant registers it afresh, without a
  restart. Only an owner-level session (`settings:write`) may call its RPCs or fetch its files: never
  a guest, paired read-only client or other narrowed session.
- **Bounded.** Downloads, the server's and the renderer's, stream with per-file caps
  (`addonFileCap`: manifest 64 KiB, signature 1 KiB, others 32 MiB) under one deadline for the whole
  download; cached files must be regular files, not links, within the same caps. The renderer checks
  for its compiled key before it fetches anything, loads one generation at a time, and abandons a
  download when the server advertises another.
- **Failure.** Download, verification, import or registration failing leaves The Hub running without
  the add-on and logs why. Nothing in the loader fails the server. A failed registration's fibers
  are closed with it.

## Files

`server.js` and `web.js` each bundle the extension's contracts and export `extensionContracts` with
the registration function. There is no separate `contracts.js`: a second copy of the contracts would
hold its own schema classes, and Effect refuses to encode one copy's errors with the other's
schemas. `web.css` holds the Tailwind utilities the add-on uses, compiled against the web app's
theme by reference, without base or theme layers, since the app's own stylesheet never saw the
add-on's class names.

The channel serves `work-addon/<truhubVersion>/{manifest.json, manifest.sig, server.js, web.js, web.css}`.
The cache keeps immutable generations, `<userdata>/addons/<id>/<truhubVersion>/<manifest sha256>/`,
and a `current` file naming one, replaced by an atomic rename. The same generation downloaded again
is reused; if its directory was damaged, a new one is written beside it under a fresh suffix and
`current` moves before the old one is removed. Every directory from `<userdata>/addons` down is
checked with `lstat` before anything is read, written or removed: a link or non-directory there
turns the cache off. Startup removes staging and generations `current` does not name, and only
names the loader itself creates; anything else in the cache is left alone.

## Installing after startup

The socket groups and MCP tools were static; they now take a late extension:

- **Server sockets.** Each connection takes one snapshot of the host when it opens and builds its
  RPC group and handlers from it. When the host changes (an add-on installs, access is lost or
  regained) every socket opened on an older snapshot closes, even if the change happened before it
  waited, so the client reconnects with a config and a group that agree.
- **Client sockets.** A socket's RPC client is made before the web can load the add-on. Its
  `ext.<id>.*` calls go through a second RPC client for the add-on's group on the same socket
  (`withLateExtensionRpcs`).
- **Agent tools.** They register with the MCP server when the add-on installs. Agent sessions that
  listed tools before then see them in their next session.
- **Web.** When the primary environment's server advertises an add-on (`capabilities.addon`: id,
  manifest SHA-256, app version), the app fetches that generation's files from
  `/api/trucode/addon/<sha256>/` on that server, with redirects refused, verifies them as above and
  imports `web.js` from a `blob:` URL. The desktop's `script-src` allows `blob:` for this alone, and
  only in builds with an add-on key: a blob holds exactly the verified bytes, where loading from the
  server's URL would need the server's origin (unknown at build time) in `script-src` and would fetch
  again after the check. Its
  `connect-src` was already open to any http(s) origin, for user-configured environments; the add-on
  needs nothing more. The renderer remembers which generation it runs and reloads when the server
  advertises another. A saved Work section reopens once Work loads, unless the person moved on.
- **Updates.** A newer add-on build for the same version is cached when access is next checked and
  runs from the next start, as an app update does. Clients reload into it once the server runs it.

## Threat model

Defended: a compromised or impersonated backend or channel (it can withhold Work, never run code or
replay an older signed generation to a server or renderer that saw a newer one); a person who lost
access (off at once, cache removed, background work stopped); a binding that changes or expires (off
until the new person's own check); a narrowed session (no add-on RPCs, files or feed token);
oversized or stalled downloads; a cache directory or ancestor replaced by a link (nothing outside the
cache is read or removed).

Not defended: anyone who can write files in the user's data directory or run code as the user. They
can roll back `state.json` or `localStorage`, plant files and race the `lstat` checks, but they
already hold the user's privileges, so the add-on keeps no OS-keychain floor. The add-on itself runs
with the server's and web app's full privileges; its signature is the only gate. Modules cannot be
unloaded: revoked code stays in memory, inert, until restart. Only a positive decision from
TruSphere grants the lease, so a cached copy never runs after a refusal, an outage outlasting the
lease, or an offline start, even when the disk refused the revocation's own writes.

The cache runs only as exactly the add-on the replay floor records (same version and manifest
digest); a cached copy above the floor is treated as a rolled-back state file and not loaded.

## Building one

`node scripts/build-addon.ts --extension-dir <dir> --out <dir> --sign` from a checkout of the
release's commit, with the release's `APP_VERSION` (or `--truhub-version`) and the private key in
`TRUHUB_ADDON_PRIVATE_KEY`. `keygen` prints a new key pair. `AddonLoader.test.ts` builds the example
extension, serves it from a fake channel and checks its RPC, agent tool and web files through this
path; `webAddon.test.ts` loads its web module as the app does.
