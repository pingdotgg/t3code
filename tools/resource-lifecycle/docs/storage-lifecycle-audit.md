# Storage and Docker resource lifecycle audit

Date: 2026-12-01
Host: Proxmox CT 116, Debian 13
Scope: T3 Code deployment at `/opt/t3code`, Docker resources, host package
caches, worktrees, and scratch folders.

## Executive summary

The root disk is 20 GiB and was at 17 GiB used (87%, 2.5 GiB free) during this
audit, with earlier samples at 88-92%. T3 Code's built-in storage cleanup is
enabled and working: recent logs show worktrees and scratch folders being
removed hourly. The space pressure is outside that cleanup's scope.

| Area               | Size          | Reclaimable                      | Ownership     |
| ------------------ | ------------- | -------------------------------- | ------------- |
| Docker images      | 3.269 GB      | 2.168 GB reported                | none labelled |
| Docker volumes     | 1.799 GB (36) | 1.25 GB reported (29 dangling)   | none labelled |
| Docker build cache | 1.692 GB      | 632.5 MB reported                | n/a           |
| npm cache          | 997 MB        | unknown, GC-able                 | root          |
| uv cache           | 493 MB        | unknown, prune-able              | root          |
| Playwright cache   | 732 MB        | 0 while revisions are referenced | root          |
| Corepack cache     | 81 MB         | opt-in only                      | root          |
| T3 worktrees       | ~1.0 GB       | handled by T3 Code               | T3 threads    |
| T3 scratch         | ~660 MB       | handled by T3 Code               | T3 threads    |
| T3 SQLite          | 89.7 MiB      | 0 (doctor: nothing to repair)    | T3            |

No existing cron job, systemd timer, or script manages Docker resources or
package caches. The only cron entries are the OS `e2scrub` jobs.

## What T3 Code already cleans

`apps/server/src/storageCleanup.ts` in `t3@0.1.12`/`main` implements:

- Worktree cleanup with `worktreeAfterDays`, `worktreeSettledAfterDays`,
  `worktreeOnMerge`, `worktreeOnDelete`, and `worktreeUnchanged` policies.
- Keep rules for uncommitted changes, tracked changes, or any local files.
- Scratch folder cleanup, browser artifacts, rotated logs, checkpoint refs, and
  leftover git metadata.
- An hourly sweep plus event-driven sweeps on settings changes,
  `thread.deleted`, and provider-session stop/error.
- Per-entry reports with `removed` / `kept` / `failed` outcomes. Failures are
  isolated and the sweep continues.

It deliberately does **not**:

- Know about Docker containers, volumes, images, networks, or BuildKit.
- Clean npm, uv, pip, Playwright, Corepack, pnpm, or Yarn caches.
- Monitor filesystem thresholds or send alerts.
- Remove orphan worktrees; orphans are reported as `kept`.

The live configuration enables aggressive worktree cleanup
(`worktreeAfterDays: 1`, `worktreeSettledAfterDays: 0`, `worktreeUnchanged:
true`), which is why many thread records now point at missing worktree paths.
Those records are expected and must not be treated as evidence that associated
database volumes are disposable.

## Root cause

The growth has four independent causes:

1. **Anonymous volumes survive compose teardown.** Agents run Postgres/Redis
   smoke stacks inside scratch and worktree directories. `docker compose down`
   removes containers and networks but leaves anonymous volumes. The host has 36
   volumes, 29 dangling, all with only the Docker-generated
   `com.docker.volume.anonymous` label. Several are Postgres 16 data directories
   and Redis AOF/RDB directories. T3 Code cannot identify them as belonging to a
   thread because no ownership labels were applied at creation.
2. **Images and BuildKit cache accumulate.** Repeated verification builds
   produced 11 images (including `tec641:final`, `tec641:local`, `tec608:local`,
   two dangling layers) and 1.692 GB of build cache. None carry T3 labels and no
   process retires them.
3. **Package caches are unbounded.** npm alone holds 997 MB of tarballs; uv
   holds 493 MB of archives; Playwright keeps 732 MB of browsers; Corepack 81 MB.
   These are useful caches, so deletion must be native and age-aware rather than
   `rm -rf`.
4. **No threshold feedback.** Nothing measured the filesystem, so growth was
   only discovered manually. There was no warning before the disk approached
   full, and no routine cleanup tied to pressure.

