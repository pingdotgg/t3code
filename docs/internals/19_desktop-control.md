# Desktop control (Tandem)

Desktop control, called Tandem in the product, lets an agent in one of the owner's threads see the Mac the server runs on, use it
like a person at the keyboard, and draw on the screen to show the person things. It is enabled by
default; setting `desktop_control=0` in `T3CODE_FEATURE_FLAGS` removes it. The
`enableDesktopControl` server setting (Settings > Labs, on by default) turns it off and on again
without a restart; turning it off ends the helper, which takes the agent's cursor and ink with it.

There is one mode, and it is permissive on purpose: no dry runs, refusals or artificial limits.
A stop on the Mac (Escape twice within 1 s, the pill's Stop, Command-Shift-Period, or
Control-Option-Escape) reaches the server as a helper event with no request id. It interrupts the
thread that last used the desktop, and the server refuses that thread's desktop calls until its
run changes, because a model may keep calling tools after its turn is interrupted. Moving the mouse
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
  `CaptureEngine.swift`, `CursorEngine.swift`, `InkEngine.swift`, `BlossomView.swift`,
  `ConfirmPill.swift`, `Launcher.swift`), built like the Apple Speech helper and shipped only in
  the macOS desktop app. The server starts it on first use and keeps it running, because the
  overlay, persistent `SCStream` capture buffer, and per-turn borrowed pointer outlive a single
  call. One JSON request per stdin line, one reply per stdout line, strictly in order.
- **Finding it.** `T3CODE_DESKTOP_CONTROL_HELPER`, then the path the desktop app passes in its
  bootstrap (`desktopControlHelperPath`), then `native/desktop-control/build/<arch>/` in a dev
  checkout (`node apps/desktop/scripts/build-desktop-control.mjs`). Without one, the tools fail
  with a plain reason.
- **Coordinates.** Screenshot pixels of one display, long edge at most 1568 (the size Claude reads
  images at). The service maps them to global points; displays left of or above the main one have
  negative origins. Ink comes back in the pixels of the display it is on.
- **Click finder.** `click "the Send button"` (and the other pointer verbs) asks a Holo-3.1 server
  for the point, set by `desktopControlClickFinderUrl` and its secret key. The agent plans; Holo
  only grounds, so the agent's provider never changes. A described line is found on the screen as
  the lines before it left it, so a batch runs in runs split at each description. Holo answers
  0–1000 per axis on whatever image it gets; an ultrawide shrunk to 1568 is too small to read, so
  above a 1.6× shrink it looks again at the half around its first guess. Its server and runbook:
  [07_desktop-control-click-finder.md](../operations/07_desktop-control-click-finder.md).
- **Frames.** One JPEG per look serves both the agent and the click finder. From the moment the
  pill opens (of the display the pointer is on), and while an agent works with a click finder set,
  the service takes a quiet frame every second and has the click finder read it ahead
  (`truhub_prefetch`). A look within 1.2 s of a frame, with nothing done since, reuses it, and a
  click usually finds its image cached (about 0.4 s instead of 1.1 s). Quiet frames don't touch
  the pill; they stop when it closes, or 20 s after the
  agent's last call.

## Traps

- **The pointer is borrowed per turn, with a parked user cursor.** On the first pointer action of
  a turn, the helper hides the real cursor (with a 60 Hz `keepHidden` re-check via
  `CGCursorIsVisible`), draws a parked copy of the user's cursor scaled to their Accessibility
  pointer size, warps only on acquire and restore (glides post pure HID events with delta fields
  4/5 and 170/171 and await session-tap delivery), and hands control back immediately on physical
  user mouse movement > 1 pt or at turn end. Clicked windows come to the front.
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
  restarts a helper that exits. A request typed or said into the pill is a `prompt` event: it steers
  the turn of the thread that last used the desktop, ending its batch with `stopped: "steer"` (not a
  stop, so the turn may go on), or starts a thread in the scratch project. The pill's status follows
  that thread's runs from `run.updated` events, which queue behind a running batch like any request.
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
  shows; that turn ends with no status word. The pill reports `heard` at most once a second while
  the user talks, and the server asks a waiting agent to clarify after 4 s without one.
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
  non-macOS errors.
- With the flag unset no tool is registered, so `AgentContextBudget.test.ts` is unchanged.
- A real pass on a Mac with both permissions: click, double-click, drag, type and scroll in
  TextEdit while the person's pointer ends where it started, and ink visible in the next
  screenshot.
