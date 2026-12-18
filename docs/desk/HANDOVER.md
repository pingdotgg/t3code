# Handover: T3 Code as Evan's harness

Read this before changing the fork. It is the reason this checkout exists, and the shape Attention Desk is supposed to take inside it.

The settled product decisions live in the monorepo spec:

`~/Documents/defuse-monorepos/defuse-monorepos/docs/superpowers/specs/2026-12-17-t3code-desk-harness-design.md`

The exploration behind that spec:

`~/Documents/defuse-monorepos/defuse-monorepos/docs/superpowers/exploration/2026-12-17-t3code-as-desk-harness.md`

Where the spec and this file differ on _how the screen is laid out_, this file wins. Evan later required the desk to sit inside the normal T3 window, not as a separate app. Where they differ on clocks, threads, and side effects, the spec wins.

## Why this repo is local

Evan McGrane (ChainDefuser, NEAR Intents) uses Cursor as his coding harness today. He wants to leave it. T3 Code is the replacement: one app for coding threads and for the attention desk, including from the phone.

T3 Code does not run its own model. It is a control plane for agents already signed in on the machine (Claude, Codex, Grok Build, and the others the app already ships). A thread is a normal T3 thread: event-sourced, stored in SQLite, resumable after the provider process exits. That persistence is the point. The old desk does not have it.

Upstream is https://github.com/pingdotgg/t3code. This checkout is the private fork https://github.com/0x-101010101/t3code-desk (`origin`). `upstream` is pingdotgg/t3code. Desk work stays on the fork. Upstream auto-closes new features and UI overhauls, and a published build cannot keep the T3 Code name (`TRADEMARK.md`). Private local use is fine. Do not push to `upstream`. Do not commit or push unless Evan asks.

Official app and dev app must stay apart:

- Official `t3` is `~/.local/bin/t3`, port 3773, state `~/.t3/userdata`.
- This fork's dev server is `vp run dev` from the fork root. Web is http://127.0.0.1:5733. API is offset to 13773. Dev state is `~/.t3` with the dev variant, never `~/.t3/userdata`.
- Pairing URLs are one-time (`/pair#token=...`). A token printed at server start is dead after it is opened, including in Cursor's built-in browser. Open a fresh one with `open -a "Google Chrome"` only. `t3 pair` hits the official app on 3773 first, so those tokens are invalid on 5733.
- Toolchain is the repo's own `vp` (Node 26.14.0, pnpm 12.26.0), not a new UI kit. UI uses `apps/web/src/components/ui` and existing T3 patterns. `docs/internals/10_web-ui.md`.

Grok Build in T3 is Settings → Providers → Grok Build. The provider id is still `cursor`. It is a separate sign-in from the Cursor desktop app. Skills and MCP from `~/.cursor` load into those threads.

## What Attention Desk is for

The old desk (`~/Documents/attention-desk`, screen on 127.0.0.1:7331) is a personal attention queue. It reads Linear, Slack, Telegram, GitHub, and Google Calendar/Drive, and paints four pages: Board, Updates, Daily, Machine. OpenClaw schedules the wakes and runs the model. The screen itself has no model. Evan rejected keeping that split. The features can be redesigned. The threads must be production T3 threads.

He reads the hour in T3, including from the phone. There is no Telegram digest at 08:30, 13:00, or 18:00.

### Threads

- A new thread each wake. Thursday's Slack ask is not appended to Monday's.
- One thread per job. Slack, L3, Telegram, and GitHub are separate transcripts.
- A quiet hour still leaves a thread. The column says "Nothing needs you" and links to that thread.
- A sleep gap is one thread per job for the whole gap, written when the machine wakes. Asleep Thursday 11:00–14:00 Europe/Dublin, awake 15:10, Slack quiet: one Slack thread covering 11:00 through 15:00. Not one thread per missed hour.
- Night is off. Nothing at 23:00. No wakes from 22:00 until 06:00. Friday 06:00 writes four threads, each covering since Thursday 21:00.
- Meetings and daily tasks wake at 06:00, 10:00, 14:00, and 18:00 Europe/Dublin, one thread each. Team updates at 09:45. A missed mark is written on the next wake and covers the gap.
- Slack watch cards share the hourly Desk read. The opt-in settings in `~/.t3/desk-slack-watch.json` contain workspace, author and channel IDs plus amount and age thresholds. The development server checks during Desk hours even with the board closed. A sleeping Mac or stopped server catches up at the next wake.
- The seven-person watch uses Slack channel search, excluding DMs and group DMs. The support watch checks the three selected authors in the target channel and rechecks the status and age of Help Scout conversations linked from those messages. Search can miss messages. A card describes why a message matched. Check later replies before treating a report as unresolved.
- Watch cards stay out of automatic reply drafts. The daily recap in T3 is scheduled separately.
- Desk threads launch in a dedicated project `~/.t3/desk` and do not edit files there.
- Threads never post to Slack, send email, or merge. A stuck Telegram swap creates the PartnerOps Linear issue only after he picks that on an ask. A meeting Linear issue is created only after he picks that on an ask.
- Help Scout drafts, Approve, hold, and the assigned-to-me column stay out.