Worktree creation is not the root cause. T3 Code already reclaims those.

## Why a companion tool, not a server change

Docker and package-cache operations are host-level, need root, and are not
specific to one T3 thread. Putting them inside the server would:

- Require the server to hold the Docker socket and root-owned cache paths.
- Couple host cleanup to server release cadence and restarts.
- Compete with the existing StorageCleanup worktree logic.
- Make a server bug capable of deleting host data.

The companion design keeps T3 Code untouched, reuses its database as the
authoritative source for active work, and reports (rather than duplicates)
worktree cleanup. It can be deployed, audited, and rolled back independently.

## Design

Components live in `tools/resource-lifecycle/`:

| Module         | Responsibility                                                                                                                                                      |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `config.py`    | TOML config, defaults, validation. Rejects `allow_unowned=true`.                                                                                                    |
| `t3state.py`   | Read-only SQLite snapshot of projects, threads, runs, sessions, pending requests; reads `settings.json`.                                                            |
| `worktrees.py` | Worktree inventory, `git status` dirtiness, orphan detection, scratch audit. Report-only; no removal paths.                                                         |
| `docker.py`    | Docker CLI inventory (containers, volumes, networks, images, `system df`), volume metadata and verified local inspection, ID-based removal for supported resources. |
| `registry.py`  | Atomic `registry.json` for explicit adoption of pre-existing resources.                                                                                             |
| `caches.py`    | Per-cache policy, native commands, report-only Playwright inspection.                                                                                               |
| `policy.py`    | Pure decision functions. Every resource ends as `planned`, `kept`, `failed`, or `removed` with a reason.                                                            |
| `storage.py`   | Mount-verified filesystem snapshot and threshold evaluation.                                                                                                        |
| `executor.py`  | Locking, plan/execute separation, live re-check before destructive actions, failure isolation, reporting.                                                           |
| `reporting.py` | Atomic reports, history, action journal, webhook/command alerts, advisory lock.                                                                                     |
| `cli.py`       | `audit`, `clean`, `auto`, `inventory`, `adopt`, `release`, `verify`, `labels`, `show`.                                                                              |

Decision pipeline:

1. Snapshot filesystem and evaluate the threshold (none/warning/routine/
   aggressive/critical).
2. Load T3 state read-only and compute active threads: running turn, pending
   runtime request, live provider session, or activity within
   `recent_protection_hours`. Live activity wins over archived/deleted state. A
   missing, unreadable, or partially read database marks the snapshot unavailable
   and skips every T3-owned destructive action; there is no stale fallback.
3. Audit worktrees and scratch folders without removing them. T3 owns worktree cleanup.
4. Inventory Docker. Any failed listing or inspect marks the inventory
   incomplete and disables every Docker removal/prune action for the sweep. Inspect
   responses must be a JSON array of objects and must cover every requested ID;
   malformed JSON, non-list payloads, and missing resources are treated as
   incomplete inventory. Only inspect local volume paths when Docker's effective
   endpoint and peer prove the same mount namespace and filesystem root. All
   other endpoints are metadata-only; unknown content is treated as data.
5. Resolve ownership: an explicit adoption record is authoritative; otherwise
   complete `io.t3code.*` labels. Anything else is unowned and kept.
6. Validate ownership metadata (managed flag, owner, resource type, existing task
   ID, valid lifecycle) and apply lifecycle, retention, task retirement,
   attachment, and level gates.
7. Execute only at routine or above, when permitted, refreshing Docker and T3
   state before supported Docker mutations. Volume, worktree, scratch and
   Playwright decisions are report-only. A container that was just stopped is re-inventoried
   and revalidated again before removal. Native package-manager cache commands are
   excluded from the T3 re-read and remain behind the separate `[caches]` opt-in.
8. Persist routine-or-higher automatic sweep reports and send configured
   threshold alerts even if automatic mutations are disabled. Audit remains
   read-only. Record cache inspection warnings in the report.

### Ownership model

Required labels on new resources:

```
io.t3code.managed=true
io.t3code.owner=t3code
io.t3code.task=<T3 thread id>
io.t3code.resource=volume|container|network|image
io.t3code.state=active|retired
io.t3code.role=postgres|redis|mysql|database|data   # for data volumes
io.t3code.created-at=<RFC3339>                      # optional
```

