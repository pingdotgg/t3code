# Telegram notifications

SimplyCode can message you on Telegram when a thread finishes, fails, needs your approval, or asks for input, and when a pipeline or workflow run ends or waits on a decision. The message is sent by the server, so it arrives on any device with Telegram — even while the SimplyCode app is closed — as long as the server is running.

## Set it up

1. In Telegram, open [@BotFather](https://t.me/BotFather), send `/newbot`, and copy the token it gives you.
2. Open **Settings → Notifications → Telegram** in SimplyCode and turn on **Telegram notifications**.
3. Paste the token into **Bot token**. It is stored in your system's keychain when one is available, and in a file on the server otherwise — it is never shown again.
4. In Telegram, send any message to your new bot so it can see your chat.
5. Press **Detect** in SimplyCode and pick the chat from the list, or type its chat ID into **Chat ID**.
6. Press **Send test message**. You should get a Telegram message from your bot.

Below the chat field, choose which events send a message: finished threads, failed threads, approvals, input requests, and pipeline or workflow updates. Each switch works independently of the rest.

The same settings are in the mobile app under **Settings → Notifications → Telegram**.

## What the bot sees

Each notification contains the project and thread titles, a short status line, and a brief detail excerpt. Those titles and summaries leave your machine to Telegram; nothing else is sent.

Agents can also send you a message through the `notify_user` tool when they judge you need one, for example when they are blocked. Those messages go through the same bot and chat.

## Remote control

Remote control is off by default. Turn it on with the **Remote control** switch under the notification events, and the bot becomes a two-way control surface while the server is running.

### Linking your Telegram account

Only linked accounts can control the server — everyone else is ignored, even in a group the bot listens to. Each person links their own account:

1. In SimplyCode settings, press **Link account**. The app shows a short code, valid for ten minutes.
2. In Telegram, send `/pair CODE` to the bot in the chat you want to control from — a private chat or a group.
3. The bot confirms the link, and the account appears under **Linked accounts** in settings.

You can remove a link at any time with **Unlink** next to it. If several people share one group, each of them links once; members who never link can't do anything.

### What you can do

- **Approval buttons.** "Needs your approval" messages carry the same buttons the app offers for that request, so you can approve, decline, or cancel straight from Telegram. Bots set to always ask never offer "Always allow" — that choice would bypass their mode. Questions with a single list of options get one button per option.
- **Replies.** Reply to any bot message to send that text to its thread. If the thread is waiting on a single question, your reply answers it — pick an option by typing its label exactly, or write any custom answer.
- **Commands.** Send these to the bot:
  - `/status` — remote control state, how many threads are running or waiting on you, and how many bots are enabled.
  - `/threads` — threads that are running or waiting on you, one message each so you can reply directly.
  - `/bots` — your bots with their approval mode.
  - `/run <bot> <prompt>` — start a bot run, for example `/run nightly-review look at the failing tests`.
  - `/runs` — recent bot threads, newest first.
  - `/stop` — as a reply to one of the bot's messages, interrupts that thread's current run. The **⏹ Stop** button does the same.
  - `/off` — turns remote control off; turn it back on in SimplyCode settings.
  - `/help` — the short version of this list.

When someone presses a button in a group, the bot posts a short confirmation naming who pressed it. Commands the bot can't act on — a question that needs the app, or a request already answered — get a short explanation instead.

### Limits and expiry

- Each linked account can act at most 20 times per minute; the bot warns once and waits.
- Commands sent while SimplyCode was offline expire after 5 minutes — the bot tells you to send them again rather than acting on stale instructions.
- The bot keeps an audit log of who did what at `<SimplyCode home>/logs/telegram-remote-control.ndjson` (one JSON line per event, never message contents).

To stop notifications, turn off **Telegram notifications**. Clearing the bot token removes the stored secret from the server.
