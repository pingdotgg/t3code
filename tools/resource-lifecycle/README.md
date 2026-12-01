# t3-lifecycle

Ownership-aware storage and Docker resource lifecycle for T3 Code hosts.

T3 Code already cleans up its own worktrees, scratch folders, browser artifacts,
and logs. It does not manage Docker containers, anonymous volumes, images, the
BuildKit cache, or package-manager caches. On a small host those grow without
bound: agent-run compose stacks leave anonymous Postgres/Redis volumes behind,
every smoke build adds BuildKit layers, and `~/.npm` / `~/.cache/uv` /
`~/.cache/ms-playwright` only grow.

`t3-lifecycle` fills that gap. It is a host-level companion tool; it does not
modify the T3 Code server, its database, or its cleanup behavior.

## Safety invariants

These are enforced in code, not just documented:

- **Unowned Docker resources are never deleted.** No label and no adoption
  record means `kept`, always. `safety.allow_unowned` is rejected at config load.
- **No global prune.** `docker system prune --volumes`, `docker volume prune`,
  and `docker image prune` are never issued. The tool removes only resources it
  can name and has verified. The documented exception is the opt-in
  `docker builder prune` (BuildKit), which is host-wide and therefore only runs
  with verified T3 state, `safety.build_cache_prune` enabled, and the configured
  age/keep-storage limits.
- **Adoption is explicit and durable.** Labels on existing Docker containers and
  volumes cannot be changed in place, so pre-existing resources are registered
  in `registry.json` by an operator with `adopt --confirm`. Until then they are
  reported as unowned and left alone. Each record stores an identity fingerprint
  (Docker ID plus creation time where needed) so a recreated resource that reuses
  the same name cannot inherit the old adoption. Overwriting a record requires
  `--replace` and the identity must still match.
- **Ownership metadata must be complete.** A resource needs `managed=true`, the
  expected owner, a valid resource type, a task ID that exists in T3 state, and a
  lifecycle of `active` or `retired`. A missing task ID is never treated as a
  retired task. Only `retired` resources are cleanup-eligible; `active` means
  protected. Registry mutations take the same advisory lock as cleanup.
- **Live work is protected.** A running turn, pending request, or live provider
  session protects resources even when the thread is archived or deleted, as do
  activity within `recent_protection_hours`, dirty worktrees, attached volumes,
  running containers, and attached networks.
- **Fail closed.** If the T3 state database is missing, unreadable, or only
  partially read, the snapshot is marked unavailable and no T3-owned destructive
  action runs. There is no fallback to a stale snapshot. Likewise, if any Docker
  listing command fails, any inspect call fails, or any inspect response is
  malformed or omits a requested resource, the inventory is treated as
  incomplete and every Docker removal and prune action is disabled for that
  sweep.
- **Name-only and uncoordinated deletes are refused.** `docker volume rm` cannot
  be bound to the validated volume instance, and T3 path registration has no lock
  this tool can share, so volume and scratch removal stay report-only and require
  manual confirmation. Failing closed is preferred to deleting a same-name
  replacement or a newly referenced folder.
- **Unknown volume content is data.** A volume whose payload cannot be classified
  is treated like a database volume: longer retention plus the explicit
  `safety.allow_data_volume_removal` opt-in. Adoption with an empty role therefore
  cannot downgrade an unknown volume to ordinary seven-day retention.
- **Stopped does not mean disposable.** A database volume is not deleted because
  its container is stopped, and a missing worktree does not make its data
  disposable. Database/cache volumes also require
  `safety.allow_data_volume_removal = true` and a longer retention window.
- **Re-check before delete.** The executor re-reads Docker and T3 state
  immediately before each destructive Docker, worktree, or Playwright action,
  then revalidates the resource identity, ownership record, task
  retirement, volume attachment/classification, retention, and worktree
  reference/session state. A resource that changed or became active after
  planning is skipped. A running container that is stopped is re-inventoried and
  revalidated again before removal. Native package-manager cache commands
  (`npm`, `uv`, `pip`, `pnpm`, `yarn`, `corepack`) are an explicit exception:
  they run the external tool against the configured cache path and do not
  re-read T3 state; they remain behind the separate `[caches]` opt-in.