Docker labels on existing containers and volumes are immutable, so migration
uses `registry.json` plus `adopt --confirm`. The registry is authoritative only
for resources explicitly registered by an operator. Each record stores an
identity fingerprint (container/network/image Docker ID, volume creation time)
so a recreated same-name resource cannot inherit stale adoption. Overwrites
require `--replace` and a matching identity. `adopt` and `release` take the same
advisory lock as cleanup.

`active` means protected; only `retired` resources are cleanup-eligible. Adopt a
resource as `active` while its task is live, then re-adopt it as `retired` after
the task retires. `adopt --lifecycle retired` refuses a task with live activity.
A compose project name starting with `t3-` is **not** accepted as ownership
evidence.

### Retention defaults

| Resource                         | Default                        |
| -------------------------------- | ------------------------------ |
| Stopped managed container        | 24 h                           |
| Unused managed network           | 24 h                           |
| Managed volume                   | 7 days, report-only            |
| Database/cache or unknown volume | 14 days, report-only           |
| Managed image                    | 14 days, aggressive level only |
| Build cache                      | older than 72 h, keep 512 MiB  |
| Orphan worktree/scratch          | 7 days, report-only            |
| Recent activity protection       | 24 h                           |

### Threshold behavior

| Used   | Level      | Action                                                                                     |
| ------ | ---------- | ------------------------------------------------------------------------------------------ |
| < 70%  | none       | report only                                                                                |
| >= 70% | warning    | report + alert, no destructive action                                                      |
| >= 75% | routine    | npm verify, uv prune, pnpm prune, BuildKit prune (when enabled), managed stopped resources |
| >= 85% | aggressive | old managed images                                                                         |
| >= 90% | critical   | shortest prune windows, critical alert                                                     |

Free space below `min_free_gib` raises the level to at least routine on a verified mount with measurable capacity. Linux same-filesystem bind mounts are supported.

## Historical live audit result (dry run)

Command:

```sh
t3-lifecycle audit --base-dir /opt/t3code --json
```

Result:

- Filesystem: 82.72% (sample taken during the audit; `df` later showed 87%).
- Level: routine.
- Decisions: 4 planned, 89 kept, 0 removed, 0 failed.
- Planned: `npm cache verify`, `uv cache prune`, `pnpm store prune`, BuildKit
  prune (`until=72h`, keep 512 MiB).
- Volumes: 36/36 kept as unowned. Volumes are now report-only even after adoption.
- Containers: 7/7 kept as unowned; all are running.
- Images: 11/11 kept as unowned.
- Worktrees: 24 missing paths reported, 4 active, 2 idle but owned by T3 Code's
  built-in cleanup; 1 dirty and protected. No worktree was deleted.
- Playwright: 3 referenced revisions kept; 1 unreferenced revision 5 days old
  kept by the 30-day retention. Nothing removed.
- No warnings from T3 state, registry, or Docker inspection.

The audit is read-only. It did not create reports or modify the registry.

## Tests

```sh
python3 -m unittest discover -s tests -v
```

Coverage:

- Ownership label round trip; malformed schema label; registry persistence and
  locking; config rejection of `allow_unowned`.
- Unowned containers, volumes, networks, and images are kept.
- Anonymous dangling volume is kept.
- Missing/partial T3 state fails closed; no stale snapshot is reused.
- Live activity on archived/deleted threads protects resources.
- Incomplete ownership metadata, invalid lifecycle, wrong owner/type, unknown
  task IDs, and adoption identity mismatches are kept.
- Adopt rejects missing/unknown tasks and refuses silent overwrites; records
  carry identity fingerprints.
- Stopped container of a retired task is removable; running container is kept by
  default and stop-removed only with explicit opt-in.
- Recreated same-name volumes are not removed.
- Incomplete Docker listings and malformed/incomplete inspect responses disable
  all Docker actions.
- Unknown or unclassifiable volumes use the longer data-volume reporting window.
- Container identity and ownership are revalidated after a stop and before
  removal.
- Worktrees and scratch are report-only because T3 path binding cannot be coordinated.
- Volume removal is report-only: `docker volume rm` takes a name only and cannot
  be bound to the validated instance, so candidates require manual removal.
