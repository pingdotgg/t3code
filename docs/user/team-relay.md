# Ping

Ping connects a server running The Hub to your organization's Team Relay so you can chat with your team, share threads with them, and manage who belongs to it. It is always on.

## Sign in

The Hub releases come set up for your organization's relay. Open **Settings → Ping** and choose **Sign in with TruSphere**. The server creates its own key the first time it talks to the relay, and signing in binds that key to your account.

Builds that are not set up for an organization ask for the relay's `wss://` address on the same page first. There you can also bind the key with **Sign in with Google**, if your relay accepts it, or copy the key and send it to a relay Admin, who adds it to your account.

Once the key is bound, the page shows who you are signed in as and your role. The key stays on the server; clients never see the private half. **Replace key** makes a new one, which has to be bound again.

## Reach this computer from your phone

Sign in to The Hub on your phone with your work account, and every computer you're signed in to Ping on appears there, with no pairing code or address. Only your own phones can connect. Traffic goes through your organization's relay.

If **Require approval for new devices** is on for this computer, a new phone waits for your approval. Phones that connected are in **Settings → Sharing & access**, where you can remove them.

To keep a computer off your phone, turn off **Reach this computer from your phone** in **Settings → Ping** on it.

## Chat

Once the server is connected, **Ping** appears in the sidebar and in the command palette (**Sidebar: Show Ping**). You can also bind a key to it under **Settings → Keybindings**.

- **Channels**: create one, join a public channel, or leave. You can edit and delete your own messages.
- **Direct messages**: pick someone under **Message someone**. Standard DMs are readable by your organization, so retention and legal holds cover them. The conversation says so.
- **Confidential messages** are end-to-end encrypted, so only you and the other person can read them. The option appears only when an Admin has given you confidential mode. Files can't be attached to them.
- **Files** up to 8 MB can be attached in channels and standard DMs. They're stored on the relay.

The relay decides what you may do. Guests, for example, can only message the people their org allows. When the relay refuses something, the conversation shows its reason.

## Share a thread

Choose **Share in Ping** from a thread's menu or the command palette. Share with a person, a user group or a channel at one of four levels:

- **View**: read the thread as it runs.
- **Comment**: also write comments for the people in the thread. The agent doesn't see them.
- **Prompt**: also send prompts to the agent and stop a run.
- **Full**: also answer approvals. They act as you in that thread, so give it sparingly.

Your org caps the level each role can receive. Change a level or **Revoke** a share from the same dialog at any time. People you share with find the thread under **Shared threads** in their Threads list, on web, desktop and mobile. It opens like any other thread, with the conversation so far. If a thread shared earlier opens empty, share it again. Your server checks each person's level on every action it receives, so a refused action is reported back in the thread.

Shared threads are stored on the relay, so your org's retention and legal holds cover them. You pick from the people, groups and channels you may share with: guests only if they share a channel with you, and channels only ones you can see.

## Manage people

Relay Admins and Super Admins see a **People** entry in Ping:

- **Add a person** by email and name with a role. They sign in with Google, or an Admin adds their key.
- **Change a role** or **Deactivate** someone. Deactivating revokes their keys right away; **Reactivate** restores the account, but their old keys stay revoked.
- Admins manage Members and guests. Only Super Admins can manage Admins or make someone an Admin.

Members who may invite see **People** with only the invite form. Where the org's invites are set to "by request" it says **Request an invite**. An Admin approves or declines it under **Invite requests**.

The relay checks every change itself, so a control that's visible but not allowed for you returns the relay's reason.

**Invite requests** from Members (approve or decline) and **User groups** are on the same tab.

## Org admin

Admins see an **Org admin** tab with the org settings; only Super Admins can change them. Admins also manage:

- **Confidential mode** grants, to a person or to a group for all its members. Grants only take effect while a Super Admin has confidential mode turned on for the org.

Super Admins also choose **Compliance Officers**. Being an Admin doesn't make someone a Compliance Officer.

**Full-access thread shares** lists every thread someone shared at Full, with its owner and who shared it.

## Compliance

Compliance Officers see a **Compliance** entry in Ping, whether or not they're Admins. Every call made there is recorded in the relay's audit log.

