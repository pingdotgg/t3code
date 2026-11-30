# Project board

Each project has a board of cards. The board is shared by every thread in that project, so work started in one thread is visible in the others.

Open it from the right panel with **Board**, or press `Shift+Command+B` (`Shift+Ctrl+B` on Windows and Linux). The command palette can also toggle the board and insert a short digest into the composer.

A card has a title, a status, and an optional area. Status moves from backlog to ready, in progress, in review, and done. Blocked cards return to ready. Done and cancelled cards can go back to the backlog. Open a card to edit its title, notes, status, area, brief, links, and related cards. The status list includes Blocked and Cancelled. Delete removes the card. Archive hides a card without deleting it; restore brings it back.

**Start** puts a short reference to that card into the composer. Any message that names a card by its id works the same way: the agent gets the card's brief and latest handoff, the card moves to in progress, and the agent records a handoff and moves the card to in review when it finishes. Keep briefs short and exact; a long brief makes the agent do more than the card asks.

When the board has active cards, the first turn of a thread starts with a short digest of them, and later turns get it again only when a card is added, renamed, or changes status. A message that names a card gets that card instead of the digest. Agents in a thread can also read and update the same board. A handoff on a card records what finished, what was decided, and the next step. Recent handoffs show under Activity on the board.
