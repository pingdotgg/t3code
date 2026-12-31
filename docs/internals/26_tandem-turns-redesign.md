# Tandem as a live session: orchestrator, bubbles and one control queue

Status: being built for The Hub 0.5.0, behind `tandemLiveSession` (default off). The shared types
are `packages/contracts/src/tandemSession.ts` and `tandemCall.ts`. It starts from the code on `main`
as of 2026-12-29 and the problems Braden hit with real-time voice that day. Tandem's current shape is in
[19_desktop-control.md](19_desktop-control.md), [20_tandem-planner-actor.md](20_tandem-planner-actor.md),
[21_tandem-realtime-voice.md](21_tandem-realtime-voice.md) and
[22_tandem-task-ledger.md](22_tandem-task-ledger.md).

Braden's decisions (2026-12-29):

- **Tandem leaves the thread (decided).** In Braden's words: "Tandem becomes an always-on live
  session whenever it's active, hosted by the Hub's server." The session holds the bubble board and the control queue. Bubbles do their heavy work in normal
  threads on the user's own subscription models, and those threads are the record. The pill and the
  screen show live status, answers and the board, with no chat to scroll.
- **The main path is a phone call to our AI cluster.** Self-hosted streaming speech-to-text and a
  small self-hosted orchestrator model run on the cluster (the tf-ai mini boxes). Words stream into
  the model's memory one by one (incremental prefill with prefix caching), and it decides
  continuously while the user is still speaking: corrections cut in at once and newer words replace
  older actions. Nothing waits for the user to stop talking, except a spoken yes. A bubble starts as
  soon as there is an action and a target. Everyone reaches it through TruSphere over one live
  connection, as the click finder is reached today.
- **The fallback.** When the cluster is busy or down, the session asks a warm fast model on the
  user's subscription about once a second while words are changing (and at once on a correction
  word).
- **Rollout:** Braden and a few others first, then wider.

## North star, product requirement and design principle (decided)

**North star (Braden):** build it, and build the architecture so well that it feels like talking
to a human. **The architecture idea, in his words:** "We're literally building a human brain here,
built into a computer, using different models to do different things about the brain."

Braden, 2026-12-29: **"Tandem needs to work like a really good product that our users use
internally. It needs to be helpful. It should not prevent users from doing anything
unnecessarily."**

How the design reads it (an interpretation, not Braden's words):

- When in doubt, help. Holding, confirming and refusing are costs, not safe defaults.
- A gate must protect something real. For send, delete and buy, a clear instruction is the
  approval; an approval bubble appears only when Tandem is not sure.
- A popped read-only bubble is cheaper than a blocked user.

**Guidance (Braden):** leave in-the-moment behaviour to the models instead of specifying it. The
design defines states, tools and boundaries; what to do in a given moment is the orchestrator's
judgement.

**Design principle: next to the thing it's about (Braden).** Every bubble, status, answer and
callout appears on screen next to the thing it is about, not in a fixed place. Approval bubbles are
one case: approving a Slack message shows next to that message or window. **When nothing on screen
matches** (background work, the overview of all bubbles, general answers, Tandem's own notices, an
approval with no on-screen target), it appears near where the user is working, around the cursor,
out of the way and not covering what they are doing. Nothing needs the pill for this.

### What today's code gives placement

- **Cards beside a box.** `calloutFrame` (`TandemGeometry.swift`) places a card beside an anchor
  rectangle (right, left, below, above), keeps its side as words grow, and avoids covering the
  anchor.
- **A bubble beside the cursor.** `bubbleFrame` (`TandemGeometry.swift`) already places a bubble beside a
  cursor point and keeps its side and nearest corner as it grows; the agent cursor's status words
  (`say`) use it.
- **A confirm beside its target.** `ConfirmPill.swift` shows a countdown pill just right of and
  below a target, skipped early with Tab, not a click.
- **Window bounds and ids.** `tandem_list_windows` returns each window's id, app, title, display and
  bounds; `tandem_read_screen` returns elements with frames. macOS only.
- **Holo locate** answers with a point, not a box (`ClickFinder.ts`): a spot to sit beside, padded
  to a small box. An element from `tandem_read_screen` gives a real frame.
- **Ink does not follow windows.** A mark stores only a display and screen points (`Mark`), and no
  file in `native/desktop-control` observes window moves (no `AXObserver`), so a card stays where it
  was drawn when its window moves.
- **Full-screen apps.** The pill, the status panel and the reader card join every space including
  full-screen ones (`.canJoinAllSpaces, .fullScreenAuxiliary`). The ink panels set no collection
  behaviour, so whether callouts show over a full-screen app is unconfirmed.
- **Screen sharing.** No Tandem window opts out of capture (no `sharingType = .none`); the drawn
  cursor's panel is only hidden from the window picker. So sharing a whole display shows Tandem's
  bubbles and ink, and sharing a single window does not, because they are separate windows. The
  agent's own screenshots leave the pill out on purpose (`excludedWindowIDs`); that is unrelated to
  sharing.
- **Windows.** The Windows helper has no windows of its own and no window or element tools, so the
  desktop app (Electron) draws the pill and cards there and the server reaches it over its own pair
  of file descriptors (`TandemSurface.ts`). Every card, approvals included, sits near the cursor:
  nothing on Windows says where a control, another app's window or the text caret is. The agent's
  own screenshots do show the pill and cards there: Windows can only leave a window out of every
  capture, which would hide it from screen shares too. Only the window in front has the keyboard on
  Windows, and the helper's keys go wherever it is. So for a batch that types, the app gives the
  keyboard to the user's app and takes it back afterwards; what the user types during that batch
  lands in their app too, which on the Mac it doesn't. The helper fails a key that would still reach
  one of Tandem's windows, and reports the app behind them as the front one. It knows them by being
  on top and titled "Tandem", so keep both. A server without the desktop app (`tandemSurface` in its
  capabilities) has nothing to draw with, and clients hide the live session there.

**Near the cursor:** a card stays where it appeared and does not chase the cursor. It moves only if
the cursor or caret comes onto it, or the user moves to another display. After getting out of the
pointer's way once it holds still, or the user could never reach its close button.

**Approval placement (proposal):** beside the exact field or button if visible (Holo or the element
tree), else beside the app window, on the same display; if the action will open something, start by
the window in use and move once the target opens; with no on-screen target, near the cursor as
above.

**Decided:** approval bubbles stay visible while the screen is shared, especially for demos; a
single-window share does not show them today (question 21). Nothing is decided for Tandem's other
elements during sharing.

**Decided: a card follows its target when the target moves** (`TandemCards.swift`). It keeps the
control's place inside its window and moves with the window; the control itself is read again only
while something moves or scrolls, and four times a second otherwise. Why it works this way:

- **Window moves come from WindowServer** (`SLSRequestNotificationsForWindows`, private). It follows
  a drag as closely as reading the bounds on every frame and costs nothing at rest. Without it a
  card falls back to those reads.
- **Chromium and Electron report a control's place late** (about twice a second while scrolling, and
  after the window during a move) and cut one that is off screen to a line at the edge. So a card on
  a page trusts the window while it moves, and steps aside while the page scrolls.
- **A Chromium browser may expose no page controls.** A card there keeps its spot until the page
  scrolls, then sits beside the window.
- **Covered and closed come from the window list,** never from a lost control: scrolling can
  lose it too.
- **A window still listed is not still open.** Apps keep closed windows around, so one that left the
  screen counts as closed unless it is minimized, hidden with its app or on another Space.
- **A crash is known only from the report macOS writes** about half a second later; the exit status
  `NSWorkspace` gives is 0 for a crash too. A force quit writes none, so it counts as closed.
- **Windows** has no source for either yet, so nothing sticks there.

**When the target goes out of view (decided by Braden):**

- **Covered by another window:** the bubble hides until the target is back, and Tandem suggests
  returning to the task, gently, if he still wants it.
- **Scrolled away, or another conversation opened:** the bubble moves to the edge of the target's
  window.
- **Window closed:** the bubble goes away, as if he had said no.
- **App crashed:** the bubble moves near the cursor and offers to reopen the app and continue what
  he asked ("Slack crashed. Do you want me to reopen it and continue?"); on yes, Tandem does both.

### Everything that assumes a fixed place today

| Thing                                      | Fixed place today                                                             | Under the principle                                                                    |
| ------------------------------------------ | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| The pill's reply bubble (`helper.answer`)  | Into the agent's `answer` callout if open, else a white bubble below the pill | Beside what it is about; with no subject, near the cursor.                             |
| The reader card (`tandem_show_answer`)     | Floating, draggable, on the active display (`ReaderPanel`)                    | Beside its subject, else near the cursor.                                              |
| Work status ("Working", the title)         | On the pill                                                                   | On the pill in one or two words (decided); each bubble's own status beside its window. |
| The bubble board                           | Planned as a client view and on the pill                                      | Each bubble beside its target; the overview near the cursor.                           |
| Notices about Tandem (`helper.notice`)     | On the pill                                                                   | Near the cursor.                                                                       |
| First acknowledgement, live transcript     | Planned on the pill                                                           | The hearing-you indicator stays on the pill; the live transcript near the cursor.      |
| Path indicator (cluster or fallback)       | A green dot on the pill's mark while on the call; a line on the board         | With the pill's indicators.                                                            |
| Approval bubbles                           | New                                                                           | Beside the action; with no target, near the cursor.                                    |
| Agent cursor status, ConfirmPill, callouts | Already beside the cursor or target                                           | Unchanged.                                                                             |

**The pill (decided).** It stays as the controller and shows what Tandem is doing now in one or
two words, with the hearing-you indicator and a clickable microphone button. With several things
running it shows the newest. Answers mostly leave it, though it may show one where that makes sense. Its sizing and flicker problems are to be
solved with Braden (question 20).

**Known what-ifs** (low priority for Braden; nothing added to handle them): a bubble lands beside
the wrong thing; the target is on a display the user is not looking at.

### Every gate, and what it protects