1. **Start a compliance session** by signing in with Google again. A session lasts an hour, or until you choose **End session**. It stays on the device where you signed in: other devices connected to the same server see **Open on another device** and no holds or results. To move it, end it there or from the other device, then sign in again where you want to work. Holds and results close as soon as the session ends.
2. **Legal holds**: place a hold for a case, with custodians, channels, a text query and dates. Pick custodians and channels from the relay's directory, which includes deactivated people and archived channels. **Edit** saves a new version, and **Release** ends the hold. Every version stays under **History**. If someone else saved a version while you were editing, you see theirs and yours isn't saved, so nobody's change is lost. Held messages can't be deleted.
3. **Search and export**: filter by custodians, channels, dates, text, the kinds of activity (messages, edits, deletions and more; all when none are picked) and the kinds of conversation. Turn off **Include edited and deleted versions** to see only each message's latest version. Results stop at 500. **Check scope** counts the messages, files and size a search covers before you search or export. Confidential messages count as metadata only, because the relay can't read them. **Export** builds a signed bundle for a case, covering every conversation type and version. Keep its manifest hash, so the files can be checked offline later with the relay's `verify-export` command. Exports are off on a relay until your organization turns them on. Cases over 25 MB are exported with the relay's own command instead.

**Retention**, on the **Org admin** tab: your organization keeps every message forever, and retention never deletes them. If the relay still holds an older policy that deletes messages, it's listed there, and a Super Admin can set it back to **Keep forever**. Messages it already deleted can't be brought back.

## Bots

With **Settings → Labs → Bots** on as well, Comms has a **Bots** tab:

- **Directory** lists the org's bots with their owner, kind (personal or team), state and host. Choose **Message** on a live team bot to start a DM with it. A team bot limited to listed people still shows here for everyone, but answers only the people on its list.
- **Bots** below it creates and edits this server's own bots.
- **Import routines** brings routines over from another platform's export. See [Import routines](./routine-import.md).
- **Approvals**, for Admins: a team bot waits for an Admin to **Approve** it. **Reject** disables a pending bot; **Enable** returns it to pending. Admins can also **Disable** and **Enable** any bot.
- **Tool access** for each bot is set in TruSphere, under Admin Center → Integrations → MCP → Bots.

### Who can use a team bot

A team bot's editor has **Who can use it**:

- **Everyone in the org** is the default. Anyone in the org can message the bot. Only you can use the shell.
- **Only people I list** limits the bot to you and the people you add. Anyone else who messages it or mentions it gets one polite refusal, and every try is recorded in the bot's audit log. The bot answers listed people only in Team Relay. It refuses Slack messages, because Slack can't prove which Team Relay person sent them.

Each listed person is a **User** or an **Operator**:

- A **user** gets the same limits as anyone but you: no shell, read-only shared notes, and notes of their own.
- An **operator** gets what you get, for their own turns: the shell and the bot's shared notes. You are always an operator, including when you message the bot in Team Relay.
- Routines run as you. An operator can propose routine changes, and you approve them from the card in your chat with the bot.

An operator can run any command the bot's host account can run, so list only people you'd trust with that. Every operator turn is recorded in the audit log with who asked.

**The bot asks before it writes for anyone but you.** Whatever the bot's mode, it asks the person who asked before every file write, command or other change in their turn, including changes to its own notes. Only that person can answer. You are never asked, and neither are your routines.

When it asks an operator, they can also choose **Allow for 15 min**, **1 hour**, **4 hours** or **until end of day**. Until that window ends, their further writes on this bot run without asking, and each one is recorded in the audit log with the window and who asked. The window covers only that operator on that bot. Users always get a plain Yes or No.

- **Longest write window** in the bot's editor caps the windows operators can choose. It's 4 hours unless you change it. Choose **None** to have the bot ask before every write. "End of day" is midnight on the computer the bot runs on.
- The operator sees the open window above their message box, with the time left and **End now**. You see every open window in the bot's editor, under **Who can use it**, and can end any of them.
- A window also ends straight away if the person stops being an operator or is removed from the list, or if the bot is turned off, killed or deleted. Restarting T3 Code ends every window. Asking resumes either way.

### Bot safety

Bots act on their own, within a few limits that no setting lifts:

