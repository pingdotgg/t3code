# Keeping T4 in sync with upstream T3 Code

T4 is a fork of `pingdotgg/t3code`. Upstream owns the server, protocols, providers,
clients, security fixes, and release infrastructure; T4 adds company/teammate
features. T4 only receives upstream work when it is merged explicitly, so sync is
a recurring operation, not a one-time port.

## Cadence

Stage upstream `main` nightly and review blocked updates promptly. Check again
before shipping a T4 build to machines. By default the nightly job only prepares changes for review.
Publication requires a separate trusted release channel.

## Read-only rehearsal

Run `node scripts/rehearse-upstream.ts` from the checkout to rehearse merging
`HEAD` into the locally cached `upstream/main`. Override those revisions with
`--t4` and `--upstream`. Only committed changes count. Git writes candidate
objects to a temporary repository without fetching, touching the index or moving
refs. Local merge drivers and recorded resolutions do not participate.

Pass `--stable <last-stable-tag>` to include unreleased T4 changes in the risk
report. Otherwise the comparison starts at the T4 revision. Use `--json` for
the full lists of paths. Conflicts and duplicate migration numbers within one
ledger block the merge. Only edits to existing regular translation files get
`translation-only`. Other changes require owner review. A successful command
means the report was generated, even for a blocked merge. Release checks,
backup rehearsal, and trial rollout still need to pass separately.

### Review suggested conflict resolutions

Run `node scripts/rehearse-upstream.ts --resolve` to try reviewed merge rules
in a disposable Git index. Use the same revision flags as the original run.
The JSON report separates `resolved` paths from remaining `conflicts`.
The rules handle display-name changes, additive catalog keys, independent
dependency and export additions, and specific adjacent code edits. A file
with any unrecognized conflict stays unresolved. These suggestions always
require owner review. The nightly timer uses the same rules with `--resolve`. Omit the flag to see raw conflicts.

Use `--resolved-patch` to write a review diff to standard output. It compares
only the proposed files with the committed T4 revision. It omits unrelated
cleanly merged files and unresolved paths. Inspect it in a disposable copy.
Never ship this partial patch. Regenerate catalogs and verify the lockfile
after integrating the remaining changes.

## Nightly staging

Use a trusted checkout with dependencies installed, a local `main` branch, and
a cached `upstream/main` from `pingdotgg/t3code`. Set `T4_STABLE` to the exact
local commit or tag of the last approved T4 build. Refresh it after a release.
The baseline must be an ancestor of the T4 branch. To try staging offline,
run this from the checkout root.

```bash
node scripts/stage-upstream.ts --stable "${T4_STABLE:?Set the last approved revision}" \
  --output "$HOME/.local/state/t4-upstream-review"
```

Add `--fetch` to check the public T3 repository over HTTPS. Only a disposable
Git repository receives new objects. An unexpected upstream history rewrite
fails the job. The command leaves local refs and the checkout unchanged.

Read `latest.json` in the dedicated output directory. It records the run time,
exact revisions, full changes since stable, conflicts and required checks.
`already-included` skips staging. `blocked` and `failed` exit nonzero and
will retry on the next run. An interrupted job can leave `running`. Only
`staged` identifies a current full patch. For blocked merges with suggested resolutions, `reviewPatch` contains just those files. Never deploy a review patch. Earlier patches may remain for review.

The binary patch is relative to `report.t4`. In an isolated, clean checkout of
that exact commit, use `git apply --index <patch>` and verify that
`git write-tree` equals `report.tree` before testing. Keep release credentials
out of this environment. The staging job never executes candidate code.

### Continue staging during owner review

Set `T4_PENDING_REVIEW` in the timer environment, or pass `--review`, with
the absolute path of a private review report. The JSON must identify the
exact starting T4 commit (`t4`), included upstream commit (`upstream`),
resulting tree (`tree`) and empty `conflicts` and `migrationCollisions` arrays.
Keep the binary diff from that T4 commit in `full-<tree>.patch` alongside it.
The job checks the reproduced tree and upstream ancestry before merging newer
changes in scratch storage. It never publishes while this option is set.
If T4 advances, retire or rebuild the review. The timer cannot see unsaved
or subsequent working copy changes.

### Optional local release channel

Leave the channel unset through the first reviewed rollout. Once a stable
build has been approved, pass `--channel <directory>` or set
`T4_RELEASE_CHANNEL` in the timer's environment file. Use a private directory
outside the checkout, writable only by trusted release operators. Run the
publisher from an independently reviewed copy. Candidate builds must have
no access to this directory, signing keys or production data.

1. In `policy.json`, set `stable` to the approved commit hash. Set `verifier`
   and `owner` to distinct Ed25519 public keys in lowercase hex DER SPKI.
   Set `automatic` to the exact repository paths of approved translation
   catalogs. An empty array requires owner approval for every build.
