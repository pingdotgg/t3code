# Slack

RuCode can show what needs you in Slack and hand a Slack conversation to an agent, without leaving the
app. You can read your mentions, direct messages, threads and recent channels, and search your
messages. RuCode only reads Slack: it never posts, replies, reacts, or marks anything read there.

## Connect

RuCode reads Slack through the MCP gateway CLI and uses that CLI's own login. On the machine that
runs the RuCode server, install the CLI and run `mcp-gateway auth login`. For a remote or T3 Connect
environment, that is the remote machine, not the one you are sitting at.

If the CLI is installed under another name or path, enter it under **Settings → Source control &
issues → Slack → CLI command**. It takes one executable name or path, with no arguments. The same
section shows the connection state, and **Check again** tests it again after you fix something.

When Slack is not connected, the Slack page and panel say why:

- **Install the MCP gateway CLI on the server's machine, or set its command in Settings.** RuCode cannot find the
  command.
- **Run `mcp-gateway auth login` on the server's machine.** The CLI is installed but signed out.
- **The gateway account has no Slack access.** The account you signed in with has no Slack workspace
  behind it.
- **Slack can't be reached right now.** Choose **Try again**.

**Connect Slack** opens the settings section. **Reconnecting** means live updates are paused and
resume on their own.

## The Slack page

Open it from **Slack** in the sidebar, from **Open Slack** in the command palette, or with
`Cmd+Option+S` (`Ctrl+Alt+S` on Windows and Linux). The sidebar entry shows how many items are new.

The page has four tabs:

- **Activity**: mentions, direct messages and replies in threads you are in, grouped under **New**
  and **Earlier**.
- **DMs**: your direct and group messages.
- **Threads**: threads you have replied in.
- **Channels**: channels you have been active in recently.

Select a row to read the conversation beside the list. **Open in Slack** opens it in Slack, and the
**Slack options** menu has **Open Slack** and **Slack settings**.

Search with the box above the tabs. It runs when you press Enter, and it takes Slack's own modifiers:
`in:#deploys` limits it to a channel and `from:@maria` to a person. Escape clears the search.

## The panel inbox

Add **Slack** from the right panel's add menu in any thread to read your Activity beside the
conversation you are working in. **Needs you** shows mentions and direct messages; **All** also shows
replies in threads you are in. Select a row to read it in the panel, then **Back** returns to the
list.

## Seen and dismissed

RuCode keeps its own record of what you have seen and dismissed. It never changes Slack's unread
state. An item is new when it arrived after both what you have read in Slack and what you have seen in
RuCode, so reading it in either place clears it. Opening a conversation in RuCode marks it seen.

On an Activity row, **Dismiss** removes it from the list, and **Undo** in the toast brings it back. A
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

On mobile, a Slack chip in a message shows its label, and tapping it opens the conversation in Slack.
There is no Slack page or inbox on mobile.

## Limits

- **Channels** lists only channels you have been active in recently, not every channel you belong to.
- Search is shared with agents and RuCode keeps it to about 10 searches a minute and 500 a day. The
  lists refresh at most every five minutes, and a list can say "Slack's search limit was reached, so
  this list may be out of date" while it shows what RuCode last had.
- Slack does not always report unread counts for group messages, so some show none. A group message
  with no name shows as **Group message**.
- Some rows say "Can't show this here". Slack does not let RuCode read that message, so the row offers
  only **Open in Slack**.
