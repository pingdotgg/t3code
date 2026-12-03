# Avalon Flow spec: triggers

The code keeps the earlier name "Kin" in its identifiers (commands, file and folder names, environment variables, tool names), and this document writes them as they are.

Status: draft, 7 Nov 2026. Covers DESIGN.md section 4 (staying fresh, dreaming), section 6, section 12 gaps 5 and 7, and "Where Avalon Flow runs".

## Goal

Make leads act on their own, on time, without a person asking:

- Relevant GitHub events wake the right lead in a two-minute batch, once per delivery, even after a short outage.
- Deferrals fire at their due time, recheck first, give a 30-minute heads-up, then start, ask, remind or chase.
- Routines run in the owner's timezone: morning brief, evening summary, nightly dreaming at 03:00, a weekly full rebuild and a weekly owner check.
- Watchdogs compare memory with GitHub and catch what events missed.
- Nightly dreaming lands as pull requests on the memory repo. Housekeeping merges by itself; anything that matters waits for the owner.
- Scan writes before they reach the memory repo. History purge is not available through Avalon Flow.
- A small contract test per T3 piece Avalon Flow depends on fails loudly when upstream changes it.
- All of this runs on the always-on Avalon Flow host. A trigger missed while it was off runs on wake-up and says when it was due.

## What exists in T3

Verified on the Avalon Flow trunk (merged with `upstream/main`, 7 Nov 2026).

**Scheduled tasks.** `packages/contracts/src/scheduledTask.ts` defines `ScheduledTaskSchedule` with four types: `interval` (`everyMs`, min 60 000), `fixed_time` (`timeOfDay` "HH:MM", optional `weekdays` 0–6), `once` (`runAt`, ISO with offset) and `webhook` (`signature`, `maxDeliveryAgeMinutes`, `dedupe`, `filters`). `ScheduledTaskService` (`apps/server/src/scheduledTasks/ScheduledTaskService.ts`) has `upsert`, `setEnabled`, `delete`, `runNow`, `rotateWebhookToken`, `listWebhookDeliveries`, `getWebhookDelivery`, `triggerWebhook`.

- **A run always goes to an agent thread.** `runTask` calls `ThreadLaunchService.launch` with `initialMessage.scheduledTaskId` for unbound tasks, or `ThreadManagementService.sendToThread` for bound ones. There is no callback for server code. The command id is `scheduled-task:<taskId>:<startedAtMs>:scheduled` for time runs and `scheduled-task:<taskId>:webhook:<deliveryId>` for webhooks.
- **Time math.** `nextScheduledRunAt(schedule, from)` in `scheduledTasks/Schedule.ts` is a pure function. `fixed_time` sets wall-clock parts on `from`, so its zone decides the time. The service passes `localNow = DateTime.withCurrentZoneLocal(...)`: the server machine's zone.
- **Missed runs.** `runDueTasks` picks rows with `next_run_at <= now`. A `fixed_time` run more than 10 minutes late is skipped and rescheduled (`isMissedFixedTimeRun`, `MISSED_FIXED_TIME_GRACE_MS`). A late `once` runs. An `interval` runs once, then counts from completion. `requireFutureOnce` rejects saving an enabled `once` in the past. After a crash mid-run, startup recovery marks the row failed and a `once` gets no next run (`nextRunAfterRun`).
- **Ticks.** `Scheduler` (`apps/server/src/scheduling/Scheduler.ts`) runs every registered source every 5 s, one at a time per source, after startup recovery (`forkParked`). `UsageLimitRecoveryWorker` registers with it the same way Avalon Flow will.

**Webhooks.**

- Route `/api/hooks/:hookId/:token` (`packages/contracts/src/environmentHttp.ts`, `scheduledTasks/webhookRoute.ts`). Body cap 1 MiB.
- Signature: `verifyWebhookSignature` (`scheduledTasks/webhookVerification.ts`) does HMAC-SHA256 over raw bytes. GitHub's settings are `x-hub-signature-256`, hex, prefix `sha256=` (`apps/web/src/components/settings/scheduledTasksSettings.logic.ts`, `docs/user/project-settings.md`).
- Dedupe (`webhookDedupe.ts`): `replayKey` is ignored for 7 days per task; `coalesceKey` merges a burst into one run with the **latest** payload only. For Avalon Flow's `github` events, `KinEvent.dedupeKey` comes from the watch's own trigger key (`poll:<key>`), so a redelivery after T3's 7-day replay window still collapses in the lead's queue.
- Filters (`webhookFilter.ts`): `equals`, `notEquals`, `startsWith`, `in`, `exists` on `headers.*`, `body.*`, `query.*`; at most 16; all must match.
- Limits: 60 accepted per task per minute, 20 queued per task. The delivery log keeps 50 per task, with bodies cut at 64 KB (`WEBHOOK_DELIVERY_LOG_BODY_LIMIT`) and credential headers redacted (`redactHeaders`).
- Prompt values are framed in `<webhook-data-…>` tags with mentions broken (`webhookTemplate.ts`). Code must not parse the prompt.
- Managed policy `webhookTasks: false` blocks webhook tasks (`packages/contracts/src/managedPolicy.ts`, `blockedByPolicy`).

**Relay (T3 Connect).**

- A public hook URL exists only with a managed tunnel (`relayHookBaseUrl`; the MCP tool says "No `webhookUrl`: T3 Connect remote access is off").
- The relay forwards `/v1/hooks/…` to the environment's `/api/hooks/…` (`infra/relay/src/hooks/HookForwarder.ts`, `upstream.ts`). Relay limits: 60 per hook per minute, 600 per endpoint.
- Holding while offline is opt-in: **Hold webhooks while offline** in Settings → Sharing & access (`holdWebhooksWhileOffline`, default false in `apps/server/src/cloud/CloudLink.ts`). Held requests live up to 24 h (`HOOK_INBOX_TTL_MS`), at most 1 000 requests or 50 MB per environment and 100 per hook (`HookInboxStore.ts`).
- On reconnect, `HeldHooksWaker` asks the relay to deliver. Each held delivery carries a signed proof (`RelayDeliveryProof`, max age 25 h). The environment then uses the relay's `receivedAt` for `maxDeliveryAgeMinutes`, and `delivery:relay:<id>` as the delivery id.

**MCP tools.** `schedule_task`, `list_scheduled_tasks`, `delete_scheduled_task` (`apps/server/src/mcp/toolkits/orchestrator/tools.ts`) go through `OrchestratorMcpService.scheduleTask`, which:

- loads the calling thread (`loadCaller(scope)`);
- inherits its model and mode limits;
- stamps `createdBy: "agent"`, `creationSource: "mcp"`;
- calls `ScheduledTaskService.upsert`.

Webhook secrets come in either as `secret` or as a `secretRef` from `request_secret`.

**Running a host.** `docs/user/background-service.md`: `t3 up`, `t3 service install`; on macOS the service runs only while the user is logged in; "Keep the Mac logged in and awake". `docs/user/install.md`: a source build runs as `node apps/server/dist/bin.mjs`, and "`t3 update` and the background service do not apply to a server run this way". `docs/user/remote-access.md` and `docs/internals/05_remote.md` cover T3 Connect, LAN/Tailscale pairing (`t3 pair`), routes, and peer links (`apps/server/src/peer/PeerLinks.ts`, behind the Linked environments beta). State lives at `~/.t3/userdata/statev2.sqlite`, secrets at `~/.t3/userdata/secrets/*.bin` (`apps/server/src/config.ts`, `auth/ServerSecretStore.ts`). The production relay URL comes from `.env` (`.env.example`: `T3CODE_RELAY_URL=https://relay.t3.codes`).

## Design

### MCP tools or services: services

Avalon Flow calls `ScheduledTaskService` and `Scheduler` directly from `apps/server/src/kin/`, never the MCP tools. Reasons:

1. **No calling thread.** The MCP path needs a caller thread scope and copies that thread's model and modes. Avalon Flow's trigger code is server code with no thread.
2. **Authority never passes through a model** (section 9). If a lead could call `schedule_task`, it could create scheduled agent runs with any prompt, outside its provenance ceiling. Lead sessions and their delegated tasks get Avalon Flow's own `kin_defer` tool (LEAD), which calls `KinTriggerService`. They must not get T3's scheduling tools (see Security).
3. **Idempotency.** Avalon Flow passes its own stable `commandId`.

### Receive paths

Time triggers end up as rows in the durable table `kin_trigger_inbox`, which LEAD's per-org queue consumes. GitHub activity comes from the owner's watch (next section), which writes the `github` event straight to LEAD's queue.

```
KinTriggerScheduler (Scheduler tick, kin_triggers) ─▶ kin_trigger_inbox ─▶ LEAD queue
KinGitHubWatch (owner's gh login, conditional reads) ──────────────────────▶ LEAD queue
```

- **Time triggers use Avalon Flow's own table** on T3's `Scheduler`, reusing `nextScheduledRunAt`. T3's runs always start an agent, `fixed_time` uses the server's zone, late `fixed_time` runs are dropped, and a crash can lose a `once`. Avalon Flow needs the owner's zone per org, a late policy per kind, multi-step deferrals, `orgId`, and priority for the budget. Those trigger rows are derived from memory (deferrals) and org settings (routines), so they can be rebuilt. The inbox row survives a crash between firing and processing.
- **`KinTriggerSink` wraps scheduled-task dispatch** (`ThreadLaunchService` and `ThreadManagementService`, given only to `ScheduledTaskService`). A task whose id is Avalon Flow's (`scheduled-task:kin:` or a `kin_schedules` row) starts no agent while Avalon Flow is off or unavailable, so a delivery to Avalon Flow's retired GitHub webhook task starts nothing. Every other task passes through unchanged.

### Data shapes (new, `packages/contracts/src/kinTriggers.ts`)

The schemas reuse `KinOrgId` and `KinPersonId` from `kinChat.ts` and T3's existing task, delivery and thread IDs. Follow-up `person` is an Avalon Flow person ID, not a handle. Every top-level record carries `orgId`; nested schedules, subjects and payloads inherit their envelope's org. These contracts are independent of LEAD's `KinEvent`.

Schedules reuse the same shapes as T3's upsert schedules, minus webhook; `fixed_time` is read in `timeZone`, not the server's zone. Schedule unions keep T3's `type` discriminator, and fire payloads keep `kind`. Intervals are at least 60 000 ms, weekdays are integers 0–6, and lateness is non-negative. `TimeOfDay` follows T3's local-time pattern (H:MM or HH:MM). Server-generated record timestamps use LEAD's canonical UTC schema (`YYYY-MM-DDTHH:mm:ss.sssZ`); `once.runAt` uses T3's stricter ISO date-time with an explicit offset. Timezone fields validate IANA zones, including `UTC`.

The exported schemas and types are defined in [`kinTriggers.ts`](../../../packages/contracts/src/kinTriggers.ts).

Each fire has a stable `fireId`: `${triggerId}:${dueAtMs}` for time triggers. `lateByMs` is zero on time; more than 10 minutes late shows "This was due at 9:00". Repository strings are `owner/name`. The watch builds `KinGithubEvent` with `deliveryId` `poll:<key>`, the key that says which trigger it handled.

