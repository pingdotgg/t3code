# Moorage Next: working on the fork

Moorage Next is an unofficial fork of T3 Code (github.com/pingdotgg/t3code). Upstream lands hundreds of
commits a day, so the fork changes as few upstream files as it can and merges upstream often.

## Listing features

A pull request that adds, changes or removes a feature updates its line in
[FEATURES.md](./FEATURES.md), in the same pull request.

## Merging upstream

Remotes: `origin` is this fork, `upstream` is T3 Code (fetch only).

```sh
git fetch upstream
git switch -c merge-upstream-$(date +%Y%m%d) origin/main
git merge upstream/main
# resolve conflicts, run the checks for what conflicted, then push the branch and open a pull request
```

Always merge all of upstream's `main`, never single commits: a cherry-picked change comes back as a
conflict later. `main` is public and others build on it, so it is never rebased. Merge the pull
request with a merge commit, never squashed, or Git forgets what has already arrived.

Never use GitHub's "Sync fork" button or `gh repo sync` once `main` has the fork's own commits: they
refuse to sync or overwrite `main` with upstream's.

When `README.md` conflicts, keep the fork's version. When upstream changes an icon file, keep the
fork's file.

## Where the fork's changes live

- `packages/shared/src/productName.ts`: the product name, the one place to rename the app.
- `apps/web/vite/productName.ts`: a build step that shows that name wherever upstream's web app says
  "T3 Code" (and "T3 thread", "T3 server" and similar), including the translations, the page title
  and the web app manifest. Upstream's text and translation files stay unchanged. Names of T3's own
  services (T3 Connect, T3 Chat, the T3 team) stay as they are. It does not run in tests, on
  server-written text or on the fork's own sample items.
- `apps/web/src/components/T3Wordmark.tsx`: draws Moorage Next's mark instead of upstream's
  wordmark; `SidebarChrome.tsx` and `ui/standalone-page.tsx` print the product name beside it.
- Browser icons: `apps/web/src/moorage/appIcon.ts` holds the two designs drawn so far and the one in
  use. `scripts/moorage-next/icons.ts` draws it into `apps/web/public` (the installed version) and
  `apps/web/public/dev-version` (the dev version), and `icons.ts sheet <png>` pictures both designs
  in browser tabs beside Moorage's icon. `build-release.sh` copies them over the server build's.
  A dev version (`vp run dev`, also through `dev.sh`) shows its own icon and a name ending in "Dev"
  (`apps/web/vite/devVersion.ts`, `apps/web/src/moorage/devVersion.ts`).
- Desktop and phone icons: every file under `assets/dev`, `assets/nightly` and `assets/prod` keeps
  upstream's file names but holds Moorage's anchor icon.
- Desktop: `apps/desktop/src/app/DesktopEnvironment.ts`, `apps/desktop/package.json` (`productName`)
  and `resolveDesktopProductName` in `scripts/build-desktop-artifact.ts`.
