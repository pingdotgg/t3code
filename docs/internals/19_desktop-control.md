# Desktop control

Desktop control lets an agent in one of the owner's threads see the Mac the server runs on and
click, type and open apps on it, without asking first. It exists only when the server starts with
`T3CODE_FEATURE_FLAGS` containing `desktop_control`. With the flag, the `enableDesktopControl`
server setting (Settings > Labs, on by default) turns it off and on again without a restart.

There is one mode on purpose. Dry runs, per-action confirmations and per-app modes were weighed and
dropped: a computer-use agent that stops to ask is slower and is used less, and the thread's own
permission mode and Stop already exist.

The design follows [freefall](https://github.com/walidboulanouar/freefall) by Walid Boulanouar
(MIT, "Copyright (c) 2026 Freefall contributors"). We port its ideas, not its code: freefall is a
Python, Swift and Rust app with its own model providers, voice stack and updater, and TruHub
already has every one of those roles. Any freefall code copied in later keeps that notice in the
file that holds it.

## What we take from freefall, and what we leave

| Freefall                                                                       | Here                                                                                                                                                      |
| ------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A planner model it calls itself, with keys it holds                            | The thread's own agent plans. Frames go only to the provider the person already chose for that thread: no new keys, no decision model, no other vendor.   |
| One command per line (`click`, `type`, `press`, `scroll`, `drag`), validated   | The same grammar, as the lines of one `desktop_act` call. Every line is parsed before any runs; a batch stops at the first line that fails or is refused. |
| Continuous, change-gated screen stream                                         | `desktop_observe` on demand: one display, scaled so its long edge is at most 1568 pixels, the size Claude reads images at.                                |
| Esc twice stops                                                                | Escape held when the next line is due stops the batch and tells the agent to ask before going on. The thread's Stop ends the call and its child process.  |
| Confirmations, Dry-run, Background and Guide modes, password-frame withholding | Left out, by decision (above).                                                                                                                            |
| Voice, Live mode, instant commands, MCP server, self-updater                   | Left out. TruHub has voice input, its agents are already the MCP clients, and the app updates itself.                                                     |

## Boundaries

- **Where it acts.** The machine running the server, macOS only, in a GUI login session. Elsewhere
  every call fails with a plain reason rather than hanging.
- **Who gets the tools.** The owner's own threads (`ownerThreadsOnly`), including remote clients
  driving them, which is how a phone can drive the Mac. Bots never do: the tools are in
  `NEVER_FOR_BOTS` and the handler refuses bot threads, because a bot runs for other people's
  prompts while these act as the person at the Mac.
- **No new dependencies.** `/usr/sbin/screencapture -R` takes the display's rectangle in global
  points, so display order never matters, and `/usr/bin/sips` scales it. `osascript -l JavaScript`
  posts CoreGraphics events and reads the window list, as the desktop's modifier-key poller does.
  macOS ties Screen Recording and Accessibility to the responsible app: TruHub when the desktop app
  started the server, the terminal otherwise. The errors name which.
- **Nothing stored.** A frame's temporary file is removed once read. The thread's activity log is
  the record of every action.

## Traps

- **TruHub is the one thing an agent may not touch.** An agent that can click could approve its
  own permission prompts and make the thread's permission mode meaningless. A click or drag that
  lands on a TruHub window, and keys while TruHub is in front, are refused. Windows are matched by
  owner PID (the server, and in the desktop app its parent) and by name. TruHub open in a browser
  tab is not covered: the browser owns that window.
- **Typing goes through the Unicode field of a key event.** The JXA bridge cannot pass a JS string
  as `UniChar *`, so `CGEventKeyboardSetUnicodeString` is rebound to take `NSData` bytes. Text is
  sent in chunks of 20 UTF-16 units, never splitting a surrogate pair, and `\n` presses Return.
- **Coordinates are screenshot pixels of one display.** The service maps them to global points
  with that display's origin and scale; displays left of or above the main one have negative
  origins.

## Proving it

- `Commands.test.ts`: the grammar, and that one bad line runs nothing.
- `DesktopControl.test.ts`, with a fake `MacHelper`: pixel-to-point mapping on a scaled secondary
  display, line statuses after a refusal, and refusals when turned off or not on macOS.
- With the flag unset no tool is registered, so `AgentContextBudget.test.ts` is unchanged.
- One real pass on a Mac with Screen Recording and Accessibility granted.
