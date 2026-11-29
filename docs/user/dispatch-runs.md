# Dispatch runs

A dispatch run is an initiative's driver and supervisor pair, shown while it works. The driver
does the work. The supervisor checks in on it, asks you when a decision is yours, and wraps up
near the budget. Each run appears as one group in the sidebar; see
[Working with threads](thread-sidebar.md) for how that group is laid out.

## Watch a run

Open the **Driver** or **Supervisor** row to see that session with a bar above it. The bar shows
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

To end a run without dropping its initiative, choose **Close pair…** from the run's menu. It
sends the supervisor a request, with an optional reason. The supervisor can close only a finished
pair: one whose driver wrote its done file and whose parts are all recorded as merged.

## Drop an initiative

Choose **Drop initiative…** from the menu of a run or of its initiative folder in the sidebar. The
dialog asks **Why drop it?** and **Drop initiative** stays off until you write a reason of up to
500 characters. Dropping marks the initiative as dropped. RuCode can't reopen it, so drop it only
when you are sure. Its threads and branches stay as they are.

If the initiative's pair is still open afterwards, RuCode copies the `dp pair close … --abandon`
command that closes it. dispatch accepts that command only from you at a terminal, so paste it into
one on the machine that runs the pair.

The menu item is turned off, with the reason beneath it, when dispatch is missing, too old or
can't be checked on that environment, or when you don't have permission to drop initiatives there.

## On the phone

Open a run's driver or supervisor thread and its Run page opens first. It shows the same status,
flags, budget and **Waiting on you** questions with **Reply**. A **Driver** and **Supervisor
check-ins** switch shows each session's activity. The **Open run** button in a thread's header
leads back to the page. The composer is addressed **To: Supervisor** by default, with the same
delivery states: messages that haven't been delivered stay listed with **Cancel** or **Send
again** where they apply.

Dropping an initiative, closing a pair, taking over a session, opening it in a terminal and
attachments are not available on the phone. A stuck message says to restart the session from a
computer.

When a run needs a decision or degrades, your phone gets an alert if
[mobile notifications](mobile-notifications.md) are on. Tap it to open the run.
