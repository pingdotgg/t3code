# Tandem: real-time voice

Tandem ([19_desktop-control.md](19_desktop-control.md)) hears the person with Apple's on-device
`SpeechTranscriber` and sends what they said to a thread. Today the pill waits until it guesses
the request is finished and the agent then starts from nothing. By default it sends 0.9 to 2.2 s
after the last speech result, volatile text included, so it often fires mid-sentence. With
`desktopControlCarefulVoice` it counts loud audio or changed volatile text as activity, asks for
`finalize` after 1.2 s of quiet, sends finals once that same quiet reaches 1.5 to 3 s, sends
volatile text as is at 6 s, and restarts the turn with a `revises` copy when speech resumes.
Either way it feels slow, and a wrong guess gets acted on ("Open the helpdesk chat and send a
message" with no message).

This page makes Tandem feel live without a real-time speech model. The listener still only feeds
the thread: fast transcription and adaptive endpointing cut dead silence on short commands, long
multi-clause requests send one early draft once a real clause has settled, and the finished words
follow as one final message. Outward actions (send, delete, buy, role changes) wait for the
finished utterance. The pill stays quiet.

The target feel is OpenAI's Skydive. From its demo videos (9 timed instances; speech end from
whisper, ±0.3 s; audio and video sync not verified across edits): median 1.47 s from the end of a
command to the first visible response, 0.6 to 1.5 s for clicks and navigation, about 3 s for
sends. It keeps listening while it works, speaks no replies, shows short status words, and sends
on an explicit "send it" with no confirmation. Those numbers mix captions, clicks and sends and
come from edited videos, so our targets below are per action kind and are checked against our own
baseline, not against them.

## Boundaries

- **Pill (Swift helper).** Owns listening, word stability, adaptive endpointing, and whether a
  revision is an additive continuation or a new/contradictory request. It does not decide what a
  request means.
- **Server (`desktopControl/`).** Turns drafts and finals into thread messages, dedupes them,
  coalesces superseded drafts for non-steerable providers, tracks which revision each thread has
  been given, and enforces the server-side forwarding gate (`t3_thread_send`). It does not
  interpret the request either.