- Postgres and Redis are always kept.
- Longer retention for data volumes.
- Unknown creation time protects a resource.
- Uncommitted worktree is protected; missing worktree is reported without
  treating data as disposable.
- Orphan worktree retention and report-only behavior, even with a stale plan.
- Orphan scratch retention.
- Image removal only at aggressive level.
- BuildKit prune windows per level.
- npm/uv/pnpm native commands; Playwright referenced revisions; unreadable
  manifest protects all browsers.
- Threshold boundaries at 70/75/85/90.
- Dry-run executes no cleanup. Audit and manual dry-run do not persist reports.
- Completion path records removal and journals the action.
- Failure path records the error and still processes other actions.
- Interruption re-check keeps a resource when its task becomes active.
- Below-threshold runs do not execute planned actions.
- Advisory lock rejects a second concurrent sweep.

## Expected recovery

Safe, routine-level actions (no adoption):

| Action                            | Expected reclaim                                 |
| --------------------------------- | ------------------------------------------------ |
| `npm cache verify`                | 0-150 MB (observed GC freed 124 MB during audit) |
| `uv cache prune`                  | 0-100 MB                                         |
| `pnpm store prune`                | ~0 MB (store is 24 KB)                           |
| **Total without BuildKit opt-in** | **0-250 MB**                                     |

BuildKit pruning with a 512 MiB floor could reclaim an additional ~0.6-1.2 GB
only when `safety.build_cache_prune = true`. It is disabled by default and is
not included in the total above.

Additional image recovery, only after explicit adoption and configuration:

- Dangling data volumes are not reclaimed by this tool. Any manual removal requires independent operator verification.
- Adopting retired `tec641`/`tec608` images and running at aggressive level
  makes up to ~1.24 GB eligible.

Nothing unowned is reclaimed automatically. That is the central safety
trade-off.

## Deployment

1. Install the tool and config (see README).
2. Keep `safety.dry_run = true` until reports are validated.
3. Run `audit`; compare the report with this document.
4. Run `inventory` and record before/after disk usage.
5. Adopt only resources whose task ownership is confirmed.
6. Set `safety.dry_run = false` in the config after reviewing the audit, or pass
   `--force` to every `clean --apply` run in steps 6 and 7. `--force` applies
   only to the invocation that passes it. Without one of these, `clean --apply`
   exits with code 2 and writes no action journal.
7. Apply one manual sweep with `clean --apply` during a quiet period and review
   `actions.ndjson`.
8. For automatic cleanup, confirm `storage.auto_cleanup = true` and set
   `safety.dry_run = false` before enabling `t3-lifecycle.timer` (hourly,
   persistent, 5-minute jitter). The timer runs `auto`, which does not accept
   `--force`. For monitoring without automatic mutations, leave dry-run enabled
   or set `storage.auto_cleanup = false`.

The tool never restarts or signals T3 Code. The final T3 state check is not
atomic with a Docker command; opting in to stopping retired containers carries
an interruption risk if activity resumes concurrently.

## Rollback

```sh
systemctl disable --now t3-lifecycle.timer
rm -f /etc/systemd/system/t3-lifecycle.{service,timer}
systemctl daemon-reload
```

Removing `/opt/t3code/userdata/resource-lifecycle` discards reports and the
adoption registry; adopted resources then become unowned and are kept forever.
No T3 Code state is modified.

## Residual risks and follow-ups

- **Existing resources are unlabelled.** Adoption is manual by design. Until it
  is done, 1.25 GB of dangling volumes remain untouched.
- **Image adoption by ID is fragile.** A rebuilt tag gets a new image ID; the
  registry entry then no longer matches and `verify` reports it. This is safe
  (kept) but requires re-adoption.
- **Agent tooling still creates anonymous volumes.** The durable fix is for
  agent-created compose stacks to pass the labels above, or for the T3 compose
  wrapper to inject them. That is a follow-up outside this tool.
- **Systemd runs as root.** This is required for the Docker socket and root-owned
  caches. The code's deletion allowlist is the compensating control.
- **Playwright revision detection depends on active project manifests.** If a
  manifest cannot be read, the report does not infer that revisions are unused.
- **Tests use fake Docker inventory.** They cover policy and executor behavior
  but do not spin up a real daemon. The historical audit predates the stricter local peer check.
