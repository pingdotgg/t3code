# Workstreams

Workstreams help the owner pick a piece of work back up across related agent threads and machines. A second sidebar view opens a workstream page in the chat pane, with live PR lanes, threads, pending decisions and a short model-written brief. Web and desktop share this surface, including phone-width web; native clients are outside this build.

## Prior art and decision

The approved design researched upstream on 2026-12-07: [launch grouping #15988](https://github.com/pingdotgg/t3code/pull/15988), [linked launch lineage #48933](https://github.com/pingdotgg/t3code/pull/48933), [organizer evidence #50442](https://github.com/pingdotgg/t3code/pull/50442), [workspace switch #49538](https://github.com/pingdotgg/t3code/pull/49538), and [repository overview #46167](https://github.com/pingdotgg/t3code/pull/46167). These were open at design time. The implementation uses the existing sidebar, routing, thread commands and provider runners. A fresh network search was unavailable in the build environment.

Rules alone left most real threads ungrouped. The owner approved a cheap model sorting the remaining threads and persistent placement, instead of dynamic unnamed groups or suggestions requiring initial manual setup. A workstream is a case-sensitive name in each thread's owner `ws:<name>` or organizer `ws~:<name>` tag; `ws:-` explicitly keeps a thread out. Owner tags always win over organizer tags, even if an organizer write arrives later. The last-added tag within a prefix wins. Owner edits clear organizer tags and remembered placement. Names are one line, at most 61 characters; model-created names are at most 40. A workstream exists only while loaded threads carry its name. Renames affect loaded threads, can partly fail, and merge into an existing exact name only after confirmation.

## Organization and cost

Rules inherit an existing name through recorded launch or move links, an owned shared PR, then a shared repository/worktree branch. Main checkouts and default branches never join by branch. Threads linking more than two PRs cannot bridge work unless they sit on that PR's head branch. Rules never merge named groups. Subagents, side chats, workflow steps and remote delegated tasks remain under their parent. Scheduled runs do not form or join workstreams; moved-away copies are omitted.

Among connected, ready machines this device may operate, the lowest environment ID is the organizer; read-only machines still supply context. It chooses the first usable Luna (`gpt-6-luna`, Codex), Haiku (`claude-haiku-5-5`, Claude), then Hydrogen (`gemini-4-hydrogen`, Antigravity). Hydrogen's slug is also used by the existing Antigravity usage reader. Selection requires the exact model in the provider catalog and applies the fallback usability checks, including instance settings and usage windows; title/git model preferences never participate. It cannot fall back to another model. An absent setup shows only the provider sign-in pointer. A temporary provider error or exhausted usage window preserves the view and shows sorting paused.

Unplaced threads with a completed turn go in one call per run, capped at 80, after about two quiet minutes. Context contains bounded owner messages, titles, project/branch, PRs, existing names/goals and links within the batch. Open threads and threads settled within seven days are eligible. Personal chats participate. Model `none` is remembered until five more messages, or reconsidered once when new names become available; explicit owner tags always win. Failed generation preserves rule placements and backs off before retrying. Proposals are applied through the thread's owning machine, never by changing another machine's database.

The organizer stores placement provenance, none-memory, briefs and generation leases in `workstreams.sqlite`, beside `fleet-index.sqlite`. It does not alter the orchestration database schema. Evidence and bounded digests are optional per-machine reads; older servers retain tag/PR grouping when those reads are missing. Source-control accounts across connected machines determine PR ownership, and a thread-created PR also counts as owned. Unknown PR snapshots remain visible but cannot join or produce a lane and prevent settlement.

## Live pages and actions

Threads is the default sidebar view. The device remembers its view choice; selecting Workstreams alone leaves the chat in place. Search matches names, thread titles and PR titles. The Workstreams list replaces the project filter and shows Needs you, Working, Not active, collapsed Settled, then Ungrouped. Urgency precedes recency. Quiet open work becomes Not active after two days; all loaded threads settled and no open or unknown PR makes a workstream Settled. Older settled threads remain in Threads. Personal chats never count toward Needs you. Existing hidden-tag and snooze rules apply.

The page has one lane per owned PR and per open thread without an owned PR, on Investigate → Dive → Architect → Full send → Babysit → Follow-ups. PR state and bounded skill hints set the step. Waiting on the owner takes precedence over blocked, moving, idle and done. The first eight lanes show initially. PRs display their current state and stale-check age. Recent shows current thread/PR state, not an event history.

Simple resumable questions and approval choices can be answered on the page. Complex, multi-part, attachment, sign-in, secret and subagent requests open their thread. Plans and guest messages open their thread too. Replies use a per-workstream unsent buffer, survive Settings/Usage, and queue behind a running turn. Approvals and worktree preparation disable sending. New threads are drafts, tagged only after promotion. Start babysit fills a draft without sending. Ask starts a new thread on the machine holding the most members, after warning about members its agent cannot reach. Settle/reopen use existing thread actions; settling ends watches and reopening does not restore them. Settle all confirms that effect and lists skipped or failed threads.

## Briefs and the device switch

A brief holds a goal, where the work sits, what comes next, and up to three suggested replies for threads waiting without a formal request. Clicking a suggestion fills the reply box; the owner sends it. It shows its model, timestamp and whether activity changed afterward. A failed refresh keeps the prior brief and offers Retry.

The client observes membership, PR state and message activity already present in live state. Changed activity requests a rewrite after a turning point and two quiet minutes, five new owner/finished-assistant messages, or three hours. Opening a page with no brief requests its first brief. Refresh bypasses the ten-minute floor. Settled, Ungrouped and disabled Workstreams never generate briefs. SQLite leases plus covered-activity/floor checks refuse duplicate work from two devices. No server timer runs, and nothing runs while every client is closed.

Settings → General has a default-on per-device Workstreams switch. Off hides the sidebar switch and palette entries, redirects workstream pages home and stops this device requesting organizer work. Existing tags remain. Turning it on resumes sorting and brief catch-up.

## Verification

Focused tests cover tag recovery, grouping/sections, rule placement, eligibility and none retry, cheap model order and availability, brief triggers, SQLite duplicate/floor refusal, evidence/digests and RPCs with a fake text generator. Real-app proof is deliberately performed by the briefing session after this build; no development server or live userdata is used here.
