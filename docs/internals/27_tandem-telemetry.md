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
  never waits for the network and never changes what Tandem does.
- **The allowlist** (`tandemEvents.ts`) lists each event's fields. It uses the same projection as
  `eventProjection.ts`, with a stricter rule: a string is a fixed category, an id The Hub made, a
  version or a catalog model name. No field takes free text, so there is nowhere to put a word.
- **Delivery** reuses `AnalyticsService` (tiers, opt-out, batching, retries) with TruSphere as the
  destination. Upstream's ingest never gets a Tandem event.
- **TruSphere** owns storage, retention, who may look, and the view. It checks the same lists again
  and drops what it does not know.
- **Problem reports** stay the one way to report ([25](25_problem-reports.md)). Tandem adds an entry
  point and a timeline.

## What never leaves

Audio, transcripts, what was asked, goals, findings, message text, names, on-screen text, window
titles, URLs, file paths, thread ids. A number derived from words (a character count) is not sent
either. A report carries the note its author wrote, and nothing else in words.

## Consent

- The saved telemetry level applies. **Off** sends nothing. Minimal and Full send the same Tandem
  events. `DO_NOT_TRACK`, `T3CODE_TELEMETRY_*` and managed policy keep their precedence.
- Today The Hub ships no upstream key, so `AnalyticsService` locks the level to Off and nobody can
  choose one. While Tandem telemetry is on for the person, Settings shows and saves the real choice,
  and says that the data goes to Truly Free.
- A report is the person's own act, so it works at any level. The timeline is kept in memory at
  every level and leaves only inside a report.

## Events

Every event has `id` (UUID v7, the idempotency key), `at`, `boot` (random per server start) and
`seq` (1, 2, 3… within a boot). Every batch has the install id (hashed, as in
`docs/user/telemetry.md`), app version, channel, platform, architecture and server mode.

`session` is random per live session: from the microphone opening to it closing. `bubble` is the
board's own id (`b1`), unique within a boot. Times are whole milliseconds.

| Event                      | Fields                                                                                                                                                                                                                                                          |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tandem.started`           | `enabled`, `liveSession`, `spokenReplies` (booleans). Once per server start: the denominator                                                                                                                                                                    |
| `tandem.session.started`   | `session`, `path`                                                                                                                                                                                                                                               |
| `tandem.session.ended`     | `session`, `path`, `reason` (`closed`, `helper-exited`, `turned-off`, `shutdown`), `durationMs`, and counts: `utterances`, `speechMs`, `asks`, `decisions`, `undecided`, `bubbles`, `corrections`, `popped`, `stops`, `echoes`, `handedToThread`, `pathChanges` |
| `tandem.path.changed`      | `session`, `from`, `to` (`call`, `fallback`, `thread`), `reason` (closed list, else `other`)                                                                                                                                                                    |
| `tandem.call.asked`        | `granted`, `reason` (closed list), `ms`                                                                                                                                                                                                                         |
| `tandem.call.ended`        | `session`, `reason`, `live`, `durationMs`                                                                                                                                                                                                                       |
| `tandem.decision`          | `session`, `source` (`call`, `fallback`), `model`, `outcome` (`decided`, `undecided`, `overtaken`, `failed`), `reason`, `ms` (question to answer), `sinceSpeechMs`                                                                                              |
| `tandem.bubble.started`    | `session`, `bubble`, `path`, `sinceSpeechMs` (last word to bubble)                                                                                                                                                                                              |
| `tandem.bubble.ended`      | `session`, `bubble`, `outcome` (`done`, `failed`, `stopped`, `popped`, `merged`, `promoted`, `not-started`), `durationMs`, `launchMs`, `firstStepMs` (last word to first input posted), `corrections`, `asked`                                                  |
| `tandem.approval`          | `session`, `bubble`, `action` (`send`, `delete`, `buy`, `change-access`), `outcome` (`asked`, `given`, `withdrawn`), `via` (`instruction`, `spoken-yes`), `waitMs`                                                                                              |
| `tandem.step.checked`      | `action`, `verdict` (`approved`, `refused`, `off-board`), `reason` when refused (`no-quote`, `quote-not-heard`, `before-stop`, `already-used`), `undone`                                                                                                        |
| `tandem.stop`              | `session`, `how` (`escape`, `button`, `shortcut`), `bubbles`                                                                                                                                                                                                    |
| `tandem.request.delivered` | `outcome` (`dispatched`, `duplicate`, `superseded`, `dropped`, `failed`), `final`, `ms` (last word to thread)                                                                                                                                                   |
| `tandem.click_finder`      | `via` (`direct`, `trusphere`), `outcome` (`found`, `failed`), `reason`, `ms`                                                                                                                                                                                    |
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

Definitions that are easy to misread:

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
- `asks` counts questions put to a model. Per minute of speech it is `asks / (speechMs / 60000)`.

## Delivery

`GET /api/v1/trucode/tandem-telemetry` answers `{ success: true, data: { enabled } }` for the bound
person. The Hub asks at start, when the TruSphere account changes and every hour, and queues events
only while the last answer was yes. No binding, or no answer yet, means no.

`POST /api/v1/trucode/tandem-telemetry`, NIP-98 + `X-Kev-Binding` like the other TruCode routes:

```ts
interface TandemTelemetryBatch {
  schemaVersion: 1;
  tier: "minimal" | "full";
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

- `trucode_tandem_events`: `id`, `event`, `at`, `received_at`, `person_id`, `install_id`,
  `app_version`, `platform`, `arch`, `boot`, `seq`, `session`, `properties` (JSONB).
- `trucode_tandem_people`: a random `id` per TruSphere user. Events hold only this id. Named or
  pseudonymous is then a choice about reading: a named view joins this table, a pseudonymous one
  never does. Deleting a row makes that person's history anonymous for good.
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

## Reports

- "Report a problem with Tandem" opens the existing report dialog with `area: "tandem"`: Tandem's
  settings, the command palette and Settings on both mobile clients.
- The server adds `tandem-timeline.ndjson` to the report's `logs`: the events above from the last 15
  minutes, as projected, without install or person. The title starts with "Tandem problem". The
  intake adds the label `tandem` when that log is there, so the wire shape stays as it is.
- Asking Tandem ("report a problem with Tandem") needs a tool, which is model-facing text. It ships
  in its own PR, after the evals in [evals/README.md](../../evals/README.md).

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