- **One sweep at a time.** An advisory file lock covers cleanup, `adopt`, and
  `release`, so registry updates cannot race a sweep.
- **Dry-run by default.** `safety.dry_run = true` ships on. `audit` never writes.
- **Failures are isolated.** One failed removal is recorded and the sweep
  continues. The T3 server is never restarted or signalled.

## What it manages

| Area | Policy |
| --- | --- |
| Worktrees | Reported only by default; T3 Code's built-in cleanup owns deletion. Optional `delete-orphans` removes only linked git worktrees that are clean and unreferenced past retention, after a final reference check and `git status`. |
| Scratch folders | Reported only. Automatic removal is disabled because T3 path registration cannot be coordinated, so a folder could become referenced between the final check and `rmtree`. |
| Containers | Managed, stopped, past retention, task retired, worktree clean. Running containers are always protected (`safety.protect_running_containers` cannot be disabled) unless `safety.stop_retired_running_containers = true`, which stops and re-checks before removal. |
| Networks | Managed, unused, past retention, task retired. |
| Volumes | Managed, unattached, task retired, past retention are reported as removal candidates, but automatic removal is disabled: `docker volume rm` takes a name only, so it cannot be bound to the validated volume instance. Remove confirmed volumes manually. DB/cache and unclassifiable volumes need the data-volume retention and extra opt-in. |
| Images | Managed, unused, past retention; removal only at aggressive/critical. |
| BuildKit cache | Native `docker builder prune` with an age filter and a keep-storage floor; routine and above, and only when `safety.build_cache_prune` is enabled. |
| npm | `npm cache verify` (native GC); `cache clean --force` is opt-in. |
| uv | `uv cache prune`; `uv cache clean` is opt-in. |
| pip | Only when installed and only at aggressive level. |
| Playwright | Keeps revisions referenced by active projects; removes unreferenced old revisions only at aggressive level. Unreadable manifests protect everything. |
| Corepack / pnpm / yarn | `pnpm store prune` routinely; Corepack/Yarn cleaning is opt-in/aggressive. |

## Thresholds

| Used | Level | Behavior |
| --- | --- | --- |
| < 70% | none | Report only |
| >= 70% | warning | Report and alert; no destructive action |
| >= 75% | routine | Native cache cleanup, BuildKit prune (when enabled), managed stopped-resource cleanup |
| >= 85% | aggressive | Adds old managed images, unreferenced Playwright revisions |
| >= 90% | critical | Shortest prune windows and critical alert |

Free space below `storage.min_free_gib` raises the level to at least routine.

## Install

Requirements: Python 3.11+, Docker CLI, and read access to the T3 state
database. Run as root on the host (Docker socket + root-owned caches), not
inside a container.

```sh
# from a checkout
pipx install .
# or
python3 -m pip install .

install -D -m 0644 config/resource-lifecycle.toml /etc/t3code/resource-lifecycle.toml
install -D -m 0644 deploy/t3-lifecycle.service /etc/systemd/system/t3-lifecycle.service
install -D -m 0644 deploy/t3-lifecycle.timer /etc/systemd/system/t3-lifecycle.timer
systemctl daemon-reload
```

For `pipx install .`, point the service `ExecStart` at the absolute path of the
pipx-installed console script (usually `~/.local/bin/t3-lifecycle` or
`/root/.local/bin/t3-lifecycle`). Do not copy the checkout launcher
`bin/t3-lifecycle` to `/usr/local/bin` for a pipx install: it resolves relative
to its own directory and invokes the system Python, which cannot import the pipx
environment. Copy that launcher only when you installed from a source checkout.

Do not enable the timer until the audit looks correct.

## Usage

```sh
# Read-only audit: what would happen, nothing is changed or written.
t3-lifecycle audit --base-dir /opt/t3code

# Machine-readable report
t3-lifecycle audit --json > audit.json

# Inventory only
t3-lifecycle inventory --base-dir /opt/t3code

# Explicit dry-run
t3-lifecycle clean --base-dir /opt/t3code

# Apply (requires safety.dry_run=false or --force)
t3-lifecycle clean --base-dir /opt/t3code --apply

# Timer entry point: only acts when a threshold is reached
t3-lifecycle auto --config /etc/t3code/resource-lifecycle.toml

# Latest report
t3-lifecycle show
```

