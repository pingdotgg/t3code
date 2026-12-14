# CodeShip releases

See [03 · release](03_release.md) for the shared architecture and procedures.

## Releasing from a fork

`release.yml` only runs in `pingdotgg/t3code`. A fork ships its own installers with
`.github/workflows/release-fork.yml` on every push to `main`, or by hand from `main` to set a
version (**Actions → Release (fork) → Run workflow**). It packages Windows x64 (NSIS) through the
same `release-desktop.yml` on GitHub-hosted runners. A Linux x64 job also runs: the Windows app
embeds its CLI archive as the WSL runtime, and the release publishes that archive with `SHA256SUMS`
and `install.sh` for Linux servers. Its Linux installers are not published.

The macOS arm64 app (DMG and the zip updates use) comes from `release-fork-macos.yml` (**Release
(fork) macOS**), which the release starts once it is published, because GitHub can run short of
hosted macOS runners for hours and Windows and Linux do not need one. Until it attaches the app and
its `latest-mac.yml`, the release serves the previous release's `latest-mac.yml` with its file
links pointing back at that release, so Macs stay on the build they have instead of failing their
update check. Only one macOS build runs at a time; a newer release's waiting build replaces an
older one's. On starting, the waiting build uses recent runner assignments to choose a
standard hosted ARM64 image for `Build`/`Verify` and an Intel-first macOS image for `Sign`.
If an ARM64 job got no runner, automatic selection prefers another image that recently served a
job, then one with no recorded miss, then the one that missed longest ago. Each image's latest
result counts, so a failed assignment for `Verify` overrides an earlier assignment for `Build`
on the same image. This history carries across release tags.

The release is marked latest in the fork's own repository, with the updater manifests, so
desktop apps built by that workflow offer each new release through the update button. The server,
web and desktop bundles read the same repository at build time (`T3CODE_DESKTOP_UPDATE_REPOSITORY`,
else `GITHUB_REPOSITORY`), so `t3 update`, a server's update button and Desktop-managed SSH install
the fork's CLI, not upstream's. The server also reports it to clients (`releaseRepository` in its
environment descriptor), and the mobile app checks a server's updates there. Updates are read
without credentials, so the repository must stay public. To install a Linux server:

```bash
curl -fsSL https://github.com/GigaZoro/CodeShip/releases/latest/download/install.sh \
  | T3CODE_RELEASE_REPOSITORY=GigaZoro/CodeShip sh
t3 service install
```

Builds use the public T3 Connect identifiers in `.env.example`. Releases also fail for reasons
outside the build: a job waiting for a GitHub-hosted runner is cancelled after about 15 minutes
without one, and GitHub outages make downloads such as Electron's time out for hours.
`release-fork-retry.yml` retries a failed release while its commit remains the head of `main`.
Jobs that never got a runner can retry immediately, up to 24 attempts. Other failures get two
immediate retries followed by the half-hourly schedule. The schedule also starts a missing release.

A **Release (fork) macOS** run with an unsuccessful or skipped attachment runs recovery on Linux.
It reruns failed jobs from another build of the same release when it can reuse its artifacts,
or dispatches a replacement from the published tag. This works even when GitHub delivers no
`workflow_run` event and delays the scheduled catch-up for hours. `Build` and `Verify` run on
standard hosted ARM64 images (`macos-26`, `macos-15`, or `xcode-27`), while `Sign` runs no
packaged code and uses standard hosted Intel macOS images first (`macos-26-intel` or
`macos-15-intel`, falling back to the ARM64 pools if both Intel pools miss), keeping signing off
the congested ARM64 pool. When GitHub gives a job no runner, recovery records the failed label and
can request the next image for that role. A replacement run checks earlier runs of the same release
tag and commit and resumes from the furthest verified completed stage (`Sign` from
`desktop-stage-mac-arm64`, or `Verify` from `desktop-mac-arm64`) while keeping `Build`, `Sign`, and
`Verify` as separate jobs so signing secrets stay isolated from build scripts and packaged code. For
older tags without stage resume, recovery hands off to the retry workflow to retry a blocked `Sign`
or `Verify` job once before switching images. Scheduled catch-up covers missed handoffs. The
recovery job stays red for that attempt even when it queues a replacement. Recovery continues up to
24 total attempts across all reruns and replacements.
Other failures get two immediate retries, then wait for scheduled catch-up. Before reusing a run,
recovery checks that its JS bundle came from the publishing run. If only attachment failed and the signed app artifact
is available, it retries attachment even after the JS bundle expires. When it cannot verify an
older run’s source, recovery starts a fresh build with the publisher’s bundle if available.
The scheduled catch-up reports a failed check with run links after three consecutive distinct
macOS release versions fail and names the image when GitHub did not assign a runner.
Retries of the same version count once, and a successful build
ends the streak.
To repair a release by hand, run **Release (fork) macOS** from the published tag and enter its
version. Select an explicit `runner` or `sign_runner` to override automatic image selection.

