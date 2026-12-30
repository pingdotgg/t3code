# Desktop control (Tandem)

Desktop control, called Tandem in the product, lets an agent in one of the owner's threads see the Mac or Windows PC the server runs on, use it
like a person at the keyboard, and draw on the screen to show the person things. It is enabled by
default; setting `desktop_control=0` in `T3CODE_FEATURE_FLAGS` removes it. The
`enableDesktopControl` server setting (Settings > Labs, on by default) turns it off and on again
without a restart; turning it off ends the helper, which takes the agent's cursor and ink with it.

There is one mode, and it is permissive on purpose: no dry runs, refusals or artificial limits.
A stop on the Mac (Escape twice within 1 s, the pill's Stop, Command-Shift-Period, or
Control-Option-Escape) reaches the server as a helper event with no request id. It interrupts the
pill's thread and the thread that last used the desktop, and the server refuses their desktop calls
until their runs change, because a model may keep calling tools after its turn is interrupted. Moving the mouse
physically mid-action immediately hands the real cursor back and ends only the running batch with
`stopped: "user-input"`. Those keys stop only while the agent is at work, so Escape stays Escape
otherwise.

The command grammar follows [freefall](https://github.com/walidboulanouar/freefall) by Walid
Boulanouar (MIT, "Copyright (c) 2026 Freefall contributors"). The pointer handling follows what
OpenAI's Skydive was observed to do. No code from either is copied; any freefall code copied in
later keeps its notice in the file that holds it.

## Shape

- **Tools.** `desktop_observe` (a screenshot of one display, the front app, the pointer and every
  ink mark) and `desktop_act` (one command per line). They live in the server so every client and
  every provider gets them as MCP tools. The thread's own agent plans. Frames go to the
  provider that thread uses, and, when the person sets an actor model, to that model's provider
  too: `desktop_step` hands routine steps to it
  ([20_tandem-planner-actor.md](20_tandem-planner-actor.md)).
- **Helper.** `native/desktop-control/` (`DesktopControl.swift`, `PointerEngine.swift`,
  `CaptureEngine.swift`, `CursorEngine.swift` (with `CursorStyle.swift`, `CursorSprites.swift`,
  `NamedPointerSprite.swift`), `InkEngine.swift`, `BlossomView.swift`,
  `ConfirmPill.swift`, `Launcher.swift`), built like the Apple Speech helper and shipped in the
  macOS desktop app; `native/desktop-control-win/` (Rust) speaks the same protocol for the Windows
  desktop app (see [Helper contract](#helper-contract)). The server starts it on first use and keeps it running, because the
  overlay, persistent `SCStream` capture buffer, and per-turn borrowed pointer outlive a single
  call. One JSON request per stdin line, one reply per stdout line, strictly in order.
- **Finding it.** `T3CODE_DESKTOP_CONTROL_HELPER`, then the path the desktop app passes in its
  bootstrap (`desktopControlHelperPath`), then `native/desktop-control/build/<arch>/` in a dev
  checkout (`node apps/desktop/scripts/build-desktop-control.mjs`), or on Windows
  `native/desktop-control-win/target/release/t3-desktop-control.exe` (`cargo build --release`). Without one, the tools fail
  with a plain reason.
- **Coordinates.** Screenshot pixels of one display, long edge at most 1568 (the size Claude reads
  images at). The service maps them to global points; displays left of or above the main one have
  negative origins. Ink comes back in the pixels of the display it is on.
- **Click finder.** `click "the Send button"` (and the other pointer verbs) asks a Holo-3.1 server
  for the point, set by `desktopControlClickFinderUrl` and its secret key. The agent plans; Holo
  only grounds, so the agent's provider never changes. A described line is found on the screen as
  the lines before it left it, so a batch runs in runs split at each description. Holo answers
  0–1000 per axis on whatever image it gets; above a 2.5× shrink (or on an unchanged retry) it
  looks again on a fresh streamed sub-tile or a focused 800×600 crop around its first guess. Its
  server and runbook:
  [07_desktop-control-click-finder.md](../operations/07_desktop-control-click-finder.md).
- **Through TruSphere.** Without a URL, a signed-in server asks TruSphere, which holds the model's
  key and passes the request to the Mac that runs it. The model answers one lookup at a time for
  everyone, so clicks wait their turn there. It gets a screenshot only for a click: nothing is read
  ahead, TruSphere refuses a `truhub_prefetch`, and a `move` to a description fails its line. A click
  still unanswered after a second asks how many people are on it, and the pill says so while other
  people's clicks hold it up. The wait has to end before Google's 30 s limit on a request.
  A URL that doesn't parse turns the click finder off rather than sending the screen to TruSphere,
  and so does being signed out. While one that does
  parse doesn't answer, each click still tries it first and then goes through TruSphere, if that is
  on; moves and streamed frames never do. Streamed frames wait 30 s between tries.
- **Late answers.** If something acted on the screen after the frame was taken, or is still acting,
  `locate` looks once more, then fails the line. A stop while it looks means no click, no closer
  look and no notice, even if a new run has started since.
- **Frames.** One JPEG per look serves both the agent and the click finder. From the moment the
  pill opens (of the display the pointer is on), and while an agent works with a click finder set,
  the service takes a quiet frame every second and has the click finder read it ahead
  (`truhub_prefetch`), except through TruSphere, where the frame stays on the Mac until a click
  asks about it. A look within 1.2 s of a frame, with nothing done since, reuses it, and a
  click usually finds its image cached (about 0.4 s instead of 1.1 s). Quiet frames don't touch
  the pill; they stop when it closes, or 20 s after the agent's last call.
- **Listening screen stream.** `desktopControlStreamFps` (Settings → Tandem: Off / 1 fps / 2 fps;
  on by default at **2 fps** whenever `desktopControlClickFinderUrl` is configured) tells the Mac
  helper (`FrameStreamer` in `CaptureEngine.swift`) to send changed tiles of the active display
  only while the pill's mic is on, showing a static display indicator on the pill while active.
  When no click finder URL is configured, the server pushes `fps = 0` so the helper never starts
  capturing or streaming. The same goes for the TruSphere proxy: stream tiles stay on our own network,
  so `ClickFinder` drops them for a TruSphere target and holds none to ask about. The click finder holds a rolling 10 tiles per machine in RAM only and
  wipes them via `DELETE /v1/frames` when listening stops; `locate()` prefers a fresh cached tile
  id before capturing or uploading inline, so read-ahead warms that tile rather than the quiet
  frame: the model's prefix cache only hits on the same image.

## Answers on screen

With `tandemAnswerOnScreen` on, the pill's prompt asks the agent to answer questions about something
on screen with a `callout` beside it, and only a short title under the pill. As in Skydive, the
words sit on a Liquid Glass card. The agent gives only the box of the thing asked about; the helper
sizes the card to the words and places it beside that box (right, left, below, above), never over
it, because models guessed platter sizes and empty space badly. Words go in the glass's content
view, and each platter or callout owns its own card-sized panel: standalone platters sit one
window level below the full-display ink panel so labels and arrows draw on top of them, while the
full-display ink panel stays `ignoresMouseEvents = true` so clicks outside a card always reach the
app underneath. Unboxed words with
the default soft shadow blend into text behind them; `outline` is the option for those.

## Memory

Each Tandem thread used to start from zero and relearn this Mac through failed attempts (which
browser is installed, which app name `open` needs, which shortcut is fastest). Tandem memory is
one short note per server that every thread using the desktop reads and adds to. It is on by
default; the owner can turn off `tandemMemoryEnabled` (Settings → Tandem).

- **Where it lives.** The `tandemMemory` server setting: plain Markdown in the server's
  `settings.json`. A server runs on one Mac for one owner, so per server is per user and per
  machine. Settings already sync to every client, so the owner reads and edits it in Settings → Tandem
  with no new RPC or file path. Claude's per-project memory was not used because each pill
  thread starts in its own scratch folder and other providers never read it.
- **Data model.** Two headings, `## This Mac` (app names, displays, where apps live, this
  owner's shortcuts) and `## Techniques` (what works in macOS and common apps). An entry is one
  line, `- key: fact`. Keys dedupe: writing a key replaces its line wherever it is, so the
  owner's own lines and ordering survive agent writes.
- **Into the prompt.** The first desktop call of each run (`desktop_observe` or `desktop_act`,
  since `open "App"` needs no look first) returns the note in a `memory` field. It travels with the tool result, so every provider gets it, including threads the pill
  steers but did not start and ordinary threads that pick up the desktop. A thread gets it once,
  and again when the note changes or its context may have lost it (see the pill notes below). The note is capped at 3,600 bytes, below Codex's
  4,000-byte entry limit; the tool refuses additions past the cap and asks the agent to merge
  or remove entries.
- **Writes.** `desktop_remember` (`key`, `about`, `fact`; omit `fact` to remove), a
  `TandemMemory` service method that runs for every provider, so the server can dedupe, enforce the cap and filter. The tool
  description asks agents to write when something works after a failure and to fix entries that
  prove wrong. Agents do not edit the setting file directly.
- **Keeping secrets and PII out.** The service refuses facts that match the bots' pasted-secret
  patterns or contain an email address or phone number, and strips control characters. The tool
  description limits entries to apps, displays, shortcuts and techniques: no people, message
  contents or credentials. Entries are agent-written from screen content, so the observe result
  labels them as notes to check against the screen, not instructions.
- **Seeding.** The setting's default carries the general techniques. Machine facts (such as the
  owner's browser being a beta build) are never shipped in source; the first session records
  them with the tool, or the owner types them in.
- **How we know it works.** With memory on, a session that learns the browser is "Brave Browser
  Beta" records it, and a second pill session opens Brave Beta on its first try.
  `TandemMemory.test.ts` covers dedupe by key, the refusals and the byte cap. The
  `mcp-tool-use` eval does not load desktop tools yet, so model behaviour is checked live.

## Helper contract

What the server actually sends and reads (`MacHelper` in `DesktopControl.ts`). Every request is one
JSON line with a numeric `id` and an `op`; every request gets exactly one reply line,
`{"id", "ok": true, ...}` or `{"id", "ok": false, "error": "<plain reason>"}`, in order. The one
exception is `cancel-act`: it has no `id` and no reply, and the helper reads it while a batch runs. It
stops the requests read before it, begun or not, and none after. A missing,
late or out-of-order reply ends the helper, so an op a helper lacks must answer `ok: false`, never
stay silent. Lines without an `id` are events: `{"event":"stop","reason":"escape"|"button"|"shortcut"}`
plus the pill's `prompt`, `utterance`, `opened`, `closed`, `heard`, `frame` and `stream-stopped`, and
`transcript` (every change of the words being said, tentative ones too, with `quietMs`, how long the
user had been silent by then) and `listening`
(`state`: `listening`, `sleeping` or `off`, whoever changed it) only after `voice` with `session`.
While the screen is locked the microphone is off, whatever the settings, and `listening` with `on`
answers without `listening`, as when the pill can't be shown. After the lock it goes back to what it did.
Coordinates are global display points (on Windows, physical pixels under per-monitor DPI awareness
v2); displays left of or above the main one have negative origins.

| op                                                                                                                                | request                                                                                                                            | reply (besides `id`, `ok`)                                                                                                                                                                                                                           | Windows                                           |
| --------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------- |
| `info`                                                                                                                            | —                                                                                                                                  | `displays[{id,x,y,width,height,main}]` (main first), `front {pid,name}` or null, `pointer {x,y}`, `accessibility`, `screenRecording`, `ink[]`, optional `heldModifiers[]`, `monotonicSeconds`, `userIdleMs` (left out before the user's first input) | yes; `ink` is always empty, both permissions true |
| `capture`                                                                                                                         | `display`, `width`, `height` (long edge ≤ 1568), `jpeg: true`, optional `quiet`, `rect {x,y,width,height}` in the display's points | `data` (base64 JPEG scaled to exactly `width`×`height`), optional `capturedAt` (monotonic s)                                                                                                                                                         | yes                                               |
| `act`                                                                                                                             | `steps[]` (`HelperStep`, global points), `generation`                                                                              | `results[{status: done\|failed, detail?, ms?}]` (stops at the first failure), optional `stopped: escape\|button\|shortcut\|steer\|user-input\|cancelled`, `postedAt`                                                                                 | pointer and keyboard verbs; see below             |
| `cancel-act`                                                                                                                      | no `id`                                                                                                                            | none; the batch it stops answers `stopped: cancelled`                                                                                                                                                                                                | yes                                               |
| `pointer-home`                                                                                                                    | —                                                                                                                                  | — (the borrowed pointer goes back now, not when the turn ends)                                                                                                                                                                                       | yes                                               |
| `status`                                                                                                                          | `working`, `text`                                                                                                                  | —                                                                                                                                                                                                                                                    | ok, keeps the "at work" window open               |
| `cursor`                                                                                                                          | `style`, `color`                                                                                                                   | —                                                                                                                                                                                                                                                    | ok, no-op (no drawn cursor)                       |
| `stream`                                                                                                                          | `fps` (0–2)                                                                                                                        | —                                                                                                                                                                                                                                                    | ok for 0; other rates fail                        |
| `voice`                                                                                                                           | `careful`, `realtime`, `provider`, optional `session`                                                                              | —                                                                                                                                                                                                                                                    | ok, no-op; `session` goes to the desktop app      |
| `play`                                                                                                                            | `pcm` (base64 16-bit mono), `rate`, `first`, optional `turn` (as on `speak`)                                                       | —                                                                                                                                                                                                                                                    | not sent: the server plays Kokoro itself          |
| `reply-end`                                                                                                                       | `turn`, `cut` (also silences it); event `reply-over` always follows                                                                | —                                                                                                                                                                                                                                                    |
| `launcher`, `notice`, `reply`, `answer`, `speak`, `reader`, `listening`, `ack`, `live-session`, `live-unavailable`, `live-result` | see `MacHelper`                                                                                                                    | `listening` may add `listening`                                                                                                                                                                                                                      | fail, or the desktop app (live session)           |
| `card`, `card-clear`                                                                                                              | `TandemSessionHelperOp`; events `card-shown`, `card-target`                                                                        | —                                                                                                                                                                                                                                                    | the desktop app draws them                        |
| `session-pill`                                                                                                                    | `asking`                                                                                                                           | —                                                                                                                                                                                                                                                    | the desktop app draws it                          |
| `call`                                                                                                                            | one line of the cluster call: `connect`, `callId` with `hello`, `stay`, `frame` or `close`, or `microphone`; event `call`          | —                                                                                                                                                                                                                                                    | the desktop app; `refused` only there             |
| `read_screen`, `act_element`, `list_windows`, `manage_window`, `list_tabs`, `manage_tab`                                          | [23_tandem-core-tools.md](23_tandem-core-tools.md)                                                                                 |                                                                                                                                                                                                                                                      | fail                                              |

`act` steps: `click {at?, button, count}`, `move {at, ms?, preset?, speed?, relativeX?, relativeY?}`,
`drag {from, to}`, `scroll {at?, dx, dy, pixels?}` (lines of 36 px unless `pixels`; positive is
up/left), `type {text}`, `press {keyCode, flags}`, `hold {button? | keyCode?, flags}`, `release`,
`wait {seconds}`, `speed {preset}`, `angle {degrees}`, `open {app}`, `hotkey {id}`, `ink`, `raster`,
`clear`, `pill`, `confirm`. Key codes and flags are macOS virtual key codes and `CGEventFlags`
bits whatever the platform; the Windows helper translates them, and maps Command to Control so the
agent's `cmd+c` copies. Windows runs every pointer and keyboard verb, `wait`, `speed`, `angle`
(no-op) and `open` (Start-menu name or path); `ink`, `raster`, `clear`, `pill`, `confirm` and
`hotkey` fail their line with a plain reason. The Windows stops match the Mac's where Windows
allows: Escape twice within 1 s while the agent is at work (a low-level keyboard hook), and
physical mouse movement mid-batch ending it with `stopped: "user-input"`; the helper tags its own
`SendInput` events so it can tell them apart. It moves the real cursor (there is no drawn agent
cursor) and puts it back where the person left it when the agent's turn ends.

## Traps

- **The pointer is borrowed per turn, with a parked user cursor.** On the first pointer action of
  a turn, the helper hides the real cursor (with a 60 Hz `keepHidden` re-check via
  `CGCursorIsVisible`), draws a parked copy of the user's cursor scaled to their Accessibility
  pointer size, warps only on acquire and restore (glides post pure HID events with delta fields
  4/5 and 170/171 and await session-tap delivery), and hands control back immediately on physical
  user mouse movement > 1 pt or at turn end — warping back to the parked position (+ user delta)
  before showing the cursor, with all hide/show/keepHidden transitions serialized under one lock
  (`PointerLease.swift`) so the 60 Hz timer can never leave the cursor hidden. Clicked windows come to the front.
- **The cursor's look is Settings', its motion is the engine's.** `tandemCursorStyle` and
  `tandemCursorColor` reach the helper through the `cursor` op, sent with `voice` whenever the
  helper starts or either setting changes, so a restart or an edit applies without restarting
  the helper (after any running `act` batch, since the helper reads one line at a time). `CursorEngine`
  keeps the glide physics, Blossom crossing and ripples; each style is a sprite whose root layer's
  `anchorPoint` sits on the click point, so press, tilt and squash never move where it clicks.
  Every shade comes from one colour: `CursorStyle.swift` and `client-runtime`'s
  `tandemCursorPalette.ts` are twins pinned to the same vectors, so change both. The helper picks
  the light or dark variant from the Mac's appearance, not the pixels underneath, so each variant
  keeps a contrast ring that reads on both. Idle effects are Core Animation loops (no display-link
  ticks at rest), stopped while hidden and under Reduce Motion; the named pointer's gas is a
  `CAEmitterLayer` in screen space so it stays behind as the arrow moves, kept under 10% opacity
  because the owner found a stronger one distracting. The orb lens has no accessibility hit-test:
  it treats "arrived and slow" as being over a target. A physical takeover plays the style's
  hand-back exit where the cursor is (`CursorEngine.handBack`); a normal turn end still flies it
  home into the Blossom.
- **Background cursor APIs are optional private symbols**, resolved with `dlsym` (`SetsCursorInBackground`,
  `CGCursorIsVisible`, `CoreCursorSetAndReturnSeed` + `_coreCursorType` for pill hover cursors,
  `IgnoreForScreencaptureWindowSelection`). Missing symbols degrade gracefully. A one-second lease
  shows the cursor again if the helper hangs; macOS shows it when the helper exits.
- **Why Swift, not `osascript`.** A JXA overlay was tried: it cannot override `drawRect:`, cannot
  hand a `CGColor` to a layer, and its animation callbacks crashed `osascript`. The helper also
  needs an event tap and ScreenCaptureKit.
- **Permissions follow the responsible app.** macOS checks Screen Recording and Accessibility
  against The Hub when the desktop app started the server, or the terminal otherwise. The helper
  inherits them; it needs no grants of its own.
- **Screenshots include the overlay on purpose**, so the agent sees its own cursor and ink; the
  observe result also lists the marks with their ids. The pill, its sibling shadow panel, the
  confirm pill, and hover-close buttons are left out, and `PointerPassthrough` toggles
  `ignoresMouseEvents` and polls `windowNumberAtPoint:` before pointer delivery so clicks land
  underneath them cleanly.
- **The pill is a launcher, so the helper runs whenever desktop control is on.** `layerLauncher` builds
  `DesktopControl` at server startup (the MCP toolkit's copy is the same memoized layer), and it
  restarts a helper that exits. A request typed or said into the pill is a `prompt` event: it goes to
  the pill's thread, or starts one in the scratch project. Only a pill request or `useThread` sets
  that thread. Another thread's desktop calls never do: they once did, and one thread's screenshot
  took over the user's conversation. The thread is saved, so a restart keeps it; closing the pill
  clears it. A request ends a running batch (`stopped: "steer"`, not a stop, so the turn may go on)
  only when `VoiceIntent` says so: it has a stop word or revises what was sent. Anything else lets the batch
  finish, and the server must then not mark that batch as behind either. The pill's status follows
  that thread's runs from `run.updated` events, which queue behind a running batch like any request.
- **A request can land while no batch runs.** The agent is then already choosing its next batch
  from the old request, and sending the new one to the thread does not mean the agent has read it.
  So the helper numbers requests, and each `act` carries the newest number its agent had read when
  it called, judged by the steer's read receipt (`hasUnreadSteer`) or whether a queued/restarted
  turn has started yet, not by dispatch. The helper stops a batch that is behind before its first
  step; generation state resets when the helper stops or restarts.
- **Volatile speech is never final, and result gaps are not silence.** Apple's `SpeechTranscriber`
  reports the whole unfinished segment again with every volatile result, so sending volatile text
  and clearing it produces a longer copy on the next result, not the rest of the sentence. Without
  `.fastResults` its results come in bursts about 4 s apart while the person keeps talking, so a
  timer on result gaps fires mid-sentence. It also puts a period on the words before a pause of a
  second or two, mid-request too. With `desktopControlCarefulVoice` on, `VoiceEndpointing.swift`
  sends only final text, after quiet measured on the microphone level, and asks the analyzer to
  `finalize` when volatile text outlives a pause. A request is resent whole, as a `prompt` with
  `revises`, when speech starts again after at most 4 s of quiet, or within 8 s of a request that
  ended unfinished; the server restarts the session's running turn with it. Orchestration cannot
  retract a message, so the cut-off one stays in the thread, and the new one says it replaces it. The same setting tells the agent to start on its best guess and let later
  pieces steer it, and to answer a piece it can't guess from with only "…", which the pill never
  shows. The pill reports `heard` at most once a second while
  the user talks, and the server asks a waiting agent to clarify after 4 s without one,
  once until the user says more or the agent replies in words.
- **The live voice model never acts.** With `desktopControlVoiceProvider` on `gemini_live`, the
  helper holds the audio connection and the model has one function, whose call becomes an ordinary
  pill `prompt`. The call then waits: `tandem_speak_reply` answers it, or the run's end does, so a
  silent run can't leave the model hanging. No provider key reaches the Mac. TruSphere grants each
  session, by default relaying the audio itself. A refused grant falls back to Apple voice for that
  listening session without changing the setting. Usage adds up every report the provider sends.
- **The pill never shows chat text.** A finished turn ends the working state with no word, and only
  `tandem_speak_reply` (`DesktopControl.speakReply`) puts words in the pill or reads them aloud.
- **Who reads a reply aloud is a separate setting from who listens.** `tandemVoiceEngine` (Apple or
  Kokoro) speaks replies; `desktopControlVoiceProvider` picks the listener, and a Gemini Live
  conversation answers through Gemini whatever the engine says. Kokoro is Read Aloud's own
  `LocalSpeechSynthesis` model (audio.cpp, GGUF), not a second runtime, so the two share one
  download, one loaded model and one synthesis permit: a Tandem reply waits behind a Read Aloud
  stream. `TandemReplyVoice` hands each synthesized sentence to the speaker as it arrives; on a Mac
  that is the helper's `play` op, whose player `Launcher.hush()` stops wherever the microphone
  opens, and on Windows, whose Rust helper has no audio, a per-reply PowerShell `SoundPlayer`
  process the server runs itself (`WindowsVoicePlayer`). The live session on Windows is the
  exception: its replies go to the desktop app, because Chromium's echo cancellation removes only
  sound the same app plays.
- **Rules and memory are sent once per context.** Every copy in a tool result stays in the thread
  and is read again on each later model call. They are resent only when their text changes or
  `ContextEpoch` does (a finished compaction or a new provider session). `desktop_step` hides the
  calls it makes, so it passes the rules on in its own result.
  `native/desktop-control/tests/run.sh` replays recorded sessions through both rules.
- **What the pill asks for reaches other threads as the user's.** A `t3_thread_send` from a run
  that carries a pill message is stored as the user's, with its sender thread kept, and
  `withMessageSenderNote` tells the target's model it is the user's own. The test is the pill's
  message id, which no MCP tool can mint, not the Tandem group: any agent can join a group with
  `t3_thread_group`. Every other agent send still reads "not the user". Clients show it as the
  user's message; web keeps an Open thread link to the sender, mobile does not.
- **Keys go to the app, not the pill.** While the user types in the pill it holds the keyboard, so
  the agent's typing is posted to the front app's process instead of the HID tap.
- **The pill and the menu bar item need a real app.** The helper runs as an accessory app, since a
  prohibited one gets no clicks, and carries an embedded `Info.plist`: macOS 26 shows menu bar
  items only for processes with a bundle identity.

## Proving it

- `Commands.test.ts`: the grammar, ink included, and that one bad line runs nothing.
- `DesktopControl.test.ts`, with a fake `MacHelper` and click finder: pixel-to-point mapping on a
  scaled secondary display, ink mapped both ways, line statuses after a failure, a stop ending the
  turn, description clicks split into runs and zoomed on an ultrawide, and the turned-off and
  unsupported-platform errors.
- `windows-tests.yml` with `desktop-control-smoke`: the Windows helper on a real Windows runner
  answers `info`, captures a display at the requested size, moves the cursor and reads it back, and
  stops on a synthetic Escape pair and mouse move from another process. The same run opens
  the live session's windows (`apps/desktop/scripts/tandem-windows-smoke.mjs`), checks who has the
  keyboard and what clicks land on, runs the microphone on a recorded voice against a stand-in
  relay, and uploads screenshots. With `tandem-hearing` instead, it measures the live session's
  hearing without the cluster on a synthesized voice: delay, processor, memory and words missed.
- With the flag unset no tool is registered, so `AgentContextBudget.test.ts` is unchanged.
- A real pass on a Mac with both permissions: click, double-click, drag, type and scroll in
  TextEdit while the person's pointer ends where it started, and ink visible in the next
  screenshot.
