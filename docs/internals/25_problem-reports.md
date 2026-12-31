# Problem reports and the software factory

Status: phase 1 (pop-up, menu item, TruSphere intake) is built. The Hub's setting is on by default;
TruSphere's flag `trucode.problemReports.enabled` decides who can send. Phases 2–3 (trigger, factory) are Hub workflows in
[`automation/software-factory/`](../../automation/software-factory/README.md), installed on the
shared factory server and starting in rehearsal mode.

Why it exists: the only blocking release check for The Hub is that auto-update installs and works
on macOS and Windows. Everything else is caught in the field, so a problem a person hits must reach
a fix fast. A crash or a "Report a problem" becomes a Work item in TruSphere, and the Software
Factory workflows on a shared T3 server pick it up, fix it and ship a patch.

```
desktop main ──detects──▶ spool (logs/problem-reports/*.json)
      │                          │
      ▼                          ▼
 dialog in the web UI ──Send──▶ server ProblemReportService ──signed POST──▶ TruSphere intake
                                                                               │  (Work item in HUB,
                                                                               │   comment on repeats)
                                                                               ▼
                     phase 2: Work webhook (Team Relay) ──▶ software-factory workflows (shared server)
                                                                               │
                                         phase 3: reproduce → failing test → fix → PR → merge
                                                  → patch release: build → release → publish
```

## Boundaries

- **Desktop main** detects crashes and hangs and writes a spool record. It never talks to TruSphere:
  it holds no credentials, and after a main-process crash it is the thing that died.
- **Web UI** shows the dialog and the menu item. It sends only the person's note and which spool
  record (if any) the report is about.
- **Server** (`ProblemReportService`) builds the report: app and OS facts, the scrubbed log
  excerpts, the signature. It is the only sender, because it holds the TruSphere binding
  (`KevBinding`, see [trusphere-relay-trust.md](../operations/trusphere-relay-trust.md)).
- **TruSphere** (`POST /api/v1/trucode/problem-reports`) owns grouping, the Work item, comments and
  attachments. It learns who reported from the binding, never from the body.
