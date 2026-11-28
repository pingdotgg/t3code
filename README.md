# T3 Code (BUR4KBEY fork)

A personal fork of [pingdotgg/t3code](https://github.com/pingdotgg/t3code), the desktop and web control surface for coding agents. For what T3 Code is, how to use it, and the official downloads, read the [upstream README](https://github.com/pingdotgg/t3code#readme). This file only covers how the fork differs.

The fork follows upstream nightly releases. `main` is the newest upstream nightly tag with this fork's commits on top, and it is rebased (and force-pushed) every time it moves to a newer nightly.

## What the fork adds

### devenv indicator

When the agent process runs inside a [devenv](https://devenv.sh) shell, T3 shows it in three places:

- the thread header: the devenv logo and `DEVSHELL_NAME`
- the sidebar row: the devenv logo next to the provider icon
- the thread hover card: `devenv · DEVSHELL_NAME`, or `devenv` when the shell sets no name

The server reads `DEVENV_ROOT` and `DEVSHELL_NAME` from `/proc/<pid>/environ` of the ACP agent at the start of every turn. That is the environment the agent was started with, not something derived from the project folder, so the indicator only appears when the launcher really entered the shell. If the launcher fails, the indicator disappears on the next turn. Linux only; on other systems it never shows.

The agent has to be started inside the shell. For omp, the package installs [`omp-devenv`](./packaging/fork/omp-devenv) to `/usr/bin`; set the OMP provider's command to `omp-devenv` with arguments `acp` (Settings → Providers → OMP). In a project with `devenv.nix` or `devenv.yaml` it runs omp inside `devenv shell`, in a linked git worktree it uses the main checkout's devenv, and anywhere else it runs plain omp. `OMP_DEVENV_DEBUG=1` logs its decisions to `~/.local/state/omp-devenv/debug.log`.

A different wrapper works too, as long as it keeps stdout clean: ACP clients end the session on the first line that isn't JSON-RPC, and devenv `enterShell` hooks print to stdout. `omp-devenv` sends their output to stderr.

Existing threads pick up the indicator on their next message.

### omp usage history

Upstream's Usage page has no session reader for ACP Registry agents, so omp threads never appear in its totals even though the composer shows their live cost. The fork adds an `omp` usage provider that reads omp's session files from `~/.omp/agent/sessions`. Each assistant message in those files records its tokens and `cost.total`, so the cost on Usage is omp's own number, not an estimate.

omp writes the same JSONL format as Pi, so the reader is Pi's reader (`packages/provider-pi/src/server/usage.ts`) with a different default directory. omp also honors `PI_CODING_AGENT_DIR` and `PI_CODING_AGENT_SESSION_DIR`. If those point omp and Pi at one directory, the sessions count once, under Pi. The reader is attached to the `acpRegistry` driver in `apps/server/src/provider/builtInDrivers.ts`.

Known gap: the Usage page links each usage provider to one driver, and omp shares `acpRegistry` with every other registry agent. Hiding omp on Usage also hides Limits rows of other ACP Registry agents, and those rows take omp's color.

Upstream status (checked 2026-11-01): no issue, PR, or discussion covers omp usage. The closest are discussions [#27535](https://github.com/pingdotgg/t3code/discussions/27535) (Devin history through the ACP Registry) and [#24407](https://github.com/pingdotgg/t3code/discussions/24407) (Usage for ACP Registry agents in general). Upstream treats a new Usage source as a feature that needs an approved Ideas discussion before a PR. It closed [#26728](https://github.com/pingdotgg/t3code/pull/26728) (ACP plan limits in Usage) on those grounds, and it has closed every omp provider PR (#8985, #10893, and others) because omp is not a supported provider. Propose the general ACP Registry approach in an Ideas discussion before sending this upstream.

### Usage limits for agents

Upstream shows subscription limits only to clients (Usage → Limits, `/usage-limits`, the thread details card). The fork adds a read-only MCP tool, `t3_usage_limits`, so agents running in T3 can check them too, for example before starting a long job or picking where to delegate.

It returns the same pooled per-account report as Usage → Limits: provider accounts and CLIProxyAPI hub accounts, each with `checkedAt` (when its limits were last read), its windows (`label`, `usedPercent`, `resetsAt`), and an `unavailable` reason when there is one. Hub errors come back in `notices`. `driver` narrows the result to one provider type, such as `codex`. `environmentId` reads a linked machine's limits.

By default it returns the saved snapshot. `refresh: true` re-checks every provider and hub first, at most once a minute per environment; a call inside that minute gets the saved data with `refreshed: false`. The result never includes hub URLs, management keys, emails, workspace ids, or reset credit ids. Hub account labels are built from the hub's auth file names, which often contain the login email, exactly as the UI shows them.

The tool lives in `apps/server/src/mcp/toolkits/environment/`, next to `t3_environment_read`, with the same access rules; it is also on Claude's read-only tool allowlist. It reuses the UI's normalizer through `collectDriverUsageLimits` in `packages/shared/src/usageLimits.ts`. Adding it raises `mcpToolListJsonBytes` in `apps/server/src/provider/agentContextBudget.json`; after a rebase that changes tool text, rerun `apps/server/src/provider/AgentContextBudget.test.ts` and copy the measured value.

### Pause agents at a usage threshold

Upstream reacts only when a limit is already hit (auto-resume and snooze after a usage-limit failure). The fork can stop agents earlier, so some usage is left for your own work. Turn on **Pause agents at a usage threshold** in Settings → Threads → Usage limits, on web or mobile. It is off by default and set separately on each server. The threshold is the percent of usage left, 20% by default. You can also pick which windows count (session, weekly, monthly, other), whether a provider's accounts are pooled or counted one by one, and which providers and accounts to watch. Nothing picked means all.

When a watched window drops from above the threshold to it, the server stops every agent then running on that provider, delegated agents included, and holds their queued messages. This happens once per window: anything you start afterwards runs freely, and it can fire again only after the window resets above the threshold. When the window resets, each stopped thread is continued the way **Resume** would, and its queue is released. A banner in the thread says when it continues and offers **Don't continue automatically**; **Resume** continues it early.

**Decide with → Script** replaces those settings with your own JavaScript function body. Each scheduler tick it gets `usage` (one entry per account window, unpooled, with the CLIProxyAPI `priority` for hub accounts), `runs` (live runs with thread title, project, provider, model, delegated or not, running minutes), `now` and a `state` object kept in memory until restart or the script changes, and returns runs to stop, optionally as `{ runId, resumeAt, message }`. Without `resumeAt` a run continues at its provider's tightest window reset. `setPriority(accountId, n)` changes a hub account's routing priority through `PATCH /v0/management/auth-files/fields` (only when it differs, retried at most every 75 s on failure), so a script can move traffic between accounts without stopping agents. `checkAgainIn(seconds)` makes the server re-read the hubs sooner than the provider refresh interval, never more often than every 75 s, because Anthropic's usage endpoint answers 429 when polled hard. It runs in a fresh `node:vm` context with only JSON strings passed in and out, eval disabled, and a 200 ms timeout; errors are logged once per distinct message and stop nothing. Switching to Script fills in an example the first time. Runner: [`usagePauseScript.ts`](./apps/server/src/orchestration-v2/usagePauseScript.ts).

Behavior worth knowing:

- A window that is already below the threshold when the server starts, or when you turn the setting on, does not fire. The above/below state lives in memory, so a crossing that happens while the server is down is missed.
- CLIProxyAPI rotates accounts, so T3 cannot tell which account a thread uses. A crossing stops every thread on that provider, even in per-account mode.
- An agent whose own provider reports no usage, such as omp or another ACP agent, counts against the provider its model id names: `anthropic/…` against Claude, `openai/…` against Codex. A model id without that prefix is never stopped by the settings; use a script for those.
- With no known reset time the thread is not continued automatically; its stop message says to continue by hand.
- Agents can read the setting through `t3_environment_read` but cannot change it. It was left out of `t3_environment_preferences_update` to keep `mcpToolListJsonBytes` unchanged.

The worker is [`UsageThresholdPauseWorker.ts`](./apps/server/src/orchestration-v2/UsageThresholdPauseWorker.ts), on the existing scheduler tick. It reads usage through `collectDriverUsageLimits`, records `usagePause: { runId, resumeAt }` on the thread, and uses the existing `thread.stop`, manual continuation and `queue.resume` commands. Shared changes outside it: the `usageThresholdPause` setting and the thread's `usagePause` field in `packages/contracts`, two projection queries in `ProjectionStore.ts`, and `mayStartSubagentFollowup` in `Orchestrator.ts` now accepting manual continuations, so a resumed delegated agent still reports back to its parent.

### omp subagents and background jobs

Upstream runs omp through the generic ACP Registry adapter, which shows a `task` call as a plain tool row and never shows background jobs. The fork gives omp the same subagent and background-work views Claude gets:

- every child of a `task` call gets its own subagent card with live status, prompt, name, model and result, and a read-only child thread that streams its messages and tool calls
- **Stop** on a running omp subagent cancels it, and **Stop** on the parent turn also cancels its still-running subagents (ACP cancel alone leaves them running in omp)
- async `bash` and `eval` jobs appear under background work and keep the thread Working until they finish
- when a job finishes after omp's turn ended, T3 sends omp a short follow-up message so it reads the result

omp is detected by its command name: `omp`, or a wrapper named `omp-*` such as `omp-devenv`. Nothing changes in omp itself.

Over ACP alone omp reports subagent progress only while a prompt is open, sends nothing about background jobs, and never starts a turn on its own when a job finishes. So the server carries a small omp extension ([`ompBridgeExtension.ts`](./packages/provider-acp-registry/src/server/ompBridgeExtension.ts)). For each omp process T3 writes it to a temporary directory next to a Unix socket and launches omp with `--extension <file>` and `T3_OMP_BRIDGE_SOCKET=<socket>`. omp loads the extension into the main session and into every subagent session, and it reports child messages, child tool calls, child ends and the job list over the socket; T3 sends `cancel` back for Stop. The flavor that maps all this onto threads is [`ompAcp.ts`](./packages/provider-acp-registry/src/server/ompAcp.ts). The protocol is versioned; if the extension does not connect, cards still appear from the ACP data, without transcripts or Stop, and subagents still running when the turn ends settle as idle.

Behavior worth knowing:

- A turn whose subagents are still running stays Working after omp's own reply, because only the extension can report them finishing.
- The follow-up after background work is a separate run in the thread ("N background tasks finished"), not part of the original run.
- The follow-up is decided from omp's own timing: a job that ends after omp's turn ended gets one. Rarely omp has already picked that result up right after its turn, and the follow-up is one short extra turn with nothing new.
- Stopping a subagent (directly or through the parent) also cancels the background jobs that subagent started, including a long `bash` call omp moved to the background after 60s. The extension does this through omp's `AgentRegistry`, which omp exports to extensions. **Stop** on the parent does not end the main agent's own async `bash` or `eval` jobs: their results still reach omp on its next prompt.
- `bash` services started with a name (`name`/`ready`) are not jobs, so they never hold the thread.
- Only direct children of the main session get cards. Deeper subagents show up as tool rows in their parent's thread.
- Linux only: the extension talks to T3 over a Unix socket.

Shared changes outside the omp code: the ACP adapter's `extractSubagentUpdate` hook may return several subagents for one tool call, and subagents carry an optional `stoppable` flag that the web, mobile and server Stop checks accept next to Claude. The `t3_background_wait` MCP tool works for omp too, which raised `mcpToolListJsonBytes` in `apps/server/src/provider/agentContextBudget.json`.

### Cite text in Markdown files

Upstream lets you cite only assistant responses: select text, choose **Cite**, add a comment, and edit it later from the chip's pencil. The fork brings the same flow to Markdown files shown as rendered Markdown in the Files panel (web and desktop). Selecting text there shows **Cite**; it adds a file comment chip for the source lines behind the selection and opens the comment box at the quote. Cancel takes the citation back out, clicking away keeps what you typed, and the chip's pencil edits the comment until you send. The agent gets the file path, the line range, those lines and your comment.

Behavior worth knowing:

- Words, the Markdown renderer, records no source positions for paragraphs or headings, so [`markdownSelectionLines.ts`](./apps/web/src/components/files/markdownSelectionLines.ts) finds each end of the selection by its text in the rendered piece of the file. Text that renders differently from its source (HTML entities, backslash escapes, emoji shortcodes) falls back to that whole piece, about 4 KB.
- Files too large for the normal rendered view, attached Markdown files, and the source view get no **Cite**. The source view keeps upstream's line comments.
- Mobile has no file comments, so it has no Markdown citations either.

Shared changes outside the new files: the chat citation comment editor takes its comment and dictation owner instead of a whole assistant citation, `addReviewComment` takes `focusComposer: false` so the comment box keeps focus, and the composer chip for a review comment whose `sectionId` starts with `markdown-quote:` gets the pencil.

### Agent replies stay in view

Upstream shows only a turn's last message once the turn ends and folds every earlier one under "Worked for". Codex marks its progress notes, so that works for Codex. omp, other ACP agents and mostly Claude don't mark anything, so a report written before a short closing note ("I stopped the `adb` server…") disappeared the moment the turn finished.

The fork folds work, not messages. Every message the agent wrote stays on screen, and each stretch of tool calls between two messages folds under its own row: the first row keeps the whole turn's time ("Worked for 23m"), later rows show their own stretch ("Continued for 2m"). Codex messages marked `commentary` still fold. The "final answer only" tool view shows these messages too. Web (`MessagesTimeline.logic.ts`) and mobile (`threadActivity.ts`) carry the same rule.

Upstream removed the old "keep the first message too" rule in [#8828](https://github.com/pingdotgg/t3code/pull/8828), so this is a deliberate difference; short progress notes such as "Now wire the layer." now show as one-line messages.

### Pages published through an unrecognized call

T3 shows an `html_render` page only from a tool item it recognizes as that call. An ACP agent without native T3 tools uses the terminal fallback (`acp-mcp-call`), and T3 recognizes that only by the command text, so a wrapped call (for example inside a shell function) published the page but left it hidden as command output. The fork shows every page published during a turn that no tool item claimed when the turn ends, in the thread where it was published, so a page appears however the agent called the tool.

Behavior worth knowing:

- Such a page appears after the agent's reply, not where the call ran.
- It covers every ACP agent (ACP Registry including omp, fx, Grok, Kiro, Antigravity). Codex, Claude and OpenCode call T3's tools natively and never had the gap.
- `send_to_user` through an unrecognized call is still not shown.

The change is `takeHtmlRenders` in [`McpProviderSessions.ts`](./packages/provider-core/src/server/McpProviderSessions.ts) and the turn-end step in `finalizeTurn` in [`adapter.ts`](./packages/provider-acp/src/server/adapter.ts).

## Installing on Arch Linux

`packaging/fork/PKGBUILD` builds a package named `t3code-nightly-patched`. It replaces `t3code-nightly-bin`.

The package takes the official nightly AppImage named by `pkgver` and rebuilds only its JavaScript (server, web client, Electron main) from the committed `main` branch of your checkout. The native helpers and Electron come from the AppImage, so you need no Rust or C toolchain. Node and pnpm come from the checkout's devenv shell (see below).

Build dependencies: `git` and [devenv](https://devenv.sh/getting-started/). devenv is not a pacman package, so the PKGBUILD checks for it itself.

```sh
git clone git@github.com:BUR4KBEY/t3code.git
cd t3code/packaging/fork
makepkg -Cf
sudo pacman -U t3code-nightly-patched-*-x86_64.pkg.tar.zst
```

The build stops if the rebuilt bundle's file list differs from the official one. That catches build settings drifting away from upstream's release CI. A change that adds a new bundle chunk can also trip it; read the diff before relaxing the check.

## Updating to a newer nightly

```sh
cd packaging/fork
./sync-upstream.sh
makepkg -Cf
sudo pacman -U t3code-nightly-patched-<new version>-x86_64.pkg.tar.zst
git push --force-with-lease origin main
```

`sync-upstream.sh` fetches upstream tags, rebases `main` onto the newest nightly, updates `pkgver` and the checksum, and commits that change. If the rebase hits a conflict, resolve it, run `git rebase --continue`, then run the script again.

It expects a remote named `upstream` pointing at `https://github.com/pingdotgg/t3code`.

## Working on the fork

Each fork change is an ordinary commit on `main`. Keep them few and self-contained so rebases stay cheap, and keep fork-only files under `packaging/fork/` so they never collide with upstream paths. The exceptions are `devenv.nix`, `devenv.yaml`, `devenv.lock`, and a few lines at the end of `.gitignore`, which devenv needs at the repository root.

`devenv shell` gives you the Node version `package.json` pins, from the `cachix/devenv-nixpkgs` rolling channel, and pnpm, which switches itself to the `packageManager` version. pnpm's home, store, and cache live under `.devenv/state`, so nothing is written to your home directory. If upstream bumps `engines.node` past what the channel has, `devenv test` fails; run `devenv update` and try again.

To run a change before packaging it, use upstream's dev server with a separate data directory so it doesn't touch your real `~/.t3`:

```sh
devenv shell -- sh -c 'pnpm install && pnpm dev --home-dir ~/.t3-dev'
```

The package build reads committed `main`, not your working tree, so commit before running `makepkg`.

## License

MIT, as upstream. See [LICENSE](./LICENSE). The devenv logo comes from [cachix/devenv](https://github.com/cachix/devenv) (Apache-2.0).
