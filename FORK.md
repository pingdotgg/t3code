# Dylan's fork

This repo is `Dylan-Grinboju/t3code`, a fork of `pingdotgg/t3code`. Everything in `AGENTS.md` still
applies. This file adds the rules for fork changes and wins where the two disagree.

## Remotes

- `origin` is the fork. Fork work lands on `origin/main`.
- `upstream` is pingdotgg. Never push, open PRs, or comment there unless Dylan asks. Fork features are
  not upstream contributions.

## Before adding anything

Every fork feature is code Dylan carries through each upstream sync, so the default answer to a new
one is no. Do this before proposing, mocking up or building a fork change, in a design chat as much
as in an implementation task:

1. **State the need without naming UI.** "Review threads crowd the threads I have to act on, and I
   want to see when one finishes", not "a Reviews row with a badge".
2. **Look for it in the app first.** Search the code and Settings, Labs included, before saying T3
   cannot do something. The sidebar already has folders with a status dot, and threads can be
   settled, pinned and snoozed. Some of this sits behind a setting.
3. **Try a skill, a project or a setting.** If the need can be met with no code in this repo, that
   is the recommendation, even when it is less polished.
4. **Check upstream.** If upstream is building it, wait. An endpoint nothing calls yet or a Labs flag
   usually means it is on its way.
5. **Only then propose code, with its cost.** Name the concrete case the no-code option fails, the
   upstream files touched, and any change to `packages/contracts` or the server. A new RPC or
   contract field needs Dylan's explicit yes.

When Dylan proposes a fork feature himself, run the same five steps and say what you found before
elaborating on his idea. Disagree plainly. When an existing fork feature works badly, ask whether it
should be removed before building on top of it.

## The flow for a fork change

1. **Branch.** Work on a `t3/<topic>` worktree branch cut from current `origin/main`.
2. **Decide if it changes existing behavior.** If it does, put it behind a toggle (see Toggles).
3. **Build it with a small footprint.** New fork code goes in new files. Edits to upstream files stay
   as small hooks into that code, so upstream merges stay cheap (see Footprint).
4. **List it on the Fork page.** Add or update its entry in `FORK_FEATURES` in
   `apps/web/src/components/settings/ForkSettingsPanel.tsx` (see Fork settings page).
5. **Verify.** Run `vp run check:changed` and focused tests as `AGENTS.md` describes. For a visible
   change, do one pass in a real client with `test-t3-app`.
6. **Commit.** Use a conventional title in plain language, e.g. `feat(web): ...` or `fix(desktop): ...`.
   One change per commit, so it reads as one line in the release notes.
7. **Land.** Rebase on `origin/main` and push to `origin/main` when Dylan asks. No PR unless asked.
8. **Release, if asked.** Follow Releases below, including the release notes.

## Toggles

A breaking change goes behind a toggle, so another fork user can switch back. A change is breaking
when it takes away or replaces something an upstream user relies on:

- an existing action now does something different, such as a plain click or a link that opens
  elsewhere
- an existing keybinding is rebound or removed
- an existing control or view is removed, hidden, or moved
- stored data changes shape, or data goes somewhere new

Additions and tweaks need no toggle: new panels, new indicators, a new shortcut on a free key, a new
modifier-click, or a small behavior improvement such as list navigation that wraps around. Most fork
features are this kind. If a change is borderline, ask Dylan instead of adding a toggle by default.

Rules for each toggle:

- Off restores upstream behavior exactly. Do not leave half the change active.
- Toggles default to off, keeping upstream behavior until a user opts in. Mark the default in the
  control, for example `Upstream (default)`, and give it a reset button that turns it back off.
- Put the control on the Fork settings page, in the section it belongs to, and register it in
  `apps/web/src/components/settings/settingsSearch.ts` with `searchableSetting(...)` so search finds it.
- Store web-only preferences in client storage (`useLocalStorage`, like the usage bar setting). Add a
  field to `ClientSettingsSchema` in `packages/contracts` only when the desktop main process or server
  must read it, like `browserTrustSlackLinks`. Contract edits are the likeliest upstream conflicts.
- Hide or disable a toggle on surfaces where it does nothing, with `SettingsUnavailableGroup`.

## Fork settings page

`Settings > Dylan's fork` (`/settings/fork`) is the user's map of the fork.

- Every user-visible fork feature has one `FORK_FEATURES` entry: a short title and one or two
  sentences on what it does and how to reach it. Update the entry when the feature changes. Remove it
  when the feature is removed or upstream ships its own version.
- Write it for a user, not a developer: name the shortcut or click, not the component.
- If the feature has a toggle, the entry says where the toggle is.

## Footprint

Upstream moves fast, and every line changed in an upstream file can conflict on the next sync.

- Put fork logic in new files (`ForkSettingsPanel.tsx`, `forkRelease.ts`, `ForkUpdate.ts`, and so on)
  and call into them from upstream files with a few lines.
- Do not reformat, rename, or reorder upstream code you are not changing.
- Do not edit `AGENTS.md` beyond the pointer at its top. Fork rules live here.
- Prefer the Fork settings page over upstream user docs in `docs/user/` for explaining fork features.

## Expandable panels

- Make the full header row one keyboard-accessible toggle, including its title, empty space, and chevron. Keep actions such as Draft outside that button.
- Match the direction to the surface. A strip above the composer points up when collapsed and down when expanded. An ordinary downward-opening section points right when collapsed and down when expanded.
- Animate both opening and closing at the duration selected in Settings > Appearance. The panel and chevron use the same timing. At zero duration or with reduced motion enabled, both change immediately.