### The screen

Four pages inside T3's own window, built with T3's components: Board, Updates, Daily, Machine.

- Board columns: Telegram, L3, Slack, GitHub, Watching.
- Updates: one column per person (Shreyas, Vlad, Evan, Iker).
- Daily: the report plus the side panel (needs you, meetings, Tell the desk, watches).
- Machine: whether each source could be read.
- Slack cards open a side panel. Close, Escape and the backdrop leave the card alone. Valuable keeps the request on the board. Not relevant rejects it and clears it. Done clears it with its current rating, including no rating. Undo reverses the last dismissal. Cleared lets you restore the request later. These actions and feedback notes stay in Desk. A new qualifying request in the same thread can appear as an unrated card.
- Watching is a list added on Daily. It has no thread.

The desk is not a separate app and not a page that replaces the thread. Evan was explicit about this after using the first version. The board sits beside the normal T3 window. The agent, the composer, the home titlebar (thread details, terminal, right panel), the sidebar icons (Settings, Desk, Issues, Usage), and the usual drag handles stay. The file editor and file tree are the normal right panel, and that panel must slide. The bar between the board and the thread must slide too.

## What is already in this checkout

The desk screen is committed on this fork's `feat/attention-desk` branch. When that branch was cut, `origin/main` was still upstream commit `8d78c444e8` and contained no desk files. Upstream `pingdotgg/t3code` `main` still has none of this. Do not commit or push unless Evan asks. Never push `upstream`.

The screen is a first cut, not the spec:

- Route `/desk` (`apps/web/src/routes/_chat.desk.tsx`). `ChatRouteLayout` in `apps/web/src/routes/_chat.tsx` keeps the thread that was open when the desk was entered, and otherwise the latest thread, and renders it beside the board. That is what puts the home chrome back.
- Board, Updates, Daily, and Machine are `apps/web/src/components/desk/DeskPage.tsx`. Live reads are Vite dev middleware (`apps/web/vite/desk*.ts`), not T3 workflows. They read secrets from `~/.openclaw/desk` and write typed snapshots under `~/.t3/desk-*.json` (mode 0600). Tokens must never be returned to the client or written into a thread.
- Scheduler and painter are pure functions with tests: `apps/web/src/components/desk/schedule.logic.ts`, `paint.logic.ts`, plus Slack and L3 classifiers.
- Threads for a busy column are launched from the React page with `threadEnvironment.startTurn`, on the first non-archived project, runtime `approval-required`. That is thinner than the spec. The spec's launch project is `~/.t3/desk`, and the owner of the thread is a workflow `agent()` step, not the page.
- PartnerOps-on-ask, meeting Create-in-Linear-on-ask, Tell the desk starting a meetings thread, worth reading as picks, and the real 09:45 team-update detector are not done. Team updates are a last-24h "updated" list. Meetings are a flat 18-hour lookback.

## How to run

From the fork root, with `vp` on `PATH` (`~/.local/share/vite-plus/bin` and `fallback-bin`):

```sh
vp run dev
```

Web: http://127.0.0.1:5733. A new pairing URL is printed only at startup. Open it in Google Chrome, not Cursor's browser. Restarting the dev server burns the previous token.

`vp test run <files>` runs the logic tests. Plugin changes under `apps/web/vite/` do not hot-reload. Restart `vp run dev` for those.

Rustc on this machine is older than `sysinfo` wants. The resource monitor fails to build and the app still starts. Leave it.

## Rules for the next session

- T3 is the harness. Do not add OpenClaw agents, a Gateway, or another writer of `~/.openclaw/desk/state.json`.
- Use T3's own components and layout. Do not install a second UI kit.
- The desk must not replace the thread window. If a change hides the composer, the titlebar icons, or a drag handle, it is wrong.
- Do not print tokens, session strings, or customer message text.
- Do not point the dev server at `~/.t3/userdata`.
- Do not commit, push, or open a PR unless Evan asks. Never push `upstream`.

## Starter prompt

Paste this into a new T3 Code thread with this fork as the project:

```text
Read docs/desk/HANDOVER.md in this repo before you change anything. Also read the spec it points at, in the defuse monorepo: docs/superpowers/specs/2026-12-17-t3code-desk-harness-design.md.

I am moving off Cursor. This fork of T3 Code is the harness, for coding and for Attention Desk. The desk is not a separate app. It sits inside the normal T3 window: the agent, the composer, the home titlebar, the sidebar icons, and the drag handles stay. Desk threads are normal T3 threads.

The desk screen is committed on feat/attention-desk. Do not commit or push unless I ask. Do not push upstream. Do not point the dev server at ~/.t3/userdata.

Continue from the handover. Tell me what is already true in the working tree versus what the spec still requires, then do the next slice I name. If I have not named one, the gap that matters most is the one the handover calls thinner than the spec: threads should be real T3 threads in ~/.t3/desk, and the board should paint stored results, without hiding the thread window.
```