2. Have an independent verifier check the exact tree and bundle. It must
   pass builds and tests, client compatibility, fresh and upgraded databases,
   backup restoration and a signed trial. The verifier must remove its old
   signature before any rerun and leave it absent on failure. Put the tested
   bytes in `verified/<tree>/bundle`. Sign the UTF-8 prefix `verified` and
   a newline followed by [statement](../../scripts/upstream-release.ts)
   with the lowercase SHA-256 hex digest of the bundle. Write the detached
   signature as lowercase hex to `verified/<tree>/checks.sig` last.
3. A clean merge changing only simple existing strings in approved catalogs
   can now publish automatically. For `owner-review`, review this exact
   build. To approve, sign the same statement with the owner key using
   `approved` and a newline as the prefix. Save the hex signature in
   `approvals/<digest>.sig`. Withhold it to decline. A signature cannot
   override a missing check, changed artifact or unresolved merge.
4. The next matching stage run publishes the verified bundle and
   `release.json` together under `releases/<stable>/`. A second build
   cannot replace it. Create `paused` in the channel to pause publication
   while staging continues. Remove that file to resume.

Publication leaves running machines unchanged. Verify the receipt and bundle
before installation. Wait for active work to finish, retain the current build,
back up data and test restoration. If the database is compatible, revert
the executable on failure. Ask the owner before restoring any data. Update
the approved baseline and timer only after rollout succeeds.

### Linux user timer

From a durable trusted checkout with the pinned Node version on the user
service's PATH, install the timer for 03:00 local time. A missed run catches up
when the user service manager next starts.

```bash
instance=$(systemd-escape --path "$PWD")
unit="t4-upstream-stage@$instance"
install -d "$HOME/.config/systemd/user" "$HOME/.config/t4-upstream-stage"
install -m 644 scripts/systemd/t4-upstream-stage@.{service,timer} "$HOME/.config/systemd/user/"
printf 'T4_STABLE=%s\n' "${T4_STABLE:?Set the last approved revision}" \
  > "$HOME/.config/t4-upstream-stage/$instance.env"
systemctl --user daemon-reload
systemctl --user enable --now "$unit.timer"
```

Check `systemctl --user status "$unit.timer"` and
`$HOME/.local/state/t4-upstream-stage/$instance/latest.json`. Pause with
`systemctl --user disable --now "$unit.timer"` and resume with the enable
command above. Update the instance's environment file when stable advances.

## Workflow

1. Run `./scripts/sync-upstream.sh` from this checkout. It fetches upstream,
   creates a worktree at `../t4-sync` on a dated branch from upstream `main`, and
   merges the T4 branch into it.
2. Resolve conflicts, then stage them and run `git rerere` in the sync worktree.
   `rerere` is enabled repo-wide by the script; recording a resolution once means
   the same conflict resolves itself on the next sync.
3. Run `vp run check:changed` and the focused migration tests from the sync
   worktree. Confirm the client/server protocol version still matches across web,
   desktop, and mobile.
4. Open a pull request and wait for **T4 CI**. `ci.yml` needs runners this
   repository does not have, so its jobs never start.
5. Land it with a merge commit, never a squash. The next sync needs the upstream
   parent, and without it every conflict comes back. Merging to `main` publishes
   a release. Machines built from source use `scripts/migrate-to-t4.sh`.

## Conflict rules

- **Shared code**: take the upstream side for branding, user-facing strings, and
  framework refactors. T4's in-code rebrand is the largest recurring conflict;
  keep T4 naming in T4-only UI and in assets, not in shared strings.
- **T4 modules**: keep the T4 side for `companyBrain/`, `companyChannels/`,
  `muse/`, `connectors/`, `agentBridge/`, and the settings/toolkit registration
  points that expose them.
- **Migrations** — Keep upstream IDs and names in `effect_sql_migrations`. Register
  fork changes in [T4Migrations.ts](../../apps/server/src/persistence/T4Migrations.ts)
  using the separate `t4_sql_migrations` table. Keep the transition for existing
  T4 databases with `130_MuseBridge` until those installations have upgraded.
  Test both migration histories on disposable copies before releasing.
- **Events and contracts**: when upstream adds event types, add them to the
  contracts and projection switches in the same commit. Do not rely on skipping
  unknown event types except as a temporary bridge for an old database.

## Reducing future conflicts

The fork currently modifies hundreds of shared files, mostly for branding. Move
T4-only code into dedicated modules with a small number of registration points,
and generate branding at build time instead of committing string rewrites. Each
sync then touches a handful of files instead of hundreds.

## Install scripts

`scripts/migrate-to-t4.sh` and `.ps1` accept upstream history through the newest migration in the checkout. The old T4 build used 130 for Muse. On upgrade, T4 records Muse in its own
table and applies upstream search maintenance in the same transaction. A T3
database with search maintenance already recorded skips that rebuild. A newer
upstream head requires a compatible T4 build before import.