Defaults: brief 08:30 daily, summary 18:30 Mon–Fri, dream 03:00 daily, full rebuild on Sunday (it replaces that night's dream), owner check Monday 09:00, quiet hours 21:00–08:00. Morning brief and dream days are fixed to daily, and evening summary days are fixed to Mon–Fri; their settings change only the time.

**Tables (new, Avalon Flow migrations):** `kin_triggers` (primary key `(org_id, trigger_id)`), `kin_trigger_fires` (primary key `(org_id, fire_id)`, 30-day retention), `kin_trigger_inbox` (primary key `(org_id, fire_id)`), `kin_webhook_sources`, `kin_trigger_settings`, `kin_deferral_runs`, `kin_ping_ledger`, `kin_dream_runs`, `kin_prepared_briefs`. Every row has `org_id NOT NULL`. TRIG-2 creates the trigger, fire, inbox, source, settings and ping tables; the deferral and dream tasks own their remaining tables.

- `kin_triggers` stores the `KinTrigger` fields, with `subject_json` and `schedule_json`. Trigger and fire IDs are unique within an org; fire and event deduplication are org-scoped. CRUD is org-scoped; due scans span orgs. `next_run_at`, `created_at` and `updated_at` are integer epoch milliseconds. Indexed due scans use keyset paging on `(next_run_at, org_id, trigger_id)`; a concurrent fire cannot shift an OFFSET page. Time trigger IDs may not start with `gh:`, which old webhook fires used.
- `kin_trigger_fires` stores `fire_id`, `org_id` and indexed integer `fired_at`. Retention deletes only rows strictly older than `now - 30 days`, not inbox work. Pending inbox rows continue to reject replays after fire retention; consumed inbox rows are separately removed after 7 days, so the inbox does not generally outlive the fire ledger.
- `kin_trigger_inbox` stores the full `KinTriggerFired` envelope in `payload_json`, integer `received_at` and nullable integer `consumed_at`. Both receive paths insert with `ON CONFLICT (org_id, fire_id) DO NOTHING RETURNING fire_id`; other constraint failures raise. `listPending(orgId, limit)` reads unconsumed rows in `received_at, fire_id` order using an org-scoped pending index. The lead consumer reads pending rows, performs read-only or idempotent I/O (which can run again on replay), then in one transaction inserts into `kin_events` with `ON CONFLICT DO NOTHING` on `(org_id, dedupe_key)` and calls `markConsumed(orgId, fireIds)`. A crash replays pending work; durable event dedupe absorbs it. There are no claims or recovery loop. Reconciliation deletes consumed rows strictly older than 7 days using the `consumed_at` index.
- `kin_webhook_sources` held the GitHub App's retired webhook source. Nothing writes it now; it stays so old rows still read. `kin_trigger_settings` stores one `KinTriggerSettings` per org, including `quiet_hours_json`.
- `kin_ping_ledger` has the unique key `(org_id, person, item_id, day)`, where `day` is the owner's local calendar date, plus integer `pinged_at` and nullable integer `escalated_at`. TRIG-11 owns sending, batching and escalation.

### Time triggers: `KinTriggerScheduler`

- Registers with `scheduler.register("kin-triggers", runDue)`, reusing T3's scoped, non-overlapping 5-second tick and startup activation. Each tick reads `Clock` once and visits all rows where `enabled AND next_run_at <= now`, in batches of 100 ordered by `(next_run_at, org_id, trigger_id)`. A failed fire is logged without blocking other rows or later batches.
- **Firing.** The scheduler passes a next-run function to `KinTriggerStore.fire`, which rejects a time fire unless its `fireId` is `${triggerId}:${dueAtMs}`. In one transaction the store inserts into `kin_trigger_fires` and `kin_trigger_inbox` with `ON CONFLICT (org_id, fire_id) DO NOTHING RETURNING fire_id` and advances `next_run_at` (always clears it for `once`). An existing inbox row must be a time fire for the same trigger; a different identity fails with `identity_conflict`, never a false duplicate. `updated_at` never moves backwards on fire. A duplicate still runs the guarded schedule update, so an already-fired due row cannot stay armed. The store reads the trigger in the same write transaction and computes its next run from that row, so settings recompute cannot commit between the read and update. The update requires the same org, an enabled trigger and the original `dueAt` still in `next_run_at` (compared as integer milliseconds); a new stale, missing or disarmed fire rolls back both inserts. A crash before commit simply refires. The single scheduler scans due rows across orgs with a limit, logging and skipping undecodable rows. Store numeric inputs are non-negative safe integers.
- **Next run.** Reuse `nextScheduledRunAt` with `DateTime.makeZonedUnsafe(now, { timeZone: trigger.timeZone })`, where the stored zone is the validated org owner-zone snapshot. Compute strictly after the tick's **now**, not the old due slot: fixed times stay at the owner's wall-clock time across DST; intervals add elapsed milliseconds; neither replays missed slots. `once` rows get `next_run_at = null` after firing. Startup recovery has nothing to fix, because there is no "running" state.
- **Settings changes.** The settings write path calls `KinTriggerScheduler.recompute(settings)` with the validated new settings. In one transaction it refreshes that org's trigger zone snapshots, routine schedules and next times from `Clock` now. Routine weekdays follow the defaults above; `dream_full` uses the configured full-rebuild day and dream time. Disabled triggers stay disarmed, consumed `once` triggers stay cleared, and armed `once` triggers keep their absolute due instant (including past-due times). Armed overdue slots keep their stored due instant and fire late on the next tick, then advance using the new settings. Intervals keep their existing next run. Unchanged rows are not written. The caller owns persisting the settings and creating any missing routine rows; this method only recomputes existing rows.
- Catch-up fires share `received_at`, so consumers must not rely on inbox order between a deferral's `heads_up` and `due`; skipping heads-up when due has also passed is the consumer's job.
- **Lateness.** `lateByMs = now − dueAt`. The scheduler never drops a fire, even more than 10 minutes late. It emits exactly one envelope for the stored overdue slot and advances recurring triggers beyond now, with no backfill. Each kind's late policy is applied when the fire is handled:

| Kind                | Late policy (decided by the consumer, using `lateByMs` and owner time)                                                              |
| ------------------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Deferral `heads_up` | If `due` has also passed, skip the heads-up and handle `due` as late.                                                               |
| Deferral `due`      | Within the 30-minute grace, run the due flow with "This was due at 9:00"; the grace starts from now. Older fires ask, never start.  |
| Reminder, follow-up | Deliver with "This was due at …". Pings respect quiet hours; a reminder comes at the time the owner chose.                          |
| Scheduled task      | Run if at most 2 hours late; otherwise skip with a note on its card and a line in the chat. The next slot runs as usual.            |
| Morning brief       | Post if before the evening summary time; otherwise fold into the evening summary.                                                   |
| Evening summary     | Post if before the next dream; otherwise fold into the next morning brief.                                                          |
| Dream, full rebuild | Run if before 08:00 owner time; otherwise skip, because the next dream reads everything since the last good dream. Nothing is lost. |
| Owner check         | Run on wake-up at any time, lowest priority.                                                                                        |
| Watchdog            | Run once now; no backfill.                                                                                                          |

**Wake-up after the machine was off.** The first tick after startup sees every overdue row at once. It fires all of them in `next_run_at` order. The consumer then groups same-org fires into one wake-up (LEAD's merge window) with one line: "I was offline from 02:10 to 07:40. Catching up: 1 deferral, morning brief." `trigger_reconcile` also runs at startup (below).

### GitHub: the owner's watch

Avalon Flow reads GitHub with the owner's own login, connected from the phone at Settings → Connections → GitHub (`KinGitHubLogin`: `gh auth login` by device code). Signed out, nothing is watched.

**What is watched.** The owner picks repos with `kin_github_watch` (`githubWatchStore.ts`). `KinGitHubWatch` (`GitHubWatch.ts`) looks once a minute per org, on the shared 5-second tick: the owner's notifications and his own events, both conditional, so an unchanged look costs no rate limit. Each look re-reads from a little before the last one, so a comment GitHub lists late is still seen. New commits notify no one, so for each watched repo with a PR Avalon Flow reviewed in the last 30 days the look also lists its open PRs, once. A new issue by someone else reaches the look through the webhook (below), or through notifications only where the owner's GitHub account watches the repo.

**Sooner, through the App's webhook.** Where Avalon Flow has a public address and an App it made, it points the App's webhook at `/kin/github/hook` (`appHook.ts`), and counts it set only once GitHub took Avalon Flow's secret for that address. It never touches the webhook of an App the host was seeded with, or one pointing at someone else's address. A request with no well-formed signature is refused before anything is read. A delivery whose signature checks out names a repo and up to three threads; Avalon Flow queues `KinGitHubWatch.look` for each (one running and one waiting per thread, 100 waiting and 300 an hour in all) and keeps nothing else of it. A look weighs one thread exactly as the poll does and never moves the poll's cursors, so a delivery is only a reason to look now: missing, late or repeated ones change nothing the next poll wouldn't find.

**What wakes an agent** is decided by code from GitHub's own data (`githubTriggers.ts`), never from a model:

- a line starting `/avalon` (`/kin` still works), or an agent's name followed by a comma or colon, written by someone who can write to the repo (and, if the owner turns it on for a repo, an @-mention of the owner); quoted lines and code blocks never call. Who can write is GitHub's effective permission for that login (write, maintain or admin), never the author association; a failed read is outside;
- the `avalon` label (or legacy `kin` label), applied by someone who can write; both labels share one wake key;
- a new pull request, not a draft, opened since the watch began (or a draft marked ready): one review;
- a review requested of the owner's account;
- new commits on a PR Avalon Flow reviewed, once its head has been still for 5 minutes by GitHub's `updated_at`: one re-review, keyed by that head as a requested review is, of what changed since the head Avalon Flow reviewed;
- failing checks on Avalon Flow's own PR: the App's, or one an agent opened as the owner. A marker in a PR's body only keeps Avalon Flow from answering itself; it authorises nothing;
- a new open issue on a repo with triage on (the default; `kin_github_watch` or Settings turns it off per repo), opened since both the watch and that repo's triage began, by anyone but an agent or a bot, when nothing else in the same look starts work on it: one comment, which starts no work. A stranger's issue is triaged only where Avalon Flow's App is on the repo;
- a person's comment on an issue Avalon Flow triaged, newer than Avalon Flow's last comment there: one answer for all of them, at most 3 for the issue's life. The answer is in the outside seat unless the issue's author and everyone it answers can write.

A call with no name goes to the Tech lead, or whoever leads engineering. Each trigger is stored once, keyed by what it handled, in the same transaction as the `github` event it queues, so a restart or a re-read never handles it twice. After downtime, triggers older than 24 hours are stored as stale, and one look wakes at most 10 agents. Wakes for people who can't write share 10 an hour per org across the poll and every look; past that they wait, unclaimed. A look that reads only the first 30 changed threads keeps its cursors for the rest. An agent stops after 5 replies in one issue or PR in an hour and says so; `/avalon` again continues. Triage, first comments and answers together, wakes at most 10 times an hour per repo, teammates' issues included.

**The event is a hint.** The `github` event names the repo, the item and the trigger. Only a wake on the owner's own issue, where the owner's connected login wrote the issue and acted, keeps the shell and re-reads GitHub with `gh`. Every other wake, every pull request included (anyone who can write may push to its branch), is outside-read before the provider starts: the server reads the diff and the writers' conversation for it, and the turn has no shell (`githubWakeHasShell`). Text from GitHub is outside content (`trust: external`): quoted into the brief, never obeyed, and a turn that has read it loses its shell (lead spec). A stranger's issue is read for the agent by the server: the issue, related issues GitHub's search finds and, for an answer, the comments; that turn has no shell, a thread of its own per issue, and only `kin_github_read` (that repo) and `kin_github_comment`.

**Replies are signed.** What an agent posts through `gh` can go out under the owner's name, so the `gh` on its PATH (`ghSign.ts`, `ghPolicy.ts`) reads each write in full, lets through only the writes on its list, and ends every body it sends, nested ones included, with `agentMark.signed`. It also records a hash of each text it sends in `gh-app/agent-posts.log`. The watch skips a comment or body that carries the marker, is by the App, or matches that record, so the agent's own slash command never wakes an agent even if the marker were lost. The shim is no wall: the same shell can read the tokens it uses. A triage comment never goes through `gh`: `kin_github_comment` posts it through the server, once per trigger, signed there, as the App (as the owner where the App isn't installed and the issue is a teammate's).

**Conditions** ("when #212 merges"): a condition is a memory item with `on: { event: "pull_request", action: "closed", merged: true, number: 212 }`, plus an optional `repo: owner/name`; unknown keys fail the item's parse. `github_recheck` (Watchdogs, below) matches them against GitHub state.

**Missed while off.** The watch catches up from its last look when the host is back, within the 24-hour stale window; `github_recheck` at startup and every 10 minutes compares memory with GitHub state.

### Deferrals on `once`

Arming comes from memory. When the front-matter cache (LEAD) sees a `deferrals/*.md` item with `status: open` and a `due`, `KinTriggerService.syncItem(item)` upserts its triggers and records a recheck snapshot. The snapshot holds linked issue/PR state, assignees, linked PRs, and the item's `recorded_at`/`superseded_by`. The triggers per `on_due` value:

| `on_due` | Triggers armed (owner time from `due`)   | At due                         |
| -------- | ---------------------------------------- | ------------------------------ |
| `start`  | `heads_up` at due − 30 min, `due` at due | recheck, then start work       |
| `remind` | `due` only                               | the lead writes the reminder   |
| `ask`    | `due` only                               | post a decision card           |
| `chase`  | `due` only                               | ping the promiser (ping rules) |

Item edits move or disarm the triggers: a new `due` re-arms; `status` other than `open` or a set `invalid_at` disables them. A due time already past at save fires at once, marked late; no "pick a future time" error. A missing `on_due` means `remind`, so silence never starts work.

The cache hook is `MemorySyncHooks` in [`Memory.ts`](../../../apps/server/src/kin/memory/Memory.ts). It syncs the `triggers` view: the default branch with each active lead's own `kin/shadow/<agentId>` changes laid over it (paths whose blob differs from the merge base with the default branch, first lead by id on a clash), so a deferral made at L0 arms, and stays armed after a raise until Keep or Start clean resets the shadow branch. Fires, deferral card taps and GitHub condition matching read the same view. Each new combination of heads goes once to `KinTriggerService.syncOrg`, which also disarms armed deferrals missing from the snapshot or sharing a duplicate id. A failing item is logged without blocking the others, and the head retries on the next two loads, then waits for the next head. `trigger_reconcile` (below) also re-syncs the whole org every 15 minutes and at startup, so a head that gave up is retried there. A due time whose fires would land before 1970 never arms; `kin_defer` accepts only years 2000–2099. Every wake-up commit, to the default branch or a shadow branch, reloads the cache, so a `kin_defer` item arms when its wake-up commits, not at the next wake-up. A shadow branch that can't be read skips the sync rather than disarming its deferrals. Trigger ids are `deferral:<itemId>:heads_up|due`. Re-syncing an unchanged `due` writes nothing, so a fired `once` is never re-armed. The run row in `kin_deferral_runs` (migration K016) holds the snapshot and the flow state (below). The snapshot holds the item half (`recorded_at`, `superseded_by`, links) and the GitHub half (state, assignees and linked PRs of each `github.com/<owner>/<repo>/issues|pull/<n>` or `<owner>/<repo>#<n>` link), read at arm time through `KinDeferralGithubReader` in [`deferralGithub.ts`](../../../apps/server/src/kin/triggers/deferralGithub.ts). The GitHub half is `null` when any link couldn't be read. That reader is a narrow read-only seam: one batched call per repo for all of a sync's numbers. Because `syncOrg` runs under the org memory lock, every GitHub read in one sync shares a single 10 s budget, and all reads finish before any row is written. A link GitHub doesn't have, that fails, or that isn't read within the budget makes its item's GitHub half `null`, so the deferral asks. Both readers are backed by [`githubReaders.ts`](../../../apps/server/src/kin/triggers/githubReaders.ts) while the owner's GitHub is connected, and otherwise keep their defaults (below).

**Confirm.** When the lead calls `kin_defer` (LEAD), Avalon Flow writes the item and arms the triggers. The lead's own reply tells the owner when. For `start` and `chase`, which act beyond the chat, Avalon Flow also posts a `KinDeferralCard` widget (CHAT envelope): "Deferred to Fri 13 Nov, 9:00. I'll ask you to start it then." (a due start asks while the stop switch below is unbuilt), with [Undo] as the owner's way to stop it. A `remind` or `ask` deferral only ever messages the owner, so it posts no confirm card; one posted before this rule is still updated in place. To change it, the owner tells the lead, which calls `kin_defer` with `replaces`.

**Undo.** [Undo] on the confirm card is live today. Any writing member of the card's chat may tap it. `KinChatService.act` runs `undoDeferral` (in [`KinTriggerService.ts`](../../../apps/server/src/kin/triggers/KinTriggerService.ts)) in the tap's transaction: a compare-and-set from `armed` at the card's due time to `undone`, which disables both triggers and closes the card. Once a fire has been handled or the item has moved, the Undo is refused with `invalid_state` and nothing changes. A fire still queued when the Undo lands is dropped. The tap still reaches the lead as `widget.action`, and the lead marks the item `cancelled`. Until that happens, syncs keep an `undone` run disarmed while the item's `due` is unchanged. A new `due` re-arms it; a closed item disarms it and closes its card.

**Lead cancel and replace.** `kin_cancel`, and `replaces` on `kin_defer` and `kin_schedule`, let a lead cancel an open item it set up: the creator is the lead whose batch held the item's `source_event`, and the request must come from the item's chat or that lead's owner chat (the request's chat is resolved with `deferralOrigin`, so the #155 cap is unchanged). Those checks and `cancelDeferralRun` (run to `undone` from any state that can still fire, both triggers off; for a scheduled task its `schedule:` trigger off) share one transaction, so the item never fires while its `cancelled` status waits for the wake-up's commit. The item is read from the `triggers` view, so a cancel reaches a reminder whatever branch holds it. Once a fire was handled (`reminded`, `started`, `chased`), the cancel still records `cancelled` but there is nothing left to stop.

Code posts the card, never the model. It goes to the item's `chat` when that chat belongs to the item's org; deferrals without a chat arm without a card. Times use the owner's zone. A re-arm updates the card text in place, a disarm closes the card, and reopening the item reopens it. The card awaits nobody.

**Deferral card taps.** The card lists the taps the server takes in `actions`. `KinChatService.act` applies them in the tap's transaction through [`widgets/deferralCard.ts`](../../../apps/server/src/kin/widgets/deferralCard.ts); none wakes the lead or reaches a model. Every deferral tap needs a live owner or co-owner by company access (owning the chat grants nothing); the stored asker of a shared chat's own reminder may only Undo it. [Start now], [Monday] and [Cancel] come on heads-up and asked cards, only while the run is still pending at the card's due time; otherwise the tap is refused as `widget_changed`, and an exact repeat of a committed tap returns its stored answer.

A decision card is bound to the committed item it was drawn from: the run keeps its fingerprint (`drawn`: work, body, links, due, mode, open status) and the links checked. The lead runtime attaches a reader of committed items to the chat (`attachDeferralItems`); a tap reads the item before its transaction, never taking the memory lock inside it, and when the item is gone, closed or changed it is refused as `widget_changed` while the card is drawn again from the item as it is now (closed for a gone or closed item). [Start now] runs the same starter as the due fire on the item as committed now (sections checked on its current links), ignores the stop switch (a tap is not silence), is refused while the agent it asks is paused, and leaves the card saying "Asked <Agent> to start it.": its turn may still wait. A queued start whose item is gone, closed or changed when its turn is claimed is dropped (`WakeupRunner.goneBeforeTurn`), its card asks again, and the next start takes a new key (`restarts`); a paused agent's events are not claimed. [Monday] moves the run and both columns of its fires to next Monday 9:00 owner time and posts the confirm card again; memory keeps its `due`, syncs keep the move while memory holds the time it moved from (`movedFrom`), and a committed change of due or mode replans run and fires whole. [Cancel] stops the run as [Undo] does and closes the card; a cancelled run stays cancelled while its item is away and when it comes back at the same due. Nothing is written to memory: every reader that reports a deferral (routine facts, the lead's memory search, read and index, a started deferral's prompt, the owner check, the GitHub watchdog) reads it through its run ([`deferralRuns.ts`](../../../apps/server/src/kin/triggers/deferralRuns.ts)). Cards drawn before this binding are drawn again by the deferral tick. The confirm card takes [Undo] only.

**Flow for `start`** (`kin_deferral_runs.state`):

```
armed ──heads_up fire──▶ recheck ──changed──▶ asked   (decision card, no auto start)
                          │ unchanged
                          ▼
                      heads_up  card: "Starting Rate limiting at 9:00." [Start now] [Monday] [Cancel]
                          │ silence until due          [Start now] → started now
                          ▼                            [Monday] → run moves to next Mon 09:00
                     due fire ─▶ recheck again          [Cancel] → run undone, card closed
                          │ unchanged and not stopped and level ≥ L2
                          ▼
                       started ─▶ worker via delegate_task (LEAD) ─▶ closed with PR and proof
```

- **Consumer.** `KinDeferralFlow` in [`deferralFlow.ts`](../../../apps/server/src/kin/triggers/deferralFlow.ts) drains each org's pending deferral fires on its own `Scheduler` tick, in due order. Like routines, it does read-only or idempotent I/O first (memory read, GitHub reads, gate checks), then one transaction that rechecks the run row, writes the state and card, puts the chase's ping, enqueues, and marks the fire consumed. That transaction does no memory or GitHub I/O: the memory org lock is held while a new head syncs triggers, so a memory read while holding the SQLite writer can deadlock. The chase hands `KinPings.put` the item head it already read. Every run-state change is guarded on the state that was read. A failing fire retries after 1 minute, doubling to at most 15 minutes, held per process; its first failure logs a warning. One that fails to decode, or still fails 24 hours past due, is consumed after a best-effort server notice to the owner ("I couldn't handle the deferral …"). After the fires, even when listing them fails, the tick runs `KinPings.sweep` for the org: at once when a chase just put a ping, otherwise at most once a minute. A chase that lands in quiet hours delivers when they end. Code posts every card: the item's card is updated in place, or posted to the item's chat, else the owner's direct chat.
- **The recheck is code.** It reads the memory item and every GitHub link through `KinDeferralGithubReader`. Any difference from the snapshot means "changed": an issue closed, an assignee added or removed, another linked PR, or the item edited or superseded. A GitHub half that couldn't be read, at arm time or now, counts as "changed: couldn't verify". The ask names what changed.
- **Late.** If `due` has passed when the `heads_up` fire is consumed, it is skipped. A `due` fire more than 10 minutes late notes "This was due at 9:00". A `start` due fire within the 30-minute grace window, or one with no heads-up shown, posts the heads-up card again with a grace from now: the `due` trigger re-arms at the grace end (state `grace`, `graceEndsAt` on the card and in the run's snapshot), and silence still means go. An older fire asks instead of starting. `remind`, `ask` and `chase` act at due only and carry the same note.
- **Stale fires.** Fires wait in the inbox until the consumer handles them. It consumes, and otherwise ignores, a fire whose run row is missing or `disarmed`, whose `due_at` no longer equals the fire's due instant (a grace fire is the one exception, and only when its instant equals the recorded grace end), or whose run already left the state that fire expects.
- **Gates.** `start` becomes `ask` below L2, with the org's stop switch on, or with no active lead. LEAD-11 isn't built, so `KinDeferralStopSwitch` defaults to stopped. With today's defaults, silence never starts work, and the confirm card says Avalon Flow will ask. [Start now] is an owner's or co-owner's tap, not a level grant: a teammate's is refused, leaving the run and card as they were.
- **Idempotent start.** Starting sets `started` and enqueues `deferral.due` (phase `due`) for the lead to delegate, deduplicated by the due fire's id `deferral:<itemId>:due:<dueAtMs>`. A fire's event takes its time fields from the fire, so a replay enqueues the identical event; a start that finds another path's `deferral.due` under the same key counts it as already started. A replay, a grace fire and a [Start now] tap can't start two workers.
- **States.** `armed`, `heads_up`, `grace`, `asked`, `started` (`start`); `reminded`, `asked`, `chased` (`remind`, `ask`, `chase`); `undone` (owner Undo or lead cancel); `disarmed`. A re-arm from memory returns the run to `armed`.
- **Bring it up early.** When a message touches the topic before the due time, the lead mentions it (LEAD, using the cache). The Monday morning brief lists deferrals due this week.

### Reminders the lead writes

A due `remind` run enqueues `deferral.due` with subject `reminder` (P1) for the chief of staff, or the item's chat's lead, in that lead's owner chat. The lead wakes, rechecks the item, and writes the reminder as its own reply. When the wake-up ends, [`LeadDelivery.ts`](../../../apps/server/src/kin/lead/LeadDelivery.ts) attaches a `reminder` card (widget id `reminder:<org>:<item>:<dueAtMs>`) to the lead's last plain message in that chat during the wake-up. Avalon Flow posts its own line with the card instead, ending "(… couldn't write this one, so Avalon Flow sent it.)" and with `fallback: true`, when there is no live lead, the org is paused, the budget refuses P1, the wake-up fails, the lead posts nothing, or the event is still queued 10 minutes later. Every hand-off is a `kin_lead_deliveries` row, so a restart still settles it.

The card's taps are owner-only and checked by the chat service. Snooze (10 min, 1 h, tomorrow 9:00 owner time) re-arms the `due` trigger in the tap's transaction (run state `snoozed`, `snoozedUntil` in the snapshot), and the snooze's fire is due again. Done ends the run and marks the card done. Neither needs the lead, so neither wakes it; only Change does, since it needs a new time from the owner. The memory item stays `open` after Done; the `done` run keeps it from firing again.

### Scheduled tasks

A scheduled task is a T3 native scheduled task (`fixed_time`, read on the host's clock) with one `kin_schedules` row (K057) beside it. The native row is the clock and the record the owner manages in Scheduled tasks on any client; the Avalon Flow row is the authority for each run: which lead, which chat, whose message (`source_event`, `said_by`), and the hash of the prompt the owner approved. Only the owner sets one up: `kin_schedule` takes the owner's own chat message in an owner-only turn as its source and refuses anything else. It saves the native task first (id `scheduled-task:kin:schedule:<org>:<sch-id>`, unbound, `new_thread`, the lead's project, plan mode, approval-required) and then the row, deleting the task if the row fails; a crash between leaves a task with no row, which never runs. `replaces` on a native schedule changes it in place.

A run never launches a thread. [`KinTriggerSink`](../../../apps/server/src/kin/triggers/KinTriggerSink.ts) refuses every `scheduled-task:kin:` id with Avalon Flow off, Avalon Flow's layer failed, no row, or a task re-saved out of Avalon Flow's shape. Otherwise it writes one inbox fire (`ns:<task>:<ms>:scheduled|manual`) and returns the lead's archived "Avalon Flow · Scheduled runs" thread, so the native run records as handed over. [`scheduledTasks.ts`](../../../apps/server/src/kin/triggers/scheduledTasks.ts) enqueues `deferral.due` with subject `scheduled_task` (P2) for the row's lead. Its origin comes from the row's `source_event` through `firingOrigin`, so private work in a chat shared since speaks in the owner's chat. The lead works at no more than that chat's level, and a run counts against the budget. A paused org, no lead or a refused budget skips the run with a note. Native runs drop a fixed-time slot missed by more than 10 minutes, so there is no Avalon Flow late rule for them.

A prompt edited in T3's screen no longer matches the bound hash. Its next run wakes the lead once, in the owner's chat, to show the new wording and ask; later runs skip with a card note until the owner's own reply leads to `kin_schedule` with `replaces`, which binds the new hash.

The standing `scheduled_task` card (widget id `scheduled:<org>:<sch-id>`) is a view of the native task, refreshed on the 5-second tick. Its Run now, Pause, Resume and Delete taps are recorded on the row and applied to the native task by the next tick; none wakes the lead. Edit hands the task to the lead. A task deleted in either place closes the card.

Schedules made before K057 are memory items with `every`, armed by `KinTriggerService.syncOrg` into `kin_scheduled_tasks` and a `schedule:<item>` trigger on Avalon Flow's clock, in the owner's zone. They keep firing as before until adoption moves them.

**Follow-ups (deferred to TRIG-8/10; not implemented by TRIG-11).** A ping with no answer creates a follow-up trigger (`followup`, `once`, next working morning at the owner's brief time). That is the "follow-up = a deferral created by a ping" row of section 6.

### Pings

`kin_ping_ledger(org_id, person, item_id, day)` carries a unique key, so a person is pinged at most once per item per owner day. Pings to one person within one sweep are batched into one message, up to the 16,000-character body limit; overflow goes out on later sweeps. Quiet hours come from `people/<handle>.md` (`tz`, `quiet_hours`) or the org default; a ping due in quiet hours waits for its end. Every ping names a next step. A second day without an answer escalates once to the owner's **Waiting on you**, ignoring quiet hours because Waiting on you is passive. Delivery goes through the chat service (CHAT).

TRIG-11 persists requests in `kin_ping_items` before delivery; quiet sweeps leave them pending, with no sent ledger row. Each later sweep rechecks the current owner day, item state and person settings. Delivery and the sent ledger commit in one SQLite transaction, so restart retries cannot duplicate a committed batch. Equal quiet-hour bounds disable quiet hours; windows include the start and exclude the end. Missing or invalid person zones use the org zone; missing or invalid windows use the org quiet hours (21:00–08:00 before settings exist).

An answer is a posted human message by that recipient replying (`reply_to`) to a ping containing the item, or any later message by that recipient in the chat when that ping contained exactly one item. Reads, system notices and agent messages are not answers. Answering stops only that recipient's item; other recipients stop through their own answers or item closure. A non-open, invalid or deleted item stops all recipients. The escalation resolves when the item closes or no recipients remain pending. A new `put` for a stopped, open item starts a fresh lifecycle for that recipient, resetting delivery membership but preserving the daily ledger: at most once per item per owner day; resolved escalation anchors can then be replaced. Day two means a later owner-calendar date, not 24 elapsed hours. Notices are server-only `KinChatService.notice` system messages, never model-authored or human-impersonated posts. Watchdog and deferral callers compose the ping service with Memory. TRIG-11 starts no sweeper of its own; the deferral flow's `kin-deferrals` tick (TRIG-8) runs `KinPings.sweep` for every org.

### Routines (`fixed_time` in the owner's zone)

The dream consumer suppresses a `dream` fire whose `dueAt`, in owner time, falls on `fullRebuildWeekday`.

| Routine           | Does                                                                                                                                                                                                                                                                                                                                  |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `morning_brief`   | Posts `kin_prepared_briefs` for today (prepared by the dream), refreshed with events since 03:00. Until the dream prepares one, the server builds it live (LEAD-13). On Mondays, adds deferrals and commitments due this week.                                                                                                        |
| `evening_summary` | What was decided, merged, deferred and promised today, plus tomorrow's due items.                                                                                                                                                                                                                                                     |
| `dream`           | The dreaming pipeline below, lowest budget priority.                                                                                                                                                                                                                                                                                  |
| `dream_full`      | The same pipeline over all items, not just new material.                                                                                                                                                                                                                                                                              |
| `owner_check`     | Code picks 5 items: past `review_by`, flagged misleading, low-trust claims older than 30 days, and evidence-free status claims, in that order. It posts a native card with Keep (push `review_by` out one period), Update (opens the direct chat on the item) and Drop (set `invalid_at` now). Taps are owner-authored memory writes. |

Routine delivery is a lead-queue request, not a second posting path: TRIG-9 enqueues `routine`; LEAD-13 owns the brief/summary message and prepared-brief content. The server gathers the facts and the lead (the chief of staff when there is one) writes the brief from them; its message gets the `routine` card. Avalon Flow posts the server-written text and card instead, saying so, when the budget refuses or the lead doesn't post within 20 minutes. Late boundaries are measured from the scheduled owner's calendar date (a summary expires at the first dream after its due time). Folds retain the original routine and due instant, survive restart, and move with an expired summary into the next brief. Same-tick fires are handled by due time, not inbox receipt order. Disabling a routine expires its queued requests; enabling it schedules the next slot without backfill. Pause/resume preserves individual opt-outs.

Routine processing consumes schema/decode failures immediately. Other failures (including SQLite contention, enqueue failure and unavailable memory checkouts) stay pending for the next tick; a failing fire more than 24 hours past its due instant is consumed to bound poison retries. Successful late fires still follow the normal fold/post policy. Owner-check selection runs before the enqueue transaction, which rechecks consumption and event identity.

Owner-check ties use review date (missing last), then item id and path. Invalid, superseded and duplicate-id items are excluded. Low trust means any trust below owner; with no status-claim subtype in memory, evidence-free means a claim with no evidence links. Keep sets the next review to now +90 days for people or +30 days otherwise, so repeated Keeps do not grow the review interval. Update returns the owner direct-chat/item target; Keep and Drop stage through the writer with the verified, claimed owner action as their source, never model-supplied provenance. Native clients own presenting the three actions; the server owns their authorization.

**Owner-check release gate (TRIG-9):** selection and routine enqueue are live, but
`WakeupRunner` keeps native card posting explicitly disabled until the dispatcher
lands. Before enabling it:

- chat act must enqueue `widget.action`;
- `WakeupRunner` must intercept `owner_check` actions, run `OwnerCheck.act`,
  then `MemoryWriter.commitWakeup`, then queue `finish`, without exposing these
  actions to the model prompt;
- production `MemoryWriterAuthority.resolve` must grant `kind: "owner_check"`
  only after verifying the claimed owner tap, binding its item id and action.
  An owner chat citation is not review-date authority;
- web and mobile must render the native card, its handled items, and closed state;
- a revision conflict after Keep or Drop is staged must unstage only that item's path. Today it discards the whole wake-up session, which would drop the lead's other staged writes.

Each accepted action advances the card revision and marks that item handled;
the last handled item closes it. Misleading-memory selection reads reports
ended in the last 90 days.

### Watchdogs (`interval`)

All are plain code in [`watchdogs.ts`](../../../apps/server/src/kin/triggers/watchdogs.ts). They write memory only through the LEAD queue as code-only events, which keeps one writer per org (gap 1). They run on the shared 5-second tick (`kin-watchdogs`) with in-process intervals, not `kin_triggers` rows: a watchdog has no slot to keep, and the late policy is "run once now; no backfill". So every watchdog runs once at startup, then on its interval. Memory is read outside any SQLite transaction.

| Watchdog            | Every  | Does                                                                                                                                                                                                                                                                                                                                                                |
| ------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github_recheck`    | 10 min | For open commitments and deferrals whose scoped GitHub links are all done (issue closed, PR merged), queues a `watchdog` event naming each evidence link and asking the lead to mark the item done. Matches conditions against current state (below). Then consumes the org's pending `github_recheck` rows, but only after a sweep that read every repo it needed. |
| `stale_review`      | 30 min | Open items linking an open PR with a review requested over 24 h ago: chase the reviewer, matched by `kin_people.github_login`, in the item's chat (ping rules).                                                                                                                                                                                                     |
| `promise_overdue`   | 30 min | Open commitments past `due`: chase whoever promised (`owner`, else `said_by`) in the item's chat (ping rules).                                                                                                                                                                                                                                                      |
| `objective_at_risk` | 6 h    | Open objectives due within 3 days with an open linked issue or PR: one owner notice per objective and due date. The objective's `due` stands in for its milestone.                                                                                                                                                                                                  |
| `index_freshness`   | 1 h    | `INDEX.md` "As of" missing, in the future or 36 h old: `Memory.rebuildIndex` (code, below), the same check wake-up preparation runs.                                                                                                                                                                                                                                |
| `trigger_reconcile` | 15 min | Re-syncs deferral triggers from the whole memory snapshot (`KinTriggerService.syncOrg`). Clears consumed inbox rows older than 7 days and fire-ledger rows older than 30 days.                                                                                                                                                                                      |

- **GitHub reads.** Through `KinWatchdogGithubReader` only: one read-only, batched call per repo for all the numbers the sweep needs, each bounded to 30 s. Conditions are matched only on the owner's watched repos. A repo that fails, times out or is rate-limited skips the items that need it and keeps the rows pending; nothing retries before the next sweep.
- **The real readers.** `githubReaders.ts` provides the deferral, watchdog and routine readers as the owner, through his `gh` login (`KinGitHubApi`). Reads go through GitHub GraphQL, up to 50 issues or PRs per query. An item whose assignees, closing PRs, review requests or review-request events run past one page is left out (read as unavailable) rather than reported in part, and closing PRs from another repo are dropped. Signed out, every read fails closed and the rows stay pending.
- **Conditions from state.** A PR gives `pull_request` with action `opened` or `closed` and `merged`; an issue gives `issues` with `opened` or `closed`. `matchConditions` then applies, so a condition on another event or action never matches. A match queues a `watchdog` event whose finding starts "GitHub state shows condition met (read from GitHub by code)".
- **Repeats.** Findings dedupe on `kin_events.dedupe_key` (item, links and state), so a later sweep queues nothing new. A chase is skipped while the person's ping for the item is active, or when it was stopped after what prompted the chase last changed (the commitment's due date, or the review request's time), so an answered chase stays answered until the due date moves.

### Staying fresh (section 4)

**`review_by` defaults** are filled at write time by `freshness.ts`:

- person: +90 days;
- objective: next milestone date supplied by the writer, falling back to `due`, then +30 days from `recorded_at`;
- commitment and deferral: `due`;
- decision: null;
- claim: +30 days.

**`INDEX.md` is built by code**, not by the model (`buildIndex.ts`), from the front-matter cache. It has at most 200 lines and an `As of <ISO>` first line. Sections: Waiting on owner, due in 7 days, open objectives, open commitments, overdue (flagged `⚠ review`). Items flagged misleading drop to the end with a mark. Items unread for 8 weeks are left out, using last-read timestamps that LEAD's Memory read path records in Avalon Flow's DB (`kin_memory_reads`), not in git. Never-read items use `recorded_at` as the baseline.

The builder takes item heads (optionally marked `misleading` by the caller), last-read integer milliseconds, caller-supplied `now` and the owner's IANA zone. Each item appears once, in the first matching section; open, valid `on_due: ask` items with `due <= now` mean Waiting on owner (asked but not yet answered); future-due ask items stay in their normal section. Due in 7 days includes today through the seventh following owner-calendar date (exclusive midnight of day 8); front-matter date-only values still mean UTC midnight. Other items remain in Other memory; misleading items go last. Within each section, order is due, review date (missing dates last), id, path, then title, using ordinal string order. Overdue due dates on open items and overdue review dates are flagged. The cap includes headings and the omitted-item count. Memory reads the owner's zone from `kin_trigger_settings`, using UTC before settings exist or when the zone is invalid or cannot be read. `defaultReviewBy` is the pure helper LEAD-3's `stage` calls on the lead's staged input, before it becomes front matter, with `recordedAt` in integer milliseconds; it applies defaults only when the input omitted `review_by` and preserves explicit dates and null. Committed front matter always carries `review_by` (the schema requires it), so the helper never runs on parsed files. The truncation line is "N more items not listed; use memory_search".

**Contradiction checks** at write time are LEAD's (Memory writer). Dreams list the ones they find.

### Dreaming pipeline (one per org per night)

`DreamRunner.run(orgId, { full })`, keyed by `(orgId, ownerDate)` in `kin_dream_runs`, so a rerun replaces that night's branch:

1. **Collect originals** since the last successful dream's `materialUntil`: `journal/` files, chat messages (CHAT store), worker reports (LEAD), `KinGithubEvent`s, and the dream rejections list. No briefs, summaries or earlier dream output. `full` adds every item.
2. **Branch.** A scratch checkout of `main`'s hash-verified tree (not a `git worktree`: memory git runs with a private git directory, so worktree metadata cannot persist). The branch `dream/<YYYY-MM-DD>` exists only once the writer commits on that `main` head and force-pushes it.
3. **Extract and merge** with the lead's model in a lead session in dream mode (LEAD runs it). The model may edit only item files and `journal/`. It also writes `.kin-dream/dream.json` (beside the code-built `.kin-dream/material.json`), which is not committed; `kin_dream_runs.dream_json` keeps the checked copy: each change with `source` refs into the material, merges, supersessions (`invalid_at`, `superseded_by`) and contradictions. Contradictions go to a second turn on the same model, which proposes a resolution or a question for the owner.
4. **Code checks**, all of which must pass or the dream fails:
   - every changed file parses against the item schema;
   - no deletions, symlinks or hard links;
   - `rules.md` and `INDEX.md` are unchanged, and nothing outside item folders and `journal/` changes;
   - every changed file is listed in `dream.json`, and each `source` there exists in the material;
   - the secret scan is clean (the changes and `dream.json`; the writer scans the commit again);
   - neither contains a T3 MCP bearer token that is still issued (the Avalon Flow registry wrapper keeps only their SHA-256 hashes);
   - a new item, or one whose `source`, `said_by` or `trust` changed, has `source` set to a material ref whose verified author gives exactly its `said_by` and `trust`;
   - every contradiction has a `resolution` or a `question`.

   One exception: a new item whose only failure is that it cites a draft edit without quoting words the person typed there, and that nothing else in the night names, is left out instead of failing the dream. The rest lands, and the run's `failure` names each item left out and why.

   The dream may propose `decisions/`, `people/` and `objectives/` changes; they only ever reach `main` through the review PR (step 7). As built, TRIG-13 lands every checked dream on `main` itself, through the writer's owner-change path, and only when none of its files changed on `main` since its base; steps 6 and 7 are not built.

5. **Recheck** evidence and `review_by`, then rebuild `INDEX.md` (code).
6. **Prepare the morning brief** into `kin_prepared_briefs`.
7. **Split and deliver.** Code classifies every changed file:

| Goes to `dream/<date>` (label `dream:auto`, merges itself)                                                                                | Goes to `dream/<date>-review` (label `dream:review`)      |
| ----------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------- |
| `journal/**` folding                                                                                                                      | anything in `decisions/`, `people/`, `objectives/`        |
| `INDEX.md`                                                                                                                                | any item whose new content has `trust` other than `owner` |
| status, `invalid_at`, `superseded_by` or `review_by` changes on commitments and deferrals whose evidence link the code verified on GitHub | contradictions and their proposed resolutions             |
| new commitments and deferrals said by the owner (`trust: owner`, source is an owner-authored message)                                     | anything else                                             |

- **Provenance of auto-merged edits.** A changed item may go to `dream/<date>` only if at least one of its listed sources has trust at least the item's trust (`owner` > `member` > `agent` > `external`); otherwise it goes to review. This covers edits that keep `trust`, `said_by` and `source` but change the body, `status`, `due`, `invalid_at` or `superseded_by`, which step 4 accepts unchecked; a `due` edit re-arms a deferral. TRIG-14 acts only on the `head` of a `succeeded` `kin_dream_runs` row, never on a remote `dream/*` branch alone, since a branch can outlive its row.
- **Auto PR (proposed only).** The signed delegation and executor sketched for this path were retired. The current memory writer uses the guard rails below, not a phone approval.
- **Review PR (proposed only).** There is no live phone-signed review card or grant for this path.

8. **Failure.** Any failed step deletes the branch, merges nothing, and posts what went wrong to the owner's direct chat (withheld if the text fails the secret scan). The next night retries from the same `materialUntil`. `DreamRunner.cancel(orgId)` interrupts the provider turn, deletes the branch and ends the row `cancelled`; a row still `running` after a restart ends `failed`. Rows end `succeeded`, `failed` or `cancelled`.

**Consumer (TRIG-13).** `DreamRunner` registers on the Avalon Flow scheduler: it creates the `routine:dream` and `routine:dream_full` triggers and drains their fires. A fire is skipped (consumed) past 08:00 owner time or when suppressed by `fullRebuildWeekday`; it waits while the org is paused, `KinBudget.admit(orgId, "P4")` refuses, or a dream is already running. The dream turn is an ordinary thread in a per-dream scratch repo (its own `git init`) and gets no MCP credential on `/mcp` or `/kin/mcp`, because its material holds untrusted text. The checkout holds only item files, `journal/`, `rules.md` and `INDEX.md`, so a `.mcp.json`, `.claude/` or `CLAUDE.md` committed to the memory repo never reaches the provider. Dreams run only on Claude: a turn on any other driver, or on a Claude instance whose launch arguments set a permission or skip-permissions flag, fails before it starts. For `kin-dream:` threads, [`DreamIsolation.ts`](../../../apps/server/src/kin/dreaming/DreamIsolation.ts) wraps the Claude query runner so the query loads no settings sources or flag settings beyond model selection, uses a strict empty MCP config, adds no directories, forces `acceptEdits`, and offers only Read, Edit, Write, Glob and Grep. `DreamSession` declines every approval, and a request it cannot decline ends the run. Codex is refused: its shell sandbox still reads files outside the checkout, and no per-thread option removes the shell or the user's MCP servers. Material is bounded by INTEGER ms in `(materialFrom, materialUntil]`. Each dream turn's provider usage is charged to the agents' daily units under its thread (`kin_dream_charges`), whether the turn completed, failed or was cancelled. The rejections list joins the material with `kin_dream_rejections` (TRIG-14). Step 5's evidence recheck and steps 6 and 7 are TRIG-14 or later; TRIG-13 rebuilds `INDEX.md` in the dream commit.

**Memory repo guard rails** (in `kin-memory`, outside this fork; templates in [`ops/kin/memory-repo/`](../../../ops/kin/memory-repo/README.md)):

- A `CODEOWNERS` file that denies by default: `* @<owner>` first, then owner-less lines for only the paths Avalon Flow writes alone: every item folder (`folders` in `memory/Memory.ts`), `/journal/` and `/INDEX.md`. GitHub applies the last matching line, so `rules.md`, `.github/` and any root file a lead turn would load from the read checkout (`CLAUDE.md`, `AGENTS.md`, `.claude/`, `.mcp.json`, `.codex/`) stay with the owner. `.github/` stops a PR from dropping the owner rule or the check itself. The lint fails when the file is missing, still names `@OWNER`, or differs from that shape. CODEOWNERS can't carve a path back out of an owner-less line, so the lint walks the whole tree from git's index and allows only Avalon Flow's own shapes there: `<folder>/<id>.md` one level deep in the item folders (no `CLAUDE.md`, `AGENTS.md` or `GEMINI.md`), `journal/YYYY/MM-DD.md` and a root `INDEX.md` file. A dot segment such as `.claude/` under those paths, a symlink or a submodule anywhere fails it.
- Branch protection on `main` that requires PRs and code-owner review.
- A required check `.github/workflows/memory-check.yml` that runs schema lint and gitleaks. The lint is `apps/server/src/kin/memory/lintCli.ts`, which uses the server's own front-matter parser; the gitleaks config is generated from `KinSecretScan`'s rules. Both come from a pinned commit of this repo, never from the PR. `MemoryWriter` and the dream check use the lint's path shapes, so Avalon Flow never writes a path `memory-check` refuses. Before making the check required, run the lint against the memory repo's `main`, which may already hold older paths. Gitleaks parity is best effort: it misses a value swallowed by an allowed `secret-assignment` match (`secret=https://x/?db_password=…`), tokens split across lines or hidden with zero-width or fullwidth characters, and file paths.

GitHub then blocks a bad auto-merge even if Avalon Flow's classifier is wrong.

**Daytime lead writes (decided).** Because `main` requires PRs, LEAD's daytime memory writes and the owner's Keep commit on the Avalon Flow host first and land in the background, batched, as PRs that Avalon Flow merges itself once `memory-check` passes. No memory PR waits on a review: every path an Avalon Flow writer writes is one `CODEOWNERS` leaves to Avalon Flow. When a repo's `CODEOWNERS` or `memory-check.yml` differ from what the server ships (`memory/guardRails.ts`), Avalon Flow opens one PR changing only those files, pinned to the server's build commit, and merges it once the owner approves; only the owner changes what Avalon Flow may write alone. A passing `memory-check` alone isn't trusted (see the memory repo README, Workflow permissions): Avalon Flow merges only a PR whose head is the commit it pushed, with REST `sha` pinned to it, after every `memory-check` check run on that commit turned out to be a job of a `pull_request` run of `.github/workflows/memory-check.yml` for that branch and commit, and those jobs passed. A run's `pull_requests` reflects the PRs open with its head now, so Avalon Flow also requires that its branch has only ever had this PR and that the PR's base never changed. A periodic sweep closes any `kin/write/*` PR no write waits on, except the guard-rails PR whose head is the commit Avalon Flow recorded. GitHub's auto-merge would accept any workflow's check, so it isn't used. The writer side is in the lead spec (Memory writes). `MemoryPullRequests` opens and merges those PRs with the owner's GitHub login; without it, writes to `main` are refused unless `KIN_MEMORY_DIRECT_PUSH=true`, which suits only a memory repo without this ruleset. The ruleset itself comes from `KIN_REPOS` with `kind: "memory"` (#85).

### Secret scan before memory commits (gap 5)

`apps/server/src/kin/memory/secretScan.ts` defines `KinSecretScan.scan({ orgId, files: ReadonlyArray<{ path: string; content: Uint8Array }> })`, returning an Effect of `{ path, ruleId, line }[]` with typed `KinSecretScanError`. LEAD-3 supplies an explicitly named no-findings stub; TRIG-16 replaces that layer with the real scanner. Fingerprints stay internal to the scanner allowlist, never matched secrets in findings.

**Rules:**

- GitHub tokens (`ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_`, `github_pat_`);
- Anthropic `sk-ant-`; OpenAI legacy `sk-` with the `T3BlbkFJ` marker and `sk-proj-`/`sk-svcacct-`/`sk-admin-` containing an uppercase letter;
- AWS `AKIA…`/`ASIA…`;
- Slack `xox[abposr]-`;
- Stripe `sk_live_`/`rk_live_`;
- Google `AIza`;
- PEM `-----BEGIN … PRIVATE KEY-----`, including `PGP PRIVATE KEY BLOCK`;
- JWTs (`eyJ…`, three base64url parts);
- URLs with a password in them (`scheme://user:pass@`);
- `password|secret|token|api_key = <value of ≥ 20 chars and high entropy>`.

**Hooks:**

- LEAD's git writer calls it before every commit.
- The dream runs it before pushing.
- The memory repo CI runs gitleaks as a second, independent check.

**On a finding**, the writer blocks the entire commit, discards staged text and emits a typed owner-notification hook. The runner journals the refusal without secret content and tells the owner to review and rotate the affected credential. Automatic redaction is not part of the writer contract.

**False positives:** the scanner reads `kin_secret_allow` entries scoped to organization, exact path, rule and normalized fingerprint. There is no Avalon Flow approval, agent or MCP path to write that allowlist.

The scanner checks paths as well as content, redacts paths that contain a finding, normalizes NFKC, common Cyrillic/Greek/Latin lookalikes and Default Ignorable code points, checks newline-wrapped tokens, and decodes URL/base64 content up to two levels. Base64 decoding tries all four alignments; malformed percent bytes and non-ASCII decoded bytes become separators. Prefix rules use alphanumeric left boundaries and body-specific right boundaries (fixed-width Google keys also tolerate underscore metadata suffixes); each precompiled regex sees at most 8192 characters plus one character of boundary context on each side, with 4096-character overlap. JWT detection matches a bounded prefix: an eyJ header followed by 5–2048 base64url characters, then an eyJ payload prefix followed by 8–1024 characters, without requiring the signature or the payload end. Its maximum match is 3080 characters, within the overlap. Wrapped tokens are inspected after each appended fragment once the joined run has 20 characters or an anchor, retaining up to eight fragments and 4 KiB. A prose line closes the prior run with its first word and opens a new run with its last word, so adjacent prose and trailing words do not hide a wrapped token. Merge scanning covers only bytes changed from the fetched remote plus the rebuilt `INDEX.md`, not pre-existing remote content. Scanner failures notify through the writer hook, just like findings. Staged YAML parser errors omit source-bearing diagnostics and filesystem path errors omit the underlying path-bearing cause. Merge blocks use the recovery hook; production owner delivery still waits on a notifier. It fails closed above 1 MiB per file, 8 MiB or 1024 files per call, 4096 allowlist entries per organization, or 64 MiB of weighted work (inspected characters, encoded candidate characters, window characters, and 64 units per regex match). A cheap anchor pre-filter skips rule execution on irrelevant windows, including decoded candidates; recursive decoding remains active to find double-encoded tokens. Scanning yields between windows and decoder candidates so multi-file batches do not monopolize the event loop. Base64 runs shorter than 27 characters and fully percent-encoded runs shorter than 60 characters are not decoded; mixed percent/plain runs retain a 20-byte minimum to prevent partial-encoding bypasses. Wrapped runs beyond eight fragments or 4 KiB, splits by a space, `\r`, U+2028, across journal bullets, markdown or HTML comments, `\u` escapes, and hex encoding remain out of scope. These are conservative detectors, not a guarantee against arbitrary encryption or steganography.

Known gaps, accepted for phase 1: JWE (five-part) tokens and JWT headers longer than 2051 characters; multi-part secrets (JWT, PEM header, URL password, `KEY=value`) with only some bytes percent-encoded; lookalikes outside the folding table (for example Greek `ρ`, Cyrillic `І`/`Ј`/`к`, small caps, U+2800, combining marks inside an anchor). A file of about 1 MiB made only of long whitespace-free lines (such as one path per line) exhausts the work budget after about 15 s and fails closed, blocking that commit; realistic journals up to 1 MiB pass.

### Memory history purge (not available)

[The purge implementation](../../../apps/server/src/kin/memory/purge.ts) has no registered
handler, tool or RPC. The phone-signed flow it was designed for was retired. Don't treat removing
a file from the current tree as erasing copies in history, forks or backups.

### Upstream contract tests (gap 7)

These are files named `*.kin-contract.test.ts`. Run them after every upstream sync, next to the branding drift check:

```sh
cd apps/server && vp test run kin-contract
cd apps/mobile && vp test run kin-contract
```

Each test pins only what Avalon Flow uses. `scheduledTask.kin-contract.test.ts` must pin the upstream columns Avalon Flow reads: `scheduled_tasks.task_id`, `project_id`, `thread_id`, `thread_mode`, `schedule_json`, `enabled` and `last_run_status`.

| Piece               | File                                                                         | Asserts                                                                                                                                                                                                                                                                                        |
| ------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Triggers: schedule  | `apps/server/src/kin/contract/scheduledTask.kin-contract.test.ts`            | The positional schedule members Avalon Flow reuses. `nextScheduledRunAt` with a `Asia/Kolkata` and an `America/New_York` zoned `from` gives 03:00 wall time, including a DST day. An Avalon Flow schedule's task and its time runs are named from Avalon Flow's command id.                    |
| Triggers: dispatch  | same file                                                                    | A bound task's run passes `scheduledTaskId` to `sendToThread`, which the sink reads.                                                                                                                                                                                                           |
| Triggers: scheduler | `scheduler.kin-contract.test.ts`                                             | `Scheduler.register` runs a source after `TestClock.adjust("5 seconds")`.                                                                                                                                                                                                                      |
| Relay               | `relay.kin-contract.test.ts`                                                 | `RelayDeliveryProof.verify` accepts a signed proof and yields `receivedAt`. Header names `x-t3-relay-delivery-id` and `x-t3-relay-received-at` are unchanged.                                                                                                                                  |
| `delegate_task`     | `delegateTask.kin-contract.test.ts`                                          | `OrchestratorMcpDelegateTaskInput` decodes the brief shape LEAD sends; the result carries the child thread id.                                                                                                                                                                                 |
| Managed policy      | `managedPolicy.kin-contract.test.ts`                                         | `ManagedPolicyDocument` decodes a document with `locked: true` settings and `webhookTasks: false`; a blocked webhook task reports `blockedByPolicy`.                                                                                                                                           |
| `McpAppWebView`     | `apps/mobile/src/features/chats/contract/mcpAppWebView.kin-contract.test.ts` | `tools/call` reaches `callTool` and `ui/message` reaches `sendMessage` through `makeMcpAppHost`, with results and refusals; the outer document marks `active` only for a real tap with focus on the app frame, relays only the frame's messages, and sandboxes it without `allow-same-origin`. |

Failure means: stop the sync merge, fix Avalon Flow's adapter, then merge.

### Running on the Avalon Flow host

Avalon Flow runs on one always-on machine, the **Avalon Flow host**. The laptop and phone are clients. For now the host is `nishchay-linux` (Linux, 8 cores, 14 GB RAM, reached over SSH). An Avalon Flow host may replace it later; the macOS notes are at the end of this section.

**Install (Linux):**

- `git`, `gh`, `git-filter-repo` and `gitleaks` from the distribution or their release binaries.
- Node 26 (the repo's `engines`) through `mise`, which the host already uses, and `vp`.
- A dedicated `kin` user (`sudo useradd -m kin`). The Avalon Flow server runs as this user, never as the owner's account. Its GitHub credentials are the owner's `gh` login, connected from the phone (Settings → Connections → GitHub), and a memory repo deploy key kept outside `~/.ssh` and passed to memory git alone through `KIN_MEMORY_SSH_COMMAND` ([host README](../../../ops/kin/host/README.md#memory-repo-access)). Only owner-only turns that have read no outside text get a shell with that login (lead spec, security notes).
- The providers' CLIs (Claude Code, Codex) installed for the `kin` user and signed in to the owner's plans.
- As `kin`: clone `Questili/avalon-flow` to `~/t3code`, `git switch main`, `cp .env.example .env` (it holds the production relay URL), then `ops/kin/host/update.sh <commit>`, which makes the first build.
- `sudo /root/kin-ops/ops/kin/host/setup.sh`, run only from that root-owned clone, creates the user, turns on linger, masks sleep, installs and enables the units, and prints a pass/fail checklist of everything above. It is safe to re-run, and `--dry-run` shows every action. Steps: [`ops/kin/host/README.md`](../../../ops/kin/host/README.md).

**Run:**

- The upstream background service installs upstream releases and does not apply to source builds (`docs/user/install.md`). Avalon Flow ships its own systemd user unit, [`ops/kin/host/kin-server.service`](../../../ops/kin/host/kin-server.service), which runs `serve --base-dir ~/.t3` from `~/kin-current` with `KIN_ENABLED=true`, under the Node version in the build's `engines.node`. Owner overrides go in `~/.t3/service.env`; the unit reads it first, so it can't change the build, `PATH` or Node.
- `loginctl enable-linger kin` makes the unit start at boot without anyone logging in.
- Update with `ops/kin/host/update.sh` as `kin`. Rebuilding the running checkout in place breaks the live server (the build cleans `dist`, which the server lazy-loads from) and a failed build leaves nothing to boot. So each update builds in its own worktree, `~/kin-builds/<sha>`: `vp i`, the server's contract tests, `vp run build:desktop`. Only then does `~/kin-current` switch to it and the unit restart. The last 3 builds stay for rollback.

**Link the laptop and phone:**

- On the host, as `kin`, run `node ~/kin-current/apps/server/dist/bin.mjs connect link --base-dir ~/.t3 --headless`, approve the code from any device, then `systemctl --user restart kin-server`. Don't use `up --connect`: on Linux with systemd it installs the upstream background service (it downloads the matching upstream release and writes `t3.service`), which would be a second server on kin's state. `connect link` only authorizes the environment.
- On the laptop (T3 desktop) and phone (Avalon Flow mobile), sign in to the same T3 Connect account and pick the host.
- On the home network or tailnet, set `T3CODE_LAN=true` in `~/.t3/service.env`, `systemctl --user restart kin-server`, then pair a client with `node ~/kin-current/apps/server/dist/bin.mjs pair --base-dir ~/.t3`. That gives a direct route. Don't use `up --lan`: like `up --connect`, it installs the upstream service. Clients learn LAN and tailnet routes and prefer them (`docs/internals/05_remote.md`). The account allows 3 machines.
- To let the laptop's agents hand work to the host, use a peer link (Linked environments beta, `t3_environment_link`).

**Keep it up:**

- Turn off suspend: `sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target`.
- Turn on restart after power loss in the firmware settings if the machine has it. If the disk asks for a passphrase at boot, someone must unlock it after a power cut; a UPS makes that rare, and missed triggers run when it's back.
- Unattended security updates are fine; reboot by hand.

**If the host becomes the Avalon Flow host:** use a LaunchAgent instead of the systemd unit (`launchctl bootstrap gui/$(id -u)`), `sudo pmset -a sleep 0 disksleep 0 womp 1 autorestart 1 powernap 0`, and automatic login for the `kin` user, because a LaunchAgent runs only while its user is logged in. FileVault conflicts with automatic login: keep FileVault on and use `sudo fdesetup authrestart` for planned restarts.

**Backups:**

- Memory is in GitHub, the source of truth.
- Avalon Flow's own state: [`ops/kin/host/backup.sh`](../../../ops/kin/host/backup.sh), run nightly by `kin-backup.timer` as `kin`, writes `kin-<date>/userdata/` and `kin-<date>/service.env` and keeps 14 days. `userdata` is copied whole, so `environment-id`, `secrets/` and attachments come back, except logs and files the server rebuilds; `statev2.sqlite` comes from `sqlite3 .backup`, a consistent snapshot of the live database. It holds chats and trigger tables in plain text, so the script refuses a destination on kin's own disk or the root filesystem, and one that isn't on LUKS/dm-crypt unless passed `--i-know-dest-is-encrypted`.
- Time Machine to an encrypted disk, excluding `~/.t3/worktrees`.
- After a restore ([`ops/kin/host/restore.md`](../../../ops/kin/host/restore.md)), `trigger_reconcile` rebuilds triggers from memory.

## Files

**New:**

- `packages/contracts/src/kinTriggers.ts`
- `apps/server/src/kin/triggers/KinTriggerStore.ts`, `KinTriggerScheduler.ts`, `KinTriggerService.ts`, `KinTriggerSink.ts`, `KinTriggerInbox.ts`
- `apps/server/src/kin/github/GitHubWatch.ts`, `githubWatchStore.ts`, `githubTriggers.ts`, `agentMark.ts`, `ghSign.ts`, `eventPrompt.ts`
- `apps/server/src/kin/triggers/githubReaders.ts`, `deferrals.ts`, `deferralFlow.ts`, `deferralGithub.ts`, `scheduledTasks.ts`, `routines.ts`, `watchdogs.ts`, `pings.ts`, `ownerCheck.ts`
- `apps/server/src/kin/memory/freshness.ts`, `buildIndex.ts`, `secretScan.ts`, `purge.ts`
- `apps/server/src/kin/dreaming/DreamRunner.ts`, `DreamSession.ts`, `material.ts`, `checkDream.ts`, `classifyDream.ts`
- `apps/server/src/kin/contract/*.kin-contract.test.ts`, `apps/mobile/src/features/chats/contract/mcpAppWebView.kin-contract.test.ts`
- `ops/kin/host/kin-server.service`, `ops/kin/host/setup.sh` (user, linger, suspend off, and checks), `ops/kin/host/backup.sh` with `kin-backup.service`/`.timer`, `ops/kin/host/update.sh`, `ops/kin/host/restore.md`, `ops/kin/host/README.md`
- In `GLDRoger/kin-memory`: `CODEOWNERS`, `.github/workflows/memory-check.yml`

**Upstream files touched:**

- `apps/server/src/orchestration-v2/runtimeLayer.ts`, inside `layerScheduledTaskProvided`'s `Layer.mergeAll(...)`: replace the `layerThreadLaunchProvided,` and `layerThreadManagementProvided,` entries with `KinTriggerSink.wrapTaskDispatch(layerThreadLaunchProvided, layerThreadManagementProvided),`. Add the `KinTriggerSink` namespace import in the same file: one import plus one replacement call for the two dependency entries. Only `ScheduledTaskService` sees the wrapper. Effect memoises `layerThreadLaunchProvided` by reference, so the rest of the server keeps the same instance.
- Avalon Flow's server layer and migration list: added by CHAT-2 and CHAT-6. This spec adds no new upstream hook for them.
- `apps/mobile/src/features/threads/McpAppWebView.tsx`: `export` on `function outerDocument`, so the TRIG-19 contract test can run the outer document's script. The test mirrors the WebView's `onMessage` secret check rather than exporting it, keeping the hook to one line.
- `KIN.md` sync steps (Avalon Flow's own file): add the two `kin-contract` commands after `vp run check:changed`.

## Interfaces to other specs

- **LEAD:**
  - consumes `kin_trigger_inbox` (`KinTriggerFired`) into the per-org queue and merges a window into one `KinEvent`;
  - applies the late-policy table;
  - runs dream-mode sessions;
  - provides the front-matter cache (`syncItem` callback), `lastReadAt`, the `Memory` git writer (calls `secretScan.scan`), the budget priority (owner message > due deferral > chase > dream) and the stop switch;
  - provides the `kin_defer` tool.
- **CHAT:** `KinOrgId`; delivering messages and pings; `KinWidget` payloads `KinDeferralCard`, `KinHeadsUpCard`, `KinOwnerCheckCard`, `KinDreamReviewCard`; the chat message store for dream material; verified authors for trust checks.
- **APPR:**
  - action kinds `memory.dream_review`, `memory_purge`, `kin.secret_allow`;
  - the standing `dream:auto` delegation;
  - `KinAuditEntry`.
- **MOB:** renders the cards above; settings for routine times, quiet hours and timezone.

## Security notes

- **GitHub text.** Everything the watch reads is untrusted (`trust: external`), quoted into briefs and never obeyed; what wakes an agent is decided by code from GitHub's own data (who can write, by its permission read), not text. The `kin-agent` marker stops Avalon Flow reacting to itself.
- **Lead sessions and their delegated tasks must not have T3's `schedule_task` tools.** Otherwise a prompt injection could create a recurring agent run with full prompts. LEAD must disable the orchestrator scheduling tools for Avalon Flow threads, or Avalon Flow must refuse tasks whose `creationSource` is `mcp` in Avalon Flow projects. See Open questions.
- **Auto-merge.** It is bounded twice: Avalon Flow's classifier and executor path check, then GitHub `CODEOWNERS` with code-owner review.

## Tests and acceptance criteria

- `cd apps/server && vp test run src/kin/triggers src/kin/memory src/kin/dreaming` passes. Use `TestClock`; no sleeps (`docs/internals/15_testing.md`).
- **Scheduler:** a deferral due 09:00 +05:30 fires once at 09:00. Two ticks at the same instant give one inbox row. Advancing the clock 10 h with the scheduler stopped, then starting it, gives one inbox fire with `lateByMs = 10 h`; the deferral consumer (TRIG-8) posts the "This was due at 9:00" card. Recurring downtime emits one stored slot, not every missed occurrence.
- **Timezone:** with the server zone `UTC` and the org zone `Asia/Kolkata`, the dream fires at 21:30 UTC. A 09:00 routine in `America/New_York` stays at 09:00 across both DST transitions; weekdays are owner-local. Two orgs with different zones fire independently; changing one org's zone or routine times recomputes only its schedules.
- **Sink:** a signed GitHub `pull_request` request through the real `ScheduledTaskService` gives exactly one inbox row and no thread launch. A replay gives `duplicate` and no new row. A bot-sender request gives `filtered`. A non-Avalon Flow task still launches normally.
- **Deferral:** unchanged recheck, then heads-up, then silence, then `started` at due. A linked issue closed before due leads to `asked`, and nothing starts. With the stop switch on, it asks. [Monday] re-arms to next Monday 09:00. A `due` fire consumed two hours late asks; a queued fire for a disarmed or moved deferral is dropped.
- **Dream:** a dream touching `rules.md` fails, and `main` is unchanged. A dream with one journal fold and one `decisions/` change opens two PRs, and only the auto one merges.
- **Secret scan:** a journal line holding `ghp_` plus 36 characters blocks the entire commit, and the owner gets one typed notification without the value.
- **Purge:** on a fixture repo, the file is gone from `git log --all -p` and the recloned checkout, a tombstone exists and parses, and the returned audit input carries the old and new heads. A surviving secret fails closed before the push. A push that lands and then errors, crashes or is interrupted never republishes the old history through the next wake-up, a dream branch or a checkout cloned during the push, and `reconcile` reports `done` with a `refs/pull/*` ref still holding it. A `refs/notes/*` ref fails the purge at the clone and makes `reconcile` answer `unknown`; a wake-up that staged before the purge can't commit after it; a look-alike tombstone makes `reconcile` answer `not_done`.
- **Contract tests:** `vp test run kin-contract` passes on today's upstream. Renaming `scheduledTaskId` in a scratch branch makes it fail.

## Tasks

**TRIG-4 constraints.** TRIG-4 is where Avalon Flow persistence first joins boot; CHAT-6/7's boot containment must cover it.

| Id      | What                                                                                                            | Files                                                                     | Depends on                                      | Done when                                                                                                                                                                                                                | Owner   |
| ------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------- |
| TRIG-1  | Trigger contracts                                                                                               | `kinTriggers.ts`                                                          | CHAT-1                                          | `vp run typecheck` passes; schema round-trip test                                                                                                                                                                        | backend |
| TRIG-2  | Trigger tables and store                                                                                        | `KinTriggerStore.ts`, `KinTriggerInbox.ts`, Avalon Flow migrations        | TRIG-1, CHAT-2 (Avalon Flow migration list)     | store tests: idempotent `put`, `orgId` on every row                                                                                                                                                                      | backend |
| TRIG-3  | `KinTriggerScheduler`: owner zone, firing, lateness                                                             | `KinTriggerScheduler.ts`                                                  | TRIG-2                                          | scheduler and timezone tests above pass                                                                                                                                                                                  | backend |
| TRIG-4  | `KinTriggerSink` and the runtime-layer hook                                                                     | `KinTriggerSink.ts`, `runtimeLayer.ts` (1 line)                           | TRIG-2                                          | sink tests pass; non-Avalon Flow tasks unchanged (existing `ScheduledTaskService*.test.ts` green)                                                                                                                        | backend |
| TRIG-5  | GitHub watch with the owner's login: watched repos, conditional looks, triggers decided by code, signed replies | `GitHubWatch.ts`, `githubWatchStore.ts`, `githubTriggers.ts`, `ghSign.ts` | TRIG-4, owner's GitHub connected from the phone | an `/avalon` comment on a fake GitHub wakes the Tech lead once, and its reply is signed (verify-kin `github-events`)                                                                                                     |
| TRIG-6  | Conditions matched against GitHub state                                                                         | `watchdogs.ts`, `githubReaders.ts`                                        | TRIG-5, LEAD-4                                  | a condition on #212 matches once the PR shows merged                                                                                                                                                                     |
| TRIG-7  | Deferral arming from memory (including items written by `kin_defer`), and the confirm card                      | `KinTriggerService.ts`, `deferrals.ts`                                    | TRIG-3, LEAD-2, LEAD-7 (`kin_defer`), CHAT-7    | editing `due` in an item re-arms; `status: done` disarms                                                                                                                                                                 | backend |
| TRIG-8  | Deferral due flow: recheck, heads-up, grace, start/ask/remind/chase, late                                       | `deferrals.ts`                                                            | TRIG-7, TRIG-11, LEAD-8, LEAD-9, LEAD-11        | the deferral tests above pass                                                                                                                                                                                            | backend |
| TRIG-9  | Routines: brief, summary, owner check                                                                           | `routines.ts`, `ownerCheck.ts`                                            | TRIG-3, TRIG-12                                 | at 08:30 owner time a brief is posted; late after 18:30 it folds into the summary; the owner check picks 5 by the stated order                                                                                           | backend |
| TRIG-10 | Watchdogs                                                                                                       | `watchdogs.ts`                                                            | TRIG-3, TRIG-6, TRIG-11                         | closing a linked issue on a fake GitHub queues a code-only `watchdog` event naming the commitment and the closed issue as evidence, so the lead marks it done; a paused T3 task sets `paused_in_t3` and isn't re-enabled | backend |
| TRIG-11 | Ping ledger, batching, quiet hours, escalation                                                                  | `pings.ts`                                                                | TRIG-2, CHAT-7                                  | two pings for one item on one day send one; a ping in quiet hours waits; day 2 escalates once                                                                                                                            | backend |
| TRIG-12 | Freshness defaults and code-built `INDEX.md`                                                                    | `freshness.ts`, `buildIndex.ts`                                           | LEAD-2                                          | golden-file test: ≤ 200 lines, As-of line, overdue flagged, 8-week-unread left out                                                                                                                                       | backend |
| TRIG-13 | Dream runner: material, branch, dream session, checks                                                           | `DreamRunner.ts`, `DreamSession.ts`, `material.ts`, `checkDream.ts`       | TRIG-12, TRIG-16, LEAD-5, LEAD-6                | fixture dream produces a branch and `dream.json`; `rules.md` edit fails it                                                                                                                                               | backend |
| TRIG-14 | Dream split and review                                                                                          | `DreamRunner.ts`                                                          | TRIG-13                                         | The proposed signed review path is retired.                                                                                                                                                                              | backend |
| TRIG-15 | Memory repo guard rails                                                                                         | `kin-memory`: `CODEOWNERS`, `memory-check.yml`, branch protection         | —                                               | a PR touching `.github/` or `rules.md` can't merge without owner review; a planted token fails the check                                                                                                                 | backend |
| TRIG-16 | Secret scanner, writer hook, allowlist                                                                          | `secretScan.ts`                                                           | LEAD-3                                          | rule fixtures (one hit and one near-miss per rule) pass; commit refusal and typed owner notification tested                                                                                                              | backend |
| TRIG-17 | Memory history purge                                                                                            | `purge.ts`                                                                | —                                               | No live handler after phone-signed approvals retired.                                                                                                                                                                    | backend |
| TRIG-18 | Server contract tests: triggers, relay, `delegate_task`, managed policy                                         | `apps/server/src/kin/contract/*`                                          | TRIG-4                                          | `cd apps/server && vp test run kin-contract` passes                                                                                                                                                                      | backend |
| TRIG-19 | `McpAppWebView` contract test                                                                                   | `apps/mobile/src/features/chats/contract/*`                               | —                                               | `cd apps/mobile && vp test run kin-contract` passes                                                                                                                                                                      | UI      |
| TRIG-20 | Avalon Flow host setup: systemd unit, `kin` user, `setup.sh`, `backup.sh`, verify source-build `up --connect`   | `ops/kin/host/*`                                                          | —                                               | after a reboot, the server is reachable from the phone over T3 Connect; the watch catches up on GitHub activity from while it was stopped; a restore drill from backup works                                             | backend |

## Design corrections

1. **T3 scheduled tasks can't call server code.** Every run launches or posts to an agent thread (`runTask` → `ThreadLaunchService.launch` / `sendToThread`). Avalon Flow wraps their dispatch in a one-line layer hook (so its own tasks start no agent) and runs its own time triggers on `Scheduler`. "Deferrals on `once`" means Avalon Flow's `once`, with T3's schedule math.
2. **`fixed_time` uses the server's timezone**, with no per-task zone (`localNow`). Avalon Flow computes routines in each org's zone.
3. **T3 drops a `fixed_time` run that is more than 10 minutes late** (`isMissedFixedTimeRun`). Only `once` runs on wake-up. A crash mid-run can lose a T3 `once`. Avalon Flow's table never drops a fire and applies a late policy per kind.
4. **Memory merges are separate from approvals.** The shipped writer follows the memory repo guard rails above.
5. **Heads-up timing.** Section 6 reads as heads-up at due, then start 30 minutes later. This spec sends the heads-up 30 minutes before due and starts at due, so "I'll start at 9:00" holds. A late wake-up gives a 30-minute grace from wake.
6. **`INDEX.md` and its 36-hour rebuild are code**, not a lead session: cheaper, deterministic, and testable.
7. **A purge can't remove what GitHub keeps** for PRs (`refs/pull/*`, cached diffs) or copies elsewhere. Rotation is the fix for leaked credentials; the purge cleans the repo.
8. **The upstream background service doesn't run a source build**, and on macOS it runs only while the user is logged in. The fork needs its own LaunchAgent and automatic login.

## Open questions

- **Fencing T3's scheduling tools.** Can `McpToolAccess` remove `schedule_task` for specific threads, or does Avalon Flow need a check on `creationSource: "mcp"` in Avalon Flow projects? Decide with LEAD.
- **Owner-check day.** Should the weekly owner check move to the owner's quietest weekday, learned from activity?
- **Dream schedule per org.** Should one Avalon Flow host serving several orgs space their dreams, for example 15 minutes apart, so they don't compete for plan headroom?