Exit codes: `0` success, `1` one or more actions failed, `2` configuration
refused, `75` another sweep holds the lock.

Reports, journals, and the registry live in
`/opt/t3code/userdata/resource-lifecycle/` by default:

- `latest.json` — last applied report
- `reports/*.json` — last 200 reports
- `history.ndjson` — one summary line per run
- `actions.ndjson` — every removed/failed action with reason and bytes
- `registry.json` — explicit adoption records
- `cleanup.lock` — advisory lock

## Ownership labels

New resources should carry labels so they never need adoption:

```sh
t3-lifecycle labels --task-id thread-123 --role postgres --kind volume --format args
```

Compose example:

```yaml
services:
  postgres:
    image: postgres:16-alpine
    volumes:
      - pgdata:/var/lib/postgresql/data

volumes:
  pgdata:
    labels:
      io.t3code.managed: "true"
      io.t3code.owner: "t3code"
      io.t3code.task: "${T3_TASK_ID:?set T3_TASK_ID}"
      io.t3code.resource: "volume"
      io.t3code.role: "postgres"
      # Missing or invalid lifecycle metadata makes the volume ineligible. Start
      # active; retirement requires an explicit adoption-record lifecycle change
      # (Docker volume labels cannot be changed in place).
      io.t3code.state: "active"
```

Required labels: `io.t3code.managed=true`, `io.t3code.owner` (must match the
configured `labels.owner`, default `t3code`), `io.t3code.resource`,
`io.t3code.state` (`active` or `retired`), and `io.t3code.task`. The task ID must
match a T3 thread ID; a resource whose task is unknown is kept. A missing or
invalid lifecycle label is invalid metadata, not an implicit `active`. `role` should be
`postgres`, `redis`, `mysql`, `database`, or `data` for data volumes so the
stricter retention and extra opt-in apply. `created-at` is optional; Docker's
creation time is used when absent.

## Migrating an existing host

1. Run `audit` and read every `kept` volume reason.
2. Read-only inventory the dangling data volumes and identify which task they
   belong to. Do not assume a volume is disposable because it is dangling.
3. For each resource that is genuinely owned by a retired T3 task, register it:

   ```sh
   t3-lifecycle adopt volume <name> --task-id <thread-id> --role postgres \
     --lifecycle retired --confirm
   t3-lifecycle adopt container <name> --task-id <thread-id> \
     --lifecycle retired --confirm
   ```

   `adopt` only records ownership and refuses missing/unknown task IDs, active
   tasks marked `retired`, or overwriting an existing record without `--replace`.
   Adopt an active task as `active` (protected), then later re-run with
   `--lifecycle retired --replace --confirm` once T3 reports it retired. `verify`
   checks identities and metadata against the host afterwards.
4. Re-run `audit`. Retired adopted resources now appear with a retention decision.
5. Leave `allow_data_volume_removal = false` until the audit has shown correct
   decisions for at least one full retention window.
6. Flip `dry_run = false`, run `clean --apply` manually, then enable the timer.

Existing unlabelled resources that are not adopted stay reported forever. That
is intentional: there is no safe way to infer that an anonymous Postgres volume
is disposable.

## Rollback

Nothing in the tool modifies T3 Code state, so rollback is:

```sh
systemctl disable --now t3-lifecycle.timer
rm -f /etc/systemd/system/t3-lifecycle.{service,timer}
# optional: remove the state directory (reports/registry)
rm -rf /opt/t3code/userdata/resource-lifecycle
```

Resources already removed cannot be restored by the tool; that is why adoption
and dry-run are separate, explicit steps.

## Development

```sh
python3 -m unittest discover -s tests -v
```

The suite covers ownership/label round trips, registry persistence and locking,
unowned and anonymous volumes, live activity on archived/deleted threads,
fail-closed missing/partial state, complete ownership metadata, identity
revalidation for recreated resources, stopped and running-container cleanup,
PostgreSQL/Redis persistence, linked-worktree and reference checks for filesystem
deletion, orphan retention, dry-run, interruption re-checks, retention and
threshold boundaries, native cache policies, and failure recovery.
