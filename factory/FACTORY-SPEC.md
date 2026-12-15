# Infinite Arch Factory: the desktop cockpit

Owner: Randy Archambault. Repo: `Rla102277/infinitearch-control` (an unofficial fork of T3 Code, rebranded).
Status: approved to build, Dec 15 2026. Built by the factory, not by hand.

## What this is

One desktop app where Randy sees and steers his whole software factory: every job, every crew, every seat, every PR, everything that needs him. It is T3 Code underneath (threads, worktrees, providers, workflows, phone app), with an Infinite Arch Factory layer on top.

Success in one sentence: Randy opens the app and within 3 seconds knows what is building, who is building it, what is blocked, and what needs him, without opening Orca, GitHub or a terminal.

## Ground rules

- Unofficial fork. Replace the T3 Code name, wordmark, logos and icons everywhere a person can see them. README says plainly it is unofficial and not affiliated with T3 Tools, Inc.
- Keep the fork small so upstream rebases stay cheap: new code lives in new files (`apps/web/src/factory/`, `apps/web/src/routes/_chat.factory*.tsx`, `factory/workflows/`). Edits to upstream files are limited to branding, the sidebar entry and the theme.
- Ships as its own desktop app, built from this fork's `apps/desktop` with its own server and web app: "Infinite Arch Factory.app", its own bundle id (`com.infinitearch.factory`), icon and name. It is NOT the official T3 Code app with a custom frontend, and it does not need T3 Code installed. Because the server is ours too, a small server RPC for factory status is fine where it is cleaner than a file mirror. It keeps its own data folder so it never collides with an official T3 install.
- Each Mac is its own factory. Never link Macs, never pair environments across Macs. Other Macs show up only through GitHub (see "Three Macs").
- Read-only by default. The only writes the app makes: messages to the Foreman, answers to Needs-you items (blind picks, decisions), spec saves, and "check now" probes.
- Never show or log keys, tokens or `.env` contents. Sign-ins and top-ups are links for Randy to act on, never typed by the app.
- No em dashes anywhere: copy, comments, alt text.
- The CRM rule: any crew may build the CRMs (`disability-crm`, `waypoint`). The CRM apps themselves never call a Chinese or unnamed stealth model.

## Brand

Infinite Arch, almanac style, light only.

- Ground cream `#F2EDE3`, ink forest `#15201A` (text only, never a background), antique gold `#7A5F18` as the single accent on cream.
- No dark theme, no dark panels, no gradients, no purple, no glossy 3D, no emoji.
- Display: Cormorant Garamond (mixed case). Body and data: Inter. Numbers tabular.
- Almanac cues: ruled lines, small caps labels, dates and times as marginalia, entries like a ledger.
- App name in the UI: "Infinite Arch Factory". Generated supporting art only (contour linework, rules, small marks), never fake photographs.
- WCAG AA, visible focus, 44px targets, prefers-reduced-motion, phone layout at 390px (T3 mobile shows the same server).

## Everything Randy asked for (the checklist; QA tests every line)

### A. Foreman control

1. Pick which chat is the Foreman (per project) and keep that choice.
2. See the Foreman's latest reply and state (working, waiting, done).
3. Send the Foreman a message; optionally steer the running turn.
4. Open that chat in Orca or as a T3 thread.

### B. Jobs (the live board)

5. Every job on this Mac across every project: queued, building, in review, needs you, merged.
6. Each job shows project, Run or wave, seat, crew, exact model id, worktree or branch, age, last message.
7. Status table like the Foreman posts: job, worker, model, state.
8. Filter by project; "working now" count always visible.
9. Failed or stalled workers are flagged (failed, unverifiable, no update in 30 min).

### C. Crews and capacity

10. Live status per crew from the capacity probe: Claude Max, Grok Build, OpenCode Go Plus, the free lane, Codex, Copilot, Antigravity Claude pool. States: live, capped (with reset time), needs sign-in, needs top-up, not installed.
11. Usage and limits from T3's Usage data where it has it (Claude, Codex, Grok, OpenCode, Antigravity).
12. Known dates shown: Grok top-up Dec 16, Codex reset Dec 18 (from probe text, not hard-coded).
13. "Check now" runs the probe. Last-checked time always shown.
14. Off the team, shown greyed with the reason: Cursor (never launched), Devin (cancelled), Gemini through Antigravity (cancelled).

### D. The team

15. Org chart of seats and who holds each right now: CTO (Opus), Product Manager (Sonnet), Foreman (Sonnet in Orca), Security and Risk (Opus), Design lead, QA, Reviewer A, Reviewer B, Integrator, Senior 1 and 2, Juniors 1 to 5.
16. Each seat shows its crew and model, its current job, and idle or busy.
17. Claude Agent Team teammates and Grok subagents appear under their parent worker.