| Gate                                                     | What it protects                                                     | Rule after this check                                                                                                                                                                                                                                                                                           |
| -------------------------------------------------------- | -------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Starting a bubble                                        | Nothing beyond usage: a new bubble's reads and prep can be popped    | Decided: start as soon as an action and a target are both present, with no wait for the words to settle; update or pop if the words change.                                                                                                                                                                     |
| Clarifying questions                                     | A wrong step that cannot be undone                                   | Act on the best guess and say what it was. Ask only when there is no reasonable guess, or a wrong guess cannot be undone.                                                                                                                                                                                       |
| Ignoring background talk                                 | Real: speech to someone else becoming an action (the 2026-12-29 bug) | Kept, but only for speech that is clearly not for Tandem. "Do that" or "that was for you" acts on the last ignored phrase, so a wrong ignore costs one sentence, not a repeat of the request. Not built yet: showing ignored words dimmed in the live transcript.                                               |
| Approval for send, delete, buy, role changes             | Real: an irreversible step the user did not want                     | A clear, completed instruction is the approval. An approval bubble, answered by voice, only when Tandem is not sure or the instruction is incomplete; it appears in advance. Both wait for the end of their sentence.                                                                                           |
| The tool-layer approval check                            | The same, enforced so a model cannot skip it                         | Irreversible tools run only with an approval on record; a clear instruction counts. Screen clicks cannot be classed exactly (open question 9).                                                                                                                                                                  |
| When Tandem speaks                                       | Not talking over the user, not hearing itself                        | Never by default, only when needed (decided); with voice off, text and pointing.                                                                                                                                                                                                                                |
| The control queue                                        | Real: two bubbles fighting over one screen                           | It holds bubbles, never the user. The user's own mouse and keyboard always win at once (as today: moving the mouse hands the cursor back and ends the batch with `stopped: "user-input"`); the queue resumes when the user is idle. Typing in the pill never queues. Work that needs no screen skips the queue. |
| The board re-check before running pre-planned steps      | Real: clicking where a target used to be                             | Kept. It costs no user wait: it reuses a frame under 1.2 s old when nothing changed, and only steps whose targets moved are re-planned.                                                                                                                                                                         |
| Cluster full, down, or user not on the rollout list      | Latency for the callers already on the box                           | Never refuses the user: the session drops to the subscription fallback without a prompt, the pill shows which path is live, and the last resort is today's thread path.                                                                                                                                         |
| Who decides a conflict                                   | Unwanted interrupts from the add-versus-steer misread                | Decided: the Decision Engine decides conflicts and the orchestrator acts.                                                                                                                                                                                                                                       |
| Bubble feature rules ("promote first", refused sends)    | Keeping short-lived bubbles out of lasting features                  | Never a refusal. Sharing, linking a PR, delegating, forking, handoff or a scheduled task on a bubble promotes it automatically and then proceeds. An agent's send to a bubble is delivered through the session as an `add`.                                                                                     |
| A user stop refusing the rest of the turn (today's rule) | Real: "stop" meaning stop for a model that keeps calling tools       | Kept, unchanged; the user's next message clears it.                                                                                                                                                                                                                                                             |
| The `t3_thread_send` forwarding gate                     | Real: forwarding as the user without their say-so                    | A bubble's forward needs an approval: a clear instruction or a spoken yes. Outside the live session it tests the pill message's `final` flag.                                                                                                                                                                   |
| Decision engine limits (20 a minute per caller label)    | TruSphere's capacity, not ours                                       | Not a Tandem gate: Tandem gets its own label, and a limit hit fails open to the subscription model.                                                                                                                                                                                                             |

## Nothing waits for you to stop talking (decided)

Braden, 2026-12-29: **"The orchestrator doesn't even have to know that he has stopped talking."**
Tandem does not depend on detecting the end of speech: not for decisions, not for irreversible
steps, not on the fallback. There is one exception, decided by Braden on 2026-12-30: **a spoken yes
to a waiting approval counts only once the sentence it is in is finished,** as "Yes honey, dinner at
six is fine" answers someone else. That goes for every approval of a step that already waited,
whatever the orchestrator calls it. A clear instruction for a step that nobody was asked about is
its own approval. Its work still starts as the user speaks, but the approval counts only once its
sentence is finished: a test sent a message in the middle of "message Sam and Kim, but check with me
before you send anything". Braden's decision named the yes alone, so that second exception is still to be
confirmed by Braden. "No", corrections and Stop act at once. The pause question is closed as not needed,
and how often the orchestrator decides is a tuning detail for the spike. The only other place that
detects the end of speech is the last-resort path, today's Tandem thread, which is kept unchanged.
The pill leaves that path once a signed-in provider offers such a model or the pill is opened again,
at the first new request that finds the thread with no turn at work and nothing it asks: "yes" and
"also add" are for the work the thread has. An utterance the thread was given any part of stays the
thread's.

Neither side knows what the other did, so each move tells it. To the session goes what was said in
the thread, in order and with its age: a "yes" to a question asked there is the user's own word for
that step. Nothing in it says which request an answer is for, so the model reads all of them. Only
Stop ends such a question, never time, so every new chat and call gets the talk again, with what the
user said since, or it would take an answered question for an open one. To the thread goes every
finished request nobody decided on, with what bubbles took on from the same words and what the user
closed or stopped, as the thread gets an utterance whole. Stop closes the thread's own question too:
the user's next message tells it so, with no turn of its own, also when Stop came in the middle of
that message. Once the thread has answered a turn that began after Stop, a yes can be for what it
asked then, and nothing says so any more. A request whose answer nobody could read is kept until one
can be read or the thread takes it. When it is older than the half minute a model hears, both are
told its age.

That talk is one log, trimmed only from its oldest end, so an answer never goes before its question.
A later version of a line keeps its place, or a yes would answer what was asked after it. When it
has more words than were heard before the thread's next answer, it says which those were, as the
rest can be about that answer. A line is left out of a question only when the question holds those
same words and the thread asked nothing after them. The helpers don't end an utterance at Stop, and
the server doesn't cut one there: drafts are shorter than what was heard, and recognition merges and
rewrites words, so a cut can lose a "don't". Whoever decides gets all of it, with what had been
heard as Stop came. The server lets a word of it approve a step only when everything heard before
Stop still stands in front of it. Words said before Stop but first recognized after it, while the
user talks on, can't be told apart from new ones and count as new.

- **Settled words.** A word counts as settled when re-decoding stops changing it. _Proposal:_
  unchanged across two of Parakeet's 300 ms re-reads. Measured (419 words): 43% / 2.7% / 1.1% /
  1.0% still changed after 0 / 1 / 2 / 3 unchanged re-reads, the latest change up to 0.9 s later
  after two. Names settle worse (27 names: 67% / 12% / 5% / 1 of 13), and some stay wrong even in
  the final transcript (Bryant → Brian, Shawn → Sean, Jon → John, Collin → Colin, March → Marge,
  Marcus → "markers"). Misheard names are for later; nothing is added for them now.
- **Decisions** run continuously on the live transcript, on the call and on the fallback.
- **Irreversible steps** need an approval, and a clear, completed instruction is itself the
  approval (next section).
- **Speaking (decided).** No unprompted speaking by default, including when Tandem finishes or
  something fails. When and how it talks is a per-user preference. With Tandem voice on, it says
  things instead of writing them and still draws arrows and circles; approval bubbles still show.
  Voice is turned on and off in settings or by telling Tandem, through `tandem_voice`, which on main
  today covers `get`, `set_enabled` (read every reply aloud), `list_voices` and `set_voice` (Kokoro or
  the Mac's voice); it grows to carry the per-user preference. What that preference offers is open
  (question 10). When it does speak, it must not hear itself
  (echo cancellation first; the text echo filter is a second line) or talk over the user; the Gemini
  Live pill's local barge-in (`LiveVoiceAudio.swift`, ~120 ms of loud input cuts playback) is the
  existing piece to reuse. With echo cancellation on, macOS turns down everything played outside the
  microphone's own audio engine, so replies play inside it while it listens (`ReplyPlayer.swift`). The
  text filter (`TandemRelevance.ts`) is the same rule as the call's `relevance.py`; change both.
- **One voice (decided).** Tandem finishes the reply it is saying and then says the next, in the
  order they became ready, whoever they are from. The queue is in the server
  (`TandemReplyTurns.ts`), for the subscription and the call alike. The Mac's helper and, on Windows,
  the desktop app only play: they tell the server when a reply is over (`reply-over`), and must also
  tell it when one was cut off, couldn't play or lost its sound device, as nothing else ends the wait
  and there is no timeout. While replies wait:
  - a bubble's newer reply replaces its older one, and what a popped bubble had to say is dropped;
    Tandem's own thread keeps all of its replies;
  - the user cutting off the one being said puts the others on cards, and Stop drops them
    (`WAITING_ONCE_CUT`); they stay readable in their threads. Talking in the pause before the next
    one, while it is still being made, does the same to that one: the player then has no reply to
    name, so it sends a `reply-over` without a number;
  - a bubble's question isn't said any more once its step was answered, as from its card;
  - what the thread asks counts as asked once it is heard or shown, so no earlier yes answers it. The
    session reads what a bubble says at once, as an approval card doesn't wait for the voice.

  With the live session off a new reply still cuts off the one before.

## Irreversible steps and approval (decided)

Decided by Braden:

- Reads, prep and reversible actions run with no prompt.
- **A clear, completed instruction ("send that to Brian") is itself the approval.** Tandem runs it
  with no bubble and no confirmation. That judgement is the orchestrator model's; Braden closed
  it as a design question (it comes from the orchestrator, with no written criteria).
- **An approval bubble is only for when Tandem is not sure** the user wants the action, or the
  instruction is incomplete. It appears in advance, as soon as the conversation seems to be heading
  toward that action, so approving is instant, and it updates or pops with the words like any
  bubble. It shows the action, exactly what (the text, a file preview, the item and price) and to
  whom or what. It sits next to the action on screen (see the design principle) and stays visible
  while the screen is shared.
- **Approval is by voice** ("yes" or similar). Nothing may require a click.

**Enforced in the tool layer, where the tool layer can see the call.** The session records an
approval (an instruction the orchestrator marked clear, or a spoken yes) and the irreversible tool
call is checked against it; a bubble's own model cannot issue one. Where that check can sit depends
on where the tool runs:

| Tool source                                             | Where the check can sit                                                                                                                                                                                                                                                       |
| ------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The Hub's own MCP tools                                 | Exactly, in the Hub's MCP server before the handler. They already carry `readOnly` and `destructive` annotations, exposed as MCP hints (`McpHttpServer.ts`).                                                                                                                  |
| MCP servers configured in the provider CLI              | Only in the provider's permission flow (a runtime request to The Hub). Their annotations are visible (the Claude adapter maps them for MCP apps today).                                                                                                                       |
| The provider's built-in tools (shell, file writes, web) | Only in the provider's permission flow, and only when the bubble runs in a mode that asks (Claude's permission prompts, Codex's `on-request` / `untrusted` approval policy). In a full-access mode nothing reaches The Hub. A shell command cannot be classed exactly either. |
| Screen clicks and keys (`desktop_act`, `desktop_step`)  | Not exactly: a click on a Send button cannot be classed from the click (doc 21).                                                                                                                                                                                              |

So the guarantee holds for classed tools The Hub can see, and is open for shell and screen
actions (question 9). What the check does today (`TandemApprovals.ts`, applied in `McpHttpServer.ts`
before the handler):

- **The class is a list of tool names, not the annotations.** `destructive` doesn't mean "can't be
  undone" here: it is on for tools that change the theme and off for ones that send a message. Two
  calls depend on what is in them: `t3_settings_update` only when the
  settings it leaves behind differ in which MCP servers agents can call, in the approvals remembered
  for them, or in what runs the check (the live session and desktop control), and `t3_thread_send` when it goes to another thread, here or on a linked
  machine.
- **It covers a bubble's own calls of the listed tools, while the live session is on.** Not covered,
  so held back only by the bubble's rules: The Hub's tools that aren't on the list, such as merging a
  pull request or closing an issue, the provider's shell and web tools, MCP servers and connectors
  set up in the provider (most ways to reach Slack or email), extension tools, `desktop_act` and
  `desktop_step`, and threads a bubble starts. A bubble that became a normal thread is no longer
  checked.
- **It compares the kind of action, not the words or the person.** The bubble is told exactly what
  was approved. One approval lets it send, then edit or follow up with a later change, until it has
  finished and gets more work, from whomever: words, a merge, another agent or a typed message.
- **Another step is another question.** The same kind of action with the recipient or the content
  changed is a new version of the one being asked about. A further recipient is a step of its own:
  one answer names both, or adds to the bubble's work along with it. Anything else is asked about
  after it, and a yes only reaches a question that was on the board.
- **A yes has to be said after the last Stop, and after that step was last done** (the same kind of
  action to the same recipient, or the deletion of the same thing, whichever bubble did it). The
  approval quotes the user's words, and the session looks up when they were spoken. When everything
  the decision read is newer than that moment, there is no old yes to mistake for this one, so it
  counts without a quote as well. Otherwise an approval with no quote or an older one becomes the
  question. So does one whose quote isn't found, however long ago Stop or that step was, as it can
  be of older words that are gone; before either, a first request may be misquoted. That
  leniency, and the one for no quote, are the fallback's: from the call only words that are found
  approve, whatever their case and punctuation. What a step
  uses up is the words that approved it: a quote found in another utterance than theirs is a new
  yes, whichever came first, so "send Sam the invoice" and then "and tell Sam I'm running late" are
  both sent without a question. A spoken yes answers what was asked for before it, so it uses up
  everything said until that step. Words that answered one of two questions don't answer the other in
  a later decision, so after "send both" the second may wait on with its card, unless one decision
  approves both. The question is never dropped, and no list of words decides it, so it works in any language.
- **A no to a step uses up what was said about it before,** as doing the step does, so a later decision
  on those words neither takes the step nor asks again, in whichever bubble. A no on the card and
  closing the bubble count from the click. A decision that drops the bubble uses up everything before
  the utterance it was dropped in. Where it isn't sure what the no was to, older words make a
  question instead: when other work came with it, as that can be a correction or a move, and when the
  question was in a refused call's words, which name nobody. After a correction only the replaced text
  is asked about. Asked for in new words, a step is approved as usual.
- **The check on a step compares as well,** so two bubbles that were approved with the same yes
  can't both take it. A step counts as done when its call is let through, and no longer once the
  call failed in a way that certainly did nothing: its handler never ran, or the message was refused
  before it went out. After any other failure it may have happened, and one yes must not do it
  twice. What a bubble does outside The Hub's tools counts as done when its turn completes.
- **A yes answers only the question that was open on the board when it was said,** and none that
  waited behind it. An earlier one leaves
  the question open. When its card came on screen doesn't matter, as that is reported a moment late.
  An approval that the
  model calls an instruction is taken for a request of its own, so an early "yes" labelled that way
  still counts on the fallback, and on the call goes to the question described below.
- **A yes reaches the bubble in the user's words** when the question changed after it was shown. With
  "yes, send the one to Sam" the model makes a question about two people one about Sam, so the
  bubble gets what was asked, the answer and what it is now, and does what was answered.
- **A refused call asks.** The orchestrator hears what the bubble wanted, and approves it from what
  was already said or shows the question. When its answer does neither, or can't be read, the session
  shows the question itself, in the words of the call. A refused call is known by its tool and by
  whom or what it names, so two people are two questions. The orchestrator's words are about a call
  when they repeat its text, or when the call has none. They are too when that is the bubble's only
  refused call of its kind and theirs the only question or approval that belongs to no call yet, as
  the model often describes a message instead of quoting it. Other words are a question of their own:
  asking twice is the safer mistake, and the bubble is told only of the one they said yes to. The
  check itself still lets any step of that kind in the bubble through after a yes. A call that
  goes out closes its question. An answer that closes the
  bubble and also asks about or approves a step of its contradicts itself, so the bubble stays and
  the step is a question. The session asks nothing when the answer only dropped or
  corrected that work, while an instruction or a yes for that kind of step is still being heard, or
  when the user
  closed that call's question and the bubble got no work since. Closing the window a question stands
  beside counts as closing it. Most tools name a recipient by an id, so the question says the
  bubble's goal instead. Showing it approves nothing. After the model failed, the question comes
  with its next answer. On a call it can show just before a late approval.
  Without an orchestrator there is no one to approve, so the
  step stays undone and the bubble says what is ready. A bubble from before the server restarted is
  on no board: its step is refused, nobody is asked, and it is told so.
- **A spoken yes waits for the end of its sentence:** the utterance's `final` on the Mac, an empty
  `tail` on the call. No timer of its own. It then counts if the model's last answer read all of the
  sentence and still gave the approval, so a sentence that ends with words the model has read costs
  no other question. Until then every answer has to give it again, and one that leaves it out takes
  it back; the fallback is then asked once more as the sentence ends. An answer that can't be read
  takes it back too, and leaves its words free to approve that step later, and no other. So does a rewrite of its
  words. The words of the yes before it stay used up. The question stays open
  meanwhile, and is all that is left when the end is never heard, the answer can't be read, or
  Tandem falls asleep. An approval that the model calls an instruction follows this rule too when
  its step already waited for an answer: a "yes" is sometimes called one. A waiting step of the same
  kind in that bubble is enough, as one decision can replace the step and approve it. A yes that was
  used approves no second step either way, whatever either is called and also when the second is new:
  a quote with any of the same words is the same yes, so "yes please" is no new one after "yes", while
  "text Kim the notes" said after it is a request of its own. A request that is quoted along with the
  used yes becomes a question.
  A typed yes is finished
  already. "Yes", a pause long enough to end the
  utterance, and then "honey" are two sentences.
- **An instruction waits for the end of its sentence too,** and is dropped if its words change. This
  one brings its own step, so nobody was asked about it, and nothing shows while it waits. It counts
  as the sentence ends if the model gave it with all of that read; words that aren't worth an answer,
  such as "um", don't matter. A quote that stops before words that could still change was given
  without those, so it waits for the answer that reads them settled. The call may see nothing
  new in the end of a sentence, so it gets a report with the whole of it. If it answers nothing, the
  fallback decides, as for any report it has to decide on, and the step is a question until then. If the user went on, as in "text Sam that I'm late, but check
  with me
  first", the answer that read the rest has to give it again, or it becomes a question. So does one
  that a later answer only asks about. While a next sentence is being said it also waits for the model
  to read that. When an answer can't be read, an instruction the user had
  gone on about goes back to being a question at once, and the next question to a model holds those
  words, however long ago they were said. Then they are over: they hold back nothing that is asked
  for later. On either path "text Sam that I'm late", a pause long enough to end the utterance, and
  then "but check with me" are two sentences, and the first can have been sent by then.
- **Stop is one moment, and it counts at once.** It is noted before anything else, and the check on a
  step compares with it, so no approval from before it is valid, whatever the board shows or a
  decision still holds up. Then the messages queued behind a bubble's turn are cancelled, and only
  then the turn itself, or the next one would start. That goes for every bubble, as a finished one
  can have a turn queued, but not for one that became a normal thread. Questions on screen go too.
  The pill's Stop and the session's are the same path. Nothing waits for a cancel to end, so one that
  hangs holds up neither the next Stop nor the board. A bubble whose turns can't be read shows
  "Stopped" only once its turn has ended. A step that a stopped bubble still tries is refused, and
  nobody is asked about it until the bubble is back at work. Words said before it are done with on either
  path, also the last ones, which speech recognition brings after it: no model reads them again. The
  call and the fallback's chat still remember them, are told of Stop, and decide themselves what to
  start, add or steer after it. The call hears of every Stop as `stopped` on a board frame, with the
  board as Stop left it, and closes every question from before, also one in `recent`. A service that
  doesn't know the field yet gets a report on a bubble as well.
- **No more words.** When Tandem falls asleep or loses its model, no more words come, so a finished
  sentence that has settled and was read counts then and the rest never does. An instruction whose
  sentence had not ended, or that the user had gone on about by then, goes back to being a question,
  as nobody knows how it would have ended. The same goes for words whose end was lost, as in a
  helper crash, once something else is said.
- **Both paths follow the same rules.** The session judges an approval from the call exactly as one
  from the fallback, by when the words were spoken, not when they arrived. One thing is added for
  the call.
- **On the call, a yes to a step that already waited is asked about first.** The call's model reads
  "yes, dinner at six is fine" as an answer to Tandem. So once the sentence has ended, a fast model on
  the subscription gets the step and that one sentence, and says whether it was meant for the step
  (`TandemYesQuestion.ts`). That goes for every approval of a step that waited when the words were
  read, also one the call names an instruction: that label would let it out before the sentence ends.
  It goes for one in a slip or on a start too, and for a step of the same kind in another bubble, as
  the call can replace the waiting step by a new bubble's. That can take it two decisions, so a step
  that waited when the quoted words were said counts as well, though it is gone. With no step of that
  kind waiting then or now, a clear instruction isn't asked about. The question takes about a second and
  holds up nothing else. When its answer comes, the approval counts only if the step still waits
  unchanged, there was no Stop and the words weren't rewritten. If the user said more meanwhile, in that
  sentence or a new one, it is asked about again with all of it, one question at a time. So while
  people keep talking the step waits for a lull as long as a question, since a "no" may be in what
  nobody has judged yet; the words of the yes are kept until then, however old they get, but past the
  half minute they approve nothing else. A bubble merged meanwhile takes its question along. A chat that ended since it was started is replaced once. After "other", an answer nobody can read or no
  answer at all, the step waits on with its card, and there is no timeout. After "other" the same
  sentence can't approve it again. The user can then say yes again.

**Proposals, not decided:**

- **Tool classes.** Each tool is read, reversible or irreversible: The Hub's tools from their
  annotations; others from MCP hints. _Proposal:_ a tool with no annotations counts as
  irreversible. _Against:_ that is a default that asks more often than needed for harmless tools,
  and it costs little only if clear instructions are common.
- **The trash.** _Proposal:_ moving to the trash counts as reversible. _Against:_ not every app has
  one, and a trash that empties itself is only reversible for a while.

**Merge and pop.** An approval belongs to the action it approves; on merge everything is shared
(decided), so it moves with the action, and on pop it goes with the bubble.

**Closed by Braden:** how Tandem judges an instruction clear and completed (it comes from the
orchestrator; no criteria are written), and misheard names are for later. **Leaning:** any "yes"
counts, more clearly soon after the bubble appears, with the orchestrator judging context.

**Decided: a yes approves the version he saw.** If the bubble changed just as he said yes, the
version he saw is sent, then the sent message is edited to add the change, or a follow-up is sent if
it can't be edited, with no second yes. So the helper reports when each version is on screen, and the
session matches that to when the yes was spoken. Hearing runs behind speech, so the helper also says
how long it had been quiet (`quietMs`), and the time a yes was spoken is not the time it arrived.
Words the Mac hears again after a dropped call keep the age of their audio.
Details like this are left to the orchestrator in the moment.

**A bubble's question.** The voice answers approvals only. A provider's own question card in a
bubble is still answered by keeping the bubble as a thread.

## Listening: push-to-talk and stop (decided)

Decided by Braden:

- **Push-to-talk, next to the always-on session.** Hold a key to talk. **Releasing it means he is
  done, but nothing waits for it:** speech streams to the call while the key is held, exactly as in
  the always-on session; on release the microphone closes after the last words are heard
  (Parakeet's final pass, 150 / 210 ms in the spike), and Tandem carries on with what it was told.
  The release is context the orchestrator can use, never a gate any step waits on.
- **The Control key.** Push-to-talk: tap Control, then press and hold it for at least a second,
  and keep holding to talk; a quick tap or a double tap never starts recording. Words said during
  that first second count (decided), so audio is kept from the start of the press. Stop listening: a
  double press of Control. Tandem tells them apart by whether it is already listening. (The
  Sentinel shortcut clash is ignored; Sentinel is being shut down.)
- **Stop listening:** the double press of Control, the pill's microphone button, or a voice command.
  "Stop" means stop what you are doing for a minute; the models work out the rest from context, with
  no rule mapping each stop to sleeping or off. (Braden drops
  Option+Escape; today's Control+Option+Escape stops the work, a different thing.)
- **Sleeping and off are two states (decided):** "Sleeping is not the same as off. Sleeping is
  sleeping, off is off."
  - **Sleeping:** Tandem stops processing everything else and listens only for the user getting its
    attention; the pill shows a word such as "sleeping" or "waiting" (not chosen). Waking is by intent
    only, with no set wake word (decided). Something small on the cluster hears it rather than the
    user's computer (decided), since Tandem has to work on Windows too. **The
    privacy trade-off:** while sleeping, audio still goes to the cluster, including anything else
    said near the microphone, though it does not reach the orchestrator.
  - **Off:** the microphone is off and nothing is heard until the user clicks the pill or
    double-presses Control (decided). Tandem can be told to turn off.
- **Internal tools, extended rather than added.** `tandem_listening` today takes only
  `{ on: boolean }` (mute or unmute the pill's microphone). It grows to cover listening, sleeping
  and off, so "go to sleep" and "stop listening altogether" are both things the user can tell
  Tandem.

**Who owns the state.** The helper owns the microphone, so it is the truth about listening, sleeping
and off, and reports every change as a `listening` event, whoever made it; the session's board
follows. One `listening` request opens the microphone and says whether it sleeps, so no word is taken in
between, and its answer is what the microphone then does.
A decision never opens a microphone that is off, because a late one can still rest on words from
before the user closed it. What it decides about one that is on goes to the helper as a line read at
once, like the call's: behind a batch, "off" would leave the microphone open, and "sleeping" could
reach one the user had since turned off and on.
Asleep, the helper sends no words and the session drops any still on their way. On waking the helper
starts a new recognizer, because the old one's text still holds what was said while it slept.
A held key opened a microphone that was off, so "go to sleep" during a hold turns it off again; it
must not open by itself later.

**When the call drops, the Mac hears on.** No words of the two recognizers are ever joined: they write
the same words differently, so "don't" and "Don't delete it" once became one sentence. A finished
utterance is never heard again. An unfinished one is heard again from its start and replaced as a
whole, under the same id, but only when the call's own times (`starts` and `ends` on its transcript)
show a gap of at least 240 ms before its first word, and that word is settled, as its time still moves
until then. Hearing starts in the middle of that gap, no more than 400 ms into it. Otherwise, and if the
Mac hears nothing in it, the call's version is final and hearing goes on after the last word it told.
Nothing is sent until the Mac has heard all the call left, as a word that came later would be a new
command. Apple's recognizer has no sign of its own for that: `volatileRange` only follows the audio it
was given. It is done when all that was said is final, which happens by itself a second or two into a
pause; or, while someone talks on, when words come from a second past what the call left; or when it was
given 3 seconds past that and had nothing to say. It is not asked to finish while it
catches up. It heard nothing in what the call left if the sound that started its recognizer came after that, or if
the first words end a second or more past it. The second is a guess. With the call dropped 0.1 to 0.4 s into
the first word it was wrong in 14 of 96 synthesized runs; if the call had already shown that word, the
request then comes twice. Known limit: when what the call left has a sound in it but no words the Mac
knows (a click, room noise, very quiet speech), and the next words begin within about 0.3 s, they mostly
replace what the call had shown, and that is lost. Apple's times per word (`audioTimeRange`) don't help:
only final words have them, about two seconds late, and the first word's start is mostly a second too early.

**In a pause, two recognizers.** Apple's recognizer, asked to finish in a pause
(`SpeechAnalyzer.finalize(through:)`), often loses or garbles what is said within the next second: 29 of
64 pairs of synthesized sentences on macOS 26. Its own final words take one to two seconds more, and the
words before that can be wrong ("pay invoice $2250" for "$250"). So in the live session the next audio
goes to a new recognizer, and the old one finishes its own (`SpeechRelay`): final words in 0.1 s, none
of the 64 damaged. A recognizer starts with its first audio, as one that never got any never ends.
In the live session each waits for a sound above the hiss of a silent room and gets the half second before it: with
faint hiss alone it heard "Yeah." in 29 of 32 pairs, and waiting for the level that tells a voice lost
quiet speech. It gives words about once a second, counted from its own start, so digital silence before
that half second makes its start 1.2 s of quiet: the first word then shows after 0.77 s, not 1.5 s, and longer real
silence was heard as "Yeah.". Today's Tandem still asks its one recognizer; `Launcher.finishWords` is the switch.

**Waking.** Asleep on the cluster call, the microphone's audio still goes to the call, because that is
the only thing listening for the wake; the call sends back no words, only `wake`. Off, no audio
leaves the Mac. A session that falls back while asleep has nothing that hears it: until question 27 is answered, the pill's microphone button, a
double press or a tap-then-hold wakes it.

_Proposal (from the orchestrating thread):_ one session, where only the time the microphone is open
differs, so there is no mode to choose.

**Today's code.** The pill opens with Option-Space (a Carbon hotkey) or by holding Control and
pressing Shift twice within 0.45 s (`SummonGesture`, read from `flagsChanged` on the event tap that
already watches the keyboard). "Stop listening" turns the microphone off with a chime, with no
spoken way back on today (the pill's button or an agent's `tandem_listening` turns it on).

**How the hold sits with today's keys** (from `SummonGesture` and the event tap):

- **The opener (Control held, Shift twice within 0.45 s)** has no tap before it, so it never looks
  like push-to-talk; a Shift press during a hold is another key, which ends the push-to-talk gesture
  and leaves the opener working as today.
- **Ordinary Control shortcuts** (Control-C, Control-A, Control-click, Control-scroll zoom) press
  another key or button while Control is down; that ends the gesture before or after the one-second
  mark. A stray tap followed by a slow Control-C held past a second would open the microphone
  briefly until the C arrives; what was heard in that moment counts like any other words.
- **Double press versus tap-then-hold** both start with two Control presses; the listening state
  decides: while listening a double press stops, and from off it turns Tandem back on (decided; a
  double tap still never starts push-to-talk recording). A tap-then-hold while already listening
  changes nothing.
- **Windows:** the helper's low-level hooks read the same gesture (`gesture.rs`) and the desktop
  app, which has the microphone, acts on it. Windows doesn't show a low-level hook the keys pressed
  over a window running as administrator, so the gesture does nothing there. It hides a release too,
  so during a hold the helper also asks Windows whether the key is still down.
- **Mac:** when macOS switched the event tap off for a while, the helper asks whether Control is still
  down. By reading only: a Control held through screen sharing or remapping software might look
  released then, which ends the hold.

**Hearing without the call on Windows** (`TandemLocalHearing.ts` on both sides): the app sends its
audio to the server on the same PC, over the file descriptors it already has, and Parakeet, the model
dictation offers first, turns it into words. English only.

- **Tandem has a model process of its own**, about 1.2 GB. Dictation's would make either wait for the
  other, and may hold another model. It is loaded at the first sound and let go after five idle
  minutes, and exists only while the live session is on.
- **The app decides who hears,** on the audio's own clock. The call takes over only in a pause, once
  every local word is out.
- **When the call drops, no words of the two recognizers are joined.** They write the same words
  differently, so comparing them can double a command or turn it around. A finished utterance is never
  heard again. An unfinished one is heard again as a whole, under the same id, but only when the call's
  own times show a gap before its first word. Otherwise, and if nothing is heard in it, the call's
  version is final and hearing goes on after the last word it told.
- **The times come from the call** (`starts` and `ends` on its transcript), never from the sound: the
  end of a word can't be told from the start of the next by listening for quiet, and guessing it once
  turned "don't delete it" into "Delete it." An end is an estimate on the cluster (its last piece plus
  240 ms), so a gap counts from 240 ms on, only between settled words, and hearing starts in its
  middle, at most 400 ms after the last word. The PC's Parakeet hears a finished word again when it
  starts 200 ms before that word's sound ends, and never did at 100 ms (59 gaps).
- **What can still go wrong:** the rest of a word that was told while it was being said can come back as
  a new utterance, and a word the call hadn't told can lose its start when the one before it is said to
  end too late.
- **"Go to sleep" on a held key turns the microphone off.** It was off before the press, so it must not
  open by itself later.
- **Asleep without a call, the microphone is closed,** as nothing there could hear the user come back.
  It opens again when the next call is ready, and never from off.
- **Nobody downloads the model but the person,** in Settings. Until it is there, a microphone that
  can't get a call says so and turns off instead of looking as if it listens.
- **A slow PC hears in bigger steps.** Words come about 1.1 s after they are said at 560 ms and 1.7 s
  at 1,040 ms, for two thirds of the work. `apps/desktop/scripts/measure-tandem-hearing.ts` measures
  a machine; `windows-tests.yml` runs it with `tandem-hearing`.

A spike on 2026-12-29 measured hardware, latency and capacity for the cluster path on tf-ai-mini-1
(M5 Pro, 64 GB). Its numbers are below, p50 / p95 in ms, counted from the moment a pause is sent.
Its bottom line was that once a pause is detected, speech-to-text, model and TruSphere together
take about 300 to 400 ms, so waiting for the pause dominated. That led to the decision to decide
continuously instead; the spike measured decisions at pauses only, so capacity at a higher decision
rate is unmeasured. Full tables are in the "Spike results" section of Braden's live notes page.

## What went wrong on 2026-12-29

| Seen                                                                      | Cause in today's code                                                                                                                                                                                                                                                                                                                                                                                                    |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Every draft wakes the agent, which answers "Listening." to half-sentences | `dispatchUtterance` sends every draft through `Turns.send` with `mode: "auto"`. When the planner thread has no active run, orchestration's `resolveDeliveryIntent` starts one (`start_immediately`), so a draft starts a full turn.                                                                                                                                                                                      |
| "Finished" lands mid-sentence                                             | The endpointer in `VoiceEndpointing.swift` ends an utterance after 600 to 1500 ms of quiet (3 s cap) and, when `finalize` times out, promotes the settled text to `final`. A thinking pause looks like an end.                                                                                                                                                                                                           |
| A steer waits while the agent thinks or runs a long action                | Steers are delivered by the provider. Per the Claude adapter's comments, Claude Code holds a steer behind a running foreground tool call (`pendingSteers`, then a delayed move of the call to the background); a `desktop_act` batch or `desktop_step` loop is such a call. Tandem adds its own waits: the helper reads one request at a time, and the TruSphere click finder answers one lookup at a time for everyone. |
| A pill message stopped a screenshot drag halfway                          | The helper decides interrupts before the server sees the words. `VoiceIntent.interrupts` trips on any revision that is not a continuation and on stop phrases found anywhere in the text, and those include "wait", "don't" and "do not". `StopSignal.request` then ends the running batch with `stopped: "steer"`. Which of these fired for the drag is not confirmed; both are plausible.                              |
| Speech meant for someone in the room becomes a request                    | Nothing filters relevance. Any actionable words (more than openers) become a draft or final.                                                                                                                                                                                                                                                                                                                             |
| A misheard name sent work the wrong way and was slow to stop              | A correction is just another utterance. Unless it trips `VoiceIntent`, it waits for the next tool boundary, and the agent keeps going on the wrong name meanwhile.                                                                                                                                                                                                                                                       |
| Reply bubbles stay until cleared by hand                                  | `Launcher.agentFinished` fades the pill only when its answer is empty. Callouts drawn with `id answer` stay until the agent clears them, and the rule asking it to ("update or clear your marks when the subject changes") is advice in `pillRules`.                                                                                                                                                                     |

The first six share a root: **the pill's only way to tell the agent anything is a message in a
thread**, and a message in a thread is a turn or a steer. Drafts, corrections, side talk and pings
all arrive as turns or steers to one busy agent.

Related noise, worth fixing first: **the task-ping flood.** `onPing` (`DesktopControl.ts:1436`)
skips a PR's first sighting only when it is open and not failing, and its dedupe state is in
memory, so after a restart one `thread.metadata-updated` event (which carries every PR on the
thread) pings for every merged PR linked to a ledger task. Each ping is a `mode: "auto"` message
that wakes the pill's thread.

## The model

Six pieces, from Braden's description, now hosted by the live session:

1. **Orchestrator (surface):** always listening and fast, never doing the heavy thinking; a small
   model on our cluster fed word by word, a warm subscription model on the fallback.
2. **Bubbles (workers):** start as soon as there is an action and a target; reads, prep and
   reversible actions run freely, irreversible ones need an approval; same-goal bubbles merge,
   contradicted ones pop, finished ones land as an action or a reply.
3. **Interrupt only on conflict:** the Decision Engine decides whether new words conflict with a
   bubble, and the orchestrator acts: a correction stops the wrong bubble and restarts it with the
   fix; additions reach a bubble at its next safe step.
4. **Control queue:** one bubble drives the screen at a time, in small slices, pre-planning
   described targets and re-looking before it runs; work that needs no screen skips the queue.
5. **Relevance filter:** background talk, TV, echo and speech to someone else are dropped.
6. **Tidy screen:** replies clear themselves when the subject changes.

### The honest limit

Nothing can be put into a model's chain of thought while it is being generated. A model reads new
input only when its provider starts a new request to it. There are two real options and the design
uses both:

- **Deliver at the next step, and keep steps short.** This is what steering already does. The
  control queue's slices and the bubbles' small batches exist to make "the next step" arrive soon.
- **Cut and restart** with the correction plus the work so far. Claude Code already does a version
  of this: a steer can end the current stream (`aborted_streaming`), and the adapter carries the
  cut-off text forward. Tandem's careful voice already restarts a run with `mode: "restart"`.

The live session does not break this limit. It changes who waits: the user talks to a session that
is never busy, and only bubbles wait for their next step.

## Why a live session and not a thread

- **Drafts stop being turns by construction.** Speech goes into the call, not a thread; nothing
  becomes a turn until the orchestrator emits `start`, `add` or `steer`, so there is no agent turn
  to answer "Listening." to a half-sentence.
- **Steers stop queueing behind work.** The user talks to the orchestrator, which is listening, not
  working: an addition becomes `add` at a bubble's next slice, a correction becomes `steer`, side
  talk is ignored. The wait for a busy model is the bubble's, not the user's.
- **Corrections cut in mid-sentence.** The orchestrator has every word in memory as it is said, so
  "no, not that one" can produce `steer` before the sentence ends. This does not break the honest
  limit: it is reading (prefill) while it listens, and a short generation that a new word overtakes
  is cut and redone cheaply on the cached prefix.
- **Interrupts become a decision, not a pattern match** made by the helper from words.

**The strongest case against.** The surface rewrite: today the pill's thread gives Tandem
durability, history, remote and mobile visibility and every provider's plumbing for free, while the
session's state is in memory (a restart loses the live board, not bubbles' threads or ledger tasks)
and every client needs a board view. And the cluster dependency: the main path needs our cluster and
TruSphere up and with room, and every user's microphone audio goes to our boxes. The answer to both:
migrate behind a setting, roll out to a few people, and keep a fallback that needs neither.

## Boundaries

- **Pill (Swift helper).** Captures the microphone, holds the call's live connection to TruSphere
  (as it holds the Gemini Live connection since #186, so audio never crosses the server's single
  request lane), shows the live transcript and status, and draws. Transcript and actions from the
  call reach the server as helper events. It stops deciding what words mean:
  `VoiceIntent.interrupts` shrinks to an explicit stop (a standalone "stop" or the Stop button).
  The server asks TruSphere for the grant and hands it to the helper, which opens the connection and
  passes every frame except audio between the call and the session (question 2).
- **The call (cluster).** Streaming speech-to-text and the orchestrator model on the same box, per
  user. Emits the live transcript and actions. Never touches the screen or a thread.
- **TruSphere.** Grants each call (the rollout list lives here), relays the one live connection, and
  says no when the cluster is full, which sends the session to the fallback.
- **Live session (`TandemSession`, a new server service next to `DesktopControl`).** One per server,
  alive while desktop control is on. Holds the transcript it is shown, the board, the control queue
  and what is on screen. Applies actions and runs the fallback. Publishes the board to clients. Its
  operations are service methods, so MCP tools and scheduled tasks reach them too.
- **Bubble.** A normal thread running the planner model on the user's subscription, with the Tandem
  rules, one per goal. It drives the screen only through the control queue.
- **Control queue (in the session, in front of `DesktopControl.act`).** Owns the screen lease and
  slices.
- **What the server enforces.** Stops, the lease, and the approval check on irreversible tools
  (a clear instruction or a spoken yes). Screen clicks cannot be classed exactly (open
  question 9).

## The call: orchestrator on our cluster (decided)

**Hearing.** Self-hosted streaming speech-to-text on the cluster, no cloud speech vendor. Parakeet
is the reference: Nova Control runs `sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8` (about 0.1 to
0.3 s per finished request on its machine), and The Hub already ships Parakeet for composer
dictation in `SpeechService` (`apps/server/src/speech`, default `parakeet-unified-en-0.6b`, Q8 GGUF,
731 MB, with streaming partial text). Tandem does not detect the end of speech; a word is settled
when re-decoding stops changing it.

Measured: Parakeet TDT v2 (Nova's model) on the mini's CPU, re-reading the audio every 300 ms, shows
a word about 100 ms after it is spoken (p50; p95 ~1,050 ms, from early words being rewritten in a
long sentence); after a pause the whole transcript is final in 150 / 210 ms, which the design no
longer relies on. The true streaming
Parakeet builds were slower (465 / 630 ms with 560 ms chunks; the 240 ms build falls behind real
time). One mini's CPU keeps up with 8 people talking at the same moment and falls behind at 12.

**Words into the model's memory.** The orchestrator's context is one append-only stream, so its
cache only grows at the end:

1. the rules (fixed, cached for every call),
2. at call start, the board and a one-line screen summary,
3. then, as they happen: each word once it is stable (see below), board changes, bubble reports
   and screen-summary changes.

When the context passes a size limit, the call rebuilds it from the rules, the current board and the
last ~30 s of transcript, so it stays small.

**Continuous decisions (decided).** The orchestrator reads and acts on the live transcript while
the user is still speaking; nothing waits for them to stop. A correction word ("no", "not",
"wait") triggers a decision at once. When a new bubble may start is open (below). If newer words
change the answer, the earlier action is replaced or the bubble popped. Irreversible steps follow
the approval rules above.

Each decision is a short structured list of actions: `start` (a bubble), `add` (to a bubble at its
next safe step), `steer` (a conflict: cancel the bubble's slice and restart it with the fix),
`merge`, `pop`, `approve` (show an approval bubble), `reply` (a brief answer, shown at once), `ignore`, or **`keep`** (no
change). The output grammar makes `keep` a single token, because most decisions while someone talks
change nothing, and decode time is the cost that grows with the decision rate.

**When a bubble starts (decided by Braden):** as soon as there is an action and a target, with no
wait for the words to settle; this replaces the other start rules that were considered. Each
orchestrator answer carries an intent slip, `action` and `target`, each filled or empty; session
code starts the bubble when both are filled and updates or pops it as newer words change either
field. An action alone allows only a cheap prefetch (warm a bubble session, a fresh frame, a
read-only lookup). The spike's live run supports it (11 recordings, directional): starting at once
held up 0 of 8 real requests on 8B (start 491 ms p50 after the target word, 10 wasted starts),
while waiting for the words to settle held up half of them by 0.3 to 1.9 s to save about 7 wasted
starts. Asking for a target on every update costs about 1,427 / 836 GPU ms per second of speech for
one user on 8B / 4B, roughly 10 times the action name alone.

**Action flips.** Deciding on every update, 8B changed its action on 16 of 131 updates (12%), 12 of
them right after Parakeet rewrote earlier words; 4B on 11.5%. The final action was right 10/11
(8B) and 8/11 (4B). Adding a "wait" action made 8B flip more (18%).

**How often to decide** is a tuning detail for the spike. Callers per mini with the action name
under 500 ms at p95 (8B / 4B): per phrase 12 / 24, every 1 s 12 / 16, every 0.5 s 8 / 16, every word
with the previous answer cancelled 4 / 8.

**Unstable early words.** Parakeet re-reads the audio every 300 ms and rewrites early words in a
long sentence (the spike's p95 of ~1,050 ms for a word to settle comes from those rewrites). The
call splits the transcript in two:

- **The stable prefix:** words unchanged across two re-reads (about 600 ms). Only these go into the
  model's append-only memory. When a re-read changes a word already there, the cache is cut back to
  the last unchanged token and refilled, which costs only the tail.
- **The volatile tail:** the newest words, re-sent as a short suffix with each decision and marked
  as tentative. A correction word in the tail still triggers a decision at once.

Every decision records how much of the stable prefix it used. If a later re-read changes a word
inside that span, the call decides again and the session replaces the earlier action. Actions taken
on tentative words must be reversible; irreversible ones need a clear instruction on settled words
or a spoken yes.

**Replacing an action.** Every action carries a decision id, and a newer decision about the same
bubble supersedes the older one:

- a superseded `start` whose bubble has not run a step yet is cancelled silently; one that has run
  steps is popped, with a session-log line;
- a superseded `add` not yet delivered is dropped; one already delivered is followed by an `add`
  that corrects it;
- `steer` cancels work, so a wrong one costs the most. The spike's busy-board misses were all `add`
  read as `steer`, and deciding more often gives that misread more chances; evals must cover it at
  the chosen rate (the Decision Engine now makes that call);
- a `reply` shown on screen is replaced by a newer one; when and whether it is spoken is open;
- a `reply` is said only when it read words that no earlier `reply` had, or news since. What counts
  is how far it read, not what the words are, and rewritten words count as new. Beside a call the
  fallback answers what is typed, so each of the two is held only against its own replies, and the
  fallback's by how many messages were typed: the words said meanwhile move them. A `reply`
  the model was still thinking of when a bubble began to speak isn't said: the model hears what the
  bubble said, and is asked again. The next question holds the last `reply`, so that the model
  doesn't give it again once the rest of the words come;
- an approval bubble updates with the words or pops, like any bubble.

**Model (open: which one).** The design does not depend on which model wins. Whatever runs the
orchestrator must: keep one slot per caller with its prefix cached, so words can be appended as they
settle and cut back on a rewrite; take a forced start to its reply (the tool-call opening) so it can
only pick an action; answer `keep` in one token; and decode the action name fast enough at the
chosen decision rate and caller count. Candidates:

- **Qwen3-8B (Q4)**, measured in the spike below; the current default.
- **Qwen3-4B**, measured on the small board only; more callers per mini.
- **Next in the spike's screen:** Granite 4.2 8B and Ministral 3 8B, then Gemma 4 12B and Qwen3.5
  4B and 9B. Qwen4-35B-A3B and Gemma 4 26B are out until Braden agrees a test window.

The choice is open question 1, settled by the same tests for each: first token and action name with
words streamed in, the busy-board add-versus-steer test, and callers per mini at the chosen rate.

The spike's setup and results (Qwen3-8B Q4 on llama.cpp, one slot per caller, 16 per mini, words
fed as they arrive; full tables on Braden's notes page under "Spike results"):

- **Act on the action name.** The reply is forced to start with the tool-call opening, and the
  session acts as soon as the action name is decoded; for `steer` the slice is cancelled before the
  fix text is complete. Arguments stay short, since the full tool call slows first under load.
- **Latency, p50 / p95 ms.** First token: cold 652 / 688 (small board) and 1,456 / 1,534 (busy);
  with words streamed in, 60 / 60 and 64 / 65, reading only about 15 tokens per decision. Action
  name 79 / 98; full tool call 441 / 756. Qwen3-4B streamed: first token 42, action name 56 / 67.
- **Accuracy.** Right action 100% on the small board and 90% on the busy one; every miss was "add to
  payments" read as `steer`, so evals must cover add-versus-steer on busy boards. Qwen3-4B: 100% on
  the small board, busy board untested.
- **Capacity on one mini** (callers talking nonstop, p95). Qwen3-8B first token stays under 500 ms
  to about 16 callers (289 ms at 16, 533 at 24); Qwen3-4B to about 24. The full tool call slows much
  sooner (8B: 1.3 s at 8 callers). Speech-to-text caps a mini at about 8 people talking at once, so
  one mini serves one rollout group.

**Boxes.** mini-1 runs the orchestrator and speech-to-text. mini-4 can be a second orchestrator once
memory is freed (it runs two large llama-servers and is already swapping). mini-2 (Holo, GPU 88 to
98% busy) and mini-3 (camera vision) stay as they are. tf-ai-02, tf-ai-01 and the CPU-only Ollama VM
are not suitable, and vLLM is out with no free NVIDIA GPU.

**Running it.** launchd services with KeepAlive; an outbound wss bridge from the box to TruSphere,
like the click-finder worker; callers stay on the same slot so their cache survives; health checks
and `/metrics` in Grafana with an alert on p95 time to first token; fall back to the subscription
path when a box is full or down; never log transcripts.

**Through TruSphere.** One live connection per user, granted and relayed by TruSphere the way Gemini
Live sessions are (#186). The click finder's TruSphere lane serves one lookup at a time for
everyone; calls need their own concurrent lane. The grant carries the rollout list. Users on our
network may later get a direct path, as the click finder has.

**Speaking back.** `reply` text is spoken with Kokoro, which is on `main` and runs on the Mac (about
230 MB, downloaded once through `tandem_voice`); whether it moves into the call is open
(question 3). Its text feeds the echo filter.

**Relevance, borrowed from Nova Control.** Nova's gate (`bridge/src/novacontrol/relevance.py`) is a
cheap rule pass, then a model: drop hesitations and one-word acknowledgements unless it just asked a
question, drop echoes of its own speech (word overlap with what it last said), then ask the model
with one of two prompts, "mid-turn" (is this steering the current task, or someone else, TV or
thinking aloud?) and "after reply" (is the owner talking to the assistant or to someone in the
room?). Unreachable model: fall back to cue words. Tandem keeps the rule pass as code and the two
prompts as guidance for `ignore`, on both paths. Nova's ~110 ms is for `qwen2.5:1.5b` on CPU on its
own machine, behind a wake word; a reference, not a target.

Hard cases to keep in the test set: a question to a family member in the room; dictating a message
to someone else while the pill listens; "tell her I'll be late" (for Tandem, about someone else);
TV dialogue that sounds like a command.

**First acknowledgement.** The pill's status changes the moment actionable words are heard, with no
model. A decision mid-speech follows a stable word by the action-name time (79 / 98 ms on 8B at
light load) plus the network, so a bubble can start while the sentence is still going. Home to
TruSphere
measured 40 ms per request on an open connection; an outside user through TruSphere to the cluster
and back is estimated at 80 to 150 ms per decision.

## Fallback: events on the user's subscription

When TruSphere refuses a call (cluster busy, down, or the user not on the rollout list) or the
connection drops, the session runs the earlier design for as long as needed:

- **Hearing** moves to the Mac: local Parakeet through `SpeechService` if installed, else Apple
  `SpeechTranscriber` as today (open question 4). The session keeps the transcript it was shown, so
  a drop mid-sentence continues where it was.
- **Decisions.** Per-word decisions would cost too much on a subscription, so the fallback asks
  the model about once a second while words are changing, and at once on a correction word. It
  never waits for a pause. Each ask sends one packet: the rules (cached by the provider), the board,
  the last ~30 s of transcript, a one-line screen summary and what changed. It answers with the
  same actions, newer answers replace older actions the same way, and approval works the same.
- **Model.** A fast hosted model on the user's own subscription: Haiku through Claude,
  or a GPT mini through Codex. One warm, reused provider session, because agent providers cost
  seconds to start one (doc 20). Asking about once a second, and only while words change, is the
  usage control. A model that ignored the first words of a sentence tends to repeat that to its end,
  so the rules allow `ignore` only once a whole sentence has ended. Haiku tends to hold back on words still marked tentative, so an utterance that ends
  on such words gets one more ask.
- **Nothing said is saved.** Asks carry the transcript, so they never go through a thread: thread
  messages, the event history and provider session files would all keep it. The provider session has
  no thread and saves nothing (`ProviderInstance.openUnsavedChat`: Claude with session persistence
  off, Codex with an ephemeral thread), and a provider that cannot do that does not offer it.
  Antigravity cannot: its session writes files that can only be deleted afterwards. The chat has no
  tools, so the model answers in JSON. The user's own provider settings still apply to it, so
  anything there that would send the conversation to another model, such as Claude Code's advisor, is
  turned off.
- **The Decision Engine decides conflicts (decided, both paths); the orchestrator acts.**
  TruSphere's decision engine (Kev's "System One", `apps/server/src/bots/Kev.ts`, `KevBinding.ts`;
  Hub tool in #229) answers whether new words conflict with a bubble (and, on the fallback, can
  judge the other board actions). Measured 2026-12-29 on production TruSphere, five boards: **5 of 5
  correct; round trip 304 / 351 / 470 ms (min / median / max) warm, 659 ms cold**; times are round
  trips only (TruSphere passes OpenRouter's reply through without `Server-Timing`). On the cluster
  path this puts a TruSphere round trip into every conflict decision. Limits: 60 calls a minute per
  person and 20 per `X-Kev-Bot` label, and every agent call uses `hub-agent` today, so Tandem needs
  its own label or a raised limit. It fails open: no answer means the orchestrator decides.
- **Last resort.** If the subscription model is slow or near its limit too, speech goes to today's
  Tandem thread as in doc 21. This is the one path that still detects the end of speech, unchanged.

Bubbles, the board and the queue do not change between paths. Which path is live is shown on the
pill and logged.

**Changing paths without losing or repeating words.** The session's transcript is the one record of
what was heard and how far it has been acted on; neither path keeps its own.

- _Onto the call:_ the fallback starts every session at once and the call takes the microphone only
  in a pause, when the fallback has no undecided words. So the first sentence is often heard on the
  Mac even when the cluster is free.
- _Off the call:_ the helper keeps the audio the call had not settled and replays it into local
  recognition. The fallback is asked only about words the call had not decided on, and sees the
  decided ones marked as already acted on.
- _A decision that arrives after its call has ended_ is dropped, because the fallback now owns those
  words.
- _Another account, relay key or TruSphere:_ the call ends before the binding changes, and a grant
  asked for before that is not used, so nothing is heard under the old identity. The desktop app,
  which keeps sound until a call can hear it, drops that too. A new call isn't told
  the screen seen, any utterance begun or anything the pill's thread did before the change. When it was said counts, not when the
  words came, so whoever holds the audio marks those (`otherAccount`). The fallback and the bubbles
  keep what they have.
- Typed words go to the fallback on either path: the call has no frame for them, so opening the pill
  to type asks for no call.
- _Approvals_ belong to the session, so a switch keeps them. A new call may decide again on words it
  is given as context, so the same step isn't approved twice from them. A yes the call had not
  settled waits for the Mac to hear those words again; with the microphone off nothing will, so it
  goes back to being a question.
- _Refused steps and "ready" reports_ go to the call while it is live, the microphone is on and it
  has heard something since the last stop, and to the fallback otherwise. A refused step the call
  decides nothing about is treated like words it decides nothing about: the fallback takes over. News the call had not
  answered when it dropped goes to the fallback.

## Bubbles (decided: a bubble kind of thread)

**What a bubble is.** A thread of a new kind, `kind: "bubble"`, from the start. It runs on the same
engine as every thread (provider sessions, persistence, resume, transcripts, tool fences), with the
planner model on the user's subscription and the Tandem rules. It is owned by the Tandem session
and shown on its board: hidden from the sidebar, no notifications, no task-ping watching, cheap to
create. To beat provider startup cost the session keeps one warm bubble ready and starts the next
when it is taken.

**Why a kind and not a hidden thread.** Bot chats are today's precedent for threads that behave
differently, and they are told apart only by an id prefix (`isPersistentBotChat`, `thread:bot:`),
checked separately in the web sidebar, command palette, composer menus and elsewhere. Each place
that forgets the check is a bug. `kind` is a field on the thread shell in `packages/contracts`
(default `"thread"`), so every projection, query and client filters on one value, and a new thread
feature has to decide what it does with bubbles.

**First-class operations**, all `TandemSession` service methods (so MCP tools and scheduled tasks
reach them) recorded as thread events:

- **Approval for irreversible tools.** A bubble runs reads, prep and reversible actions freely.
  Irreversible tools run only with an approval on record, issued by the session from a clear,
  completed instruction or a spoken yes to its approval bubble (see "Irreversible steps and
  approval"). Screen clicks cannot be classed exactly (open question 9).
- **Merge (decided).** When two bubbles have the same goal, everything is shared: one bubble hands
  off to the other, and the orchestrator decides which carries on. Its pending actions and their
  approvals go with it.
- **Pop.** Later words contradict a bubble's goal: it stops at once if it holds the lease
  (out-of-band `cancel`), else its run is interrupted. Without an approval it did only reversible
  things; the screen is left as it is. The thread is archived and the session log gets one line:
  when, which bubble and thread, and that it popped. Not the goal or the reason.
- **Promote.** A bubble that starts lasting work becomes a normal, visible thread: it edits
  files outside the scratch project or opens a worktree, starts a long task, links a pull request,
  delegates, or the user asks to reopen it. A note in the scratch project, a temporary file, or the
  provider's own memory and settings (its home folder) is ordinary bubble work. Promotion flips `kind` to `"thread"`, gives it a title, and from then on every thread
  feature applies. It is one-way; the way out of a promoted thread is the normal archive, and the
  board shows it as promoted with a link.
- **Land.** A bubble with its answer either acts (with an approval if the step is irreversible,
  through the queue) or
  reports it with `tandem_speak_reply`, tagged with its id. The report is an event: the orchestrator
  decides what is shown and spoken.
- **Correct.** A `steer` action cancels the bubble's slice and restarts its run with
  `mode: "restart"`, carrying the correction and the bubble's findings.

**The warm spare** always saves creating the thread. It saves the provider's startup only where a
provider runs several threads in one process, such as Codex; Claude starts its process with the
first turn.

**What a bubble has from the start.** Its goal, the line about the screen if it was read for this
very request, and the tools nearly every bubble uses. Claude keeps MCP tools behind a search, which
costs a model round each time, so the server marks that small set in a bubble's own tool list for
Claude to load at once (`BubbleTools.ts`). The mark is in the list and nowhere else: whatever
changes a thread's Claude process on promotion would refuse the user's next message while the
bubble still has background work, and other names would slip past the user's own rules for them.

**Lists filter on the server**, not in each client, so an older client never shows a bubble either.
A bubble's own subagents carry an ordinary kind and are hidden through their root thread. A promoted
bubble's subagents reach a connected client on their next update.

**The session log** is a small persisted file next to the ledger (`<stateDir>`), one line per
bubble that popped, merged or was promoted: ids, time and which of the three. It holds no
transcript, and neither the goal nor the reason, as the model writes those and often repeats what the
user said in them. `threadId` leads to the bubble's thread for the rest.

### Every thread feature, and the rule for bubbles

This is where the bugs will hide. Each feature filters on `kind`; the default for an unlisted
feature is "bubbles excluded until promoted".

| Thread feature                                                                    | Rule for a bubble                                                                                                                                                              |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Sidebar, thread lists on all four clients, command palette, home and recent lists | Hidden. Shown only on the Tandem board, with a link that opens its transcript read-only.                                                                                       |
| Search (`ThreadSearch`, `t3_thread_search`)                                       | Excluded by default; included only when the search asks for bubbles (the board's own search).                                                                                  |
| `t3_thread_list` / `t3_thread_read` / `t3_thread_send`                            | Not listed. Readable by id. An agent's send to a bubble is delivered through the session as an `add`.                                                                          |
| Sharing (Ping shares, guest share links)                                          | Sharing promotes the bubble automatically, then shares.                                                                                                                        |
| Archive                                                                           | Popped and merged-away bubbles are archived automatically. Archived bubbles never appear in the archive list; the session log is their record.                                 |
| Settle, snooze, pin, active ordering, auto-settle                                 | Not applied: the board owns a bubble's state. Promotion starts it as an active thread.                                                                                         |
| Unread and last-visited markers                                                   | Not tracked.                                                                                                                                                                   |
| Notifications (desktop, mobile push, run-finished and input-needed alerts)        | None. A bubble that needs input sends a bubble report to the orchestrator instead.                                                                                             |
| Tandem task-ping watcher (`pingsOf` / `onPing`)                                   | Not watched: the session already gets every bubble report. Ledger tasks link promoted threads, which are watched as today.                                                     |
| `delegate_task` and subagents                                                     | A bubble delegating is lasting work: it is promoted first, then the delegate links to the promoted thread. A bubble is never a delegation target.                              |
| Pull request and issue linking                                                    | Linking promotes the bubble first.                                                                                                                                             |
| Worktrees, branches, code changes, checkpoints                                    | Bubbles run in the scratch project. Editing files outside it, the provider's home and the temp folder promotes, as does opening a worktree. Checkpoints work as on any thread. |
| Thread groups (`t3_thread_group`, the Tandem group)                               | Not a group member; the board is the grouping. Promoted threads join the Tandem group.                                                                                         |
| Title generation                                                                  | Skipped; the orchestrator's one-line goal is the title. Promotion generates a real title.                                                                                      |
| Forks, handoff, transfer, move to another environment                             | Promotes automatically, then proceeds.                                                                                                                                         |
| Scheduled tasks                                                                   | A scheduled task aimed at a bubble promotes it automatically.                                                                                                                  |
| Provider limits (`limitRecovery`)                                                 | A bubble that hits a limit sends a report; the orchestrator decides (wait, pop, or tell the user). No automatic limit recovery flow.                                           |
| Memory monitor and heavy-run queue                                                | Apply as to any run. Board shows the state.                                                                                                                                    |
| Problem reports                                                                   | Nothing to mark: a report holds logs and crash facts, never threads.                                                                                                           |
| `t3_thread_send` forwarding gate                                                  | An approval (a clear instruction or a spoken yes), and the forward then counts as the user's. Outside the live session: the pill message's `final` flag.                       |
| Product analytics                                                                 | Counted as bubbles, separately from threads.                                                                                                                                   |
| Bot chats                                                                         | Unrelated kind. Bot chats keep their own rules.                                                                                                                                |

## Control queue

- **Lease.** `DesktopControl.act`, `desktop_step` and the core tools that change the screen take a
  lease for their bubble first. One holder at a time; reads that need no frame (`tandem_list_tabs`,
  `tandem_list_windows`, connectors, search) need no lease.
- **Slice.** At most a few `act` lines or one `desktop_step` step, and about 2 s, then the lease
  passes on if anyone waits. Slices end at a step boundary, never inside a drag or a typed string.
- **Pre-plan.** A waiting bubble writes its next steps as `DesktopStepInput`s, which already name
  targets in words. When its slice comes, the server takes a fresh frame (or reuses one under 1.2 s
  old with nothing done since), and the bubble re-plans only the steps whose targets moved or
  vanished. With a direct Holo URL, `truhub_prefetch` warms the click finder on waiting plans.
  Through TruSphere there is no prefetch, one lookup at a time for everyone, and `move` to a
  description fails, so pre-planning saves less there.
- **Order.** Corrections first, then approved actions, then the rest, first come first served
  within each.
- **The pointer.** Borrowed per lease and restored when no bubble is waiting, so the cursor does not
  fly home between interleaved slices.
- **The user always comes first.** The queue holds bubbles, never the user. Moving the mouse hands
  control back at once, as today (`stopped: "user-input"`). Typing ends no batch, but before each
  slice, and before a window comes forward, a bubble waits until the mouse and keyboard have been
  quiet for a second. Looking at the screen waits only after the user took the mouse back. Typing in
  the pill never queues.

**One constraint the queue rests on.** The helper answers one request at a time, and the server's
`request` holds a one-permit lock for the whole exchange, so every server-to-helper op, `ack`
included, waits behind a running `act`. Short slices keep that wait short. `cancel-act` is the one op
that passes a running batch: the helper reads it on its own thread and sets `StopSignal`. Popping or
correcting a bubble has to use it, because a provider that cancels a tool call can leave the call
running in The Hub.

**What a bubble sees after its wait.** Its last look no longer shows the screen once another bubble
acted. The server brings the bubble's own window back in front when it is still where it was, with
the same title, and the planned lines run on. If it moved, changed or closed, the lines that are left
don't run and the bubble is asked to look again. Windows has no window list, so there a bubble always
looks again after another one acted.

**The pointer goes home when no bubble waits.** A menu that stays open only under the cursor can
close between two calls of the same bubble.

## Tidy screen and the board

Each reply and callout carries its bubble id; a `reply` that says the subject changed clears that
bubble's answer and callouts. A finished bubble leaves the same way, with a session-log line: the
orchestrator pops it when a new request moves on, never a timer. Every client also gets a board view over the existing connection, so a
phone can watch and stop bubbles remotely.

## Today's Tandem-thread plumbing: replaced and reused

| Today                                                                                                                                               | In the live session                                                                                                                                                    |
| --------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The pill's thread: `pillThread`, `session`, `savedSession` / `saveSession`, `Turns.launch` in the scratch project, `joinPill`                       | **Replaced** by `TandemSession`. Bubble threads are launched the same way.                                                                                             |
| `onPrompt`, `dispatchUtterance`, `onUtterance`, `pillMessage` markers; Apple `SpeechTranscriber` and `VoiceEndpointing.swift` for Tandem            | **Replaced.** Audio goes to the call; on the fallback, to local hearing with session event cutting. Only actions reach threads.                                        |
| The "…" wait and nudge (`setWait`, `askLater`, `CLARIFY`)                                                                                           | **Removed.** Nobody waits on a half-sentence.                                                                                                                          |
| `requests`, `routed`, `generationOf`, `Turns.unread`                                                                                                | **Per bubble**, inside the queue.                                                                                                                                      |
| Task pings via `turns.ping` into the pill's thread                                                                                                  | **Go to the board**; the session wakes a bubble only if the orchestrator decides to. A ping no longer costs a turn.                                                    |
| `LiveVoiceBridge` and the helper's Gemini Live client (#186)                                                                                        | **The pattern is reused** for the call: helper-held live connection, TruSphere grant and relay, resumption, usage counts. Gemini Live itself stays on the thread path. |
| `pillRules`, `ContextEpoch` resends                                                                                                                 | **Reused** for bubble threads, minus the voice-draft rules.                                                                                                            |
| `MacHelper` and every helper op, `desktop_observe` / `desktop_act` / `desktop_step`, `Steps.ts`, `Actor.ts`, `ClickFinder.ts`, core tools, routines | **Reused**, behind the lease.                                                                                                                                          |
| `tandem_speak_reply`, `answer`, reader card, ink                                                                                                    | **Reused**, tagged by bubble.                                                                                                                                          |
| `StopSignal`, the user's stops (`onStop`, `stopThread`)                                                                                             | **Reused.** A stop stops every bubble. Speech stops only by explicit stop.                                                                                             |
| The `tandem.voice` timing log                                                                                                                       | **Reused**, extended with event, action and bubble timings (ids and timings only).                                                                                     |
| Task ledger                                                                                                                                         | **Reused** as the board's durable part: long bubbles become tasks.                                                                                                     |
| `t3_thread_send` forwarding gate (pill message id)                                                                                                  | **Reused** as the approval check for forwards; messages the session sends carry pill message ids, so an approved forward still counts as the user's.                   |

## Data model

Session state is in memory, per server. Long bubbles move into the ledger, which is persisted; a
restart loses the live board but not threads or tasks.

The board, bubbles, actions, approvals and on-screen cards are in
`packages/contracts/src/tandemSession.ts`, and the call's frames in `tandemCall.ts`, with a sample of
every frame in `tandemCall.fixtures.json` for the Swift, Python and TruSphere ends to test against.
What a maintainer would get wrong without knowing:

- **The transcript is never on the board.** Only the call, the helper and the session hold it.
- **The rules travel with the client** (`hello.rules`), so the call and the fallback read the same
  text. The orchestrator model is the call server's own setting, and nothing may depend on which.
- **The cluster forgets a call when it drops.** The client sends the board and the last ~30 s again.
- **Cards name what they are about, not where to draw.** The helper keeps a card beside its target
  and reports what became of it; the session decides what the bubble does.

## External dependencies

Our AI cluster (mini-1 for speech-to-text and the orchestrator, mini-4 later); TruSphere (call
grants, a concurrent relay lane, refusals when full); the user's subscription (bubbles and the
fallback); Kokoro on the Mac today; local Parakeet or Apple speech for fallback hearing; the
decision engine through the Kev binding (candidate, fails open); and the Holo click finder.

## How we will know it works

Scripted live set on the Mac, recorded, baseline first (today's thread path), then each phase. All
times from the helper's monotonic clock and the `tandem.voice` log.

| Measure                                                   | Target                                                                   |
| --------------------------------------------------------- | ------------------------------------------------------------------------ |
| First acknowledgement (pill state) after actionable words | under 500 ms                                                             |
| Irreversible steps run without the user wanting them      | 0; counted from the scripted set                                         |
| Approval bubbles shown, approved, ignored                 | reported                                                                 |
| Callers per mini at the chosen decision rate              | not measured; per-clause close to the spike's ~16 on 8B                  |
| Actions replaced or bubbles popped by newer words         | reported; watched for churn                                              |
| Correction word to `steer` applied, on the call           | not measured                                                             |
| Right action on a busy board                              | spike: 90% (misses were add read as steer); target set from a larger set |
| Outside user through TruSphere                            | not measured; estimated 80–150 ms per decision                           |
| Board judgement on the fallback (decision engine)         | measured: 351 ms median warm, 5 of 5 correct                             |
| Text actions on the fallback (subscription model)         | p50 ≤ 0.8 s, p90 ≤ 1.5 s (unmeasured target)                             |
| Correction to wrong bubble stopped                        | p90 ≤ 0.5 s if driving, ≤ 1.5 s otherwise                                |
| Addition delivered to its bubble                          | p90 ≤ one slice                                                          |
| Settled word to first visible action (clicks, navigation) | not measured; target p95 ≤ 500 ms on the call                            |
| Filler replies ("Listening.", "…")                        | 0                                                                        |
| Interrupts that were not conflicts                        | 0                                                                        |
| Side talk acted on (outward)                              | 0; any action ≤ 1 in 20                                                  |
| Relevant steering dropped                                 | ≤ 1 in 20                                                                |
| Wrong early actions                                       | ≤ 1 in 20 (doc 21's bar)                                                 |
| Replies still on screen after a subject change            | 0                                                                        |
| Turns started by task pings                               | only when the orchestrator chose one                                     |
| Utterances that fell back to the thread path, and why     | reported, not targeted                                                   |

Unit tests where the logic is pure: decision triggers, action handling, merge and pop, lease order, the ping dedupe.
The orchestrator's rules have their own eval, `evals/tandem-orchestrator`, with the hard cases above.

## What this reverses

Doc 21 says "Not built: a side model that decides on its own" and keeps the pill silent; the
orchestrator is that side model, and it may speak. Doc 21's draft and finished revisions, the
"finished" gate on outward actions and its endpointing are gone from the session (they remain on the
last-resort thread path). Doc 21's interrupt rules are replaced. Doc 19's
"the pill's thread" becomes the session. Those pages are rewritten when the matching phase ships,
not in this design PR.

## Migration and phases

The session runs alongside today's Tandem thread behind one server setting (`tandemLiveSession`,
default off, with controls on every client like the other Tandem settings), and TruSphere's call
grant decides who gets the cluster path: Braden and a few others first, then wider. Off, nothing
changes. On without a grant, the session uses the fallback. Speech the session cannot handle goes to
today's thread path. The thread path is removed only when Braden decides. Braden asked for the
phases in this doc; each ships behind the setting and a person turns it on.

0. **Stop the ping flood**, on today's path. A first sighting of a merged or closed PR is not news;
   seed `pullRequests` from current snapshots at startup (or persist it) so a restart does not
   re-sight everything. Keep `updatedAt` in the key, so checks failing a second time still ping.
   Failing test first.
1. **The call, for the first few.** mini-1 with Parakeet TDT v2 and the chosen orchestrator model
   (Qwen3-8B with 16 slots unless another candidate wins the tests), launchd,
   an outbound wss bridge to TruSphere, Grafana metrics. TruSphere grants and relays calls. First,
   measure what the spike could not: the real outside path through TruSphere, real microphones and
   accents, speech-to-text and the model loaded together, live partials whose words change feeding
   the model, Qwen3-4B on the busy board, capacity on an otherwise empty box, MLX or speech-to-text
   on the GPU, echo cancellation before Tandem speaks, and callers per mini at each decision rate
   (per clause, every 0.5–1 s, per word) with `keep` as one token.
   `TandemSession` shows the transcript and applies `reply` and `ignore`; a clear request goes to
   today's planner thread as a single bubble. Measure every call-path row in the table above.
2. **Actions and the fallback.** All actions, explicit-stop-only interrupts, `steer` as cancel and
   restart, the helper's `cancel` reader, subject-change clear, pings to the board. The fallback
   path (local hearing, asks about once a second while words change, the warm subscription model)
   behind the same actions. The tool classes and the approval check.
3. **Bubbles.** The `kind: "bubble"` thread with every row of the feature table, a warm spare,
   approval bubbles, merge, pop, promote, the session log, findings,
   landing, ledger tasks for long jobs. Board views on all clients.
4. **Control queue.** Lease, slices, per-lease pointer, pre-planned described steps with re-look,
   parallel non-screen work.

## Decided

- **Tandem leaves the thread:** "Tandem becomes an always-on live session whenever it's active,
  hosted by the Hub's server." Migrated behind a setting.
- **North star, requirement, principle:** feels like talking to a human; helpful first, every gate
  protects something real; everything appears next to what it is about, else near the cursor.
- **Main path:** a phone-call-style session on our cluster (self-hosted speech-to-text and
  orchestrator with incremental prefill) through TruSphere; fallback asks a warm subscription model
  about once a second while words change; bubbles run on the user's subscription.
- **Nothing waits for the user to stop talking,** except the approval of a step that can't be undone,
  which counts once its sentence is finished (Braden, 2026-12-30, for a yes; an instruction's is
  still to be confirmed by Braden); decisions are live, newer words replace older
  actions; the Decision Engine decides conflicts and the orchestrator acts.
- **Irreversible steps:** a clear, completed instruction is the approval; an approval bubble,
  answered by voice, only when Tandem is not sure. Approval bubbles follow a moving target, show
  during screen sharing, and hide, move to the window's edge, go away or offer recovery when the
  target is covered, scrolled away, closed or its app crashes.
- **Listening:** push-to-talk is tap Control, then hold at least a second (release means done,
  nothing waits for it); a double press of Control, the mic button or voice stops listening until
  the user is ready; the listening state tells the two Control gestures apart.
- **Speaking:** no unprompted speaking by default; when and how is a per-user preference; voice on
  says instead of writes, still points, still shows approval bubbles.
- **Sleeping and off are two states:** sleeping waits only for the user's attention (audio still to
  the cluster); off hears nothing; both reachable by telling Tandem (extended `tandem_listening`).
- **The pill:** the controller, with one or two words of status, the hearing indicator and the mic.
- **Architecture idea:** a human brain built into a computer, with different models doing
  different parts.
- **Bubbles** are a `kind: "bubble"` thread. **Rollout:** Braden and a few others first.
- **Bubble start:** as soon as there is an action and a target, no wait for words to settle.
- **Guidance:** leave in-the-moment behaviour to the models instead of specifying it.
- **2026-12-29, for the build:** something small on the cluster listens while Tandem sleeps; words
  said in the first second of push-to-talk count; a yes approves the version he saw; the pill shows
  the newest of several things; answers mostly leave the pill.
- **Still open:** the orchestrator model (1).

## Open questions for Braden

Closed: how Tandem decides an instruction is clear and completed (it comes from the orchestrator;
no criteria are written), misheard names are for later; when a bubble starts (action and target, no
wait); what "stop" means (left to the models). Answered: things with no target go near the cursor; releasing
push-to-talk means done; how to stop listening; Tandem never speaks by default; sleeping and off
are two states; voice is switched in settings or by telling Tandem; approval bubbles show with voice on.

1. **Cluster sizing and model:** one mini holds about 8 people talking at once and about 12 to 16
   callers under 500 ms on 8B. Enough for the first group, when to free mini-4, what bar widens the
   rollout, and which model (Qwen3-8B, Qwen3-4B or the next screen; Qwen4 needs a test window)?
2. _Closed:_ the Mac helper holds the call's connection, as for Gemini Live, so audio stays off the
   server's request lane. On Windows the desktop app captures the audio and
   holds the connection (`TandemMicrophone`), in its main process so the page that captures never
   has the token. Without a call the words come from this PC ("Hearing without the call on Windows").
3. **Where Kokoro speaks from:** on the Mac as on `main` today, or on the cluster inside the call's
   audio (which spares the user's machine, as Braden wants for hearing)?
4. **Fallback hearing:** require local Parakeet (about 0.7 GB) for everyone on the session, or fall
   back to Apple `SpeechTranscriber` when it is not installed?
5. _Closed:_ on merge everything is shared; the orchestrator decides which bubble carries on.
6. **Queue fairness:** corrections first, then approved actions, then the rest is the proposal;
   slice length is spike tuning. _Later:_ whether a short task cuts ahead of a long one.
7. _Closed:_ no cap on bubbles for now (25 if one is ever needed; not built).
8. **Default fallback provider:** Haiku where available, then a small GPT, is what runs now. Is that
   the right order when someone has several subscriptions?
9. **Irreversible shell and screen actions:** the tool-layer check covers classed tools The Hub
   can see. A provider's shell runs outside it unless the bubble runs in a permission mode that
   asks, and a shell command or a click on Send cannot be classed exactly. How should approval cover
   them? At stake: an irreversible step with no approval, against blocking harmless commands. Until
   this is answered only the bubble's rules hold those back.
10. **The speaking preference:** what choices does the per-user "when and how Tandem talks"
    preference offer?
11. _Closed:_ the Decision Engine decides conflicts and the orchestrator acts. Still to confirm:
    whether it also judges the other board actions on the fallback.
12. _Closed:_ the fallback model's provider session has no thread, because nothing said may be saved.
13. **The live board after a restart:** acceptable to lose it (threads and ledger tasks survive), or
    persist a board snapshot?
14. **Audio to our cluster:** any notice on the pill while a call streams (Gemini Live shows "To
    Google")? This would be new, so it is not in the design unless you ask.
15. **The promotion triggers:** code changes or a worktree, a long task, a linked pull request, a
    delegate, or the user asking to reopen it. Anything to add, and what counts as "long"?
16. _Closed:_ whether new words conflict (`steer` versus `add`) is the Decision Engine's call.
17. _Closed:_ a bubble starts as soon as there is an action and a target.
18. _Closed:_ a yes approves the version he saw; a late change is an edit, or a follow-up if the
    message can't be edited.
19. **Any "yes" counts** (leaning): more clearly soon after the bubble appears, with the
    orchestrator judging context. Confirm?
20. _Closed:_ the pill's look (Braden's pick, 2026-12-29): the logo, one size in every state, with
    Stop taking the logo's place while Tandem works and a blue ring while it hears him. The
    crossed-out microphone means off and nothing else, because audio still leaves the computer
    while it sleeps; sleeping shows a moon.
21. **Following a moving target:** how (Accessibility element, window id plus offset, visual
    matching)? And a single-window screen share does not show Tandem's bubbles today, while approval
    bubbles must show during sharing.
22. _Closed:_ words said during the first second of push-to-talk count.
23. **Who owns the listening switch:** built as: the session cuts the words off while it sleeps, so
    the orchestrator never sees them. Confirm?
24. _Closed:_ from off, click the pill or double-press Control.
25. _Closed:_ "stop" means stop for a minute; the models work out the rest from context.
26. _Later:_ how he sees the other running tasks, and what the pill shows when the newest one
    finishes.
27. **Waking by voice on the fallback:** with no cluster call nothing listens for it. Ask the
    subscription model about each thing said while asleep, use a small model on the Mac, or keep
    the button and the Control key as the only ways?