- **Agent (the thread's provider).** The only thing that decides what to do and which GUI actions
  are reversible vs outward-facing.
- **Not built:** a side model that decides on its own, a real-time speech model, spoken replies,
  confirmation dialogs, extra screenshots ahead of time (the pill already starts quiet frames on
  open; more prefetch waits for measurements), or a global `Return`/AX-label blocker in the Swift
  helper (see Action safety).

## Flag and rollout

One server setting, `desktopControlRealtimeVoice` (boolean, default `false`), added to the
settings schema and patch schema, with controls in Settings > Labs > Tandem on web (and so the
desktop app), `apps/mobile-nitro`, and `apps/mobile` so a remote Mac can be switched from a phone
over any connection mode. Like careful voice, it is not among the preferences agents can change
(`t3_environment_preferences_update`). The server pushes voice settings to the helper with the
`voice` op; changes apply the next time listening starts.

The setting ships together with the first working behavior PR — never as a user-visible no-op
toggle — and is mutually exclusive with `desktopControlCarefulVoice` in the UI (either a single
Voice mode selector or disabling careful voice while real-time voice is on) so users cannot turn
on two contradictory voice modes at once.

Off, Tandem behaves exactly as today. On, it replaces both endpointing modes and the "…"
convention. The owner turns it on for their own trial; rollout after that is the owner's
decision.

## Data model

An **utterance** is what the person says between two committed ends. The pill mints its id
(`u-<uuid>`). It has at most two drafts and one final, each carrying the whole text so far:

- `draft` revisions: emitted only once a real actionable clause has settled (not on 2-word
  openers like "Open my" or "Can you"). Short single-clause commands go straight to `final`.
- one `final` revision, always, even when its text equals the last draft.

Helper to server (replaces `prompt` when the flag is on):

```json
{
  "event": "utterance",
  "id": "u-…",
  "rev": 2,
  "final": true,
  "continuation": true,
  "text": "…",
  "voiceStart": 812.4,
  "voiceEnd": 815.1,
  "sentAt": 815.8
}
```

`voiceStart`/`voiceEnd`/`sentAt` are on the helper's monotonic clock, for metrics only
(`voiceEnd` is the microphone's last loud sound `lastLoud`, never late transcript arrival).
`continuation` is `true` when this revision extends the previous sent revision's settled prefix
of the same utterance; a continuation does **not** trip `StopSignal` to abort an in-flight
reversible `desktop_act` batch. A contradictory revision (prefix changed) or a new utterance sets
`continuation: false` and stops the running batch as a steer.

Server to helper:
`{"op":"ack","id":"u-…","rev":2,"outcome":"dispatched|duplicate|superseded|dropped"}`. Every
revision gets exactly one terminal ack, including drafts the server coalesced away or dropped.
Acks are events on the helper's output side, not replies on its one request lane, so they never
wait behind a running batch. The helper resends an unacknowledged revision, same id and rev,
after 2 s. This is at-least-once for as long as the helper process and its pipe live; there is no
reconnect to the same helper, so a helper or server restart loses the in-flight utterance and the
pill shows "Couldn't send", as today.

Server state, in memory, per pill session:

- `utterances: Map<id, { thread, lastRev, final, lastSentText }>`. An utterance is pinned to the
  thread its first revision went to; later revisions follow it there even if desktop ownership
  moves.
- `delivered: Map<thread, { utteranceId, rev, final }>`: the newest revision dispatched to each
  thread.

Nothing new is persisted. Helper exit or stop clears in-memory utterance and generation state.

## Pill: stability and the end of an utterance

`fastResults` and `volatileResults` are on when the flag is on. `fastResults` trades accuracy
for speed, which is why drafts wait for a settled clause and outward actions wait for `final`.

A word is **stable** when it is in finalized text, or when the volatile text up to and including
it has not changed for 300 ms of wall time (500 ms for the last word), measured per audio range,
not per result count, so sparse updates do not starve it and frequent updates do not reset it.

- **First draft:** sent only when the stable prefix has **at least 4 words** (or hits a clause
  boundary `,` / `and` / `then` after at least 3 words) and the person is still speaking or has
  paused under the end threshold. This avoids waking the agent on `"Open my"` or `"Hey can"` and
  keeps short commands to a single `final` message.
- **Second draft:** sent only if the stable text gains another clause (4+ new words or a clause
  boundary) and at least 1 s has passed since the first draft.

The **end** is measured on the microphone's own speaking signal (`level >= 0.08`, tracked as
`lastLoud`), with new volatile text also resetting the quiet timer while speech is arriving, and
unfinished words outranking punctuation (because the transcriber puts periods at mid-request
pauses):

| Last word                                                          | Quiet before ending |
| ------------------------------------------------------------------ | ------------------- |
| A trailing word (today's list: `and`, `to`, `the`, `um`, …) or `,` | 1500 ms             |
| Ends `.` `?` `!`                                                   | 600 ms              |
| Anything else                                                      | 800 ms              |
| Cap since the last loud voice                                      | 3000 ms             |

Reaching the end is provisional. The helper asks `SpeechAnalyzer` to finalize through the
timestamp of the last audio buffer fed into the stream (tracking buffer `CMTime` on
`AnalyzerInput`) and waits up to 400 ms for finalized results. If speech resumes before that, the
utterance continues. If finalize times out or fails with text still buffered, the helper promotes
the settled text to `final` rather than silently deadlocking the utterance; if nothing settled
was heard, it drops the empty utterance and shows no stuck state. Return on the empty composer,
the send button, or mic-off end the utterance at once and finalize before sending instead of
cancelling the results task first.

Speech after a committed final starts a new utterance. Today's 4 s and 8 s `revises` windows,
which turned unrelated noise into turn restarts, are not used.

## Server: delivering drafts and finals

- **Rules and compact markers.** As on `main` (`pillRules` sent on thread launch and on each
  turn's first desktop call), rules are not repeated on every message. When real-time voice is on,
  `pillRules` tells the agent: live speech arrives as drafts until a message with the same id says
  `finished`; start reads, looks, and reversible navigation/prep on drafts; never send, delete,
  buy, or change roles until the `finished` message arrives; reply `Done.` or a short title,
  never narrate. Each message carries a one-line marker — `[Tandem u-7f3a · draft 1]` or
  `[Tandem u-7f3a · finished — you may now send, delete, buy or change roles]` — followed by the
  whole text. A `final` whose text equals the last draft is still delivered so an agent that ended
  its turn waiting is always woken up.
- **Typed requests are finished.** Text typed and sent from the pill composer still goes as a
  `prompt` and counts as `final` for its run.
- **Existing `mode: "auto"`, no restarts, one pending revision.** Revisions dispatch through the
  existing `mode: "auto"` path (`ThreadManagementService.sendToThread`), which steers an active
  steerable run and queues or starts otherwise — never `mode: "restart"`. The server keeps at most
  one undelivered revision per utterance: a newer one replaces a queued older one before dispatch.
  For providers that do not support active steering, drafts are dropped (acked `dropped`) and only
  the `final` is dispatched, avoiding multi-turn thrash.
- **Dedupe.** `commandId` and `messageId` are `desktop-pill:<utteranceId>:<rev>`. Orchestration
  already reserves command ids, so a resent revision is a no-op; a `rev` at or below `lastRev` is
  dropped before dispatch.
- **No "…" and no nudge** when the flag is on. An agent that cannot act yet on a draft does only
  reads and ends its turn; the `final` always arrives and starts it.

## Action safety

Why there is **no global `Return`/AX-label blocker** in the Swift helper: two adversarial reviews
and a code review showed that blocking every `Return`/`Enter` keypress before `final` breaks
reversible navigation (Spotlight/Raycast, browser URL bar, `Cmd+K` quick switchers, search bars),
while still missing unlabeled SVG Send buttons, Space on focused buttons, and 0.8 s mid-sentence
pauses. That combination adds latency and friction without providing a real hard guarantee.

Instead, action safety uses two clean boundaries:

1. **Agent policy (reads & reversible prep early; outward actions after `finished`).**
   - **Read:** `desktop_observe`, move, scroll, wait — runs on drafts.
   - **Reversible:** open app/URL, Spotlight/URL-bar/search navigation, clicks, typing into a
     composer without submitting — runs on drafts.
   - **Outward & irreversible:** sending a message/email, posting, deleting, buying/paying,
     changing roles/permissions — agent waits for `[Tandem <id> · finished]`.
2. **Server-side gate on `t3_thread_send` forwarding.** Tandem-origin forwarding to another thread
   as the user is allowed only when the forwarding run's newest delivered pill revision is `final`
   (and no newer revision is pending). This boundary is exact and has zero false positives.

**Escalation path if automatic ends prove too eager:** if live testing shows cut-off sends > 0 or
wrong early actions > 1 in 20, add an explicit-commit rule for sends/deletes/purchases (waiting
for `"send it"` or Return in the pill, matching Skydive's observed behavior) rather than adding
pixel/AX heuristics on the input path.

## Quiet pill

Aligned with `main`'s pill UI (which has no answer card under the pill; short replies go through
`helper.answer` into an open `answer` callout or a small bubble below the pill):

- While the flag is on, runs that only saw drafts never send `helper.answer` (no streaming
  preambles or partial narration).
- Only the completed last assistant message of the run that handled the utterance's `final`
  reaches `helper.answer`, capped at 8 words with an ellipsis unless it is streaming into an
  explicit on-screen `answer` callout (`tandemAnswerOnScreen`).
- `Done.` and short confirmations show only as the pill's status word, never a bubble.
- While listening, the pill shows a fixed `"Listening"` status instead of live volatile words. No
  spoken replies are added.

## Timing log

Flag-independent (PR #131), so the flag-off baseline is measured with the exact same pipeline.
The helper stamps, on its monotonic clock: `voiceStart` and `voiceEnd` (from the microphone's
`lastLoud`, never late recognizer arrival), `sentAt`, each frame's `capturedAt`, and the first
visible action `postedAt` (mouse, keyboard, `open`, and on-screen `ink`/`callout`). The server
writes one `tandem.voice` log event per request (ids and timings only, never text), computing
`frameAgeSeconds` only when a pointer action actually used a frame observed by `observe` or
`locate`. `scripts/tandem-voice-metrics.ts` turns those lines into p50/p90 reports.

## Latency budget (flag on)

From the end of speech (`lastLoud`):

| Step                                                  | Budget                   |
| ----------------------------------------------------- | ------------------------ |
| Agent already working from a clause draft             | −1.5 to 0 s (before end) |
| End threshold, then `finalize`                        | 0.7–1.2 s                |
| Steer pickup at the next tool boundary                | 0–0.8 s                  |
| Model to the next `desktop_act` (not already started) | 0.8–1.5 s                |
| Helper posts input                                    | 0.05–0.2 s               |

Targets, against the flag-off baseline on the same scripted commands:

- **Clicks and navigation:** first posted input p50 ≤ 1.5 s, p90 ≤ 2.5 s after the end of speech.
- **Sends:** posted p50 ≤ 3 s after the end of speech.
- **On-screen answers:** first drawn callout p50 ≤ 2.5 s after the end of speech.

## Metrics

- **Time to first action:** spoken end (`lastLoud`, cross-checked against hand-labelled audio) to
  the first posted input or drawn callout for that request, per action kind. Negative when the
  agent acted early from a clause draft.
- **Wrong early action rate:** share of requests where input posted before `final` was wrong for
  the finished words, hand-labelled on the scripted set.
- **Cut-off sends:** outward input posted for a request the person had not finished, judged
  against the hand-labelled spoken end. Target 0.
- **Pill words per request:** words shown in the pill bubble or status.

## Failure and re-run

- Revisions are resent until acknowledged and deduped by `utteranceId:rev`; the server advances
  `lastRev` only after dispatch succeeds.
- Stop, pill close, helper exit, or a new owner thread clear `delivered` and generation state for
  the affected session.
- A finalize timeout promotes settled text to `final` rather than stalling the utterance.
- Flag turned off mid-session: applies at the next listen.

## Bugs fixed on their own

Separate PR (#130), failing tests first, behavior for all users:

1. **Lost steer between batches.** Helper numbers pill requests; server stamps each `act` with
   the newest request the calling agent has actually started/read (covering active steers via
   `hasUnreadSteer`, plus queued and restarted runs), and resets generation state on helper exit
   or stop.
2. **"…" nudge loop.** At most one nudge per waiting episode; wait clears on a new pill request,
   real words, or a tool-only run.

## How we know it is right

- **Unit tests:** the endpointer on replayed volatile streams with recorded mic levels and real
  result timing (2-word openers do not emit drafts; a 4+ word clause emits Draft 1; a trailing
  `"and"` outranks a period; `"send it"` ends after 600 ms; finalize timeout promotes settled
  text instead of stalling; continuations vs contradictions set `continuation` accurately).
  Delivery: dedupe, one pending revision, `mode: "auto"` with no restart, drafts dropped for
  non-steerable providers, `final` always delivered, `t3_thread_send` forwarding gate. Quiet pill:
  draft-only runs emit no bubble, final run's reply capped at 8 words.
- **Evals** (`evals/`, per its README): the real-time voice `pillRules` and draft/finished
  markers. Cases: the agent starts reads and reversible navigation on a draft, does not send
  before `finished`, sends right after `finished`, does not narrate, and corrects course when
  `finished` contradicts the draft.
- **Live, on the Mac with the real pill:** 20 scripted spoken commands (Skydive-style streams,
  cut-off send cases, two misheard-then-corrected requests), recorded, flag off then on. It is
  right when the targets hold against the baseline, cut-off sends are 0, wrong early actions are
  at most 1 in 20, and the pill shows at most 3 words per request on average.

## Open questions for the owner

1. Re-check the target before a pixel click when the frame is over 1 s old (the "menu already
   closed" click). New safeguard, so not built unless requested.
2. If wrong early actions or cut-off sends stay above target in live testing, switch outward
   actions to explicit commit (`"send it"` or Return in the pill).