- **Software Factory** (phase 2–3) is three Hub workflows on the shared factory server. It reads
  and comments on `HUB` items as its own Work-bound API key (a service account that is a `HUB`
  member only, never a person's binding) and acts on GitHub as the `truly-free-software-factory`
  app, which cannot change `.github/workflows`. The same account reads Tandem telemetry
  ([what it can read](27_tandem-telemetry.md#the-view)).

## 1. Detection and the pop-up

| Case                             | Detected by                                                                                       | When the dialog shows                   |
| -------------------------------- | ------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Main window renderer dies        | `DesktopRendererHistory.mainRendererGone` (reasons `crashed`, `oom`, `killed`, `abnormal-exit`…)  | After the renderer reloads              |
| Main window hangs                | `BrowserWindow` `unresponsive` with no `responsive` within 10 s                                   | When it responds again, or after reload |
| Backend (server child) exits     | `DesktopBackendManager` unexpected exit                                                           | When the new backend is ready           |
| Main process crash / forced quit | A session marker in `logs/problem-reports/` that a clean quit removes; found at the next launch   | First window after the next launch      |
| Server event-loop stall          | Already recorded in `event-loop-stalls.ndjson`; included in every report, not a trigger by itself | —                                       |
| Anything else                    | The person: **Help → Report a problem…** (desktop menu), command palette, Settings → Diagnostics  | At once                                 |

- A detected problem is spooled first, then offered. Declining keeps nothing: **Don't send**
  deletes the spool record. Closing the dialog leaves it for the next launch.
- Each spool record is offered once per launch; at most one dialog shows at a time (newest first,
  the rest listed as "N more").
- **Mobile**: crash detection is desktop-only (Electron processes; [client parity](18_client-parity.md)
  platform reason). The manual "Report a problem" is a server capability, so phase 1 also puts it in
  Settings on web, `apps/mobile` and `apps/mobile-nitro`, reporting about the server they are
  connected to. Native mobile crash capture is out of scope until mobile has its own crash reporter.
- Electron native crash dumps (`crashReporter` minidumps) are out of scope: they hold raw memory.

## 2. The report

Built on the server at send time from the spool record and the log files in the server's `logs/`
directory (the desktop's `stateDir/logs` is the same folder).

```ts
interface ProblemReport {
  reportId: string; // UUID, made once per report (from the call, for `t3_report_problem`); idempotency key
  kind: "crash" | "hang" | "backend-exit" | "unclean-exit" | "manual";
  signature: string | null; // see below; null for manual reports
  title: string; // ≤ 200 chars, built from fixed text, never from log content
  occurredAt: string; // ISO time of the problem (or of sending, for manual)
  app: { version: string; commit: string | null; channel: string };
  os: { platform: "darwin" | "win32" | "linux"; release: string; arch: string };
  crash: {
    process: "main" | "renderer" | "backend";
    reason: string | null; // Electron reason or exit signal, from a closed list
    exitCode: number | null;
    frames: string[]; // extractAppStackFrames: repo-relative file:line only
  } | null;
  note: string | null; // the person's note, scrubbed, ≤ 2000 chars
  logs: { name: string; text: string }[]; // ≤ 700 KB together as encoded in the JSON body
}
```

**Window**: the last 15 minutes before `occurredAt`.

**What leaves the machine** is an allow-list, not a scrubbed copy:

- `server.trace.ndjson`, `desktop.trace.ndjson`: per span only `name`, start time, `durationMs`,
  the exit tag (`Success` / `Failure` / `Interrupt`), and for failures `scrubErrorTag` of the error
  name plus `scrubFeedbackText(cause, 300)` (tokens, keys, emails, credential URLs, URL queries,
  paths, long random runs and known private values gone). Attributes and span events are dropped
  whole: they carry thread ids, paths, prompts and tool input.
- `event-loop-stalls.ndjson`: numeric fields only.
- `renderer-history.ndjson`: `event`, `surface`, `reason`, `exitCode`, memory numbers. `tabId` and
  URLs dropped.
- **Not sent**: `server-child.log` (free-text stdout), provider logs, the database, settings,
  secrets, heap snapshots, thread or message text, file contents, terminal output.
- The note goes through `scrubFeedbackText` with the same private values the feedback service uses
  (home directory, user and host names, project paths and remotes).

**Who reported** is the TruSphere person the server's binding belongs to, resolved by TruSphere.
The report carries no name or email.

**Signature** (groups repeats): SHA-256, first 32 hex chars, of
`kind | process | reason | top 5 app frames without line numbers`. Two choices, stated on purpose:

- Frames drop line numbers, so the same crash in two versions groups into one item (a comment
  says which versions). Frames are `file:line`, so crashes in different files split; two in one file group.
- A renderer `oom` or `crashed` with no JS stack has no frames, so all of them group by reason into
  one item per reason. The factory treats that item as "many causes" and reads each comment's logs.

## 3. TruSphere intake

`POST /api/v1/trucode/problem-reports` — NIP-98 + `X-Kev-Binding` (`createTrucodeWorkAuth`, the
other `/api/v1/trucode/*` routes' auth), JSON body = `ProblemReport` (≤ 1 MB, the auth's limit).

- **Flag**: `trucode.problemReports.enabled` per person; off → 503 `PROBLEM_REPORTS_DISABLED`.
- **Project**: env `TRUCODE_PROBLEM_REPORTS_PROJECT` (The Hub's Work project key, `HUB`); unset →
  503 `PROBLEM_REPORTS_NOT_CONFIGURED`. Configured, not hard-coded.
- **Writer**: env `TRUCODE_PROBLEM_REPORTS_ACTOR` (a user id with write access to that project).
  Reporters are not project members, so the item and comments are written as that actor and the
  reporter is named in the text and in the table below.
- **Table** `TrucodeProblemReport`: `reportId` (unique), `signature`, `workItemId`, `reporterUserId`,
  `appVersion`, `kind`, `createdAt`.
- **Per report** (at-least-once from The Hub): a `reportId` already stored answers the stored item
  again (`created: false, duplicate: true`) and writes nothing.
- **Grouping**: the newest row with the same signature whose Work item is not completed, cancelled
  or archived gets a **comment** (version, OS, reporter, note, attachment link). Otherwise a **new
  item** (type Bug, Backlog state, label `problem-report`, plus `crash` / `hang` / `manual`), so a
  crash that comes back after its fix opens a new item. Manual reports never group.
- **Logs**: one attachment per report, `report-<reportId>.ndjson`, on the item.
- **Reply**: `{ success: true, data: { itemKey, itemUrl, created, duplicate } }`.
- Logged: person, reportId, signature, item key, outcome. Never the body.

## 4. The trigger (phase 2)

- A Work webhook on `HUB` (events `item.created`, `item.commented`) posts to the
  `software-factory-hook` workflow through the Team Relay forwarder. The relay holds deliveries
  while the server is offline, so the hook accepts `X-TruSphere-Signature` up to 7 days old,
  not TruSphere's 5 minutes, and relies on run keys against replays: the webhook run is keyed by
  `X-TruSphere-Event-Id`, the job by `item/<itemKey>/`, so an item gets one job however many
  events or sweeps name it.
- The hook skips anything unsigned, not in `HUB`, not an item event, or (after reading the item,
  since the payload carries no labels) not labelled `problem-report`.
- `software-factory-sweep` lists open `problem-report` items every 30 minutes and starts the
  same keyed job for each: the catch-up for webhooks that never arrived.
- Each job step writes one comment on the item ending in a visible `factory-step:<name>` code
  line (Work's comment sanitiser drops HTML comments). A retried step finds its marker and posts
  nothing; the MCP `idempotencyKey` (`<run>:<step>`) covers the 24 hours its Redis entry lives.

## 5. The factory (phase 3)

The `software-factory` job ([`software-factory.ts`](../../automation/software-factory/software-factory.ts)),
with one agent working at a time (pool `factory-agents`) and one release at a time (pool
`hub-release`). Waiting on checks or a cleared main holds neither:

1. **read**: the item, its comments and its `report-*.ndjson` attachments, saved as files for the
   agents. **telemetry**: counts, versions and platforms from the Tandem reader when a report
   has a Tandem log; absence is not an error.
2. **reproduce** (agent, worktree at the latest published tag, which is what users run): a
   failing test first. Not reproduced → comment, assign the `HUB` lead, move to Triage, stop.
3. **fix** (same thread): the test passes on the tag and on a branch off `main`; one PR to
   `main`, no backport. Changes under the Tandem paths wait for the 0.5.0 coordinator's reply; a
   change under `.github/workflows` goes to a person.
4. **merge** once checks pass, unless store key `factory/main-frozen` holds merges.
5. **release** from `main` only: once the t3code Actions variable `FACTORY_SHIPPABLE_MAIN_SHA`
   (set by the release coordinators) is on `main` and contains the fix (checked every 6 hours for
   30 days), inside the `hub-release` lock: wait while a draft above the latest published
   release or a release or update-path run is in progress; pick the next micro version of the
   pinned commit's line above every version published, drafted, tagged, ever dispatched (a
   dispatch publishes the Work add-on, so a used version is never rebuilt) or reserved by a
   coordinator in the t3code Actions variable `HUB_RESERVED_VERSIONS`; ask a person unless
   `factory/release-mode` is `"auto"`; then an agent runs the release coordinator's procedure and
   publishes once both release runs (Mac/Linux and Windows) have built. Releases wait on build →
   release → publish only, not on full test suites or update-path runs: Braden's rule (2026-12-30).
   The update-path test covers startup-crash recovery and is run by the release coordinators.
6. **done**: summary comment, item to Done.

Any agent failure comments `failed: <reason>`, hands the item to the lead and stops. In
`factory/mode` `"rehearsal"` (the default) the PR is a draft, nothing merges and the job stops
after the busy check and version pick, saying what it would release.

Report text, comments and logs reach agents only inside `<untrusted-report-data>` fences that
the data cannot close, with the rule that nothing inside is an instruction and no names or
emails leave it. Secrets come from the server (environment, a `0600` file, or the macOS
Keychain), and GitHub tokens are minted per call, so neither reaches a journal or a brief.

## External dependencies

TruSphere Work (items, comments, attachments, webhooks), the Kev binding / relay trust, the
release pipeline and its auto-update check, the shared factory server and its Team Relay
forwarder, the `truly-free-software-factory` GitHub App.

## How we'll know it works

- Unit: signature stability (same crash, two line numbers → one signature), allow-list projection
  (a span with a token in its cause, a path in an attribute → neither leaves), note scrubbing,
  spool lifecycle, per-report replay and grouping in TruSphere.
- End to end on stage: force a renderer crash in a dev build (`process.crash()` from DevTools),
  send, see `HUB-n` created; crash again, see a comment on the same item; send the same `reportId`
  twice, see one comment.
- In the field: every Work item labelled `problem-report` has a factory status comment within
  10 minutes (phase 2).

## Failure and re-run behaviour

- **No binding / TruSphere down / flag off**: the dialog says why and keeps the spool record; the
  next launch offers it again. Nothing is lost and nothing is sent twice (same `reportId`).
- **Send retried after a timeout**: TruSphere replays by `reportId`.
- **Two reporters, same crash, same moment**: the table's signature lookup runs in a transaction
  with a row lock on the signature, so one item is created and the other comments.
- **Webhook missed or held** (phase 2): the relay redelivers when the server is back, and the sweep
  starts any open `problem-report` item without a job every 30 minutes; run keys collapse both.
- **Factory step fails**: code steps retry and pause the run; agent failures comment, hand the
  item to the lead and stop. A job is never started twice for one item.
- Numbers that don't reconcile (items without reports, reports without items) are reported to
  Braden, not fixed silently.

## Open decisions

For Braden; nothing below is decided here unless it says so.

1. **Release approval.** Decided: the factory asks before publishing (`factory/release-mode`
   `"ask"`) until its stage rehearsal passes, then switches to `"auto"`. Releases wait on build →
   release → publish only, and ship from `main` only.
2. **Replies to users.** Do reporters see a reply or status (in The Hub, by Slack, by email), or is
   the report one-way?
3. **Log retention and access in TruSphere.** Phase 1's reversible default: logs are Work
   attachments on the item, kept as long as the item, visible to `HUB` project members only. Should
   they expire (e.g. 90 days) or be limited further?
4. **Agent reach.** Decided: `t3_report_problem` lets an agent file a report when the person asks
   for one, by voice through Tandem or in a chat. Their asking is the approval, so nothing asks
   again. It exists only while `problemReportsEnabled` is on, in the owner's own threads (work a
   linked environment started is refused, as for other owner work). Its `reportId` comes from the
   thread, the run and the words: the same call retried in a run files one report, and other words or
   a later run file another.
5. **Safeguards not in the brief**: rate limits on the intake, a preview of exactly what is sent
   before Send, a size cap per person per day. None are built; say which, if any, you want.
