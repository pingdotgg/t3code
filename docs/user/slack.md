# Slack

RuCode can show what needs you in Slack and hand a Slack conversation to an agent, without leaving the
app. You can read your mentions, direct messages, threads and recent channels, search your messages,
and send messages and replies. On web and desktop, you can also ask for a code review in Slack.

## Connect

RuCode connects to Slack through the MCP gateway CLI and uses that CLI's own login. Install the CLI
and run `mcp-gateway auth login` on the machine that runs the RuCode server. For a remote or T3
Connect environment, use the remote machine.

If the CLI is installed under another name or path, enter it under **Settings → Source control &
issues → Slack → CLI command**. It takes one executable name or path, with no arguments. The same
section shows the connection state, and **Check again** tests it again after you fix something.

Slack is available only on the environment where it is set up: the one whose server machine has the CLI and its login. The Slack page names that environment beside its title. If several connected environments have Slack, this app's own environment is preferred.

When Slack is not connected, the Slack page and panel say what is missing: the CLI is not installed,
you are signed out, or the account you signed in with has no Slack access. **Connect Slack** opens Source
control & issues settings, where the Slack section is. If Slack can't be reached, choose **Try again**.

## The Slack page

Open it from the Slack button in the sidebar footer, from **Open Slack** in the command palette, or with
`Cmd+Option+S` (`Ctrl+Alt+S` on Windows and Linux). The sidebar entry shows how many items are new.

The page has four tabs:

- **Activity**: mentions, direct messages and replies in threads you are in, grouped under **New**
  and **Earlier**.
- **DMs**: your direct and group messages.
- **Threads**: threads you have replied in.
- **Channels**: channels you have been active in recently.

Select a row to read the conversation beside the list. **Open in Slack** opens it in Slack, and the
**Slack options** menu has **Open Slack** and **Slack settings**.

Only the tab you have open loads; the others load when you switch to them. If a list or conversation has not loaded after about 30 seconds, it shows "Slack is busy. Try again in a moment." with **Try again**, which asks Slack again.

Search with the box above the tabs. It runs when you press Enter, and it takes Slack's own modifiers:
`in:#deploys` limits it to a channel and `from:@maria` to a person. Escape clears the search.

## The panel inbox

Add **Slack** from the right panel's add menu in any thread to read your Activity beside the
conversation you are working in. **Needs you** shows mentions and direct messages; **All** also shows
replies in threads you are in. Select a row to read it in the panel, then **Back** returns to the
list.

## Send and reply

The reader on the Slack page and in the panel has a message box at the bottom. Press Enter to send,
or Shift+Enter for a new line. In a thread, the box replies in that thread. RuCode sends from your
Slack account. You can keep writing while a message is on its way.

A message shows **Sending** until Slack answers, then **Sent**. If it fails, the message stays in the
conversation marked **Not sent**, and a notice above the box says why, with **Retry** and **Discard**.
A message that was not sent stays on this device only: it does not appear in your lists or on your
other devices, and it is gone if you reload.

Sometimes Slack does not confirm a message even though it may have gone through. RuCode then shows
"Slack didn't confirm this message". Check the conversation before you choose **Retry**, or you may
post it twice. If the message turns up, RuCode clears the notice on its own.

The message box does not appear when Slack is not connected or when your connection to this
environment is read-only.

## Seen and dismissed

RuCode keeps its own record of what you have seen and dismissed. It never changes Slack's unread
state. An item is new when it arrived after both what you have read in Slack and what you have seen in
RuCode, so reading it in either place clears it. Opening a conversation in RuCode marks it seen.

Row actions appear when you hover a row. On an Activity row, **Dismiss** removes it from the list, and **Undo** in the toast brings it back. A
newer message in the same conversation appears as its own row. In a reader, **Mark as unread** makes the
conversation new again; it is offered only while Slack itself still counts it as unread.

## Mention in composer

**Mention in composer** on a row or in the reader adds the conversation to a thread's composer as a
chip. In a thread, it goes to that thread's composer. From the Slack page, it goes to your latest active
thread on the same machine, and a toast offers **Open thread**. RuCode refuses while that thread is
waiting for your answer to the agent's question, and asks you to answer first.

The chip stores only which conversation it is. The agent reads the conversation live from Slack when
the turn runs, so it sees replies posted after you attached the chip, and it cannot post anything.
Select a chip in a sent message to open the conversation in the panel.

## Mobile

On mobile, a Slack chip in a message shows its label, and tapping it opens the conversation in Slack
when the chip carries a link. There is no Slack page or inbox on mobile.

The linked pull request shows its review status, including **Approved**. Use web or desktop to send
a review request.

## Ask for review (Labs)

On web or desktop, turn on **Ask for review** under **Settings → Labs**. It is off by default.
Open **Ask for review** from the thread's linked pull request, choose a reviewer, and edit the message.
You can send it in a direct message or reply to the Slack thread that started the work, if one is
attached. RuCode sends from your Slack account, and only when you click to send.

For GitLab merge requests, reviewer suggestions come from reviewdesk when it is installed, paired,
and can provide suggestions. Otherwise, RuCode uses the merge request's GitLab approval rules.

You can also save the message as a Slack draft. RuCode notices that you sent it only after you send
it from Slack, within 24 hours of saving it.

## Limits

- Agents can read Slack conversations but cannot post. Only you can post, from the message box or
  **Ask for review**. You cannot edit, delete or react to messages from RuCode.
- **Channels** lists only channels you have been active in recently, not every channel you belong to.
- Search is shared with agents and limited, and lists refresh only every few minutes. When the limit is
  reached, a list says it may be out of date while it shows what RuCode last had. If Slack says it is
  busy, wait for the time it shows and try again.
- Slack does not always report unread counts for group messages, so some show none. A group message
  with no name shows as **Group message**.
- Some rows say "Can't show this here". Slack does not let RuCode read that message, so the row offers
  only **Open in Slack**.
