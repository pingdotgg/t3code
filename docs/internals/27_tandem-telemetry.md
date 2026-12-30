# Tandem telemetry and Tandem problem reports

Status: being built, off. One switch turns collection on: the TruSphere flag
`trucode.tandem.telemetry`, per person or for everyone. Nothing leaves a machine before TruSphere
says it is on for the person signed in there.

Why it exists: Tandem fails in ways only its user sees (a slow answer, a lost request, a microphone
that never opened). We need to see what fails and what is slow for everyone, and a person needs an
easy way to tell us.

```
pill, helper, session board ──▶ TandemTelemetry ──▶ allowlist ──▶ queue ──signed POST──▶ TruSphere
                                      │                                                    │
                                      └──▶ recent timeline (memory only)                   ├─ trucode_tandem_events
                                                   │                                       └─ /admin/tandem (the view)
"Report a problem with Tandem" ──▶ ProblemReportService ──▶ problem-reports intake ──▶ Work item
```

## Boundaries

- **`TandemTelemetry` (Hub server)** is the only module Tandem code calls. Recording never fails,
  never waits for the network or the disk and never changes what Tandem does.
- **The allowlist** (`tandemEvents.ts`) lists each event's fields. It uses the same projection as
  `eventProjection.ts`, with a stricter rule: a string is a fixed category, an id The Hub made, a
  version or a catalog model name. No field takes free text, so there is nowhere to put a word.
- **Delivery** reuses `AnalyticsService` (batching, retries) with TruSphere as the
  destination. Upstream's ingest never gets a Tandem event.
- **TruSphere** owns storage, retention, who may look, and the view. It checks the same lists again
  and drops what it does not know.
- **Problem reports** stay the one way to report ([25](25_problem-reports.md)). Tandem adds an entry
  point and a timeline.

## What never leaves

Audio, transcripts, what was asked, goals, findings, message text, names, on-screen text, window
titles, URLs, file paths, thread ids. A number derived from words (a character count) is not sent
either. A report carries the note its author wrote, and nothing else in words.

Nor does anything that identifies a person beyond their TruSphere user id: no IP address, location,
network, computer, user or folder name, and no list of apps or devices. A microphone or display is a
category or a count.

## Snooze, not off

Braden's decision (2026-12-30): this runs on work accounts, so nobody can turn it off for good.

- The only control a person has is a 24-hour snooze (`server.snoozeTandemTelemetry`). It ends by
  itself. The host sets the end, snoozing again does not extend it, and an end saved further away
  than 24 hours does not count.
- The Hub's Off/Minimal/Full level, `T3CODE_TELEMETRY_*` and `DO_NOT_TRACK` do not apply, because
  each would be a permanent way around the snooze. A company's managed policy and CI still stop it.
- Settings says what is collected, that `DO_NOT_TRACK` is ignored and that a snooze lasts 24 hours.
  Nothing is sent while Tandem is off, because that notice and the snooze are in Tandem's settings.
- What happened before a snooze may still go out after it. Nothing that happens during it does.
- A snooze sends `tandem.snoozed` with no fields, so the quiet is not read as a fault.
- A report is the person's own act, so it works during a snooze. The timeline is kept in memory
  throughout, leaves only inside a report and is cleared when someone else signs in.

## Events

Every event has `id` (UUID v7, the idempotency key), `at`, `boot` (random per server start) and
`seq` (1, 2, 3… within a boot). Every batch has the install id (hashed, as in
`docs/user/telemetry.md`), app version, channel, platform, architecture and server mode.

`session` is random per live session: from the microphone opening to it closing. `bubble` is the
board's own id (`b1`), unique within a boot. Times are whole milliseconds.