- Desktop app kept apart from the official T3 Code, so both can be installed and run at once. The
  names are in `packages/shared/src/productName.ts` (`DESKTOP_APP_ID`, `DESKTOP_COMMAND_NAME`,
  `DESKTOP_HOME_DIRECTORY`); each place below uses them in a line or two:
  - Data folder `~/.moorage-next` when `T3CODE_HOME` is not set: `DesktopStatePaths.ts`, and inside
    WSL `apps/desktop/src/wsl/DesktopWslEnvironment.ts`. The server the app starts is given this
    folder.
  - Electron profile `moorage-next`, which also holds the single-instance lock: `DesktopUserData.ts`.
    It never copies from T3 Code's profiles, and `DesktopLegacyLocalStorage.ts` never imports their
    settings.
  - Link scheme `moorage-next://`, which the OS opens this app for: `getDesktopLinkScheme` and
    `fromDesktopLink` in `apps/desktop/src/electron/ElectronProtocol.ts`, used by
    `DesktopClerk.ts` (incoming links and Clerk's sign-in callback), `DesktopLinuxUrlHandler.ts`,
    `DesktopPreReadyPlatform.ts` and `DesktopLifecycle.ts`. The window still loads from
    `t3code://app`: that scheme lives only inside the app, and servers and Clerk expect that origin.
  - App ID, Linux desktop entry and window class: `DesktopEnvironment.ts`,
    `DesktopEarlyElectronStartup.ts`.
  - The command the app puts on `PATH` is `moorage-next` (never `t3`): `DesktopCliShim.ts`,
    `DesktopCliCommand.ts`.
  - Packaging: app ID, schemes, program name, `.deb` package name and paths in
    `scripts/build-desktop-artifact.ts`, and
    `apps/desktop/resources/linux/io.github.herki18.MoorageNext.metainfo.xml`.
  - The start-up recovery screen's releases link uses `RELEASE_REPOSITORY` from the same file:
    `RELEASES_URL` in `DesktopStartupRecovery.ts`. No check guards it, so on a conflict keep our
    line, and after a sync search `apps/desktop` for `pingdotgg/t3code`.
- The server's release source, background service and data folder:
  `scripts/lib/moorage-next-identity.ts` puts the names from `productName.ts` in when the server is
  built, so upstream's files and the tests that name T3 Code's merge unchanged. A build stops when
  upstream has changed one of those lines; fix the list there, never the check. A server run from
  source (`vp run dev`, `node src/bin.ts`) still has T3 Code's names.
- Automatic updates: `apps/server/src/moorage/AutomaticUpdates.ts`, its switch in
  `apps/web/src/moorage/updates/`, and the `automaticServerUpdates` setting in
  `packages/contracts/src/settings.ts`. The launcher (`serviceLauncher.ts`) also saves and puts back
  our own databases with T3 Code's (`apps/server/src/moorage/companionDatabases.ts`).
  GitHub does not list releases in version order (on 15 December 2026 it listed `.9` above `.24`),
  so `newestCliReleaseVersion` in `packages/shared/src/cliRelease.ts` takes the highest version
  rather than the first one listed, and `resolveNewestVersion` in `apps/server/src/cli/update.ts`
  reads only full pages of 100, without T3 Code's short first page. Its test in `update.test.ts`
  lists the pages it reads, and the test in `packages/shared/src/cliRelease.test.ts` keeps the
  out-of-order list. Both install scripts also take the highest version. They all read only the
  first page, so `moorage-release.yml` keeps the 50 newest nightly releases and deletes older ones
  (their tags stay).
- Artifacts, the server's side. Ours alone: `apps/server/src/moorage/`,
  `packages/contracts/src/moorageArtifacts.ts` and
  `packages/client-runtime/src/state/moorageArtifacts.ts`. T3 Code's files hold a few lines each:
  - Where things are made or deleted, they tell `ArtifactCapture`: `htmlRender/HtmlRender.ts` (pages),
    `mcp/McpHttpServer.ts` (`saveScreenshot`), `mcp/toolkits/preview/handlers.ts`
    (`claimPreviewRecording`) and `orchestration-v2/EffectWorker.ts` (`attachment.cleanup`, before
    files are deleted). A merge that drops one of these lines breaks no type. It fails in
    `ArtifactHooks.test.ts` or `McpHttpServer.test.ts`.
  - Wiring: `server.ts` (the layer, and the share links' route beside the guest routes),
    `mcp/McpHttpServer.ts` (the artifact comment and Snap tools, a line each in `layerTools`),
    `ws.ts` (the handlers, and the new tag among the assets that need no workspace),
    `assets/AssetAccess.ts` (signed addresses), `auth/RpcAuthorization.ts`,
    `observability/RpcInstrumentation.ts`, `environment/ServerEnvironment.ts` (the capability) and
    `persistence/Sqlite.ts` (two functions exported).
  - Contracts: `rpc.ts`, `assets.ts`, `clientRpcPermissions.ts`, `environment.ts` and `index.ts` in
    `packages/contracts/src`.
  - Client: `rpc/client.ts` (the subscription's name) and `package.json` in `packages/client-runtime`.
  - `SECURITY.md` names the share link among the principals.
  - Tests and budgets: `auth/RpcAuthorization.test.ts` (the scopes of the new calls) and
    `provider/agentContextBudget.json`, which counts the comment and Snap tools. A merge that brings
    other tools changes that number; measure it again then.
  - `package.json` in `apps/server`: `pngjs`, which shrinks a Snap's picture for a model.
- Versions, comments and share links of artifacts. An agent's file made again in its thread under
  the same series (`artifacts.series`: its full path where known, else its name) is the next
  version, also when the earlier ones are in the bin. Versions go by when each file was made, not
  when it was kept. Each version keeps its own number, its own comments and its own share link, and
  lists show only the newest (`newest`, in the bin too); Remove and Bring back take every version,
  but undoing a Remove brings back only what it binned (by its `removedAt`), not older versions.
  A person's files never become versions, since pasted pictures share one name, and neither do files
  found after a crash, whose names are made up. Agents read and write comments through their own
  tool group, `artifact_comments` and `artifact_comment` (also in `evals/mcp-tool-use/run.ts`), and
  only on what their own thread made. A comment, resolve or share changes no list: it is published
  with the artifact's numbers, and only pages showing it read it again.
  A share link is `<share id>.<signature>` signed with a server secret of its own, so nothing that
  opens it is stored and no session, RPC or MCP route accepts it. Every request to
  `/api/moorage/shared/<link>` asks the share again: an ended, switched-off or binned one gets the
  same 404, and the file is served with T3 Code's sandbox for pages. Making one needs `access:write`
  and reading, as a guest link does. Unlike a guest link it needs neither T3 Connect nor the Labs
  switch: the link uses the address the app reaches the server at, so it opens wherever that address
  can be reached without signing in (the tailnet, the network, a public address), and not through a
  relay that wants a sign-in.
- Snaps for agents: `snap_list`, `snap_read`, `snap_take` and `snap_mark_fixed`
  (`artifacts/SnapTools.ts`), registered with plain `toolkitRegistration` like the Work tools and
  listed in `evals/mcp-tool-use/run.ts` (cases in `cases/snaps.ndjson`). Only agents in threads get
  them, and any thread reads every Snap, since one a person takes has no thread; one in the bin is
  not found. `snap_read` hands the model a copy no wider than `preview_snapshot`'s picture
  (`modelPicture.ts`): a PNG is shrunk, a JPEG or WebP goes only when it already fits, and the
  model gets the words and facts alone otherwise. People keep the full picture. A Snap an agent
  takes is proof, kept already fixed.
  Step 5 of `moorage.sqlite` (`5_SnapFixed`) keeps when a Snap was fixed and what fixed it.
- Artifacts, the app's side. Ours alone: `apps/web/src/moorage/artifacts/`. It shows only what the
  server keeps, and nothing where a server lacks the capability `moorageArtifacts`. An artifact put on
  a message travels as an ordinary T3 Code attachment, so it also reaches a thread on another server.
  T3 Code's files hold a few lines each. In `apps/web/src/components`: `ChatView.tsx`,
  `CommandPalette.tsx`, `RightPanelTabs.tsx`, `chat/ChatComposer.tsx`,
  `chat/ComposerAttachmentStrip.tsx`, `chat/ComposerCommandMenu.tsx`, `chat/ThreadDetailsPanel.tsx`,
  `chat/TimelineAssistantRows.tsx`, `chat/useComposerMenuItems.ts`, `files/AttachmentFilePreview.tsx`
  and `workflows/useWorkflowEnvironmentIds.ts`. Also `apps/web/src/lib/attachmentUploadQueue.ts`.
- Websites and prototypes are artifacts of the kind `website`. A finished reply of an agent that
  links an `index.html` inside its thread's workspace, as a Markdown link or a path in code, keeps
  that file's folder as one website: its pages, scripts, styles, pictures, fonts and data, up to 500
  files and 50 MB, without hidden files, `node_modules` or links that point out of the folder
  (`artifactSite.ts`). A folder with a `package.json` is a project's own app that needs its own dev
  server, and is not kept; neither is a folder outside the workspace. Each file is kept once, like
  every other (`artifact_site_files`, step 2 of `moorage.sqlite`); the artifact's `sha256` is a digest
  of the site's paths and their bytes and names no file. The same site linked again in its thread is
  the same artifact; a changed one is a new artifact. It runs from one signed address that ends in a
  path in the site, so links between its pages work, and every page carries T3 Code's sandbox
  policy without `allow-same-origin`, in the app's frame and in a new tab. A script in it runs in an
  origin of its own: it can't read the sign-in cookie or the app's storage, the server asks a
  session of every call that gives the app's data, and other artifacts need addresses of their own.
  It may still load from the web, as T3 Code's drawn pages do. An address lasts an hour, like T3 Code's own, so
  a link clicked in a site left open longer finds nothing until the site is opened again. A website
  can't be sent to a thread or saved as one file yet. `docs/internals/04_environment-auth.md` names
  this exception to "one file per address".
- Products and Projects, a part of their own. Ours alone: `apps/server/src/moorage/products/`,
  `packages/contracts/src/moorageProducts.ts`, `packages/client-runtime/src/moorageProducts.ts`,
  `packages/client-runtime/src/state/moorageProducts.ts`, `apps/web/src/moorage/products/` and
  `apps/mobile/src/moorage/`. Nothing else reads its tables, so it can move to a program of its own.
  T3 Code's files hold a line or two each: `server.ts` (its layer, beside the artifacts' one and
  apart from it), `ws.ts`, `auth/RpcAuthorization.ts`, `environment/ServerEnvironment.ts` (the
  capabilities `moorageProducts` and `moorageExampleWork`), and in `packages/contracts/src` `rpc.ts`,
  `environment.ts`, `clientRpcPermissions.ts` and `index.ts`; `rpc/client.ts` and `package.json`
  in `packages/client-runtime`.
- Where Products live. Every app shows the list of one server, its home: the app's primary server
  when that one keeps Products (also while it restarts), else the one it used before while that is
  still in the app, else, once no server is still connecting, the first that keeps them and is not
  a dev version. A server keeps them when it runs on Linux on its own, not inside a desktop app;
  `T3CODE_MOORAGE_PRODUCTS=true` or `false` overrides that. So the web app the Linux server serves,
  the phone connected to it and a Windows desktop app that also connects to it show the same list.
  While the home is away, the last list read stays on screen and changes are refused; an app never
  takes another server's list instead. Settings > Products names the home.
- Work Items, Milestones and Goals, a part of their own, kept on the server that keeps Products
  (the same rule, `products/home.ts`) and apart from it: a Work failure leaves Products and
  Artifacts on. Ours alone: `apps/server/src/moorage/work/`, `packages/contracts/src/moorageWork.ts`,
  `packages/client-runtime/src/moorageWork.ts` and `state/moorageWork.ts`. It holds everything
  Moorage keeps about an item (decisions, landings, notes, state history, links, holds, triggers,
  old numbers) so Moorage's items can be copied in later with `moorage.work.put`. It also keeps the
  threads each item is tied to (`moorage.work.tie`) by the thread's server and id, as a thread can
  be on another server than Work; a `put` leaves an item's ties as they are. Work on it ties its new
  thread once the first message is sent, so no app shows a thread that does not exist; until then
  the browser that holds the draft remembers the item. The kinds, states
  and moves are rows in its database that the server checks. Numbers are one sequence for items,
  Milestones and Goals; a new one takes the number after the highest, and at least 10000, so
  items copied from Moorage keep their lower numbers (`nextNumber` in `WorkStore.ts`). Until GitHub is watched, a
  Story moves to Merged when somebody records that the pull request with its landings merged
  (`moorage.work.recordMerged`). The capability is `moorageWork`.
- Agents work with Work Items through tools of our own in T3 Code's MCP server
  (`apps/server/src/moorage/work/agent/`): list, read, file an Epic, Feature, Story or Bug (tied to
  the agent's thread as filed there), update (its parent too), note, record a landing, link a pull
  request, accept or reject, mark Done, and add an item to the thread. Agents file no Tasks. The
  work kinds decide what may sit under what, for agents and people alike, and a move drops what the
  item covered of its old parent's requirements. An accept needs no words. `put` and `remove` stay
  with the person: no tool does them, and `WorkStore` refuses them from an agent. Each change keeps the agent and its thread
  (`MoorageWorkActor.thread`); the name the history shows carries the thread's title, and an
  agent's update leaves a note that says what it changed. The tools and a short rules text
  (`packages/provider-core/src/server/moorageWorkInstructions.ts`) reach only a thread whose
  session holds the MCP capability `work`, which a server gives where its Work storage opened.
  T3 Code's files hold a line or a few each:
  - `mcp/McpHttpServer.ts`: the tools in `layerTools`, registered with `toolkitRegistration`, so
    they need no work-log copy in `T3_MCP_TOOLS` and show as plain tool calls.
  - `mcp/McpInvocationContext.ts` (the capability) and `orchestration-v2/ProviderSessionManager.ts`
    (it is given, and a live credential without it is replaced).
  - The rules go wherever T3 Code puts its own instructions for each provider: Claude's system
    prompt append (`ClaudeAdapter.ts`), an additional-context entry of its own for Codex
    (`CodexAdapter.ts`, `provider/CodexDeveloperInstructions.ts`), the ACP and OpenCode
    instructions (`orchestrationInstructions.ts` in `packages/provider-core`, with one line each in
    the adapters of `provider-acp`, which also carries Antigravity, Kiro and fx, `provider-cursor`,
    which keeps a sent flag for them as it does for the browser guide, and both of
    `provider-opencode`), Pi's system prompt through T3's Pi extension (the `T3_MCP_WORK_TOOLS`
    flag in `provider-pi`'s `mcpInjection.ts` and `mcpExtensionSource.ts`, with Pi's own copy that
    says to find the tools with `tool_search`), and each Muse Code turn's input beside the browser
    guide (`provider-muse`'s `adapter.ts`). `package.json` in `provider-core` exports the file. No
    type or test fails if a merge drops the capability lines in `ProviderSessionManager.ts` or the
    one-line uses in the ACP and OpenCode adapters; check them after a merge.
  - After each T3 Code merge, search for every `has("preview")` and every use of
    `T3_CODE_BROWSER_TOOL_INSTRUCTIONS`: each place that gives the browser guide needs its matching
    Work line, or a new T3 Code prompt path silently goes without the rules.
  - `provider/agentContextBudget.json` counts the tools. When it conflicts in a merge, take
    upstream's and set the value its test measures. `ClaudeAdapter.test.ts`,
    `CodexDeveloperInstructions.test.ts`, `orchestrationInstructions.test.ts`, Pi's
    `mcpInjection.test.ts` (the flag) and `mcpExtensionSource.test.ts` (the prompt), Cursor's and
    Muse Code's `adapter.test.ts` check the rules arrive only with the capability.
  - `evals/mcp-tool-use/run.ts` lists the tools and sends the rules for a case whose world sets
    `workAccess`; the cases are in `cases/work.ndjson`.
- A thread's Work Items show in T3 Code's Linked items, drawn by
  `apps/web/src/moorage/panel/ThreadWorkItems.tsx`. T3 Code's files hold a line or two each:
  `ChatView.tsx` (Linked items is offered when the thread holds an item), `CommandPalette.tsx`
  (Show linked items likewise) and `pullRequest/ThreadPullRequestsPanel.tsx` (the items under the
  pull requests, and in its count) in `apps/web/src/components`.
- Items and artifacts a conversation's message names ("Bug 233", `[Lisbon plan]()`, the app's own
  `/products/...` address) show as chips that open them beside the thread, drawn by
  `apps/web/src/moorage/mentions/`. Work chips show only in threads of the server that keeps Work,
  and only once the message is written. T3 Code's files hold a line or two each, in `apps/web/src`:
  `markdown/wordsHast.ts` (the pass that marks the words, after sanitizing; `wordsHast.test.ts`
  tests the words and the addresses),
  `components/ChatMarkdown.tsx` (the link renderer asks for a chip first; its browser test shows a
  finished message's chips), and
  `components/chat/TimelineAssistantRows.tsx` and `components/chat/TimelineUserMessageRow.tsx` (the
  messages where chips may show; plan cards, file previews and pull requests show none).
- Made-up Work, Milestones and Goals (`packages/client-runtime/src/moorageSample*.ts`) exist only
  on a dev version: `scripts/moorage-next/example-work.ts` puts them on its server through
  `moorage.work.put`. Every other server shows the empty states.
- `knip.jsonc`: the script that fills the dev version.
- `apps/server/scripts/dev-replay-agent.ts`: our example conversations, turns that stay at work or
  fail, and real calls of T3 Code's own tools.
- `README.md`, `MOORAGE.md`, `FEATURES.md`, the second copyright line in `LICENSE`, `.local/` in `.gitignore`, and
  `scripts/moorage-next/`.

Internal names stay upstream's: package scopes (`@t3tools/*`), the server's `t3` command (the
service runs `t3 serve`), `T3CODE_*` environment variables and ids.

## The fork's own storage

Moorage Next keeps its own data beside T3 Code's, in the same state folder (`userdata`):

- `moorage-products.sqlite`, the Products and Projects, with numbered steps of its own in
  `apps/server/src/moorage/products/migrations`. Only a server that keeps Products has it.
- `moorage-work.sqlite`, the Work Items, Milestones and Goals, with numbered steps of its own in
  `apps/server/src/moorage/work/migrations`. Only a server that keeps Products has it.

- `moorage.sqlite`, with numbered steps of its own in `apps/server/src/moorage/migrations`. T3 Code
  skips its migrator once its own newest step is reached, so a step of ours in its list would not run
  after a merge. Never change a step that was released; add the next one to `MoorageDatabase.ts`.
- `moorage/artifacts`, one copy of every kept file, named by its SHA-256. T3 Code deletes from its own
  folders, so a record never points there. A file goes only when the bin is emptied and nothing else
  uses it.

Back up all of them together, with the server stopped. The backup an update makes holds every
`moorage*.sqlite` beside `statev2.sqlite`, but not `moorage/artifacts`, which no update changes. The
dev seed (`vp run migrate-dev-db`) copies only `statev2.sqlite`. If `moorage.sqlite` is lost, the files in
`moorage/artifacts` stay but nothing names them. If `moorage-products.sqlite` is lost, the
Products and Projects have to be added again; nothing else is lost with them. If
`moorage-work.sqlite` is lost, every Work Item, Milestone and Goal and its history is gone.

An older release that finds steps it does not know leaves the storage alone: the server runs, the
artifact calls answer that the storage did not open, and the log says why. The next release that knows
the steps reads the events it missed and keeps what T3 Code still holds. A file T3 Code deleted in
between is gone.

## GitHub Actions

The repository is public, so GitHub's standard Linux, Windows and Mac machines cost nothing. T3
Code's workflows need paid runners and their secrets, so each one is disabled on this repository.
Only ours run, all named `moorage-*.yml`:

- `moorage-checks.yml`: the checks for a pull request's changed files.
- `moorage-nightly-tests.yml`: the full test suites, for every change that lands on `main`, every
  night, by hand, or on a pull request given the label `full tests`. Give every merge from upstream
  that label.
- `moorage-release.yml`: publishes `main` once those tests pass (Releases, below).
- `moorage-iphone-pictures.yml`: pictures of the phone app on an iPhone and an iPad simulator. It
  runs only by hand, from the Actions page or by giving a pull request the label `iphone pictures`.

A workflow that arrives with an upstream merge starts out enabled. After each merge, list them with
`gh workflow list` and turn off any that is not ours with `gh workflow disable <name>`.

Never use a runner label outside GitHub's standard ones: larger runners are billed for public
repositories too.

## Releases

When the full tests pass for the newest commit on `main`, `moorage-release.yml` builds the server for
Linux and Windows x64, starts the Windows one on a Windows machine, and publishes both with their
checksums as a GitHub prerelease. Versions follow T3 Code's nightly numbering, for example
`0.1.17-nightly.20261215.3`: the version after the one in `package.json`, so a release counts as newer
than a server built from source.

A server started by its service launcher (`t3 service install`) looks for a newer release every ten
minutes and installs it once no agent is working. The launcher backs the database up, tries the new
version, and goes back to the old version and data if it does not start; that release is then not
tried again. **Settings > Maintenance > Update Moorage Next automatically** turns this off. Only a
server installed from a release updates itself: one built from source has `package.json`'s version,
which belongs to T3 Code's stable track, and no release is published on that track here.

- To withdraw a bad release, delete it on GitHub. Servers that already run it stay on it until a newer
  one is published, so publish a fix.
- Never push T3 Code's tags or reuse its version numbers here.
- A release made by hand uses the workflow's numbering. A wrongly numbered one (a later date, a higher
  base version) is taken ahead of every correct release, so delete it at once.
- `scripts/moorage-next/build-release.sh <version> <folder>` builds the same files by hand, in a
  checkout made for it. It needs `cargo-xwin` and Rust's `x86_64-pc-windows-msvc` target beside the
  toolchain below.

## The installation on a computer

The Linux server is the central one; a Windows PC runs its own server and is linked to it under
**Settings > Environments**, so agents on Linux can start and follow work there. Each runs beside an
official T3 Code (`t3code.service`, `~/.t3`) and shares nothing with it.

| What               | Linux                                      | Windows                                    |
| ------------------ | ------------------------------------------ | ------------------------------------------ |
| Set up or repair   | `scripts/moorage-next/install.sh`          | `scripts/moorage-next/install-windows.ps1` |
| Service            | `moorage-next.service` (systemd user unit) | task `moorage-next-<domain>-<user>`        |
| Server             | `http://127.0.0.1:3790`                    | the same                                   |
| Tailnet address    | `https://<machine>.<tailnet>.ts.net:9450`  | the same                                   |
| Data (T3CODE_HOME) | `~/.local/share/moorage-next/home`         | `%LOCALAPPDATA%\MoorageNext\home`          |
| Versions           | `<data>/runtime/versions`                  | the same                                   |
| Service variables  | `<data>/service.env`                       | the same                                   |
| Service log        | `<data>/userdata/logs/boot-service.log`    | the same                                   |

Both scripts install the newest release, and the server updates itself from then on (Releases).
`service.env` sets `DO_NOT_TRACK=1`, so the fork sends no usage data to T3's servers. On Windows the
server runs while the person is signed in, so lock the PC instead of signing out.

Never run T3 Code's own install scripts or `npx t3` for it: they install the official T3 Code.

The Linux server's tailnet route was added once with
`tailscale serve --bg --https=9450 http://127.0.0.1:3790`. Never use port 443 for it: a serve route
on 443 turns off public Funnel for the machine's other apps.

### Signing in from a browser

A new browser needs a one-time pairing link. On this machine run:

```sh
scripts/moorage-next/pair.sh
```

and open the link it prints in the browser. The browser then stays signed in while it is used.

## The dev version on this machine

A second service, `moorage-next-dev.service`, always runs the newest work in T3 Code's dev mode, at
`https://<machine>.<tailnet>.ts.net:9452`. Its code and data are in `~/.local/share/moorage-next-dev`,
apart from the installed version and from `~/.t3`.

```sh
scripts/moorage-next/dev.sh              # puts this checkout's last commit on it
scripts/moorage-next/dev.sh <branch>     # or another branch or commit
scripts/moorage-next/dev.sh pair         # a sign-in link for a new browser
scripts/moorage-next/dev.sh examples     # makes the example projects, threads and artifacts again
scripts/moorage-next/dev.sh stop
```

The examples are threads in each state: one at work, two that ask something, one that waits for a
permission, one that failed, and finished, pinned, snoozed and settled ones. T3 Code's Replay agent
plays them from `apps/server/scripts/dev-replay/moorageConversations.ts`, so they cost nothing. The
script ties the example Work Items to them through `moorage.work.tie`, as the app does. The example artifacts are in
`example-artifacts.ts` and `example-files/` beside the script, which adds them the way the app does.

`examples` deletes only projects inside the dev version's own `examples` folder and the artifacts,
Products and Work it made itself, which it lists in `examples/made.json`. It makes the example Products
through the server's own calls, and leaves out one whose name or repository a person already has. The server can only empty the whole bin, so the
script takes those out of `moorage.sqlite` directly; this is for the dev version's data alone. A
restart ends the thread that is at work; `examples` brings it back.

### Toolchain

`build-release.sh` and `dev.sh` need `vp` (Vite+, which brings the Node and pnpm versions `package.json` pins), Rust's
`cargo` and `patchelf`, found in `~/.local/share/moorage-next/toolchain/bin` or on `PATH`. The
toolchain folder holds the `vp` binary from the npm package `@voidzero-dev/vite-plus-cli-linux-x64-gnu`
(the `vite-plus` version in `pnpm-workspace.yaml`) with `VP_HOME` set to
`~/.local/share/moorage-next/toolchain/vite-plus`, and `patchelf` from the NixOS/patchelf releases.
Run `vp` with `VP_SELF_SETUP_NO_MODIFY_PATH=1`, or its first run adds itself to your shell profile.
