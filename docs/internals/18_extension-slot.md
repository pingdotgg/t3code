# Build-time extension slot

A build can carry one extension: code that adds a sidebar mode, routes, RPCs, agent tools and
settings without living in this repository. The build chooses it, not the user: there is no
marketplace and no sandbox. An extension runs with the server's and the web app's full privileges,
so only build an extension you would merge. The same extension can instead ship as a signed add-on
that a public build installs after it starts; see [19_runtime-addon.md](19_runtime-addon.md).

## Boundaries

- **Selection.** `TRUCODE_EXTENSION_DIR` names a directory whose root holds `contracts.ts`,
  `server.ts` and `web.ts(x)`. `scripts/lib/extension-slot.ts` aliases `@t3tools/extension/*` to
  them in the server pack, the web build and the server's tests. Unset, the no-op package
  `packages/extension-default` resolves, and nothing an extension could add exists. Desktop bundles
  the server and web builds, so set the variable for the whole desktop build. Mobile clients never
  load an extension, and neither does a dev server, which runs the server from source.
- **One copy of shared packages.** Bare imports from inside the directory resolve as if
  `apps/server` or `apps/web` made them. Without that, an extension outside the repo would load its
  own `effect` or `react`, and Effect services or React context would silently not match.
- **The API is `packages/extension-api`,** and nothing else. The server hands the extension a
  context (signed HTTP client, its own secrets and settings, RPC handlers, agent tools); the web
  hands it hooks over the app's own socket. UI blocks come from `apps/web/src/extensions/hostUi.ts`
  as `@t3tools/extension-host/web-ui`. Server internals, atoms and other components are not part of
  it.
- **Names.** Every RPC is `ext.<id>.*`, every agent tool `ext_<id>_*`, every route `/x/<id>/…`.
  `x` is a reserved top-level segment, so `/x/a/b` is never read as an environment and thread.

## Traps

- **The RPC group's static type does not include extension RPCs.** `withExtensionRpcs` merges
  them at runtime only: the built-in group is near TypeScript's instantiation limit, and an
  extension's types are checked in its own build. Anything keyed by static tag (scopes, metric
  labels, handler groups) must treat `ext.*` as its own case; see `extensionRpcScope`,
  `RpcInstrumentation` and the extension group in `ws.ts`.
- **The extension's `contracts` module is imported by `@t3tools/contracts`.** It may import
  `effect` and `@t3tools/extension-api` only; importing contracts back is a cycle.
- **Access.** Each RPC declares `read` or `write`, mapped to `orchestration:read` and
  `orchestration:operate`. `write` RPCs are also guarded on the client.
- **Who sees it.** `setVisibility` hides the mode, its palette commands and the app's own bot pages
  (`ExtensionHostPage`) by the extension service's permission check. It only narrows: the relay's
  rule for bots still applies, and `null` leaves the app's rule alone. Hiding is not enforcement,
  and a link opens any route, so routes check for themselves.
- **Agent tools act as the environment's person.** Bots never get them, as with Messaging
  (`bots/toolPolicy.ts`), and only the owner's threads see them.
- **Handing text to a bot.** `SendToBotButton` and `SendToBotSelectionArea` give an extension the
  text and its source only. The host lists bots, checks the person's access, and asks before
  sending to one. The bot keeps its own tool fences, so the message must hold the content: a
  bot can't be counted on to reach the extension's data. Each handoff starts a new conversation,
  so Messaging bots, whose DM continues one conversation, are listed but not offered. Internal
  text (`internal`, `internalText`, `data-bot-handoff-internal`) goes only to the person's own
  bots, with a warning.
- **A failing extension never takes the server down.** A registration that fails, leaves an RPC
  without a handler or names a tool wrongly disables the extension and logs why; its RPCs then
  fail. The server advertises the installed extension's id in its capabilities, and the web
  shows the mode only when the connected server reports the same id.
- **Signing.** `SignedHttpClient` signs the exact URL it sends (sorted query) and, for bodies,
  the hash of the exact bytes it sends; it builds multipart bodies itself for that reason. A body-
  less request carries no `payload` tag. Redirects are returned, never followed. A 401 fails as
  `sign-in-required` but keeps the credential; only a dead-credential code drops it, since one
  route's refusal must not sign every other user of the binding out. The credential is
  whatever `SignedHttpCredential` the server provides; today that is the account binding in
  `bots/KevBinding.ts`.

## Stability

`EXTENSION_API_VERSION` in `packages/extension-api` names the contract. Changes to that package
and to `hostUi.ts` are additive unless the version is bumped, and a bump is called out in the pull
request that makes it. Everything else may change on any upstream sync.

## Proving it

`packages/extension-api/fixtures/example` is a test-only extension (a mode with two routes, a
read and a write RPC, an agent tool and settings). `apps/server/src/extensions/*.test.ts` and
`apps/web/src/extensions/*.test.ts*` run it directly; `buildExtension.test.ts` checks the merged
group, run from `apps/server` with and without `TRUCODE_EXTENSION_DIR` pointing at the fixture.