Main also prepares the macOS Codex metadata package in a separate workflow. A release tag can reuse the verified archive from main when its native build recipe matches. The archive's cache key names the target and recipe, not the runner image, so a build that falls back to the other hosted image reuses it instead of waiting for a second macOS runner. A cold cache can build the tag’s own recipe. Windows and Linux publication run independently of the Mac runner.

- **One-time setup.** Forks start with Actions disabled; enable them in the fork's Actions tab.
  Most other workflows ask for upstream's Blacksmith runners, which a fork does not have, so their
  jobs wait in the queue until GitHub cancels them. Disable the ones that run on push or pull
  request (such as CI) in the Actions tab.
- **Versions.** An empty `version` input releases `<year>.<MMDD>.<n>`, such as `2026.1030.1`. Clones
  of a fork also fetch upstream's `v0.x` tags, and a fork tag with the same name as one of them
  makes every later fetch fail with "would clobber existing tag". An explicit version must be
  higher than the installed one, or the update button never offers it. The committed
  `package.json` versions stay upstream's, and stamping the release version keeps the replaced
  one as `t3CodeVersion`: the model manifest's provider compatibility policies name T3 Code
  versions, so the server matches their `t3CodeRange` against it.
- **Windows signing.** Windows builds are unsigned unless the fork has the Azure Trusted Signing
  secrets described below. SmartScreen warns on the first install (**More info → Run anyway**);
  updates install without it.
- **macOS signing.** An ad hoc signed app cannot apply an update, because Squirrel.Mac only accepts
  a new version whose signature satisfies the running app's designated requirement, and an ad hoc
  requirement is that one build's hash. **Release (fork) macOS** stops in preflight without a
  signing identity, so Macs stay on the build they have.
  Without a Developer ID, use a self-signed one: every build signed with one certificate shares a
  requirement. Create it once, keep the folder, and add the base64 text and the password as the
  `MACOS_SELF_SIGNED_CERTIFICATE` and `MACOS_SELF_SIGNED_CERTIFICATE_PASSWORD` repository
  secrets. Losing it means installing the next build by hand.

  ```bash
  mkdir -m 700 codeship-signing && cd codeship-signing
  openssl rand -hex 16 > password.txt
  openssl req -x509 -newkey rsa:2048 -nodes -days 7300 -subj "/CN=T3.CodeShip Self-Signed" \
    -addext "keyUsage=critical,digitalSignature" -addext "extendedKeyUsage=critical,codeSigning" \
    -keyout signing.key -out signing.crt
  openssl pkcs12 -export -inkey signing.key -in signing.crt -name "T3.CodeShip Self-Signed" \
    -keypbe PBE-SHA1-3DES -certpbe PBE-SHA1-3DES -macalg sha1 \
    -passout file:password.txt -out signing.p12
  rm signing.key && base64 -i signing.p12 > signing.p12.base64.txt
  ```

  Self-signed builds are not notarized. The first time a Mac opens a downloaded build, macOS
  blocks it: open it from **System Settings → Privacy & Security → Open Anyway**. A Mac running an
  ad hoc build installs the first self-signed one by hand; later releases update in place, and
  privacy permissions carry over between them. Keychain access does not, because macOS tracks it
  by Apple Team ID, so builds without one never use the Keychain: they save the T3 account sign-in
  and the saved connections unencrypted, in files only the user can read
  (`apps/desktop/src/app/DesktopKeychain.ts`).

## Release notes for every shipment

Every change shipped to `main` adds a fragment, `docs/release-notes.d/<YYYY-MM-DD>-<slug>.md`, in
the same delivery, including fixes, maintenance, and documentation-only shipments. The slug uses
lowercase letters, digits and hyphens. The fragment holds one entry, whose date matches the file's
name and whose title no other entry of that date uses:

```md
## YYYY-MM-DD — Short title

- What changed for users.
```

A shipment does not edit [`docs/release-notes.md`](../release-notes.md) or another change's
fragment, so landings and the upstream sync never conflict over notes. Entries already on `main`
stay word for word.

The notes people read are that file with the fragments compiled in, newest date first. Within a
date, fragments come first, in file name order. `.github/scripts/release-notes.cjs` compiles them
where they are read: the web build bundles the result into the Release notes dialog, so an older
install never presents newer changes as already installed, and fork release preflight and the
GitHub release body compile the released commit. Neither a landing nor a release writes the result
back: that would put an edit of the shared file into every push, or move `main` under the lander
that holds the turn. The upstream sync alone moves fragments into the file
(`node scripts/upstream-sync.ts notes`, through `release-notes.cjs compile <base-ref>`), which
keeps the folder small. It moves only fragments its base already holds, and the check accepts an
edit of the file only for those.

`vp run check:changed` compares notes against the branch base, a push to `main` runs the same
check against the remote's `main` (`.vite-hooks/pre-push`, which also requires a check:changed
pass for the pushed tree), and fork release preflight rejects a push without a new fragment before
building installers. The GitHub release uses the same notes, adding all entries since the previous
published release when several pushes were combined. Rebuilding the same source uses its newest
entry.

## Landing metrics

`node scripts/landing-metrics.ts` reads this clone's landing records (`t3-landing/landings.jsonl` and the rotated `landings.1.jsonl` in `git rev-parse --git-common-dir`, described in [Landing on main](./development.md#landing-on-main)) and prints one row per UTC day. It only reads. `--days <n>` keeps the newest days, and `--file <path>` reads another machine's copied file.
Repeat `--file` with each machine's copied files to report the fleet: the records merge before the percentiles are taken, which the per-machine `--json` totals cannot do.
An offloaded landing is recorded by both the clone that submitted it and the landing host, so the merged attempts and lost time count it twice.

The text report ranks the ten files involved in the most failed rebases for the selected days. Use it to find where parallel changes frequently collide. It also counts conflicts whose records have no paths, including older attempts.

`--json` prints the daily totals for a task to post. It carries no branch, commit, path or machine name. The server's cap tuning (`apps/server/src/peer/RepoCapTuner.ts`) aggregates with the same code (`packages/shared/src/landingMetrics.ts`), and tasks that batch landings read this shape, so a field changes meaning or goes away only with a new `schema` number:

