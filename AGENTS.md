# T3 Code

T3 Code is a minimal GUI for coding agents. A Node WebSocket server wraps provider CLIs and agents (Codex, Claude Code, Cursor, Grok, OpenCode, Antigravity, Kiro, Pi, Muse Code, fx) and serves web, desktop, and mobile clients.

You can think of T3 Code as an open source "bring-your-own-subscription" alternative to apps like Claude Desktop, Codex App, Cursor Glass and Conductor.

# Fork-specific operating notes (DanielGGordon/t3code)

These sections apply to this fork and take precedence over the upstream guidance below where they
conflict (for example: upstream says "never make a PR unless asked" and "frontend verification only
on request"; on this fork a finished feature always goes through the PR + test-deploy flow, and
user-visible frontend changes get the integrated verification pass described in the repo's task
completion rules).

## Fork status

This is a fork of [`pingdotgg/t3code`](https://github.com/pingdotgg/t3code). See
[`UPSTREAM_DIVERGENCE.md`](./UPSTREAM_DIVERGENCE.md) for the running log of which upstream
changes we've pulled in, which we've deliberately skipped, and why. Update it whenever you
review or merge upstream commits. Standing policy: **Android / native-mobile changes
come in as-is with upstream syncs but are not tested or maintained** — we are not investing in
the mobile app on this fork, and mobile verification is not required.

## Task Completion Requirements

- Keep local verification focused on the files and packages changed. Run the smallest relevant test set; do not run the full workspace test suite as a routine completion step.
  - Use `vp test run <test-files>` for focused built-in Vite+ tests. Use `vp run test` only when the affected package specifically requires its `test` script.
  - Backend changes must include and run focused tests for the changed behavior.
  - Run targeted formatting, lint, and type checks for the affected scope when available.
- Do not run repo-wide `vp check`, `vp run typecheck`, `vp run test`, or equivalent full-suite commands locally unless the user explicitly requests them. CI is responsible for the full verification suite.
- After frontend feature development or any user-visible frontend behavior change, the primary agent must run one integrated verification pass for each affected client surface after integrating the work:
  - Web: use the `test-t3-app` skill. Launch one isolated environment, authenticate through the printed pairing URL, and verify the affected flow in the controlled browser.
  - Mobile: use the `test-t3-mobile` skill. Connect one representative iOS Simulator or Android Emulator available on the host to one isolated environment and verify the affected flow. On compatible macOS hosts, prefer iOS for cross-platform changes and stream it through serve-sim in the T3 Code in-app browser or another available agent browser; use Android when it is the affected or viable platform.
  - Subagents must not independently launch dev servers or repeat integrated client verification unless their delegated task explicitly requires it.
  - Stop dev servers, watchers, and other long-running verification processes when the focused verification is complete.

## Local Dev & Testing (start here in a fresh worktree)

A freshly-created `t3code/*` worktree ships **without `node_modules`** — install before running
anything:

- `pnpm install --frozen-lockfile --prefer-offline` — packages come from the shared pnpm store, so
  this is ~10s and fully offline, not a cold download.

Then, to exercise a change without spinning up the whole app (fastest feedback loop):

- Run one test file from its package dir: `cd apps/server && npx vp test run src/workspace/WorkspaceFileSystem.test.ts`
  (`vp test` is Vitest under the hood; add `run` for a single non-watch pass).
- Typecheck one package: `npx tsgo --noEmit -p apps/server/tsconfig.json`.
- Lint changed files' area: `npx vp lint apps/server/src/workspace/`.

Server behavior (filesystem, workspace, VCS, etc.) is very testable in isolation — copy an existing
`*.test.ts` in the same directory as a template rather than booting a server. `apps/server/src/workspace/*.test.ts`
are good examples: they use `it.layer(TestLayer)` + a `makeTempDir` helper to run the real Effect services
against a scratch dir, so you can reproduce a "does the server accept/reject this file?" bug in seconds.

Gotchas when writing these tests:

- This repo's Effect build has **no `Effect.either`** — use `Effect.exit` (with `Exit.isSuccess`/`Exit.isFailure`)
  or `Effect.flip` to capture the error channel.
- `vp test` **suppresses `console.log`** on passing tests — assert the values you want to see (a failing
  `expect(...).toEqual(...)` prints the actual object) instead of logging them.

Share-URL check (fork): before handing off a `vp run dev --share` URL, open its origin in a
controlled browser and confirm the app loads. A successful curl is insufficient because browsers
reject some otherwise reachable ports.

## Tesla in-car browser ("Tesla driving mode" / car mode / drive mode)

If the user says anything like "my Tesla", "while I'm driving", "car layout", "FSD", "the driver
window" or "the car screen", this section is the spec. The user works from a **2023 Model Y**
(1920×1200 panel, `devicePixelRatio` 1.53, Chrome 148 on Linux, `pointer: fine` and
`hover: true` despite the touchscreen, so `(pointer: coarse)` never matches the car). Measured on
the car on 2026-10-21; the URL bar costs ~66 CSS px in both states and is already excluded below.

| State                                                                                        | Viewport (CSS px) | Ratio           | Device px   |
| -------------------------------------------------------------------------------------------- | ----------------- | --------------- | ----------- |
| **Driving** (browser shrinks to a ~62%-wide card beside the car view; the one to design for) | **773 × 601**     | **1.286 (9:7)** | 1183 × 920  |
| Parked / full screen                                                                         | 1256 × 706        | 1.779 (16:9)    | 1922 × 1080 |

- **Test at these numbers, never at a guessed size.** Playwright:
  `node ~/projects/meta/visual-testing/screenshot.mjs <url> out.png --preset tesla-driving`
  (or `tesla-parked`); by hand, viewport 773×601 with `deviceScaleFactor` 1.53 and no touch emulation.
  Anything in drive mode must fit 601 px of height without scrolling the primary controls.
- `100vh` = `100dvh` = `100svh` = the viewport height; the URL bar is not an extra shrinking inset.
- In code this is the touch / car layout (Settings → Features) plus the automatic compact "drive"
  density, `resolveDriveMode` in `apps/web/src/lib/driveMode.ts` (640 ≤ width < 1024, used by the
  `drive:` CSS variant and `useDriveMode`). The identifiers say "drive" and "car"; the user's word
  for the same thing is "Tesla driving mode".
- Re-measure rather than trust this table if the car changes or a Tesla software update changes the
  browser (the 1.53 `devicePixelRatio` itself arrived with a 2026 update). The probe page is
  `~/projects/meta/visual-testing/viewport-probe.html`: serve it from a free test-deploy slot (see
  `docs/test-deployments.md`), open it in the car once driving and once parked, press "Save
  snapshot", then update this table, the presets, and the comment in `driveMode.ts`.
- The car's IP range is on the box's global Caddy allowlist (`/etc/caddy/trusted-ips.caddy`); if the
  car gets a 403 the range moved: widen it with `~/dotfiles/claude/bin/trusted-ips.sh add <cidr> <note>`.

## Claude Transcript Import (15-minute timer on the T3 Code host)

A systemd **user** timer, `t3-claude-import.timer`, runs every 15 minutes on the host that serves
T3 (`journalctl --user -u t3-claude-import.service` for logs). It executes
`~/projects/meta/t3-ops/import-all-claude.sh`, which runs `t3 import sync` from the deployed
checkout at `~/projects/meta/t3code-v2` to mirror every Claude Code transcript under
`~/.claude/projects` into T3 as backdated, resumable threads (thread id `claude-import-<sessionId>`).
When a server is running, the CLI does not write the database itself: it POSTs to the server's
`/api/fork/import/claude-sync` route (`apps/server/src/fork/http.ts`, live/offline switch in
`apps/server/src/cli/forkLive.ts`) so the events reach connected clients; it only runs in-process
when no server answers. The sweep lives in `apps/server/src/import/ClaudeTranscriptSync.ts` (plan:
`import/syncPlan.ts`) and writes orchestration-v2 events directly (`thread.created` with
`historyOrigin: "v1_import"`, one `message.updated` + `turn-item.updated` per message with the
transcript uuid as message id, and a `provider-thread.updated` binding the native session — see
`import/claudeResumeEvents.ts`). The first T3 send resumes that Claude session **in place** (Claude
appends T3's turns to the same transcript), so once T3 has run a turn in an imported thread the
sweep stops mirroring it (`skipped-forked`). When debugging duplicate or missing conversations,
look here first. Key invariants: transcripts of sessions T3 itself spawned are skipped
(`skipped-owned` — session id is another thread's v2 provider-thread native id or legacy
`provider_session_runtime` cursor; `skipped-worktree` — transcript cwd inside the T3 worktrees dir;
`skipped-copy` — a forkSession copy whose message uuids largely already live on another thread),
deleted imported threads stay deleted via the event-log tombstone, migrated v1 imports wait until
their messages are hydrated (`skipped-pending-migration`), and transcripts whose cwd no longer exists
are not given a new project (`skipped-missing-cwd`).

### Threads that fail with "No conversation found with session ID"

A Claude thread resumes the native session in its active v2 provider thread's
`nativeThreadRef.nativeId` (`--resume <session id>`). If that transcript
(`~/.claude/projects/<cwd with non-alphanumerics replaced by '-'>/<session id>.jsonl`) is missing
on the host — imported threads whose transcript never lived here, a reprovisioned host — Claude Code
refuses to resume and ClaudeAdapterV2 surfaces an error naming the expected path
(`apps/server/src/provider/claudeSessionTranscript.ts`). The binding is deliberately left intact so
the file can be restored from wherever the conversation ran. Threads migrated from the pre-v2
engine get their binding back from the old `provider_session_runtime.resume_cursor_json` at server
startup (`ClaudeResumeBindings.restoreLegacyResume`, idempotent, binds even when the transcript is
missing). `t3 session audit` (read-only, safe while serving) lists every affected thread;
`t3 session reset <threadId> --yes` detaches one thread (`activeProviderThreadId: null`, through the
running server when there is one) so its next send starts a fresh Claude session with the thread's
T3 history handed over as context (`apps/server/src/cli/session.ts`,
`apps/server/src/import/ClaudeResumeBindings.ts`).

## Measuring Claude usage in isolation (`t3 freeze` / `t3 thaw`)

`t3 freeze` silences every other conversation on the running server so one long task is the only
thing drawing on the Claude subscription. It stops each working thread like the Stop button
(interrupt, background agents/commands and delegated tasks included, queue held), then disables
scheduled tasks, which would otherwise launch new runs mid-measurement. `--keep-thread <id>` /
`--keep-worktree <path>` exempt the chat doing the measured work. "Working" is read from the
projection tables (`apps/server/src/fork/freeze.ts`); exit 1 and a `busy` list mean something
ignored the stop within `--wait`. `--check` only reports. The manifest at `/tmp/t3-freeze.json`
records what was stopped/disabled so `t3 thaw` re-enables exactly those tasks and nudges the
stopped threads (`--no-nudge` skips that). It only covers T3: Claude Code outside T3, the
claude.ai app, and other callers of the same subscription still count. The global `/freeze` skill
in the dotfiles repo wraps both commands.

## External notifications

Outside services push notification cards over `/api/notifications` with a `notifications:write`
token. Contract and setup: [`docs/user/notifications-api.md`](docs/user/notifications-api.md).

## Upstream sync PRs: NEVER squash-merge

Sync PRs (`merge: upstream through <sha>`) must land as a **merge commit** or a
fast-forward push (`git push origin HEAD:refs/heads/main`). Never squash-merge,
never rebase-merge, never `git revert -m 1`.

Squash-merging discards the second parent, so git stops believing upstream is an
ancestor. PR #42 was squash-merged and the next sync's conflict set went from
18 files / 40 hunks to **76 files / 238 hunks** — a 4x tax paid for one wrong
click, plus an inflated 208-commit delta when only 79 commits were actually new.
Rebase-merge cannot replay merge commits at all. `git revert -m 1` is the same
class of trap: ancestry keeps claiming upstream is merged while the content is
gone, so a later `git merge upstream/main` never restores the reverted files.

If it happens anyway, it is repairable while the PR branch still exists on
GitHub (the repo has `delete_branch_on_merge:false`): re-merge that branch with
`git merge --no-ff origin/t3code/<branch>`. The tree is unchanged and the
upstream parent is restored.

After landing a sync, assert the repair held:

```
git merge-base origin/main upstream/main   # must be the SHA you merged, not an older one
```

## Finishing a feature: MANDATORY test-deploy + PR flow

When a feature or bugfix is complete in a `t3code/*` worktree, do NOT merge to `main`. Follow **[docs/test-deployments.md](docs/test-deployments.md)**: open a PR, deploy the branch to a test slot from the pool (`node scripts/test-deploy.ts --pr <url> --note "<desc>" --comment`; each slot has its own URL, `https://t3-test-<port>.gordonlabs.dev`, override with `T3_TEST_DEPLOY_URL_TEMPLATE`), and comment the test URL on the PR so the user can jump straight into the running instance. Prod (external `7443` / loopback `3773` / unit `t3code.service`) is only redeployed from `main` after the user approves the PR — and `t3code.service` is never restarted without explicit user approval in the conversation. The scripts refuse all prod targets; never work around the guard.

**`/redeploy` always waits for every other thread to be idle (2 minutes quiet) before restarting prod — never restart `t3code.service` while any thread has a queued or running turn, and never assume the user wants an immediate restart.** The only exception is the user explicitly invoking `/force-redeploy` (`.agents/skills/force-redeploy/SKILL.md`), which restarts regardless and then nudges every thread it cut off; never choose it on your own. The skill's script enforces this with no opt-out; see `.agents/skills/redeploy/SKILL.md`.

## Reference Repos

- Open-source Codex repo: https://github.com/openai/codex

Use these as implementation references when designing protocol handling, UX flows, and operational safeguards.

## Vendored Repositories

This project vendors external repositories under `.repos/` as read-only reference material for coding
agents.

- Prefer examples and patterns from the vendored source code over generated guesses or web search results.
- Do not edit files under `.repos/` unless explicitly asked.
- Do not import from `.repos/`; application code must continue importing from normal package dependencies.
- Manage vendored subtrees with `vpr sync:repos`; use `vpr sync:repos --repo <id>` to sync one configured repository.
- When updating a dependency with a configured vendored subtree, sync that subtree in the same change so
  `.repos/` matches the installed dependency version.
- When writing Effect code, read `.repos/effect-smol/LLMS.md` first and inspect `.repos/effect-smol/` for
  examples of idiomatic usage, tests, module structure, and API design.
- When writing relay infrastructure code with Alchemy, inspect `.repos/alchemy-effect/` for examples of
  idiomatic usage, tests, module structure, and API design.

---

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

## Terminology

- **you** = the agent reading this file. **we / us / maintainers** = Theo, Julius, and the people building T3 Code. **user** = person driving coding agents in T3 Code. **agent** = coding agent running inside T3 Code.
- Domain terms (environment, project, thread, turn, provider, checkpoint, etc.): [00_glossary.md](docs/internals/00_glossary.md).

## The three ways to hurt yourself

1. **Killing by pattern.** Never `pkill -f`, `pgrep | kill`, or `kill` a PID you found by matching a name, path, or worktree string. Your own agent process has this worktree's path in its argv, and this machine runs several other dev servers at once. Kill only a PID you captured at spawn, or the owner of your port from `ss -H -ltnp` after confirming `/proc/<pid>/cwd` is your worktree.
2. **Writing to the live install.** `~/.t3/userdata` is the developer's real T3 Code database, in use while you work. Reading or copying from it is fine. Never start a server against it, never open it read-write, never clean it up.
3. **Baking in origins.** Never set `VITE_HTTP_URL` or `VITE_WS_URL` for dev. Dev is single-origin and Vite proxies `/api`, `/ws`, `/oauth`, and `/.well-known`. Setting them bakes localhost into the bundle and silently breaks every remote browser.

## Hit every surface

The most common defect in this repo is a change that works on the path you tested and is missing everywhere else. Before calling frontend work done, walk this list and say which entries applied:

- **Entry points.** Chat view, Settings, command palette, and keybindings. Fixing one is not fixing the feature.
- **Clients.** Web, desktop (Electron shell/IPC), and both mobile clients (`apps/mobile` React Native and `apps/mobile-nitro` Nitro UI). Shared logic lives in `packages/client-runtime`.
- **Providers.** Every provider adapter needs a decision, even if the decision is "not supported here".
- **Agents.** Capabilities a user triggers should be service methods reachable by MCP tools and scheduled tasks, not inline handler code.
- **Contracts.** Wire changes go in `packages/contracts` so server, web, mobile, and desktop follow.
- **Reverse states.** Every way in needs a way out and a way to see it (snooze/unsnooze, close/reopen). A one-way door is a bug.
- **Connection modes.** Local, remote/relay, and tunnel; multi-device and multi-environment.
- **Languages.** Translate user-facing copy in `apps/{web,mobile}/src/i18n/translations` (`vp run i18n:generate` / `vp run i18n:check`) and `apps/marketing/src/i18n`. See [14_i18n.md](docs/internals/14_i18n.md).
- **Docs.** Check whether the change makes existing guidance inaccurate. Follow [Documentation](#documentation).

## Dev servers and test data

See [00_development.md](docs/operations/00_development.md) for setup, ports, seeding (`vp run migrate-dev-db`), and [reusable dev auth](docs/operations/00_development.md#reusable-dev-credential). Agent-specific rules:

- **Worktree setup:** Wait while `.t3/setup-running` names a live PID; do not run `vp i` concurrently. If no `.t3/setup-*` marker exists, run `vp i` yourself.
- **Process lifecycle:** Start dev servers, Metro, and builds from your own shell so they exit with your session—never detach with `systemd-run`, `nohup`, `setsid`, or `tmux` unless asked. Stop background tasks with your harness's own stop (`vp` does not forward SIGTERM to child Vite/server processes).
- **Sharing (`vp run dev --share`):** Wait for `pairingUrl:` and hand the full URL to the user. Never wire `tailscale serve` by hand, open the URL yourself, or consume the user's one-time pairing link. Mint another with `node apps/server/src/bin.ts pair` if needed.
- **Test data:** Always copy in (never symlink) and refresh `statev2.sqlite`, not `state.sqlite`. Bring `secrets` / `settings.json` only if the flow under test needs them.
- **Extra checkouts:** Put `git worktree add` next to this worktree, not in `/tmp`, and remove it when done.

## Verifying

- Before you push, run `vp run check:changed`. **Do not run repo-wide checks** (`vp check`, `vp run -r test`, `vp run -r typecheck`) unless asked—CI owns the full suite.
- Iterate with `vp test run <files>` (add `-t "<name>"` for large files) and `vp run typecheck` (`effect-tsgo tsrs --noEmit`). Run `node -e` snippets from the owning package (`effect` does not resolve from repo root).
- Proof of a fix is not automatically a permanent test: commit a new test only when it clears the keep bar in [15_testing.md](docs/internals/15_testing.md) (zero new tests is valid, and almost never add a new standalone test file for a single bug fix). Follow [15_testing.md](docs/internals/15_testing.md) for draining async work (no sleeps/polling), web browser tests (`await using screen = await render(...)`), and real-app [Scenarios](docs/internals/15_testing.md#scenarios) (`vp run scenarios:prove`).
- Give user-visible frontend changes one integrated pass in a real client: `test-t3-app` for web, `test-t3-mobile` for mobile (primary agent only; subagents do not launch dev servers). Inspect the rendered result and walk the flow as a user using the feature—checking layout, visual hierarchy, and ergonomics—and fix anything rough until you are satisfied before handing back. Use the free `Replay (dev)` provider unless the change depends on a real provider (then pick its cheapest model, e.g. Haiku or Luna). On mobile, run `vp run mobile:install <ios|android> [device-id]` before Metro rather than rebuilding from scratch.

## Evals

`evals/` checks how real models behave with T3 Code's model-facing text: agent instructions, MCP tool descriptions and schemas, and generated titles. Before changing that text, read [evals/README.md](evals/README.md) and run the evals it names. When fixing a model behavior bug, add a case that fails before the fix.

## Pull requests

- Never make a PR unless the developer explicitly asks you to do so.
- `origin` is not always GitHub. Check `git remote get-url origin` before your first forge command and use that forge's CLI and skill. See [Forge mirror](docs/operations/00_development.md#forge-mirror-optional).
- Conventional commit titles, plain language: `fix(web): new threads no longer spike CPU`.
- Body: the problem in a sentence or two, then how you fixed it. In Verification, list your proof (including ephemeral repro output or captures); `Tests kept: none` is normal when a fix does not clear the keep bar. End with the model and harness that did the work.
- UI changes need before/after images; motion or timing needs a short video. Upload PR evidence to GitHub—never commit PR-only screenshots or assets.
- One request is one PR. Split only when asked. Outside contributions follow [CONTRIBUTING.md](CONTRIBUTING.md#one-problem).
- When babysitting: call `watch_pull_request` and end your turn. Do not poll or sleep. Verify each bot finding against the source, fix real ones, dismiss false positives with a written reason. Stay quiet when nothing is new; stop when bots are green on the latest commit.

## Documentation

Most code changes do not need an internal documentation change. Agents can read the code.

- `docs/internals/` is for architectural decisions and their reasons, constraints that span components, and implementation traps that are hard to discover from the source. Before adding a paragraph, ask what a maintainer would get wrong without it. If reading the relevant code answers the question, leave it out.
- Do not document every feature, enumerate fields, methods, constants, timeouts, or migration numbers, narrate control flow, maintain file catalogs, or append PR summaries. Anything that can drift will drift; types, tests, and code already record the implementation. The glossary defines shared vocabulary; it is not a feature index.
- A local reason the code can't show goes in a short nearby code comment. Use an internal doc when the reasoning crosses boundaries or needs context the code cannot carry well. Link to the relevant source instead of copying it.
- When a documented decision or constraint changes, rewrite or remove the affected text. Do not append another account of the new behavior. A new internal page needs a distinct, durable reason to exist.
- `docs/user/` helps users accomplish tasks in the shipped product's voice, without implementation details or contributor tooling. Focus on what a feature does, how to start, and anything unintuitive—not descriptions of buttons, layouts, or UI tweaks.
- `docs/operations/` holds maintainer setup, release, and debugging runbooks. Keep end-user server instructions in `docs/user/`.

## Plans and work artifacts

- Do not commit implementation plans, research notes, or agent scratch files (keep temporary material outside the worktree).
- Track active maintainer work in its GitHub issue or project item; external proposals belong in Ideas discussions. A merged PR is the implementation record.

## Where code lives

- `apps/server` - WebSocket, event-sourced orchestration (`Orchestrator` → `EventSink` → `EffectWorker`), providers, checkpointing. Read [02_effect-services.md](docs/internals/02_effect-services.md) and `.repos/effect/LLMS.md`.
- `apps/web` - React/Vite UI. `apps/desktop` wraps it; `apps/mobile` is React Native; `apps/mobile-nitro` is the Nitro UI mobile client; `apps/marketing` is the site.
- `packages/contracts` - Effect/Schema wire contracts plus small derived helpers. No heavy runtime logic.
- `packages/shared` - shared runtime utils, subpath exports, no barrel.
- `packages/client-runtime` - client connection and domain state shared by web and mobile.
- `.repos/` - vendored read-only references. Never edit or import from them (`vpr sync:repos` updates them; if sparse-checked-out, read via `git show origin/main:.repos/<path>`).

### Internal docs by area

Read the matching doc before changing code in that area; code review enforces them.

| Area                                       | Read first                                                                                                                                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Architecture & orchestration               | [00_glossary.md](docs/internals/00_glossary.md), [01_architecture.md](docs/internals/01_architecture.md)                                                                                          |
| Server Effect services & errors            | [02_effect-services.md](docs/internals/02_effect-services.md)                                                                                                                                     |
| Providers & ACP                            | [03_providers.md](docs/internals/03_providers.md)                                                                                                                                                 |
| Auth, MCP, guest links, assets, security   | [04_environment-auth.md](docs/internals/04_environment-auth.md), [SECURITY.md](SECURITY.md)                                                                                                       |
| Remote routes, peer links, previews        | [05_remote.md](docs/internals/05_remote.md)                                                                                                                                                       |
| T3 Connect & relay                         | [06_t3-connect.md](docs/internals/06_t3-connect.md)                                                                                                                                               |
| Server updates & crash recovery            | [07_server-updates.md](docs/internals/07_server-updates.md)                                                                                                                                       |
| Telemetry & analytics                      | [08_product-analytics.md](docs/internals/08_product-analytics.md)                                                                                                                                 |
| Client connection & sync runtime           | [09_connection-runtime.md](docs/internals/09_connection-runtime.md)                                                                                                                               |
| Web UI primitives, styles & React Compiler | [10_web-ui.md](docs/internals/10_web-ui.md)                                                                                                                                                       |
| Mobile layout, navigation & dev lifecycle  | [11_mobile-layout.md](docs/internals/11_mobile-layout.md), [12_mobile-navigation.md](docs/internals/12_mobile-navigation.md), [13_mobile-development.md](docs/internals/13_mobile-development.md) |
| Translations & UI copy                     | [14_i18n.md](docs/internals/14_i18n.md)                                                                                                                                                           |
| Writing & reviewing tests                  | [15_testing.md](docs/internals/15_testing.md)                                                                                                                                                     |
| Wire budgets, server metrics & perf        | [16_performance-regressions.md](docs/internals/16_performance-regressions.md)                                                                                                                     |
| Repo & package scripts                     | [17_scripts.md](docs/internals/17_scripts.md)                                                                                                                                                     |

## Taste

- Complexity belongs at the adapter boundary. Orchestration stays pure, UI stays dumb.
- Client mutations use `createEnvironmentRpcCommand`, declare protected methods in `CLIENT_GUARDED_RPC_SCOPES`, and gate UI with `permissionAtom` (server stays authoritative). Keep raw RPC clients inside `rpc/`.
- Server features are Effect services using `Effect.fn("Service.operation")` with thin transport handlers; see [02_effect-services.md](docs/internals/02_effect-services.md).
- `apps/web/src/components/ui` exports own their look (`shadcn/no-restyle` enforces this); see [10_web-ui.md](docs/internals/10_web-ui.md).
- Inferred types over annotations. `any` is the enemy.
- Default to no comment. Write one only for a constraint, external quirk, or invariant the code can't show (1–4 lines max; `t3code/no-low-value-comments` enforces this).
- React effects are only for synchronizing with external systems. Derive in render and act in handlers; any remaining effect states its reason via `// oxlint-disable-next-line t3code/no-unreasoned-state-sync -- <why>`.
- No continuously repainting animations; they peg the GPU on high-refresh displays.
- Security matters, but do not over-index on dev-mode or maintainer-only features. Read [SECURITY.md](SECURITY.md) before auditing or triaging reports.
- If a rule here fights the task in front of you, say so loudly and get a human sign-off before breaking it.