## Bot product rules

- A bot is a persistent user-facing responsibility with its own objective, skill and durable state.
  The Bots list contains those identities only; it is not a list of active agents or tasks.
- Subagents are temporary workers. They never inherit bot configuration or appear in the Bots list,
  whether running, waiting or finished. Their status, approvals and results remain reachable through
  the parent bot and its Work view. Opening a worker does not promote it.
- The governing skill decides delegation, follow-ups, conversation handoffs and reporting within the
  user's authorization. Keep workflow policy out of the generic bot prompt; inject the objective,
  skill, durable-state location and context-reset requirements. Tool descriptions explain operations.
- Forking worker context creates a normal thread while preserving the original worker and its
  completion reporting, including after the worker finishes. A fork is not a new bot and does not
  start another agent turn. The skill or user decides when to use it.
- Work prioritizes workers and actionable conversations. Do not show empty promotional sections,
  total-bot counters, or persistent configuration rows above the chat.
- Verify bot behavior with both native and delegated children, an already-finished worker, and
  historical workers that inherited bot settings. Test the boundary between bot, worker and normal
  conversation, not just each view in isolation.

## Surfaces

Fork releases ship the desktop app (Mac Apple Silicon and Windows x64) and the web app it bundles.
Mobile is not built from the fork. A fork feature needs to work on web and desktop. Say in the commit
or summary if it does nothing on mobile, and make sure it does not break the mobile build or shared
`packages/client-runtime` code.

## GitHub Actions

GitHub previously restricted Actions on this fork after unused upstream workflows ran
automatically. Keep unused workflows disabled in the fork. Only the manual
`sidebar-release.yml` workflow is currently needed.

Before pushing an upstream sync, check for new or renamed workflows in `.github/workflows/`,
especially push and scheduled triggers. After the push, run
`gh workflow list --all --limit 100 -R Dylan-Grinboju/t3code` and disable each unused active
workflow with `gh workflow disable <workflow-id> -R Dylan-Grinboju/t3code`. Verify the list
again before dispatching a release. Leave Actions enabled for the repository.

## Releases

Releases are built by `.github/workflows/sidebar-release.yml`, which runs only on demand.

Keep the same Mac signing identity across releases so Keychain remembers approvals. The
`FORK_MAC_SIGNING_PEM` Actions secret holds the self-signed certificate and private key in PEM
format. Its certificate's SHA-1 fingerprint must match `fork_mac_identity` in the workflow.
Replacing the certificate means users will need to approve Keychain access again.

The workflow stays enabled between releases. Its only trigger is a manual dispatch, so disabling it
protects nothing and makes step 2 fail. If you find it disabled, run
`gh workflow enable sidebar-release.yml -R Dylan-Grinboju/t3code` and leave it enabled. Do not
disable it after a release.

1. Push the commits to `origin/main` first. The workflow builds the commit it is started from.
   Check that `version` in `apps/desktop/package.json` matches the upstream release `main` is based
   on. The workflow names the tag and the installers from it.
2. Start it with `gh workflow run sidebar-release.yml -R Dylan-Grinboju/t3code --ref main`. It tags
   `v<upstream version>+sidebar.<n>`, builds both installers, and publishes the release as latest.
   Installed fork builds then offer it from the sidebar button and the Fork settings page.
3. When it finishes, write the release notes. Replace the generated body with what changed since the
   previous fork release:

   ```sh
   prev=v0.1.7+sidebar.17   # the previous fork tag
   next=v0.1.7+sidebar.18   # the tag just published
   git log --no-merges --format='- %s' "$prev..$next"
   ```

   Rewrite that list for users: one line per change, grouped as New, Changed, and Fixed, saying what
   they will notice and where any new toggle lives. Mention when the release includes an upstream sync.
   Keep the download and install paragraph at the end. Then set a title that names the main change:

   ```sh
   gh release edit "$next" -R Dylan-Grinboju/t3code \
     --title "T3 Code 0.1.7 — <main change> ($next)" --notes-file notes.md
   ```

Do not delete or retag a published release. Installed apps compare against the latest tag.

## Syncing upstream

Never merge, rebase onto, or cherry-pick from `upstream` on your own. Being behind upstream is
expected. Dylan does upstream merges, and only when upstream publishes a new version. Build fork
changes on `origin/main` as it is.

If Dylan asks for help with one of those merges:

- Merge the upstream release, not `upstream/main` at an arbitrary commit. Do not rebase: fork release
  tags point at commits on `main`.
- Bump the version in the same sync. Upstream tags `vX` before its `chore(release): prepare vX`
  commit, so the merged tree still carries the previous number. Set `version` to `X` in
  `apps/desktop`, `apps/server`, `apps/web`, and `packages/contracts` `package.json`, and commit it
  as `chore(release): align fork package versions with upstream X`.
- Resolve conflicts in favor of upstream's structure, then reapply the fork's small hooks.
- If upstream now ships something a fork feature did, ask Dylan whether to drop the fork version and
  its `FORK_FEATURES` entry.
- Run `vp run check:changed` and the fork's own tests, then do one pass with `test-t3-app` over the
  Fork settings page, the sidebar, and the update button.
- Say in the next release notes which upstream version the release is based on.
