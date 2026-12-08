# Board

The board is a kanban view of a project's issues. Moving a card into a column can start an agent session on that issue, so work flows from Backlog to Done without opening threads by hand.

There is one board per project. Open it from the sidebar or the command palette ("Open board"). It needs a project connected to an issue tracker.

## Adding issues

Add a card from the board with **Add issue**, or from an issue's detail panel with **Add to board**. An issue has at most one card on a board.

## Columns

A new board starts with Backlog, Todo, In progress, Review, QA, and Done. In progress, Review, and QA come with an instruction and start a new session.

A column can have:

- An instruction. The prompt sent to the agent when a card moves in. Type `$` to add one of the model's skills, as in the composer.
- A session mode. **New session** starts a fresh thread. **Continue last session** sends the instruction to the latest session the board started for that card.
- A tracker state name. When set, the issue is moved to that state in the tracker.
- A model for the session.

A column without an instruction only moves the card.

## What a move does

Moving a card forward into a column with an instruction starts or continues a session after a 5 second Undo window. Undo cancels the move before anything starts. Moving the card again inside the window replaces the pending move, and Undo then returns the card to where it started. Moving a card backwards by hand never starts a session.

A card that comes back to a column it ran in before continues that column's session instead of starting a new one, whatever the session mode.

A tracker state, if the column has one, is applied on any move into that column.

The first new session creates the card's worktree. Later new sessions for the same card reuse it. A new session is refused while the card's previous session is still running ("Previous stage still running."), unless that session is the agent making the move.

If the tracker update or the launch fails, the card shows the error with a Retry action. A move is never rolled back.

## Removing a card

Removing a card deletes no session and changes nothing in the tracker. The issue can be added again later.

## Agents

Agents can read the board, add cards, and move cards through MCP tools. Moves made by an agent take effect immediately, without an Undo window, and run the target column's instruction in either direction. An agent can add a note to a move, which is sent to the agent that picks the card up.

Every stage message tells the agent which card it works on and lists the columns, so an instruction can route the card itself. For example, a QA instruction such as "If anything fails, send the card back to In progress with what failed; otherwise move it to Done" sends a failing card back to the In progress session with the QA report. Nothing limits how many times a card goes around, so watch long loops. A session started by an agent's move never gets more access than that agent has; if the column asks for more, the card shows an error instead.

The board is not available in the mobile apps yet.