### E. Routing you can see

18. For each job: why it went to that crew (the routing row and the capacity check line at wave start).
19. Fix rounds and rescues shown as a chain (round 1, round 2, rescued by).

### F. Reviews and gates

20. Every PR shows builder family and reviewer family; a same-family review is flagged red.
21. Gates per PR: VERDICT (PASS or FAIL), SECURITY (PASS or BLOCK), DESIGN (PASS, for UI), QA (PASS or FAIL).
22. Reviewer A and B load (how many reviews each has waiting).

### G. PRs, merges and the queue

23. Open PRs per project with gates and age.
24. Merges over time (last 14 days) and PRs by wave, per project.
25. The Integrator's merge queue in order; spine-touching PRs marked; red main stops the queue and shows why.
26. Migrations: backup taken, applied, verified (no approval needed, but visible).
27. CI: the Studio self-hosted runner state and the local check result per PR.

### H. Needs you (one inbox)

28. Blind picks for bake-offs, decisions waiting on Randy (example: Bedrock or OpenRouter for Waypoint G1), sign-ins and top-ups, blocked jobs.
29. Answer in place where it is a choice; otherwise a direct link.
30. Count shown in the sidebar and on the phone.

### I. Bake-offs

31. Each bake-off: brief, ten builds, judging progress.
32. The blind sheet: pairs as A and B with screenshots at 1440, 768 and 390. Randy picks per direction and overall. The key stays sealed until every pick is in, then reveals.

### J. Spec chat

33. A chat with the Product Manager seat just for specs. Writes the spec in the house format (Goal, Who it's for, In scope, Out of scope, Acceptance checks, Risks).
34. Specs are saved per project; "Send to Foreman" posts it with "plan it, don't build until I say build".

### K. Projects

35. Project list with health: last merge, open PRs, jobs running, known findings count (from `factory/KNOWN-FINDINGS.md`).
36. Each project links its CLAUDE.md, BOARD and spec.

### L. Three Macs

37. This Mac is live. The Studio, Pro and Air each publish a status snapshot to GitHub (a `factory-status` branch in `Rla102277/ArchambaultAi`, one JSON per Mac, every 5 minutes while that Mac's factory runs). The app shows the other two read-only with the snapshot's age.
38. Parity per Mac: kit commit, install done, crews signed in, Orca version. Differences flagged.
39. Never a control for another Mac. Switching Macs stays push and pull.

## How the data flows

- A T3 workflow `factory-status` (in `factory/workflows/`, installed to `~/.t3/workflows/`) runs every 2 minutes on each Mac: `orca agent list --json`, `orca orchestration worker-list --json`, `orca orchestration run-list --json`, `gh pr list` per project, and `~/Code/infinitearch-agent-kit/bin/factory-probe` every 15 minutes or on demand. It writes one JSON document to the workflow store (`factory.status`) and, every 5 minutes, to the GitHub status branch.
- The Factory pages read that document. If the web client cannot read the workflow store through existing RPCs, the CTO adds the smallest possible server RPC for it.
- Foreman messages go through `orca agent send`; answers to bake-off picks and decisions through `t3 workflow signal`.
- The data contract lives in `apps/web/src/factory/types.ts`. `~/Code/.factory-fixtures/factory-snapshot.json` (kept outside the repo because this fork is public) is a real snapshot from the MacBook Pro on Dec 15 2026; tests and the bake-off use it. Nothing invented is shown as real.

## Waves

- **Wave 0, spine (one job, CTO plans, a senior builds):** the data contract, the `factory-status` workflow, the store read, the Factory route shell with sidebar entry, and the Infinite Arch theme tokens. Security clears it.
- **Wave 1, in parallel:** the bake-off for the Factory home screen (see `factory/BAKEOFF-BRIEF.md`, stop for Randy's blind pick), plus non-visual jobs: probe integration, PR and merge data, the GitHub status publisher, parity checks.
- **Wave 2, after the pick:** build the panels A to L in the winning direction, one job per section, the QA seat writing end-to-end tests for every checklist line from day one.
- **Wave 3:** full rebrand pass (app name, bundle id, icon, about, README), turn off T3's auto-update and T3 Connect sign-in paths that point at T3's services, phone layout check, a signed-for-local-use macOS build of "Infinite Arch Factory.app" in /Applications, install steps for each Mac, and a short HANDOFF.

## Done means

- Every numbered line above has a passing test or a screenshot in the QA report.
- `vp run check` passes, Lighthouse accessibility at 95 or better, no high-severity web-design-guidelines findings.
- No T3 branding visible anywhere in the running app.
- "Infinite Arch Factory.app" opens from /Applications on the Pro with no T3 Code install present, and the install steps work on the Studio and Air.