- `schema` (1), `skippedLines` (lines that were not a record of schema 1 or 2), and `days`, oldest first.
- Each day: `date` (UTC, `YYYY-MM-DD`), `attempts` (every `land` run), `landings` (`status: "landed"`), `attemptMinutes` (their summed duration).
- `failedChecks`: `attempts` and `minutes` of runs that ended in `check-failed` or `windows-check-failed`, and `share`, their time over all attempts' time from unrounded durations, 0 to 1 (null when no run took time).
- `failures`: for each class (`check-code`, `check-repeat` for a tree that already failed, `check-infra` for a check that failed with no failed step, `windows-test`, `windows-infra`, `conflict`, `other`), `beforeWait` and `afterWait` counts of attempts that did not land. `underTurnCheck`: `ran`, `failed` and `rate` of the Linux check under the turn, apart from conflicts.
- `timeLost`: `attempts`, `minutes` and `share` of every attempt that did not land, conflicts, errors and lost turns included, and the same `attempts` and `minutes` `byStatus` and `byStep` (the record's `failedStep`, or `unattributed` for a record without one). Keys without attempts are left out.
- `queueing`: `minutes` of `localSlotWait` plus `checkSlotWait`, and their `share` of the time of schema-2 attempts (null when none).
- `speculative`: `ran` (runs that started a speculative pre-check), `reused`, and `rate` (null when none ran).
- `installs`: `ran` and `skipped` dependency installs in the landing's checks, and `skipRate` (null when none). A reused checkout skips an install whose inputs are unchanged.
- `testCache`: `hits` (test groups `check:changed` replayed from its cache) and `misses` (groups it ran), and `hitRate` (null when it reported none).
- `remote`: `ran` (runs offloaded to the landing host), `refused` (runs refused because its probe failed), `share` (`ran / (ran + refused)`, null when neither), and `byReason`, the refusals counted by `remoteFallback`.
- `phases`: for `waitForTurn`, `preWaitCheck`, `underTurnCheck`, `windowsCheck`, `leaseHold`, `localSlotWait`, `checkSlotWait`, `rebase`, `preWaitWindowsCheck`, `remoteProbe` and `remoteLand`, the `count` of runs that had the phase and its nearest-rank `p50Ms` and `p90Ms` (null when none had it). `leaseHold` is the time a lander holds main's turn. `localSlotWait` and `checkSlotWait` count schema-2 records only, since schema 1 wrote them only when a lander waited. The phases overlap: `checkSlotWait` is inside `preWaitCheck` and `underTurnCheck`, `preWaitWindowsCheck` is the wait left after the local check, and `leaseHold` holds `underTurnCheck`, `windowsCheck` and `push`.

### Landing CPU priority

On managed Linux servers, the landing check uses CPU weight 1000 under the lease, 300 for the queue head’s speculative check and 100 before waiting. A speculative check still running when the turn arrives takes the higher weight. Only its remaining local work counts toward the under-turn duration. CodeShip reuses the command scope to keep cancellation and memory limits intact. Outside CodeShip it probes a transient systemd user scope. When unavailable, checks retain their normal priority. Chat test commands use weight 20 and a soft memory threshold 1 GiB below the hard limit when CodeShip manages their memory. The configured slot count stays fixed. Chat checks limit requested Vitest workers and Go parallelism to a share of the cores per slot. Landings retain the full shared worker budget.

Set `T3_LANDING_CPU_WEIGHTS=off` to disable weighting or `on` to force it. By default two UTC days with weights alternate with two without. Compare the same UTC hours across both periods using `checkLoads` (class, scope, CPU pressure before and after), `underTurnCheckByScope` and daily landings. The comparison excludes records without an eligible experiment arm and checks whose priority change failed. The text and JSON reports flag a daily median above 130% of the earlier daily medians’ median after three baseline days and three checks that day.

### Implementation admission

Under the fleet repository cap, the ten-minute window starts with the last successful capacity observation.
If a probe fails, the answer is unreadable or the link list is unavailable, the last reported active slots, finished changes and machine limit still count during that window.
The server discards those counts as soon as the peer reports a different process boot ID, even if the rest of the capacity probe fails.
At ten minutes or more, a missed probe parks the slots and new starts can use them.
If the server has gone ten minutes without checking capacity, the first miss can park the slots immediately.
Further misses never extend the deadline.
Local status checks the stored links without contacting other machines. It hides parked details when it cannot verify access and discards them when a link is removed, rejected, expired or replaced, or linking is disabled.

Check `orchestrator_capabilities` under `capacity.parkedImplementationSlots` for the machine, repository key, slot count, reported thread IDs and age of the answer in milliseconds. Repository aliases can describe the same slots. A `repo_capacity_full` refusal lists parked holders separately from the active count. The age of the answer tells you when the machine last reported capacity, even if the thread opened days earlier.

The next successful capacity probe replaces the cached counts. If returning work puts the repository over its limit, the server logs `repo-capacity.peer-return-overshoot` with the active count, limit and excess. Existing work continues and ordinary new starts wait for space.

Servers start in shadow mode. Each admission compares the legacy repository cap with two gates and records both decisions as one dated line in `repo-admission-decisions.ndjson` in the server's logs directory, with the memory and check slots the machine had then. Copy it and its numbered rotations to read the comparison; keep the storage cleanup of rotated logs off, or at least 14 days, while collecting it. The machine gate counts occupied implementation seats across local repositories, including starts in progress. Its default limit is the smaller of one seat per two available CPU cores and one seat per 4 GiB of total RAM after reserving 4 GiB. Both counts round down to whole seats. Set `T3CODE_MACHINE_IMPLEMENTATION_SLOTS` to a nonnegative integer on the server to override it, including zero to stop autonomous starts. Restart the server to apply the setting. MemoryAdmission continues checking live pressure.

Seats count implementation threads only. Plan, review, research, design and brainstorm threads hold none and live memory is their gate, so a parent waiting on its own reviewer keeps its one seat and the reviewer runs beside it. Starts exempt as `broken_main`, `incident` or a person's request are never refused, because the seat holders may be waiting on that fix; they hold their seats while starting, so ordinary starts cannot take them.

An idle chat with unlanded work keeps its slot, so new work waits until it lands. A queued message to a chat that already holds a slot is judged only against the slots with something running, under both the legacy cap and the machine gate. Otherwise enough idle chats would fill the cap and keep each other from landing. A chat waiting on a usage limit or a watched pull request counts as idle for this. A chat waiting on a delegate counts as running, because the delegate's result starts it without asking for a slot. The journal marks these decisions `continues: true`.

The repository gate holds new implementation starts while main is red. Changes waiting to land never hold a start: they are counted, oldest ready first, to order the drain. A schedule dedicated to review, landing, or rework can pass that gate with `capExemption: "drain"`. A message to a chat with a change under way, ready to land or sent back for rework (an open, non-draft pull request not merged yet, or a review since its last landing), passes it only when the sender is a review thread, or the latest prompt from a person or schedule that reached a turn there came from such a schedule: an open pull request alone does not show that the message continues it. A sender in a linked environment counts when that environment judges it so from its own records, so upgrade the sending machine for its reviewers to count. A held send that a repository gate or the seat limit refuses holds back only itself, and review feedback queued behind it on the same chat can start first. Every drain still needs a machine seat, and a schedule's start also live memory. The admission journal records a schedule's purpose. Use `schedule_task` with the existing `scheduledTaskId` to mark PolyBot PR Reviewer before enabling enforcement. Upgrade every machine that syncs the task before setting `drain`. Shared copies omit the setting for older recipients, preserving their local value. An edit on an older machine can publish a newer revision with `capExemption: null` and clear `drain`. Set `drain` again after such an edit. The capabilities report includes the machine limit and its derivation. The reported fleet sum includes recently observed machines and is informational.

The server tunes the per-repository implementation cap from yesterday's `waitForTurn` counts and the day's fewest free check slots. Linked machines publish their counts in `orchestrator_capabilities`. The server keeps the result in `repo-cap-tuning.json` in its state directory. Each machine first adopts the newest decision a linked machine published (the lower cap for the same day), so machines that skipped days do not drift apart.

The tuner waits for a successful link listing and fresh capacity samples from all linked machines before updating the daily minimum or deciding a cap.
If a machine cannot read its landing history, the tuner leaves the day open and retries on a later check.
It makes one decision per completed UTC day and keeps the automatic cap between 3 and 8.
It pools the machines' landing wait counts at each threshold. A median wait under 2 minutes, with at least 4 free check slots at every sample that day, raises the cap by two. A wait under 10 minutes with at least 2 free slots at every sample raises it by one when the two-slot criteria are unmet. A median wait over 60 minutes lowers the cap by two, and a wait over 30 minutes through 60 minutes lowers it by one.

After installing a release with implementation admission, confirm that it writes shadow decisions and record the first-entry timestamp. Run a 24-hour shadow smoke check. Replay the preceding seven days of history using [Repository capacity replay](#repository-capacity-replay) and the landing journal. Compare legacy refusals with the new gates, review the historical memory pressure, and verify that gate reviews and continuations can drain a full buffer before enforcing. Set `T3CODE_IMPLEMENTATION_ADMISSION=enforce` on the server first. Observe it for 48 hours for OOMs, gate p95 within 15% of baseline, and any increase in conflict retries before enabling workstations. Unset the switch and restart to resume shadow mode.

## Repository capacity replay

Run the replay on each machine that recorded skips. Take a consistent SQLite backup of its `statev2.sqlite` with the SQLite backup API. Copy `scheduled-task-launches.ndjson`, `boot-service.log`, and their `.1` rotations from the same server's logs directory. Use the same exclusive UTC end time on each machine, at or before snapshot capture.

```sh
node scripts/repo-capacity-replay.ts --db /path/to/backup.sqlite --logs /path/to/copied/logs --until 2026-12-02T23:08:27Z
```

The report defaults to seven rolling days and reads landing records from the registered Git checkouts on the machine. Run it where those checkouts and their logs still exist. It combines matching run and journal entries and counts consecutive two-minute deferrals for a task as one opportunity, using the first refusal seen in the window. Evidence on later retries is counted separately. Aligned deferrals with the same task and scheduled time count once. Compare represented attempts for current tasks with the daily SQLite counters for complete UTC days. The report lists journal entries for removed tasks separately because removing a task clears its counters. Log rotation can hide older attempts.

The coverage denominator includes unknowns. The replay allows two minutes for a standalone landing command to finish after a push and for a parent to receive a terminal child’s result. It assigns the zombie bucket when distinct recovered stale slots match or exceed the shortfall against the recorded cap. Competing work on a delegate’s parent disqualifies that holder. Shared landing units and ambiguous shell commands can remain unknown. An active-count/cap pair alone cannot establish that every active slot is doing live work. Current peer or provider status is unsuitable for historical decisions.

If a contemporaneous source retained decision evidence, pass `--observations <path>` with a JSON array keyed by `taskId` and ISO `scheduledFor` on that machine. Supply only observed facts. Omit fields when evidence is missing.

- `quota` is `blocked` when all eligible provider routes lacked allowance, or `available` when one had allowance.
- `otherRepos` is `open` when another eligible repository had a slot, or `full` when all were checked and none had room.
- `placement` is `sent-to-server` when the same opening went to the server while the reporting machine was idle and eligible, or `no-opening` when placement could not help.
- `liveSlots` and `limit` are the verified live slot count and cap for the target repository. A truly-full classification also requires available quota, full alternate repositories, and no placement opening.

When several positive causes apply, quota comes first, then a zombie holder, spillover, and placement. For truly full opportunities, the report samples the first landing in the same repository in the next hour and shows the mean recorded wait for the landing turn. The recheck share uses landings with observable phases.

## Every push to `main` releases

Every push to `main` on the fork publishes a signed desktop release (`.github/workflows/release-fork.yml`) so installed apps offer it through the update button. Add no path filters, approval steps or other conditions that let a push skip it; a manual `workflow_dispatch` run is only an extra way to set a version.

A release run can stay `queued` for an hour while later commits release first, so do not watch a commit's own run. Fetch tags and test `git merge-base --is-ancestor <commit> <tag>` against `gh release list -R GigaZoro/CodeShip`. `t3_environment_read` shows the `serverVersion` a machine runs and the `serverCommitSha` on `main` it was built from, so `git merge-base --is-ancestor <fix> <serverCommitSha>` tells whether it has a fix; `buildDirty` marks a build with commits or edits beyond that commit, and `null` means its source is unknown. The desktop app installs an update only from its update button unless `installUpdatesAutomatically` is on.

## Auto routing report

Auto always routes by remaining provider quota. To review how it routed, run the local read-only
report against a server's database. An optional ISO timestamp limits it to decisions made since then.

```sh
node apps/server/scripts/auto-quota-report.ts /path/to/userdata/statev2.sqlite 2026-11-26T00:00:00Z
```

The report links the first recorded choice for each request to the actual run. It counts requested
workflows, required rounds, quota stops and completed ordinary work, and how often the chosen
route differs from simple account rotation. It counts each declared workflow once, including
requests refused before a participant could start when the caller recorded that refusal. Only
declared panels enter the panel metrics. An undeclared brainstorm can appear as ordinary work.
Open workflows remain pending. Latency measures elapsed time from dispatch entry to an attributable
native start with a provider-assigned turn ID. The expiry count covers completed turns whose native
start is timed and whose dispatched profile matches the proposed route. Idle expiry and external
consumption cannot be attributed to that turn. Unlinked requests and decisions outside the latest
16,384 records cannot establish outcomes. Decisions with missing workspace funding evidence are
counted separately. Missing billing, quality, ownership and avoidability evidence stays unknown.

Auto has no switch. When its routing misbehaves, record the affected request and release a fix, or
roll the release back. Existing bound runs keep their route.

## Approval metrics

`node scripts/approval-metrics.ts <copy of statev2.sqlite> [--days <n>] [--json]` counts approval and question requests per answering client (the server stamps `answeredVia` from the connection's activity lease), with waited minutes (the time the blocked chat held its run slot), p50/p90, unanswered requests, and answers a phone gave while no web or desktop client was in use. It reads a copy, never the live database. `node scripts/landing-metrics.ts --approvals <copy>` adds the same counts to the landing report (as `approvals` with `--json`). Run it after two weeks to compare phone against desktop-only answering; the away-from-desk count is the share desktop-only answering could not have served promptly.