| Event                      | Fields                                                                                                                                                                                                                                                          |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tandem.started`           | `enabled`, `liveSession`, `spokenReplies` (booleans). Once per server start, when Tandem is on: the denominator                                                                                                                                                 |
| `tandem.snoozed`           | none. The person snoozed collection for 24 hours                                                                                                                                                                                                                |
| `tandem.session.started`   | `session`, `path`                                                                                                                                                                                                                                               |
| `tandem.session.ended`     | `session`, `path`, `reason` (`closed`, `helper-exited`, `turned-off`, `shutdown`), `durationMs`, and counts: `utterances`, `speechMs`, `asks`, `decisions`, `undecided`, `bubbles`, `corrections`, `popped`, `stops`, `echoes`, `handedToThread`, `pathChanges` |
| `tandem.path.changed`      | `session`, `from`, `to` (`call`, `fallback`, `thread`), `reason` (closed list, else `other`)                                                                                                                                                                    |
| `tandem.call.asked`        | `granted`, `reason` (closed list), `ms`                                                                                                                                                                                                                         |
| `tandem.call.ended`        | `session`, `reason`, `live`, `durationMs`                                                                                                                                                                                                                       |
| `tandem.decision`          | `session`, `source` (`call`, `fallback`), `model`, `outcome` (`decided`, `undecided`, `overtaken`, `failed`), `reason`, `ms` (question to answer), `sinceSpeechMs`                                                                                              |
| `tandem.bubble.started`    | `session`, `bubble`, `path`, `sinceSpeechMs` (last word to bubble)                                                                                                                                                                                              |
| `tandem.bubble.ended`      | `session`, `bubble`, `outcome` (`done`, `failed`, `stopped`, `popped`, `merged`, `promoted`, `not-started`), `durationMs`, `launchMs`, `firstStepMs` (last word to first taking the screen), `corrections`, `asked`                                             |
| `tandem.approval`          | `session`, `bubble`, `action` (`send`, `delete`, `buy`, `change-access`), `outcome` (`asked`, `given`, `withdrawn`), `via` (`instruction`, `spoken-yes`), `waitMs`                                                                                              |
| `tandem.step.checked`      | `action`, `verdict` (`approved`, `refused`, `off-board`), `reason` when refused (`no-quote`, `quote-not-heard`, `before-stop`, `already-used`), `undone`                                                                                                        |
| `tandem.stop`              | `session`, `how` (`escape`, `button`, `shortcut`), `bubbles`                                                                                                                                                                                                    |
| `tandem.request.delivered` | `outcome` (`dispatched`, `duplicate`, `superseded`, `dropped`, `failed`), `final`, `ms` (last word to thread)                                                                                                                                                   |
| `tandem.click_finder`      | `via` (`direct`, `trusphere`: which one took the click), `standIn` (the person's own did not answer), `outcome` (`found`, `failed`), `reason`, `ms`                                                                                                             |
| `tandem.reply`             | `engine` (`kokoro`, `apple`), `outcome` (`spoken`, `failed`), `firstSoundMs`                                                                                                                                                                                    |
| `tandem.helper.ended`      | `how` (`exited`: by itself, `lost`: no or wrong answer, `not-started`), `upMs`                                                                                                                                                                                  |
| `tandem.permission`        | `kind` (`accessibility`, `screen-recording`), `granted`. When first read and on each change                                                                                                                                                                     |
| `tandem.speech`            | From the helpers: `session`, `kind` (`microphone-failed`, `recognizer-failed`, `reconnected`, `audio-lost`), `source` (`apple`, `parakeet`, `windows`, `call`), `code` (closed list), `ms`                                                                      |

Closed lists the table leaves out. Any other value is stored as `other`:

- Session, path and call reasons: `released`, `dropped`, `account-changed`, `slow`, `busy`, `offline`,
  `signed-out`, `not-enabled`, `revoked`, `unsupported-protocol`, `no-model`, `provider-error`.
  A provider's own error text is never a reason; it becomes `provider-error`.
- `tandem.click_finder` reasons: `timeout`, `busy`, `offline`, `sign-in-required`, `not-configured`,
  `unsupported`, `not-found`, `refused`.
- `tandem.speech` codes: `permission-denied`, `no-device`, `device-busy`, `start-failed`,
  `interrupted`, `network`, `model-missing`.

Who records what: `TandemObserver.ts` wraps the live session and records the `session`, `path`,
`bubble` and `approval` events from its state, so the session knows nothing of telemetry. The rest
are recorded where they happen. `TandemTelemetry` puts the open session's id on every event that has
the field, and counts them for `tandem.session.ended`.

Not recorded yet:

- `tandem.speech`: the helpers do not report these failures.
- `echoes` in `tandem.session.ended`, `reason` in `tandem.path.changed` (the call or decision event
  just before has it) and `reason` in `tandem.step.checked`. A field we don't know is left out, never
  sent as 0.

Definitions that are easy to misread:

- A sleeping Tandem still has its microphone open, so its session goes on.
- `utterances` and `speechMs` count what was said aloud while Tandem was awake, its own voice
  included where the microphone heard it. `speechMs` runs from the first version of an utterance to
  its last voice, so it is a little short.
- A bubble ends once per run: a finished one that goes on starts over and ends again, without
  `launchMs` or `firstStepMs`. Leaving the board after it finished is no second end.
- `not-started` is a bubble whose thread could not be made.
- `corrections` counts changed goals. `asked` counts questions the person was shown.
- `tandem.request.delivered` is only for spoken words that go to the pill's thread. What the live
  session takes is a decision, not a delivery.
- An approved step that then failed is checked twice: `approved`, then `approved` with `undone`.
- `tandem.helper.ended` with `not-started` is sent once until a helper starts, however often it is
  tried.
- For the call, `ms` starts at the oldest words that waited for the decision. One on news alone has
  neither `ms` nor `sinceSpeechMs`.

- `sinceSpeechMs` starts at the last voice the microphone heard (`now - quietMs`), not when the text
  arrived, so it includes recognition delay. Typed requests have none.
- `withdrawn` covers a no, a correction, Stop and an approval that went away. The board does not
  tell them apart, so neither do we.
- `approved` means the quote was really heard, not that the approval was right: the cluster model
  approved 3 of 91 test clips wrongly, each with a real quote. An undo or a Stop soon after is the
  best sign of a wrong one.
- The microphone going off because the screen locked is not a failure and records no
  `tandem.speech`.
- `popped` is the orchestrator's or the person's "never mind". It is not a failure.
- `asks` counts questions put to a model, and each decision of the call as one. Per minute of speech it is `asks / (speechMs / 60000)`.

## Delivery

`GET /api/v1/trucode/tandem-telemetry` answers `{ success: true, data: { enabled } }` for the bound
person. The Hub asks at start, when the TruSphere account changes and every hour (every 5 minutes
while nobody answers), and queues events only while the last answer was yes. No binding, or no answer yet, means no.

`POST /api/v1/trucode/tandem-telemetry`, NIP-98 + `X-Kev-Binding` like the other TruCode routes:

```ts
interface TandemTelemetryBatch {
  schemaVersion: 1;
  installId: string; // 64 hex
  context: {
    appVersion: string;
    channel: string;
    platform: "darwin" | "win32" | "linux";
    arch: string;
    serverMode: string;
  };
  events: Array<{
    id: string; // UUID
    event: string;
    at: string; // ISO
    boot: string; // UUID
    seq: number;
    properties: Record<string, string | number | boolean>;
  }>;
}
// → { success: true, data: { stored, duplicates, unknown } }
```

- An unknown event is counted and skipped, and an unknown or invalid property is dropped, so an
  older TruSphere takes a newer Hub's batch. A malformed envelope is a 400, which The Hub drops.
- Flag off: 503 `TANDEM_TELEMETRY_DISABLED`. The Hub drops its queue and waits for the next yes.
- At-least-once: `id` is the primary key, so a resent batch stores nothing twice.

## Storage in TruSphere

- `trucode_tandem_events`: `id`, `event`, `at`, `received_at`, `user_id`, `install_id`,
  `app_version`, `platform`, `arch`, `boot`, `seq`, `session`, `properties` (JSONB).
- `user_id` is the TruSphere user. Names are looked up when the page is read, never stored here.
- The caller's address is kept out of the row and out of the request logs for the telemetry and
  problem-report routes.
- A daily job deletes events older than 90 days.
- Intake logs counts, never the body.

## The view

`/admin/tandem` in TruSphere, for super admins:

1. **Top problems**, ranked by people affected, then sessions: each with its count, the change
   from the period before, and the versions and systems it happens on.
2. **Health**: sessions, people, bubbles by outcome, and the middle and slowest-5% times from last
   word to bubble, to decision and to first step.
3. **Reports**: Tandem problem reports with links to their Work items.
4. Filters: period, app version, Mac or Windows.

The software factory reads the same data at `/api/v1/trucode/tandem-reader` with its own read-only
service account, never a person's: the report, single events, and for one problem report the
reporter's events around it and how many people have the same problem.

## Reports

- "Report a problem with Tandem" opens the existing report dialog with `area: "tandem"`: Tandem's
  settings, the command palette and Tandem's settings on both mobile clients.
- The server adds `tandem-timeline.ndjson` to the report's `logs`: the events above from the last 15
  minutes, as projected, without install or person. The title starts with "Tandem problem". The
  intake adds the label `tandem` when that log is there, so the wire shape stays as it is.
- Asking Tandem ("report a problem with Tandem, it keeps missing my first word") starts a bubble that
  files it with `t3_report_problem` ([25](25_problem-reports.md#open-decisions)). The live model can't
  file anything itself, so its rules say the request is for Tandem. The place of that line matters:
  next to `start` it made the model act on phone calls or keep finished bubbles, so rerun the whole
  [tandem-orchestrator](../../evals/tandem-orchestrator/) set when changing it. While
  problem reports are on, a bubble's own rules exempt that tool, not the subject, from the approval
  other sends wait for; without that, GPT models never sent it.

## How we'll know the numbers are right

- **Nothing missing**: within a boot, the highest `seq` minus the events stored is what was lost.
  The view shows it as a percentage next to the totals.
- **Nothing doubled**: resending a batch on stage changes no count.
- **Nothing in words**: a test puts a marker phrase into every field of every event, and into every
  text Tandem handles in a full session, and finds it in neither the batch nor the timeline.
  TruSphere has the same test on its side.
- **They match reality**: for one scripted session on each of Mac and Windows, the stored counts
  equal what was done by hand.
- **Coverage**: only a Hub signed in to TruSphere can send. The view shows installs, so compare it
  with the number of people signed in before reading "everyone".

## Failure and re-run behaviour

Unsent events wait in memory (the newest 1,000) and are retried for up to 30 minutes. A restart
loses at most what the last flush did not send; `seq` shows a loss except at the very end of a boot.
A helper crash is recorded by the server, which outlives it.
