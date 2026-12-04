# The Board and dispatch runs

The Board is where you follow, triage and close the initiatives dispatch is working on. Each
initiative has a run: a driver and supervisor pair. The driver does the work. The supervisor checks
in on it, asks you when a decision is yours, and wraps up near the budget.

## The Board

On web and desktop, select **Board** in the sidebar (or run **Open board** from the command
palette). The Board holds the initiatives you choose to keep on it across your connected
environments. Its columns are **Parked**, **Later**, **Next**, **Now** and **Done**. Use the
environment and project filters to narrow the view, or select a card to see its waves, parts, spend
and the decisions waiting on you.

A card appears in **Next** when a chat starts planning an initiative. To bring an existing open
initiative onto the Board, choose **Add initiative**, find it and choose **Add to Next**. Use
**Remove from board** in a card's actions menu to take it off the Board without closing the
initiative.

Drag cards to put them in the order you want. To move a card with the keyboard, open its actions
menu and choose **Move to**. If the Board changed elsewhere while you were moving a card, RuCode
shows the latest placement. You can try the move again.

A card moves to **Now** when its pair starts. It moves to **Done** when you close or drop the
initiative, wherever you do it, and returns to its previous column when you reopen it. The
**Moved itself** line shows where a card came from only when the move was triggered outside the
Board.

In a narrow window, columns out of view fold into a row of column names with card counts. Select
a name to scroll to that column.

An initiative on an environment that is offline shows dimmed with an offline marker. You can still
open it, but you can't move or close it until the environment reconnects. Moving and closing are
also off on an environment whose board placements can't be read, and a note above the list says
when dispatch is missing or can't be read on an environment.

**Review open initiatives** lists every open initiative with its last activity, how many parts have
merged and a suggested way to close it, which is the quickest way to clear out old ones.

## Close an initiative

**Done** means the initiative is closed. When you drag a card to **Done**, RuCode opens the close
dialog. Choose **Cancel** to put the card back in its previous column. You can also choose
**Close…** or **Drop…** from the card's actions menu. If the initiative's run is still open,
RuCode ends it first.

- Choose **Verified** if the result was used and write the evidence.
- Choose **Unverified** if the work finished and the result hasn't been used yet. Write the reason.
- Choose **Drop…** if you're abandoning the work and write the reason.

Cards leave **Done** after 7 days. To bring an initiative back while its card is in **Done**,
choose **Reopen…** from the card's actions menu, enter a reason and select **Reopen initiative**.

### When dp refuses to close

`dp` can refuse a close for its own reasons, and RuCode shows its message as written. The usual one
is a missing review (dp calls it a consult): dispatch wants the review done before it closes. Do the
review and close again, or use the **Skip the review check** box that appears and say why in at
least three words. A dropped initiative skips the review check on its own.

If RuCode can't confirm whether dispatch closed it, the card moves only when dispatch records the
close, so check the Board before trying again. If the initiative's checkout changed while the
dialog was open, close the dialog and review the refreshed card.

## Watch a run

On web and desktop, open the driver or supervisor's thread. The bar above the conversation shows
the run's status, how much it has spent against its budget, and a **Message supervisor** button.
In a wide window the status card floats at the top right of the chat. In a narrow one, select the
status badge to open it. The card also lists flags and the supervisor's last check-in.

The status says what the run needs from you:

- **Running** is normal. A count such as "2 flags" means dispatch raised something worth a look.
- **Waiting on you** means a decision is yours. The status card shows the supervisor's question
  with a **Reply** button, which quotes the question in the composer addressed to the supervisor.
- **Rate-limited** means Claude's usage window on that environment is spent. The run can't answer
  until the window resets, and the status shows the reset time when it is known. A message you send
  is still delivered, but nothing acts on it until then.
- **Degraded** means the run reported a problem. **Done** and **Closed** mean it has ended.
- **Offline** and **Reconnecting** mean RuCode cannot reach the environment. The run is shown dimmed
  as it was last seen, and it may have moved on. Choose **Retry now** in the banner above the
  composer to reconnect.

Flags are short notes such as a question for you, a late check-in, a driver that is waiting, or
spend near the budget. The budget is a target: the supervisor wraps up near it, but nothing stops
the run at that point. A "~" before an amount means the spend is an estimate.

## Steer a run

The composer in a run sends your message to the run, not to a new turn. The **To** switch picks
the recipient. It starts on **Supervisor**, which reads your message at its next check-in.
Choose **Driver** to go around the supervisor; it won't see that message.

Only text, images and files can be sent, with up to 4 attachments of 5 MB or less each. A message
that starts with `/` or `!` can't be sent, because slash commands and shell commands can't be sent
to a terminal session.

A sent message shows its state under it:

- **Queued** waits until the session is idle. You can cancel it.
- **Sending** is on its way.
- **Delivered** means the session received it.
- **Couldn't confirm it arrived** means RuCode doesn't know. Check the session, then retry.
- **Failed** gives the reason, such as the session being mid-turn, waiting on the terminal, or
  someone typing in it. Retry sends it again.
- **Later messages are blocked until the session restarts** means the message is stuck. Cancel it,
  or choose **Open in terminal** to copy the command that attaches to the session, and restart it.

If RuCode can't confirm a message was queued, sending it again won't duplicate it. On the phone
the retry button is **Send again**.

The composer says why it can't send when the pair is closed, the environment is offline, dispatch
is missing or too old there, Claude is signed out there, or the environment can't run terminal
sessions or Claude Code.

To end a run and keep its initiative open, choose **Close pair…** from the menu above its conversation. It
sends the supervisor a request, with an optional reason. The supervisor can close only a finished
pair: one whose driver wrote its done file and whose parts are all recorded as merged.

## On the phone

The Board has no phone version yet, so triage and close initiatives on a computer. A run's own page
is on the phone.

Open a run's driver or supervisor thread and its Run page opens first. It shows the same status,
flags, budget and **Waiting on you** questions with **Reply**. A **Driver** and **Supervisor
check-ins** switch shows each session's activity. The **Open run** button in a thread's header
leads back to the page. The composer is addressed **To: Supervisor** by default, with the same
delivery states: messages that haven't been delivered stay listed with **Cancel** or **Send
again** where they apply.

Use a computer to close a pair, take over a session, open it in a terminal, send attachments, or
restart a session after a message gets stuck.

When a run needs a decision or degrades, your phone gets an alert if
[mobile notifications](mobile-notifications.md) are on. Tap it to open the run.
