# Client parity

T3 Code is one product on every client. The most common defect in this repo is a change that reaches one client and leaves the others behind: a feature built on web that mobile never gets, or a bug fixed in one client's copy of some logic while the other copies keep it. This page is what authors and reviewers (AGENTS.md, the `Surface Parity` check, CodeRabbit) hold changes to.

## Clients

- **Web** (`apps/web`), which **desktop** (`apps/desktop`) wraps and extends through Electron IPC.
- **`apps/mobile`**, the React Native app shipping today.
- **`apps/mobile-nitro`**, the Nitro UI client that will supersede `apps/mobile`. New mobile work lands there too, not only in `apps/mobile`.

A new feature, or a change to something a user does or sees, ships on every client in the same PR (a stack of PRs that lands together is fine). A follow-up, "deferred", "later", "separate PR" or "out of scope" is not a way to leave a client out: if the work is too large for one PR, the PR is too large, not the client optional.

## What may stay on one client

Leaving a client out needs a reason in the PR's **Surfaces** section, and only these count:

- Desktop and web: Electron windows and pop-outs, the browser panel, desktop install and update flows, hover, drag and drop.
- Mobile: haptics, widgets, Live Activities, camera, swipe gestures, native navigation.
- Any client: it does not have the feature being changed at all (a fix to a settings page that client never had). Name what it lacks; reviewers check it. A _new_ feature never uses this reason: it is built on every client.

Keyboard shortcuts are not on this list. A shortcut for a core command (send, new thread, switch threads, stop, model or effort) belongs on mobile too, because iPad with a hardware keyboard is supported. Only shortcuts for desktop-only features stay on web.

A reason excuses only the omission it explains.

## Shared logic

Non-rendering logic (derivation, sorting, filtering, parsing, formatting, gating, drafts, model selection, PR and git status) lives in `packages/client-runtime`, so a fix there reaches every client. Apps keep rendering, layout and platform adapters.

- Do not add a new copy of such logic in an app. Put it in `client-runtime`, even when only one client uses it today.
- Before fixing such logic in one app, search the other apps and `client-runtime` for the same rule. Fix every copy, or replace them with the shared version. A copy left with the same bug means the bug is not fixed.
- When an app re-implements something `client-runtime` already has, use the shared version instead of patching the copy.

## Agent reach

A capability a user triggers is a service method that an MCP tool (`apps/server/src/mcp/toolkits`) and scheduled tasks can reach, not logic only the WebSocket handler calls. A new field on a user command also reaches the matching MCP tool's input. Client-only preferences and playback need no tool.

## The Surfaces section

Every PR that touches a client, a contract or a user-triggered capability fills in the template's **Surfaces** section: one line each for web/desktop, `apps/mobile`, `apps/mobile-nitro`, `client-runtime` and agents, saying "done" or which of the reasons above applies. "N/A", a follow-up link, or "deferred" is not a reason.
