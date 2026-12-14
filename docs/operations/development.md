# CodeShip development

See [00 · development](00_development.md) for the shared architecture and procedures.

## First checkout

`vp` provides the Node version pinned in `package.json` (Node 26), so no separate Node install is
needed. The server's `devEngines.runtime` must match that pin: Vite+ uses the nearest package
declaration, while its `engines.node` remains the published support range. `check:changed` and CI
check each workspace's development Node. CI also tests persistence and migrations
on the newest Node in the published range. From the repository root:

## Provider logins

A dev server never refreshes the developer's real Claude, Codex, Grok or Pi login. The dev runner
points the server at empty homes under `<home>/provider-homes` (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`,
`GROK_HOME`, `PI_CODING_AGENT_DIR`), drops `CLAUDE_CODE_OAUTH_TOKEN`, and keeps Codex MCP sign-ins
in that home instead of the shared OS keychain. Claude and Codex key their keychain items to that
folder, so those items are separate too. These providers show as signed out, and the runner prints
`providers=isolated`. Claude, ChatGPT and other refresh tokens are single-use, so a dev server
refreshing a shared login signs the real app out.

Two providers are not isolated: Cursor keeps its login in the OS keychain, and OpenCode in
`auth.json` under its XDG data folder. Neither has a variable of its own for that place, and moving
`XDG_DATA_HOME` for the whole dev server would also move the tools its terminals run. A dev server
uses their real logins. Anonymous telemetry also reads `~/.codex/auth.json` and `~/.claude.json`,
read-only, to pick its id.

For a test that needs a real provider, run `vp run dev --real-providers` or set
`T3CODE_DEV_REAL_PROVIDERS=1`. The runner then leaves the environment as it is and prints
`providers=real`. Prefer [Replay](#replay-provider) otherwise. If the dev home's `settings.json`
(copied by hand) names a provider home outside the dev home, the runner refuses to start and lists
the fields: remove them or opt in. It does not rewrite your settings. Antigravity profiles already
live under the dev home.

## Checks

Keep every line of this page within 240 characters, a new sentence on a new line, so two changes to it rarely conflict.
A commit that stages this page and `check:changed` both fail a longer line ([doc-lines.cjs](../../.github/scripts/doc-lines.cjs)).

`vp run check:changed` runs CI's fast checks for your branch's changes: format and lint of the
changed files, `knip:check` when code or a manifest changes, the third-party license notices, the generated GraphQL checks, typecheck
of the affected packages and their dependents, the test files beside the changed files, and the
test files that import a changed file directly or through test-support code (a `*.testkit.ts`, a
`testkit/`, `testing/`, `test/` or `fixtures/` folder), and the test files beside each production
file that imports a changed file. The walk goes no further into production code, so a provider's
replay suites and the service built on a changed module run, but not every test that loads the server.
It runs exactly those files, and one that its package's config leaves out passes, as
`vp test run --passWithNoTests` would. It also runs the checks that read other files: the agent context budget when the server is
affected, and React Compiler coverage for only the changed web and mobile files. It maps
files to packages with [ci-changes.cjs](../../.github/scripts/ci-changes.cjs), as CI does. It
compares against the closest merge base with any remote's `main`, so a fork whose `main` lags
upstream still compares against upstream, or with a ref you pass. Before any check it installs
`pnpm-lock.yaml` with `--frozen-lockfile`, as CI does, so a branch rebased onto new dependencies
is checked against them, and a `package.json` the lockfile does not match fails at once. Upstream CI still runs the full
test suites and the jobs the summary lists, so a local pass does not promise a green CI run. knip's
passes and the license check are Vite+ tasks that, like typecheck, replay their last result while
none of the files they read has changed, so a rebase over unrelated commits does not run them again.

The steps run side by side, as many at once as the machine allows: one per two cores and per 6 GiB
of available memory, with a typecheck per affected package and the test step's workers counted
too. Runs in every worktree of the repository share that budget, so several agents checking at once
take turns instead of overloading the machine; a run that finds every slot taken says so and waits.
On a large machine a run takes about as long as its slowest step, usually
knip's exports pass at about 10 s. Pass `--concurrency <n>` or set `CHECK_CHANGED_CONCURRENCY` to
change the limit (`1` runs the steps one by one). A step that runs past `--timeout <seconds>` or
`CHECK_CHANGED_TIMEOUT` (default 900), counted in time the machine is awake, is killed with every process it started and reported as
`TIMEOUT`, not as a failing check. On macOS and Windows, whose test timers count sleep, if the machine slept during a failed
test attempt, failed and unfinished groups run once more. A run whose checkout changed while it ran fails and lists the
changed paths. One nobody edited was written inside the checkout by a check or a tool, which should
write under the system temp folder or a gitignored folder instead. Test groups run concurrently within the test step's worker
budget. Server groups run in up to four independent serial chains alongside other packages, with each
running group isolated in its own short temp folder (under `/dev/shm` on Linux when writable,
executable, and with at least 2 GiB free, under `/tmp` on POSIX when the system temp path is long,
otherwise the system temp folder) that is removed when the group ends.
Within each balanced server chain, groups holding a test the change edits, a test beside an edited file, or a test naming an edited file by non-module relative path or `@test-input` run first.
All other groups stay heaviest first without changing group membership or cache keys.
Selected `node --test` suites run ahead of the Vitest step.
If Vite+ interrupts an in-flight
group after another group fails, the test step runs it again and reports failures across the full
selection.
Set `CHECK_CHANGED_FAIL_FAST=1` (as every landing check does, including pre-wait and speculative checks) to stop remaining test groups and slow test steps at the first test failure while static checks still finish.
Slot priority stays with the turn holder, and `CHECK_CHANGED_FAIL_FAST` is stripped from spawned step and test environments.
A run under the landing turn stops every remaining step at its first failure instead, since it can no longer pass: the first step to end
`FAIL` or `TIMEOUT` stops the others, which report `STOPPED`, and the first failing test group ends the test step. Each run uses a private copy of a cache that every commit with the same install shares;
once that cache reaches 1 GiB, runs start a new one, and a cache is removed after three days
without a run. When the test step ends, even after a timeout or interruption, it publishes passed
groups if HEAD and runtime inputs still match. A change to either fails the test step. A
force-killed run leaves its unpublished results in the private copy. Retries and rebases across
worktrees and chats, each with its own install, reuse a group when the tree's file modes, link
targets and gitlinks, execute access, the group's inputs, install state, tracked environment, user,
umask, and host capabilities match, at any commit. A group's inputs are the checkout files its tests
read, hashed when the group ends. A group in which a Git process opens, clones or fetches from this
checkout, or names it or its Git directories in an argument or a `GIT_DIR`-style variable, as Git's
trace2 events report, also keys on HEAD, so it reruns at every commit. Git run with `GIT_*`
variables removed or replaced, Git given a relative path to the checkout from a folder outside it,
or a test that reads `.git` itself escapes that and needs an uncached task. The machine's programs,
network interfaces and cgroups, Git state beyond the commit (the index, refs, config and other
branches, which a group that reads Git does not key on either), the read and write permissions of
checkout files, and files another process rewrites during the run are not
inputs, so a pass still replays after a program its tests run
changes or goes away. A test whose coverage they decide, such as one that skips cases without a
program or a cgroup it may join, or runs a program a variable names, or that writes a report another
step needs, needs an uncached task. A group runs its files with the options of the test script of
the nearest enclosing package that has one, as CI runs that package's suite. `check:changed` passes a
test that package's config leaves out, so it refuses a script that adds anything but
`--passWithNoTests`, `--config`, `--dir` and `--project` with literal values: a filter such as a file
name or `-t` would pass a test it never ran, and `|| true` would hide a failure. The repository
command guard checks every package's test script when a manifest changes, so the change that adds
such a script fails, not the next one that changes a test in that package. A test that skips without a host capability, such as file symlinks or the IPv6 loopback,
reads it from `packages/shared/src/testing/hostCapabilities.ts`. The command probes those
capabilities once, keys the cache on them and passes them to its tests; a probe of the test's own
would replay the skip after the host gains the capability. With `T3CODE_TEST_KEEP_PROVIDER_ENV=1`,
every group runs uncached, because only uncached tasks get the provider variables it keeps. When the
whole-run cache matches, the command validates the selected groups and reuses the previous summary
for the other checks.

Editing a changed file during checks fails the run because tests keep the first version they
load. Editing and restoring a file during a run, or changing an installed package in place, can
invalidate even an uncached verdict. A generated declaration that the checks themselves rewrite
keeps the whole-run pass out of the cache, and fails a run that reused an earlier pass, because
only its tests saw the new file. Each test step's limit (Vitest and `node --test`; React Compiler stays at the default) grows by two minutes
per selected test file, because each server chain runs its test files one at a time. A landing passes
its own test-step budget instead (`CHECK_CHANGED_TEST_STEP_MAX`: the turn's maximum before it holds the
turn, what the lease has left under it), and every test step gets all of it: a few heavy files on a
loaded machine outlast any per-file allowance, and a timeout there fails the landing with no failing
test. A hung `node --test` file, which has no per-test timeout, can use that whole budget; under the
turn, a lost lease also stops it.

The checks select their files from the tree a commit of the checkout would get under Git's own
settings: tracked changes and untracked files that are not ignored. Each pass, a cached one
included, records that tree. The receipt lives in the repository's git
directory, so every worktree shares it. The tracked pre-push hook
([.vite-hooks/pre-push](../../.vite-hooks/pre-push), through
[check-changed-receipt.cjs](../../.github/scripts/check-changed-receipt.cjs)) refuses a push to
`main` unless a pass covers the pushed commit's tree and compared it against the commit the remote's
`main` is at, so every change the push brings was checked. Land from a worktree with nothing to commit
and no scratch files: the landing (below) runs the checks after its rebase, against that commit. Git runs these
hooks itself because `core.hooksPath` is `.vite-hooks`: `machine-config.json` declares that, and
`node ~/.agents/tools/machine-config.mjs check <checkout> --fix` applies it. A checkout with no
install still runs the push gate. Nothing runs `vp config`: it would point `core.hooksPath` at its
generated `.vite-hooks/_` shims, which exist only after an install.

Use `*.browser.test.{ts,tsx}` for tests in `apps/web` and `apps/server` that need bundled Chromium.
Web tests run inside Chromium with the React Compiler on. Server browser tests run in Node and
launch Chromium through Playwright Core. `vp run check:changed` installs the Chromium build for
each selected app. Before running these tests directly on a new machine or after a Playwright
upgrade, install the build from the repository root:

- Web: `node apps/web/node_modules/playwright/cli.js install --only-shell chromium`
- Server: `node apps/server/node_modules/playwright-core/cli.js install --only-shell chromium`

Use `vp run lint:mobile` for native mobile changes. CI owns the full suite; see
[ci.yml](../../.github/workflows/ci.yml) for its current jobs.
CI runs the `apps/server` suite on Windows too, as eight duration-balanced `Test Server Windows`
shards. To reproduce one locally on Windows, run `vp test run --shard N/8` from `apps/server`. In a
fork, [windows-check-fork.yml](../../.github/workflows/windows-check-fork.yml) runs `check:changed`
on Windows for every push to `main`, because the push gate runs it only on the machine that pushes.
`check:changed` runs only the tests a change selects, so
[windows-suite-fork.yml](../../.github/workflows/windows-suite-fork.yml) also runs every package's
tests on Windows after each push to `main`, which catches a test that a landing left red there.
For a change to desktop packaging, the same run also calls
[desktop-package-fork.yml](../../.github/workflows/desktop-package-fork.yml), which stages, packages
and verifies the unsigned Linux (AppImage and deb) and Windows (nsis) apps as a release builds them,
so a file a package target adds to the app fails the landing instead of the release.
[desktop-package-changes.cjs](../../.github/scripts/desktop-package-changes.cjs) lists what counts as
packaging; a Windows host dispatches the pre-push run only for those changes. The workflow also runs
by itself on other branch pushes, apart from the landing's own refs, and on pull requests from forks.
After landing, the ship skill and the upstream sync run
`node .github/scripts/windows-check.cjs <commit>`, which waits for that commit's windows-check-fork.yml
run and exits 3 with its failures when it does not pass. Without a token GitHub shows no runs of a private fork, so
there it exits 3 as `unreadable`.

### Windows shadow sample

With a current `origin/main` and GitHub CLI access to Actions logs, run
`node .github/scripts/windows-shadow.cjs collect <file>` with a new JSON path outside the checkout.
It reads the last 100 workflow dispatches oldest first, excluding reruns. It keeps the first
conclusive landing dispatch per distinct tree that reached public main. Candidates that never landed are
absent, so this sample cannot estimate rejection rates. Expired logs require a fresh window.
No branch is published and no job starts.

Keep that file private. On Zoro-PC run `node .github/scripts/windows-shadow.cjs replay <file>`
with that same sample. It uses a temporary public clone and saves after each check. Repeat
with the same file to resume. Hosted time includes queueing through the last Windows shard.
PC time includes installation and the unsharded check. Both exclude desktop packaging.
Only consider planning a move to an organization after all 20 verdicts agree and the hosted
median is at most 20 minutes. An incomplete sample leaves the decision at no-go.

### Unused code

`vp run knip:check` checks unused files and dependencies across the repo, then
unused runtime exports in `apps/server`, `apps/desktop`, `apps/web`, and every internal package under
`packages/`. CI enforces both checks.
Exported types and Effect schemas are allowed without consumers. The schema preprocessor
recognizes schema types, including aliases and schema classes; functions that create or decode
schemas remain checked. Canonical Effect service construction APIs stay exported with an explicit
`@public` annotation, which Knip recognizes. Completely unused files remain checked too.
Named exports in web UI component modules are kept as complete component sets. Knip ignores
unused exports in `apps/web/src/components/ui/*.tsx`, while still reporting an entire unused file.
Use `vp run knip --workspace apps/web` to audit one workspace, including exports,
or `vp run knip:production --workspace apps/web` to find code kept alive only by tests.
The full export audit still has findings and is not a repo-wide CI gate. Extend the
export check's workspaces (`KNIP_EXPORT_WORKSPACES` in
[cached-tests.ts](../../scripts/lib/cached-tests.ts)) as more workspaces become clean. Review callers before
deleting code; production mode can also report development scripts and test fixtures.
Runtime-discovered entrypoints and dependency exceptions belong in [knip.jsonc](../../knip.jsonc).

## Landing on main

### The turn

A pass of `check:changed` covers only the tree it checked, and main moves faster than a slow machine's check, so landers wait in a first-come, first-served queue on origin.
`node .github/scripts/landing-turn.cjs land` takes its turn by claiming the lease at `refs/heads/landing-lease/main` on origin.
One atomic push then moves main and deletes the lease (and any candidate ref), and origin refuses it unless the lease is still the commit this lander holds.

### Checks before the wait

Before the wait it rebases onto main and runs the checks, so a conflict or a failing check shows at once and holds no turn,
and each run of the checks reads a private checkout of the commit to land (a detached worktree from the clone's bounded warm pool in the user's cache folder—at most two,
capped further by the machine's check budget `min(floor(cores / 2), floor(totalMem / 6 GiB))` and overridable with `T3_LANDING_WARM_CHECKOUTS`—reset to the commit but for its `node_modules`,
so `vp i --frozen-lockfile --prefer-offline` and Vite+'s cached typechecks start warm;
a slot left dirty by a killed holder or whose `vp i` fails is rebuilt cleanly).
Pre-turn checks never create overflow checkouts.
While every warm slot is busy they wait in a local first-come, first-served queue backed by OS-released SQLite locks.
Git-locked checkouts are skipped. If every warm checkout has a Git lock, the pre-turn check reports the paths and lock reasons. Use `git worktree unlock <path>` when that checkout can be used again.
If the local check passes first, the slot is available while the lander waits on Windows.
When Windows rejects the candidate first, the lander stops the local work before returning its checkout slot and releasing any turn it holds.
Once a waiting lander takes a slot, it re-checks its worktree and rebases onto fresh `origin/main` in place if main moved while it waited.
Only the turn holder (`turn !== null`, for `finalize` or an under-turn re-check) falls back to a transient overflow checkout when all warm slots are busy,
stopping any active child tree before removing it after the run or on stop, so it never stalls behind pre-turn landers.
Thus an edit to the lander's worktree meanwhile cannot reach the checks, and a turn lasts for the push alone unless main moved during the wait; then the lander rebases and checks again under the turn.
A landing notes each `check:changed` it passes by tree and base in `t3-landing/passed/` in the clone's common Git folder,
and for a day no landing of that clone checks the same pair again, before the wait, in speculation or under the turn:
a rerun after a Windows rejection, a lost turn or a refused push goes straight on, and its record names the skipped stages (`reusedChecks`).
Only a landing's own passes count, since they read a private checkout; a `vp run check:changed` in a worktree is not reused, so don't run one just before `land`.
When a holder must run `finalize`, an under-turn re-check, or await an in-flight speculative pre-check,
it atomically publishes its candidate commit to `refs/heads/landing-lease/candidate` (and records `candidate` on the lease commit) and removes it on push, release, or lapsed-lease takeover;
the first waiter in the queue speculatively rebases and pre-checks a private checkout against that candidate without touching its worktree or claiming under-turn priority,
and if the holder lands that exact commit and the rebased tree matches, the waiter reuses the pass (still running `finalize` if configured), skips `underTurnCheck`, and pushes straight to `main`.
Before it queues for a warm checkout, `land` checks the format of the files the branch changes with the worktree's own formatter and stops with `format-failed`,
because `git rebase --continue` runs no pre-commit hook on a conflict resolved by hand.
The early check installs nothing: a worktree without the gate's formatter, or one that cannot run it, is left to `check:changed`.
It then runs `check:changed`'s release notes step on the commit and stops with `release-notes-failed`, since that step needs no install and otherwise first ran after a check slot.
A branch that was behind main starts again from the rebased tree, so the wait and the turn run the rebased copy of the script, which holds main's changes to it.
A landing refuses to start while the volume of the clone's Git folder or of its warm checkouts has less than 10 GiB free, since running out halfway loses its status.
`T3_LANDING_MIN_FREE_BYTES` sets another floor in bytes; the landing tests set it to `0`, so their result does not depend on the host's free space.
A landing that stops after its rebase changed `pnpm-lock.yaml` runs the frozen install in the lander's worktree, so the formatter and hooks there match the gate's before the next fix is committed.
A lander pushes the commit its checks passed for, stops if its checkout moved to another commit while it ran, and gives up on a fetch or push of main that does not finish within ten minutes awake; one the machine slept under runs again.

When a rebase stops only because main and the branch both appended migrations to `apps/server/src/persistence/Migrations.ts`,
the lander renumbers the branch's new ones after main's last in their registry, upstream's `Migrations/` or the fork's `CodeShipMigrations/`, and goes on.
What names them moves too: their files, imports and entries, and in any tracked text file the paths written `/Migrations/NNN_Name.`, `/CodeShipMigrations/NNN_Name.` or, beside them, `./NNN_Name.`.
So do the stop points written as `toMigrationInclusive: N` or `toCodeShipMigrationInclusive: N` in TypeScript files at the migrations renumbered so far, on the lines the branch added since the previous renumbering.
A stop point the rewriting misses, such as one a commit after the last renumbering adds, keeps its old number, so the landing stops instead when the rebased branch still names an old number or file.
A number held in a variable or computed, or a path written another way, such as without its extension, is neither rewritten nor seen by those checks: only the landing's typecheck and tests catch it.
Any other conflict still stops the landing too.

### Lease lifetime

The lander renews the lease every few minutes, so a lander that dies or sleeps frees main within ten minutes, and a turn ends three hours after its take.
Before its push the lander renews the lease once more, and it stops a push that would outlast that lease.
A push whose answer was lost counts as landed when main is at its commit or descends from it.
A waiting lander treats a lease as given up once it has watched it unchanged for ten minutes awake, or, for a holder on another machine, once its clock says the lease was last renewed more than twenty minutes ago,
so a waiter whose clock runs less than about 15 minutes ahead never takes a lease its holder still renews (10 minutes while the holder pushes).
A holder on the waiter's own machine slept whenever the waiter did, so a sleep they share hands over no lease.
Until every machine lands with this version, a waiter on an older one, which goes by the lease's expiry alone, can take a holder's lease when its clock runs more than about 5 minutes ahead;
that holder then loses its turn and pushes nothing, so main stays intact.
A lander also records the turn it takes in its clone's Git folder,
so on Linux a waiter in a worktree of that clone takes over a lease whose lander has exited in the same kernel boot and PID namespace with no push to main in flight, without waiting for it to lapse.
`node .github/scripts/landing-turn.cjs holder` prints the current lease and, when a worktree of this clone took it, the checkout and process that hold it.

### The upstream sync's lease

The weekly [upstream sync](../../automations/upstream-sync.md) goes before other landers on the files it resolves, since every change to them on main is another merge for it.
While it has files to resolve, it holds a sync lease at `refs/heads/landing-lease/sync` on origin:
its tranche's upstream commit and run, those files and the ones that import them directly (except for a file more than 50 import, such as a barrel), and an expiry 90 minutes after its last renewal.
While that lease is live, `land` and `.vite-hooks/pre-push` refuse a push to `main` that changes a leased path, or every push when the run's state file sets `blockAll`, naming the expiry; other pushes land.
A lease expiring more than 100 minutes ahead came from a wrong clock and blocks nothing.
A push that holds the lease's upstream commit, the sync's own or any made on top of it once landed, passes.
The sync releases the lease when it lands or holds, and one it stops renewing blocks nothing once it expires, so nobody removes it by hand.
`git fetch origin refs/heads/landing-lease/sync && git show -s --format=%B FETCH_HEAD` prints it.

### Queue and push gate

A call to origin that runs past its limit, and the checks of a lost turn, end with every process they started:
on macOS and Linux each runs in a process group of its own, which also ends when the lander dies, and on Windows the shared tree walk ends it.
The queue drops entries that stop refreshing, and a waiting lander gives up only once neither the queue nor the lease has moved for longer than a whole turn awake, so a night asleep does not end its wait.
Origin is public, so a lease and a queue entry name their machine by the first 12 hex digits of the SHA-256 of its host name;
`node -e 'console.log(require("node:crypto").createHash("sha256").update(require("node:os").hostname()).digest("hex").slice(0,12))'` prints this machine's.
`.vite-hooks/pre-push` refuses a push to `main` from anyone else, one that does not delete the lease in the same push, or one for a tree no pass covers (the hook cannot tell whether a push is atomic,
so land only with `land`), and a `check:changed` run the lander starts under the turn has the machine's check budget to itself:
from its first step until it ends, other runs start no new step, while steps they already run finish.
`vp run check:changed` for your own work needs none of this.

### Landing records

Every `land` run, failed ones included, appends one JSON line to `t3-landing/landings.jsonl` in the clone's common Git folder (`git rev-parse --git-common-dir`):
what it landed, the stage it ended in, its final status, the check mode (`checkMode`), the time of each phase and what failed.
[landing-record.cjs](../../.github/scripts/landing-record.cjs) and [landing-turn.cjs](../../.github/scripts/landing-turn.cjs) write the fields.
A record never names a host or an absolute path; the fleet metrics export uses aggregate counts and timings only.
Every record that did not land names the step it failed at in `failedStep`, one of the fixed set in `FAILED_STEPS`.
It is a check:changed step's kind (such as `lint`, `typecheck` or `test`), `install`, `timeout`, `stopped`, `windows-check`, `rebase` for a conflict, `push` for a lost turn, `guard` for a refusal, `remote`, or `other`.
A failed check also carries `failedGroupHash`, which matches the same failing steps across landings without naming them.
`localSlotWait` and `checkSlotWait` record 0 for a landing that did not wait, so their percentiles cover every landing.
A new check:changed step or landing status without a `failedStep` fails `landing-record.test.cjs`.
A run that rebases before its wait and starts itself again writes one line.
Conflict records include up to 20 repository-relative paths when the lander can identify them.
For an offloaded landing, both clones may record the outcome.
Read one clone's journal when counting attempts.
A full file of 1,000 lines moves to `landings.1.jsonl`, replacing the one before it, and a killed lander writes nothing.
`node scripts/landing-metrics.ts` summarizes these records per day (see [Landing metrics](./release.md#landing-metrics)).
These records also bound retries: once two `check-failed` lines for the same tree and base name a `FAIL` step, `land` refuses to run `check:changed` on that tree against that base again (`check-backoff`,
naming the runs and their steps), because a third run of unchanged code almost always fails again and holds a check slot other landers wait for.
The tree, not the commit, since each rebase onto the same main, remote landings' included, makes a new commit of the same code; a change to the code or a move of main gives a new tree.
Runs that only timed out or failed outside the steps (an install) do not count.

Waiting landers stagger their polls and reuse a lease commit's metadata until origin advertises a different commit.
When a fallback lease release fails, the lander retries for up to ten minutes awake; if release still cannot be confirmed, the command prints any landed commit and exits nonzero.

### Remote landings

To offload a landing to another machine over SSH, pass `--remote <host[,host2,...]>` (or set `T3_LANDING_REMOTE_HOST` or `git config --local t3.landingRemoteHost <host[,host2,...]>`),
optionally with `--remote-dir <path>` (or `T3_LANDING_REMOTE_DIR` or `git config --local t3.landingRemoteDir <path>`) when the remote checkout is not in a standard location (`~/CodeShip`,
`~/code/CodeShip`, `~/dev/CodeShip`, `~/repos/CodeShip`, `~/src/CodeShip`, `~/projects/CodeShip`, or `~/Projects/CodeShip`);
single-quote tilde paths locally (for example `--remote-dir '~/CodeShip'`) so the local shell does not expand `~` to the local home directory.
Precedence is `--local` > `--remote` > `T3_LANDING_REMOTE_HOST` > `git config --get t3.landingRemoteHost` for hosts, and `--remote-dir` > `T3_LANDING_REMOTE_DIR` > `git config --get t3.landingRemoteDir` for the remote checkout path.
Remote targets must be POSIX SSH hosts (Linux or macOS, not Windows PowerShell or `cmd.exe`), and any candidate matching the current machine (by hostname, short hostname, or loopback) is skipped automatically;
if all candidates match the current machine, the lander logs that and lands locally without probing SSH.
Pass `--local` to force local landing when `T3_LANDING_REMOTE_HOST` or `t3.landingRemoteHost` is set (`--local` cannot be combined with `--remote`).
After running the same local worktree cleanliness checks first, the lander probes every remaining candidate host concurrently over batch-mode SSH,
checks that its checkout matches this repository's `origin`, and picks the reachable host with the lowest normalized 1-minute load (`load1 / cpus`, preferring known load and preserving list order on ties).
If no candidate host is reachable or ready, the landing is refused instead of running here; an unreachable or timed-out host is probed once more first.
A refused landing exits 1 with `{"status":"remote-refused","remoteFallback":"<reason>"}` and prints how to fix the reason on stderr.
It writes one landing record whose `remoteFallback` is `ssh-auth`, `host-key`, `unreachable`, `timeout`, `ssh-missing`, `node-missing`, `checkout-missing`, `origin-mismatch` or `invalid-output`.
Run `land --local` to land on this machine anyway. `scripts/landing-metrics.ts` reports the share of attempts that ran on the landing host and the refusals by reason.
Before staging an offloaded landing, the submitting clone lists files it shares with other unmerged local worktrees using its local tracking ref.
Use the list to coordinate overlapping changes, especially when two branches are fixing the same behavior.
Once a host is selected, it pushes `HEAD` to a unique staging ref under `refs/heads/landing-staging/`,
runs `landing-turn.cjs land --local` (with `--finalize` forwarded and `T3_LANDING_REMOTE_HOST` / `T3_LANDING_REMOTE_DIR` cleared
so remote git config can never recurse) in a temporary remote git worktree without touching the remote host's main checkout,
always removes both the temporary worktree and the staging ref on `origin`, and syncs the local branch to the landed commit if the local worktree stayed clean and at the original commit.
The remote landing runs detached under `nohup`, with its output and exit code in a run folder (`$TMPDIR/t3-remote-land-<id>`) on the host, so a dropped SSH session does not end it:
the lander reconnects with backoff and resumes the output from the bytes it already has, and a stopped lander stops the remote run.
Later launches on the host sweep run folders older than two days, in case a lander never came back for one.
Once remote execution has started, a remote check failure, conflict, or lost connection never falls back to local landing so two landers cannot race on the same change.
When the lander cannot reach the run again for about a quarter of an hour, or the run died without an exit code, it reports `remote-disconnected`: the outcome is unknown.
The remote run rebases before it pushes, so land again only if `git cherry origin/main HEAD` still lists a commit with `+`.

## Desktop artifacts

The staged app, the Windows server sidecar and the CLI archive install exactly the versions in the
root `pnpm-lock.yaml`, with the root workspace's patches, overrides and package extensions. A
package, dependency or patch the root lockfile does not hold, or a dependency it lists that the
stage would drop, fails the build instead of resolving from the registry, so run `vp i` and commit
the lockfile after changing a dependency. Staged installs get only the allowlisted variables in
`scripts/lib/child-env.ts`, so their install scripts never see signing, notarization or registry
credentials.

Release jobs build in two steps so no install runs with signing credentials: `--phase stage
--stage-dir <dir>` builds and installs everything that ships into an empty `<dir>`, and `--phase
package --stage-dir <dir>` signs and packages that stage for the same platform, arch, target and
version at the same commit. `scripts/build-cli-archive.ts` takes the same two flags.

Every desktop build stages Electron the same way: it downloads the zip for each target
architecture into `<stage>/electron-dist` and checks it against the SHA-256 in the locked
`electron` package's `checksums.json`, and electron-builder unpacks that zip instead of
downloading its own. `ELECTRON_MIRROR` sets the download host. Mac App Store targets (`mas`,
`mas-dev`) are rejected: they package Electron's separate Mac App Store build, which staging does
not download.

## Working notes

- **Home.**
  The fork lives on GitHub (`GigaZoro/CodeShip`, remote `origin`); there is no Azure DevOps repository or `ado` remote.
  `gh` in a checkout defaults to upstream `pingdotgg/t3code`, so pass `-R GigaZoro/CodeShip` for the fork's runs and releases, and check `gh api repos/GigaZoro/CodeShip/actions/workflows` before relying on CI:
  `release-fork.yml` runs no tests, so `check:changed` is the only test gate.
- **Follow-ups.** The fork's GitHub Issues are off. Implement a suggested fix; what cannot be finished goes in the private Azure DevOps project `CodeShip` through agent-config's `long-term-fix.mjs`, and is started at once.
- **A worktree without setup.**
  With no `node_modules` and no `.t3/setup-*` marker, run `T3CODE_PROJECT_ROOT=<main checkout> node scripts/setup-worktree.ts` from the worktree.
  Setup needs the main checkout path before it can write its markers.
- **Interrupted worktree setup.**
  If a retry reports a preserved `.t3/setup-stage`, it attempts to install dependencies in place and keeps the stage for inspection.
  Before moving a stage or a `setup-owner-<pid>` directory aside, verify the setup process and its child installers have stopped and preserve any files you need.
  If `.t3/setup-install-in-place` blocks a retry, verify the same processes have stopped, move the named marker aside, and rerun setup.
- **A stale worktree.** A work order can name a commit newer than the worktree's base. Run `git fetch origin` and `git log --oneline HEAD..origin/main -- <files>` first, and rebase before designing.
- **Branch names.**
  A worktree starts on `t3/<id>` and CodeShip renames it to `cs/<slug>`; read `git branch --show-current` before deleting.
  A hook blocks `git checkout -- <file>` and `git branch -d`; use `git branch --delete`, and set `--set-upstream-to=origin/main` first when the main checkout's HEAD lags and refuses a merged branch.
- **Windows bash and `check:changed`.**
  A bash `t3_command_run` finds the system Node before the Vite+ shims, so `vp run check:changed` fails within seconds with `resolved v24…, expected v26…`.
  Start the command with `export PATH="/c/Users/<user>/AppData/Local/vite-plus/bin:$PATH";`.
  Prepending `js_runtime/node/<version>` does not help: `.github/scripts/check-node-runtime.cjs` drops `js_runtime` entries and probes `node` per package through the shims.
- **Scripted edits on Windows.**
  The repo is LF (`.gitattributes` `eol=lf`) and oxfmt reads the working tree, but Python text mode (`Path.write_text`, `open(f, "w")`) writes CRLF.
  Write with `newline="\n"` or `write_bytes`, and check `git diff` for the `CRLF will be replaced by LF` warning after any scripted edit.
- **zsh.** Brace a variable followed by `:` (`"${head}:refs/heads/main"`): `$head:refs` hits the `:r` modifier. `status` is read-only, so use `rc`.
- **Landing on a busy main.**
  The landing merges `agentContextBudget.json` itself (main + yours − base per key); after a conflict on it in a manual rebase, do that sum and run `AgentContextBudget.test.ts`.
  A landing keeps a Mac from idle-sleeping, but closing the lid still sleeps it.
  Land through `t3_command_run` with `timeoutMinutes: 720`; a full check took about 14 minutes.
- **Seeding the dev database.**
  The live database is over the 500 MiB auto-seed limit, so `vp run dev` starts empty.
  `vp run migrate-dev-db --projects 30 --threads-per-project 3` took about 15 minutes on a 5 GB source: start it early.
  Otherwise add a scratch git repo with `node apps/server/src/bin.ts project add --base-dir ../../.t3 <path>` from `apps/server`.
- **Dev server limits.**
  Provider homes sit under `<worktree>/.t3/userdata/providers/...`, so model-backed features fail with "Not logged in": run the prompt builder from a script with `claude -p --model claude-haiku-5-5` and insert results into the dev database.
  Before a test that starts chats, set `defaultModelSelection` to `{instanceId: "devReplay", model: "showcase"}` and disable every other provider instance in the dev `settings.json`.
  No-project threads fail inside a git checkout; copy `.t3/userdata` outside any repo and run `vp run dev --home-dir <folder>`.
  The default Browser panel profile carries so many localhost cookies that Vite answers 431: open with `profileId: "incognito"` and a token from `node apps/server/src/bin.ts pair --base-dir .t3`.
  Stop a `nohup` dev run by the owners of its two ports (`lsof -nP -iTCP:<port> -sTCP:LISTEN -t`) after checking their cwd; the wrapper's PID is not enough.
  Never print a secret file.
- **Replay tests of the timeline.**
  Prompts sent with `t3 thread send` are Agent messages with no "Edit from here"; type the prompt in the composer to test that.
  For the "New since your last visit" divider, open the thread, leave, send another prompt, let it finish, reopen.
- **A component capture without the Browser panel.**
  A temporary `*.browser.test.tsx` importing `~/index.css`, with mocked state hooks and `page.screenshot({ path })` inside the repo (`.t3/capture`), run with `vp test run --project browser <file>` from `apps/web`.
  Delete it afterwards.
- **Preview guest drawing.**
  Fake-based host tests cannot show whether Chromium draws a preview guest.
  Run an Electron main script (`apps/desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron <script.mjs> <DesktopBrowserHost.ts> <effect Effect.js>`) that imports the real host, and test both parkings:
  the Mac keeps an inactive webview visible offscreen, Windows and Linux use `visibility:hidden`.
- **Mobile on the Mac.**
  Android emulators work (`device_list`, then `device_open` the AVD); iOS needs Xcode and an Apple ID sign-in, so say iOS was not checked.
  `vp run mobile:install android` needs `JAVA_HOME` and `ANDROID_HOME`; the Device panel needs `ffmpeg` with libx264 and `java` on the server's PATH.
  `open` fails with `DEVICE_IN_USE` while another thread holds the emulator: never close its session, retry with `--wait 120000` (larger values are refused).
  If the emulator is shut down under you (`SESSION_NOT_FOUND`), `device_open` again.
- **The mark.**
  The Angleboat geometry lives only in `packages/shared/src/brandMark.ts` (one path per cut on a 32 grid).
  Both `CodeShipMark.tsx` files import it, and the exporters generate `assets/prod/logo.svg`, each `app-icon.icon/Assets/text.svg` and `apps/mobile/assets/widget/T3Mark.svg` from it, centring the mark by its area centroid.
  Bench a change with `vp run icons:bench` ([Brand icons](./brand-icons.md)), then run `vp run icons:export`, `icons:export:android` and `icons:check`;
  `scripts/lib/brand-mark.test.ts` fails when a generated SVG is stale or the path is copied elsewhere.

## Diagnosing provider and machine failures

- **Only Codex turns fail** with "did not load/resume the conversation within 5 minutes" while Claude works: the shared Codex app-server (`provider-session:provider-instance:codex:shared`) is stuck on dead connections.
  Look in `~/.codex/logs_2.sqlite` (query a narrow range; the file is large) for requests with no response, and check that the provider log's `thread/start` and `thread/resume` ids got no reply.
  `ProviderSessionManager.releaseIfSilent` releases such a session so the retry opens a new process; if the error repeats, look at the network or the account.
- **`model_not_found` "not supported when using Codex with a ChatGPT account"** usually means the Codex CLI is too old for the model.
  Compare `cliVersion` in the `thread/start` result (or `cli_version` in the first line of `~/.codex/sessions/.../rollout-*.jsonl`) with the latest, and probe with `CODEX_HOME=<instance>/shadow <codex binary> exec ... < /dev/null`.
  A running app-server keeps its old binary until it restarts.
  Never change the user's model pick, and change settings only through CodeShip's tools.
- **Evals** run on the Codex subscription: set `CODEX_BIN` to the managed binary (`~/.t3/tools/codex/<version>/bin/codex`) and `CODEX_HOME` to the instance's `shadow` folder. Never copy an `auth.json` (two copies sign each other out).
- **Another machine's database.**
  Delegate a read-only task there (`delegate_task` with `target.environmentId` and a `projectId` that exists on that machine) whose brief holds a complete script opening `statev2.sqlite` with `new DatabaseSync(path, { readOnly: true })`.
  Events are in `orchestration_events` (`aggregate_kind = 'thread'`, `stream_id`, `sequence`, `event_type`, `occurred_at`, `payload_json`), not the empty `orchestration_v2_events`; effects in `orchestration_v2_effect_outbox`.
  Keep output short, and query a live database by sequence range: a full scan of a 17 GB one times out.
