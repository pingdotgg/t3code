# Tandem core tools

`tandem_read_screen`, `tandem_act_element`, `tandem_list_windows`, `tandem_manage_window`,
`tandem_list_tabs` and `tandem_manage_tab` let an agent work by name (element, window, tab) where
[desktop_observe and desktop_act](./19_desktop-control.md) work by screenshot pixel. They exist to
cut screenshot tokens and pixel guessing, and sit behind `tandemExtendedToolsEnabled` (default on) on top
of the Tandem rules: the `desktop_control` flag, the Tandem switch, owner threads only, and a user
stop refusing the rest of the turn.

## Boundaries

- The macOS helper reads and drives apps through the Accessibility API, and browser tabs through
  Apple events (`native/desktop-control/`). Nothing else touches the screen.
- The server (`apps/server/src/desktopControl/TandemCoreTools.ts`) owns the setting, decoding and
  bounds of helper replies, retry keys and the audit line.
- Schemas and their limits live in `packages/contracts/src/tandemCoreTools.ts`.

## Traps

- Element ids are handles the helper holds in memory. A read replaces the set (an element seen
  again keeps its id), and a helper restart drops them, so a stale id is an expected failure.
- `waitFor` polls inside the helper, which answers one request at a time, so it is capped at 10s.
- Chromium and Electron apps build their accessibility tree only when asked
  (`AXManualAccessibility`), so a first read of one can be thin.
- Tab tools need Automation access, which macOS asks the user for on first use.
- Window and display rectangles are global points with a top-left origin; screenshots are not.
  Coordinates left of or above the main display are negative.
- Accessibility lists only the windows on the current desktop space, plus minimized ones.
- Retry keys are remembered in memory, per thread and tool, for the last 100 writes. A failed
  call is not remembered.
- Audit lines carry the tool, outcome and duration only: titles, URLs and text are user content.
