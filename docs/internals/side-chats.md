# Side chats

A side chat lets a learner ask about a highlight in an assistant reply without touching the lesson, the
nearest ancestor thread that is not a side chat. It is an ordinary thread with an optional `sideChat`
field: a `fork` of its anchor with `forkedFrom: null` and no context transfer. The app thread holds the
text (excerpt, summary, note); shells reach every client, so they carry a slim copy from
`threadShellSideChatOf`, which both
[ProjectionStore](../../apps/server/src/orchestration-v2/ProjectionStore.ts) builders must call. Shells
that leave out older settled threads never leave out a side chat, since the lesson's marks and Map read
it there: `isOlderSettledThreadShell`, the ShellStream cut, the shell index's `sideChat` (subscriber
snapshots pick which shells to read from it) and the older-settled SQL in ProjectionStore and ThreadSearch
must agree. The parent's `sideChatNoteDeliveries` maps each child to the note
`requestId` it last received.

Open and Done are dedicated commands, not flags on `thread.fork` or `thread.merge_back`, so an older
server rejects them instead of quietly forking. Internal completions are dropped unless their
`requestId` and status still match
([Orchestrator](../../apps/server/src/orchestration-v2/Orchestrator.ts)). Done stops a running turn,
cancels queued messages, finishes open descendants deepest first and queues a note that leaves out
messages cancelled before they started while retaining failed or interrupted messages; an empty or
discarded side chat is deleted instead. Archive, unarchive and delete reach descendants
through a `side-chat.cascade` effect; a side
chat under an archived parent cannot be unarchived alone, and a thread whose side chats have running
delegated tasks cannot be archived, since the cascade would leave those side chats live. A side chat has no page of its own: its route
settles on the lesson with it revealed in the panel
([ThreadRouteView](../../apps/web/src/components/ThreadRouteView.tsx)).

## Background text

`side-chat.opening` and `side-chat.outcome` share a text-generation lane with `thread-title.generate`
([EffectOutbox](../../apps/server/src/orchestration-v2/EffectOutbox.ts)). Lane effects never block the
thread's other effects, and at most `TEXT_GENERATION_LANE_MAX_CONCURRENCY` (2) run at once. The worker
has 4 slots (`DEFAULT_EFFECT_WORKER_CONCURRENCY` in
[EffectWorker](../../apps/server/src/orchestration-v2/EffectWorker.ts)), so summaries cannot stall turn
starts. Neither effect fails: errors are recorded on the side chat as `failed`, since a failed outbox
row pins the lesson's worktree. Text uses the lesson provider's text model, its small default or the
global setting ([`resolveSideChatTextModel`](../../packages/shared/src/serverSettings.ts)), in one empty
folder under the server's caches, so the project's `AGENTS.md` and `CLAUDE.md` cannot leak into
summaries and Claude Code keeps one `~/.claude/projects` entry for them instead of one per call. A
base folder inside a repo (a dev server's `<worktree>/.t3`) still lets that repo's files reach them.
Side chats opened from the same conversation state with the same text model share one summary,
including while one is still being written. That state is the anchor thread's visible messages plus,
for a nested side chat, the parent side chat's summary. A new or changed message produces a fresh
summary. The cache is in memory, so a server restart writes a new one.

## Context in

[ProviderTurnStartService](../../apps/server/src/orchestration-v2/ProviderTurnStartService.ts) hands a
new provider thread the opening context. It waits up to `SIDE_CHAT_OPENING_WAIT_CAP_MS` (25 s) for the summary before
taking the workspace lease, which the side chat shares with the lesson. A context sent without the
summary gets the fallback title, and the summary rides the next turn on its own once it lands. It is
owed only while no handoff of the side chat contains its text
([`owedSideChatSummary`](../../apps/server/src/orchestration-v2/sideChat/sideChatOpening.ts)), so it
is written at most once and never after an opening that carried it. A later fresh native thread gets
the summary in its own opening, which drops a late summary still carried from a stopped run. The text
is the record because the summary can land while a turn start, which holds no lock, is writing a
fallback opening.

A new side chat, including nested ones, starts with `sideChatModelSelection` when that instance is
enabled; otherwise it uses the anchor's model. It may use another provider than the lesson, and that
provider receives the opening: the lesson summary, the highlight and the text around it. If the
lesson is answering while the opening is built, it also receives that turn's latest items, capped at
4,000 characters. Summaries and notes still use the lesson's text model described above. Skills are
appended as `$name` after the user text, in provider text only, on the turn that delivers the opening (the first turn or a later
fresh native thread), when the run's provider lists them in its catalog for the run's cwd. Claude and Grok Build list
skills only per workspace, so a turn start with skills configured scans a cwd no client has scanned
yet, for at most 15 seconds, before falling back to the machine list. A
first message that is a slash command, `/goal` or `/compact` gets none. After any slash command,
Claude's opening and skills wait for the next turn, while Codex injects the opening during the command
turn. Grok Build rewrites each `$name` to `/name`; Claude expands one skill natively per
message; OpenCode v1, Antigravity, the ACP registry and Muse get the text only.

Notes attach at run start, not dispatch, so a queued message sees notes that became ready meanwhile.
[`awaitNotesForRunStart`](../../apps/server/src/orchestration-v2/sideChat/SideChatLifecycleService.ts)
runs inside the `provider-turn.start` effect. It returns before any tree read unless a person sent the
message, it is not a slash command (whose turn defers inline context) and `hasSideChatChildren` is true. It waits in the effect, not a command, because the
completions it waits for take the lesson's lock. The wait holds one of the worker's 4 slots, and the
notes need a lane slot and a worker slot of their own, so four waiting turn starts would hold every
slot. `SIDE_CHAT_WAIT_CAP_MS` bounds that; a turn that misses it goes ahead and the note rides the next
user message. The cap counts from the send (a queued message waits once), from Done for a parent's
note, and from its start for the opening. Optional notes and late summaries have a 4 KB minimum
allowance when they are the only pending handoffs. Notes too large to fit remain undelivered for the
next user message; delivery is recorded after provider acceptance. Openings get at least a 32 KB
cap and fail the turn if their full text cannot fit. History-less side-chat context omits the
transcript footer; notes carry only their own text, while openings keep a capped lesson pointer. Snapshots and live events strip every
handoff's `summary`; the side-chat dividers fetch theirs with `orchestration.getTurnItem` when
expanded ([WireProjection](../../apps/server/src/orchestration-v2/WireProjection.ts)).

## Locks, chain-up and reopen

Every command on a side chat takes its lesson's lock before its own. Done, cascade Done and auto-Done
write descendants holding only that lock, so a late write (a completion, a reopen) that read a row
before Done could otherwise overwrite Done's `done`. The locks are not reentrant, so the order is
always lesson, then thread, then that thread's upstream side chats, which upstream's delete cascade
locks. Neither kind of side chat may start the other (ThreadForkService and `thread.side_chat.open`
refuse it); either nesting would invert that order.

A side chat's note writer reads every ready note of its direct children, received or not (an earlier
note carrying one may never have reached the lesson), and counts them delivered when its own note
lands. Until the lesson holds one of its notes, a null answer becomes those notes verbatim, so a gap
three levels down reaches the lesson. Once the lesson holds a note written with a nested note in view,
that nested note is kept as `deliveredNestedNotes` and never fed to the writer again. `sideChatOutcomeRequestId` encodes depth so deeper writers are
claimed first, or a parent could hold a lane slot waiting on a child that cannot start. A side chat is
never open under a done one: a learner's message in a done side chat, or a side chat opened under it,
reopens it and every done ancestor. Any other message (a scheduled task, notification, delegated
completion, agent send) is queued held in the done side chat, since its turn would reach no note, and
`startNextQueuedRun` starts nothing in a done side chat, because other paths can lift a hold. The
learner's next message there, or Send now or Resume on its queue (`queued-run.start`, `queue.resume`, which
only clients send), reopens it and releases the queue. The queue shows these parked notifications and
delegated completions, which other chats hide. A note the lesson received is kept as `deliveredNote`, so the next says only
what is new; a nested one is not, since the parent note carrying it may be dropped. A user message also
finishes the idle open side chats below it that have messages; busy ones stay open with their
ancestors, and empty ones stay open because their composer may hold an unsent draft.

