# T3 Code

T3 Code is a minimal GUI for coding agents. A Node WebSocket server connects web, desktop, and mobile clients to provider CLIs and SDKs.

You can think of T3 Code as an open source "bring-your-own-subscription" alternative to apps like Claude Desktop, Codex App, Cursor Glass and Conductor.

## What makes T3 Code special?

We have over 500,000 users who love T3 Code. It's important we maintain the things they love as we continue to iterate on the product. Here's a brief list of the things we can never compromise on.

### 1. Open at the core

T3 Code is truly open. We share our roadmap, we share how we think about things, and of course we share all our code. A large number of our users run forks (our MIT license covers source code only, not T3 Code's trademarks or branding; see [TRADEMARK.md](TRADEMARK.md)). We work in the open, and should strive to stay that way.

### 2. Performance without compromise

Lots of apps have gotten bogged down with bad tech decisions and "slop". We have not, and we're proud of the performance of T3 Code. We regularly audit for performance regressions, often caused by sending too much data over websockets, css animations causing gpu spikes, lists being hard to render, and more. Make sure all changes are considerate of performance impact.

### 3. Remote ready

The architecture of T3 Code's websocket layer (`t3`) enables a lot of awesome remote features. These have become core to the product. Whether users are connecting directly over their local network, using Tailscale, or leaning in fully with T3 Connect (our tunnel solution, also in this repo), we need to make sure new features are properly supported.

### 4. Multi-surface

T3 Code has 3 key app surfaces: **web**, **desktop**, and **mobile**.

**Web** is kind of two surfaces, as we have the public facing "app.t3.codes" as well as locally hosting the web app through the `t3` command. Both need to be supported by all new features where reasonable.

**Desktop** is the main surface most users install first. It's a full Electron app that bundles the server runner as well. The desktop app can also be used as the host server, allowing remote connections from app.t3.codes or the mobile app.

**Mobile** is a React Native app for both iOS and Android, available on the App Store and Google Play. The mobile app allows for connecting to any T3 Code server to control work remotely.

## A note from Theo

I like ambitious ideas, simple systems, and software that feels obvious. Do not preserve complexity just because it already exists. Do not introduce machinery because it looks architecturally impressive. Understand the real constraint, then fight for the smallest model that makes the correct behavior unsurprising.

Channel both "measure twice, cut once" and "yagni". Fight scope creep. Try to honor the dev's intent in both a minimal and realistic fashion.

The rest of this document is meant to help you navigate the codebase and make changes effectively. Think of these instructions less as "hard rules", more as "good defaults". The developer's preferences should be able to override anything here.

Of note: Most T3 Code contributions will come from T3 Code itself, often controlled remotely. This means you should be careful about accessing data, killing dev servers, and other things that may damage the T3 Code instance that the contributor is using.

## Before you propose or ship

- **Fix the cause before adding UI.** Try a better default, automatic detection, or removing the confusing state. Don't propose new steps, settings, warnings or badges unless asked. Honest errors and a warning before deleting data are fine. Never make the everyday view worse for a rare case.
- **Protect the core paths:** startup, opening a thread, sending a message, starting a turn, streaming. If the normal case now waits on anything new, time it before and after in a repo the size of this one and put both numbers in the PR. A rare bug does not justify a delay on every message.
- **Protect mobile updates and GitHub quota.** Before you call a PR ready, check whether it changes the `apps/mobile` native fingerprint or makes more GitHub requests. If it does, say so first.
- **Don't kill the user's work.** Restarting a provider session can kill dev servers, databases and jobs. Before a restart the user didn't ask for (compaction, suggestions, updates, cleanup), check for them and skip it if any are running.
- **Don't bury the cost.** Right after the problem and fix, say what gets slower, restarts, disappears, changes by default, or went untested on a main path. Use plain words. If there is nothing, add nothing.
- **Trust the model.** Give agents the goal, context and tools, and try the simplest instruction first. Add prompt rules, output repair or restrictions only for a failure you have seen in a current model.
- **Keep the diff the size of the ask.** If it doubles, stop, look for a simpler design, and tell the developer. Fix review findings a real user would hit, plus data loss and your own regressions. Decline the rest with a reason. Never edit review rules to pass review.
- **Don't rewrite Theo's words.** If `git blame` shows Theo last touched any copy (docs, FAQ, descriptions), warn the contributor and get Theo's approval before changing it. Removals are usually fine, but be careful.
- **Finish the job.** "Revert it" includes opening the PR, with no screenshots. If it isn't clear what to revert, ask first. Say "fixed" only after you saw it fail and then pass. If a change touches saved data or sign-in, test it on a copy of an existing install.

## Protect the running app

Use your judgment on defaults. If the developer's request conflicts with a rule here, follow the request and say which rule you broke. Still ask before losing data, opening a security hole, touching the live install, publishing a release, or changing other people's PRs.

- Keep `~/.t3/userdata` read-only. Never serve from it, clean it up or symlink it into dev. Copy settings or secrets only when needed. Linked worktrees seed automatically from small databases.
- For fresh history, stop the target dev server and check disk space first. Migration replaces the destination database with a filtered snapshot of `statev2.sqlite`. In a linked worktree, run `vp run migrate-dev-db`. In a plain clone or main checkout, run `vp run migrate-dev-db --base-dir .t3` then `vp run dev --home-dir .t3` from the repo root.
- Keep servers, Metro and builds attached to your shell unless asked otherwise. Use the harness stop command (`vp` may leave children running). Never kill by name, path or pattern. Only kill a PID captured at launch or, on Linux, the owner of your port from `ss -H -ltnp` after verifying `/proc/<pid>/cwd` is your worktree.
- Bound ad hoc build, bundle and replay loops. On Linux use `systemd-run --user --scope --quiet --collect --slice-inherit -p MemoryMax=4G -p MemorySwapMax=0 -- timeout -k 10 300 <command>`. Where unavailable, cap item count and runtime. After exit 137, shrink the job before retrying.

## Working locally

- Wait while `.t3/setup-running` names a live PID. Never race installs. Check `.t3/setup-failed` for errors. If no `.t3/setup-*` marker exists, run `vp i`. Put extra worktrees next to this one and remove them when done.
- [Dev setup, ports and auth](docs/operations/00_development.md). Keep browser dev single-origin for remote users. Leave `VITE_HTTP_URL` and `VITE_WS_URL` unset.
- To share, run `vp run dev --share --home-dir .t3` from the repo root and give the user the full `pairingUrl:` unopened. Never consume their link or configure `tailscale serve` manually. Mint a replacement with `node apps/server/src/bin.ts pair --base-dir .t3` from the same root.

## Hit every surface

The most common defect here is fixing only the path you tested.

- Ship user-visible changes together on web, desktop (Electron wraps web), `apps/mobile` and `apps/mobile-nitro`. Follow [client parity](docs/internals/18_client-parity.md). Only platform-specific work or a missing existing feature excuses an omission. Never defer a client on a new feature. Core shortcuts include iPad hardware keyboards on both mobile clients.
- Check chat, Settings, command palette and keybindings. Every way in needs a way out and a way to see it (snooze, find snoozed threads, unsnooze). Check local, remote, relay and tunnel use across devices and environments.
- Decide support for each [provider adapter](docs/internals/03_providers.md). Gate behavior on capabilities and keep accounts separate by provider instance.
- Put non-rendering client logic in `packages/client-runtime` even for one client. Search the runtime and every app for copies and fix them together.
- Add each command field to both the wire schema in `packages/contracts` and the matching MCP input. Expose user commands through a shared service reachable by MCP and scheduled tasks.
- [Translate UI changes](docs/internals/14_i18n.md). Run `vp run i18n:generate` in each affected app (`apps/web`, `apps/desktop`, or `apps/mobile` for both mobile clients). Translate the catalogs and run `vp run i18n:check` at the root. Marketing uses `apps/marketing/src/i18n`.
- **AK Code fork notes:**
  - For a requested systemd user service, run `scripts/fork/progress-service UNIT COMMAND [ARG...]` in the originating thread to retain AK Code progress reporting.
  - **New-feature screenshots in README, docs & website:** Every new user-facing feature must have dark-mode screenshots captured from an isolated profile with realistic mock data (no real chats, credentials, or private paths), saved in [docs/screenshots/](docs/screenshots/), linked via relative paths in [README.md](README.md) (`./docs/screenshots/...`) and [docs/AKCODE.md](docs/AKCODE.md) (`./screenshots/...`), and synced to the `gh-pages` website (`https://akshaynexus.github.io/akcode/`). Never upload screenshots as GitHub Release assets.
  - **AK Code CLI & Arch Linux Pacman / AUR releases:** The primary AK Code CLI command is `akcode` (keeping `t3` as a backwards-compatible alias where needed). After publishing a new `personal-<version>` GitHub release on `akshaynexus/akcode`, run `node scripts/fork/pacman-repo.ts --version <version> --publish` to sync both Arch PKGBUILDs (`packaging/aur/akcode-bin` and `packaging/aur/akcode-cli-bin`), build both `.pkg.tar.zst` packages + `akcode.db`/`akcode.files`, upload the `.pkg.tar.zst` files to `personal-<version>`, and update the rolling `pacman-repo` GitHub Release (always with `--latest=false` so `releases/latest` stays on `personal-<version>`). Optionally push to AUR with `node scripts/fork/aur.ts --version <version> --push` when AUR SSH credentials are configured.

## Taste

Consult the [internal docs](docs/README.md#internals) for unfamiliar constraints or when crossing a trust boundary.

- Complexity belongs at the adapter boundary. Orchestration stays pure, UI stays dumb. Prefer inferred types. Avoid `any`.
- Keep contracts to schemas and small derived helpers. Use `packages/shared` subpath exports for server/client utilities. No barrel exports in `packages/shared`.
- In `apps/server`, keep transport handlers thin. Use [Effect services](docs/internals/02_effect-services.md) with `Effect.fn("Service.operation")`. For Effect API questions see `.repos/effect/LLMS.md`. Never edit or import vendored `.repos/` references. For sparse checkouts use `git show origin/main:.repos/<path>`.
- Client mutations use `createEnvironmentRpcCommand`. Declare protected methods in `CLIENT_GUARDED_RPC_SCOPES`, gate UI with `permissionAtom` and enforce access on the server. Keep raw RPC clients inside `rpc/`.
- [Web UI primitives](docs/internals/10_web-ui.md) own their styling. Derive state during render and act in handlers. Reserve effects for external synchronization and explain each with `// oxlint-disable-next-line t3code/no-unreasoned-state-sync -- <why>`. Avoid continuously repainting animations. They peg the GPU on high-refresh displays.
- Read [SECURITY.md](SECURITY.md) before audits or report triage. For auth, MCP, guest links and assets, check the [trust boundaries](docs/internals/04_environment-auth.md).

## Verifying

- Run `vp test run <files>` and `vp run check <paths>`. Omitting paths checks the entire workspace (~12 GB RAM). Plain `vp lint` and `vp check` fail on the `effecttsgo` plugin. Run Effect snippets from the owning package. Before pushing run `vp run check:changed`. Leave repo-wide checks to CI unless asked.
- Prove every fix. Keep tests only for [realistic, consequential regressions](docs/internals/15_testing.md#what-to-test) missed by existing checks. Extend existing coverage at one layer. Avoid standalone test files for single fixes. Cosmetic polish needs captures only. Keep focused coverage for orchestration, persistence, auth, git safety and provider protocols. Drain async work without sleeps or polling. Use [browser tests](docs/internals/15_testing.md#web-browser-tests) only for behavior that needs a browser. For real-app proof see [Scenarios](docs/internals/15_testing.md#scenarios).
- For visible changes the primary agent walks the integrated flow in a real client, inspects layout and interactions, and fixes rough edges. Use `test-t3-app` or `test-t3-mobile`. Subagents never launch dev servers. Run `vp run mobile:install <ios|android> [device-id]` before Metro. Use free Replay (dev) unless the behavior requires a real provider, then choose its cheapest suitable model.
- Before changing model-facing instructions, MCP descriptions or schemas, or generated titles, read [evals/README.md](evals/README.md) and run the relevant evals. For behavior bugs add a case that fails before the fix and passes afterward.

## Pull requests

- Only open a PR when asked. "Revert it", "ship it" and "get this in" count as asking. One request, one PR unless asked to split. Check `git remote get-url origin` before forge commands and use the matching tools. See [contribution policy](CONTRIBUTING.md#one-problem).
- Use a plain conventional title and the [PR template](.github/pull_request_template.md), including **Surfaces**, verification and model/harness credit. Capture before/after images for UI changes, except reverts, and a short video for motion or timing. Upload PR evidence to GitHub. Never commit PR-only assets.
- End commit messages with all `Co-authored-by` lines together: no blank line between them, nothing after them. GitHub drops the credit of any line outside the last paragraph.
- When babysitting, call `watch_pull_request` and end the turn. Never poll. Verify findings against source, fix real ones and explain dismissals. Stay quiet until something changes. Stop when bots are green on the latest commit.

## Documentation

Correct outdated guidance in place. Most changes need no new docs.

- Keep `docs/internals/` for durable decisions, cross-component constraints and traps the code can't explain. Link to source. Skip field lists, control flow, file catalogs and PR summaries. Comment only on a constraint the code cannot show (1–4 lines).
- `docs/user/` helps users accomplish tasks. Maintainer runbooks belong in `docs/operations/`. Track work in issues or project items. Keep plans, research and scratch files outside the worktree.