- **No HR, payroll or payment tools.** A bot can't call tools from HR or payroll systems, or tools that pay, sign contracts, submit expenses or place orders. The refusal is recorded in the bot's audit log.
- **Labeled messages.** Every message a bot posts in Team Relay carries an AI-bot tag naming the person who asked, so clients can badge it.
- **Memory per person.** When anyone but the bot's owner or an operator asks it something, the bot can read its shared notes but can only write notes about that person, which only their conversations see. Those turns can't use the shell. Only the owner can change the bot's routines directly. Anyone else, operators included, proposes changes for the owner to approve.
- **Operators keep every limit on this list.** No setting lets an operator use the tools in the first item, start other agents or scheduled tasks, use the kill switch, or read your Ping conversations.
- **Only fresh, signed messages wake a bot.** A bot answers messages sent in the last ten minutes, never `@channel` or `@here`. A bot connected to a TruSphere gateway sends the asker's own signed message with each request, so TruSphere can confirm who asked.
- **No secrets in messages.** Messages are kept forever, so a bot never uses a secret pasted into one. It removes the secret before reading the message and asks the sender to rotate it. To give a bot a credential, let it ask: you get a secret card in The Hub, the value goes straight to the bot's secret store, bound to the one host named on the card. In your own private conversations and routines with a Claude bot, it gets the value as an environment variable named on the card, and git over https to that host signs in with it. Turns for anyone else never get it, and The Hub shows the value as `[secret:NAME]` wherever it would appear. Any command the bot runs in your turns can read the variable, so give a bot only credentials you would let it use. Turning the bot off stops its running turns and no later turn gets the secrets; deleting it also deletes them.
- **TruSphere tools through one gateway.** While this server is signed in to TruSphere, TruSphere gives it one gateway connection, within about 15 minutes and with no setup, and every bot uses it. The connection acts for you only, so a bot uses TruSphere tools when you ask it and works without them when anyone else asks. TruSphere checks every call, and a bot turned off in TruSphere loses those tools straight away, even mid-reply. A custom gateway in the bot's Advanced settings takes its place. Only Personal bots can also use your own MCP servers.
- **Kill switch.** To stop a bot everywhere at once, ask an agent in T3 Code to use the bot's kill switch. It turns the bot off, pauses its routines and revokes its Slack app. A drill does the same but keeps the Slack app. Turn the bot back on yourself afterwards. After a real switch, reinstall its Slack app.

### Slack and Gmail for team bots

A team bot can also answer in Slack and run routines on mail to its own Google mailbox. Run the command on the bot's host, replacing `BOT_ID` with its ID. Redirect the JSON file into the command to keep tokens out of shell history and settings.

- **Slack.** Create one Slack app per team bot. Turn on Socket Mode and make an app-level token with `connections:write`. Give the bot token `app_mentions:read`, `chat:write`, `im:history`, `channels:history`, `groups:history`, `users:read` and `users:read.email`. Subscribe to the `app_mention` and `message.im` events, plus `message.channels` for routines on channel messages, and turn on Interactivity. Install it and save `slack-credentials.json` with `{"botToken":"xoxb-…","appToken":"xapp-…","linkBaseUrl":"https://<where people open T3 Code>"}`. Add `"people":{"U123":"name@company.com"}` for anyone whose Slack profile has no email. Run `trucode bot-connect slack BOT_ID < slack-credentials.json`.
- **Gmail.** In Google Cloud, make a service account and a JSON key. In the Google Admin console, give its client ID domain-wide delegation for `https://www.googleapis.com/auth/gmail.readonly`. Create `gmail-credentials.json` with `{"mailbox":"bot@company.com","clientEmail":"…@….iam.gserviceaccount.com","privateKey":"-----BEGIN PRIVATE KEY-----…"}`. Run `trucode bot-connect gmail BOT_ID < gmail-credentials.json`.

Run `trucode bot-connect slack BOT_ID --clear` or `trucode bot-connect gmail BOT_ID --clear` to remove a connection. A running server picks changes up within two minutes.

## Where it works

Sharing and Ping settings are on web and desktop. The mobile app has your conversations, bots, computers, and threads, including the ones shared with you.

### On your phone

Choose **Sign in with TruSphere** in the app. Your computers, threads, conversations and bots appear, as long as at least one of your computers is on and signed in to Ping. Signing out removes all of it from the phone.

In a conversation, long-press a message to react, reply, forward, copy or save it. **Reply** quotes the message. **Reply in thread** keeps the answers under it, in channels and direct messages, and on the main app swiping a message to the right does the same. Confidential messages have no threads. Muted and pinned conversations, saved messages and reminders stay on that phone.

Google sign-in, both binding the key and starting a compliance session, runs in a browser. In the desktop app, open the same server in T3 Code on the web (see [Remote access](./remote-access.md)) and sign in there. The key belongs to the server, so it applies to the desktop app as well. A compliance session stays in the browser where you started it.