## Downgrade safety and the capability gate

OminaX installs beside T3 Code with its own home, `~/.ominax` (older installs move there from
`~/.t3-learn` and keep a link back), so an official build opens an OminaX database only when
pointed at it: upstream `t3` or the T3 Code desktop app with `T3CODE_HOME=~/.ominax`, or
`t3 --base-dir ~/.ominax`. The user guides tell people to export that variable for OminaX's plain
CLI, so an upstream `t3` run from the same shell lands there.

Side chats create no `fork` or `merge_back` transfer, which an official server would replay in full:
a fork of a side chat drops `sideChat`, and merge-back from one is refused. The database is then safe
for an official server only when:

- There is no pending or running `side-chat.*` outbox row. An official server claims one, cannot
  decode it and leaves it `running`, which blocks its thread's lane.
- There is no `sideChat.*` entry in `keybindings.json`. An official server rejects the unknown
  command, then stops syncing defaults. [Keybindings](../../apps/server/src/keybindings.ts) never
  writes a lone default, but a user's own binding is written.

Nothing checks either automatically. Round-trip limits:

- An official server that touches a lesson or side chat rewrites its payload without `sideChat` and
  `sideChatNoteDeliveries`. T3 Learn then sees those side chats as ordinary forks, and ready notes may
  be sent to the lesson once more.
- Persisted `lesson-side-chat` and Map panel tabs are unknown kinds on an official client; close them.
- The Side chats settings are environment-wide `settings.json` keys; an official server drops them
  when it rewrites the file.

Older servers reject the commands and strip the optional fields, so clients hide every entry point
unless [`supportsLessonSideChats`](../../packages/contracts/src/environment.ts) holds: the server
advertises `lessonSideChats`, or `sideChats` with a `-learn.` version. Released T3 Learn servers used
`sideChats` before upstream took the name; `supportsSideChats` refuses upstream's `/side` on them,
since they would create a listed fork and delete it when its tab closes.

## Upstream side chats

Upstream has its own side chats: hidden forks with `lineage.sideChat` (`/side`, `/btw`, the panel's
**+** menu). Both kinds coexist in the data, but the web client hides upstream's entry points
(`UPSTREAM_SIDE_CHATS_SHOWN` in [ChatView](../../apps/web/src/components/ChatView.tsx)); existing ones still
open from thread details and on mobile. Every list, search, older-settled and agent-listing rule hides or
exempts both (`!isListedThreadLineage(lineage) || isSideChatThread(thread)`). A T3 Learn side chat's
lineage reads as a listed fork, so the tag filter's `visibilityParentKey` hides it with its lesson
([threadTagFilter](../../packages/client-runtime/src/state/threadTagFilter.ts)). T3 Learn's panel tab
kind is `lesson-side-chat`, so upstream's `thread` tab code (its side chats and subagents) never sees a
T3 Learn side chat.
