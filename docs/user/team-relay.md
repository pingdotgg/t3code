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
- **Files** up to 8 MB can be attached in channels and standard DMs (or up to 100 MB on direct connections and 50 MB over tunneled/relayed connections with **Settings → Labs → Ping → Files** enabled). They're stored on the relay.
- **Files, links, pins and bookmarks** (**Settings → Labs → Ping → Files**): channels and standard DMs gain **Messages**, **Files**, **Pins** and **Links** tabs (with **Load older** to search further back in history), a header bookmark bar with optional folders, in-app previews for images, PDFs, video, audio, code and text, single-file sharing to other conversations, and a **Files** browser across every conversation you can read (`/ping/files`). Confidential DMs have no files, pins or bookmarks.
- **Commands** (a Labs feature, **Slash commands**, on web and desktop): type `/` at the start of a message to pick one, such as `/away`, `/dnd 1 hour`, `/status 🥪 Lunch`, `/topic`, `/invite @person` or `/msg #channel`. `/help` lists the ones you can use. Their answers are marked **Only visible to you**, are never sent, and go away when you reload. To send a message that starts with `/`, put a space first.
- **Mention everyone** (a Labs feature, **Group mentions**; send them from web and desktop): `@channel` and `@everyone` notify everyone in a channel, and `@here` only the people online; for the others it's an ordinary unread message. The menu shows how many people that is. Bots don't react to them, and some channels let only their admins use them. Relay Admins can also mention a user group, such as `@eng`.

`/away` and `/dnd` are settings of the computer you use them on, not of your other computers. `/away` lasts until `/active`; you can also turn off **Appear away** in **Settings → Ping**. If you're active on another computer, others still see you as online. `/dnd` ends by itself and pauses notifications on that computer. While it's on for any of your computers, others see you as Do Not Disturb and `@here` doesn't notify you. With **Notification schedule and keywords** on in **Settings → Labs → Ping**, both follow you to every computer where that's on.

The relay decides what you may do. Guests, for example, can only message the people their org allows. When the relay refuses something, the conversation shows its reason.

### Arrange the sidebar

Turn on **Sidebar sections** in **Settings → Labs → Ping** first; it's off by default on each server. Once it's on, your sections, stars and choices follow you to every computer you sign in on. What you had arranged on a computer is added the first time you open Ping there, except where you already changed or removed something on another one.

- **Sections**: choose **Create section** to add one, with an emoji if you like. Drag a conversation into a section or to a new spot in it, or use **Move to**, **Move up** and **Move down** in its right-click menu.
- **Hide inactive**: open **Sidebar options** and pick how many days a conversation can go without a new message before it's hidden. A section can use its own number, from the menu beside its name. **Show all** under a section brings its hidden conversations back. Conversations that are unread, starred, open or hold a draft always stay.
- **Unread only** shows only conversations with something new, in the whole sidebar or in one section.
- **Sort** by most recent, A to Z, or mentions and then unread.
- **Mute and hide**, in a conversation's right-click menu, moves it to the folded **Muted** section at the bottom. Turn off **Show muted** in **Sidebar options** to hide that section too. Notifications still follow the choice made on each computer, unless you turn on [**Notification schedule and keywords**](#choose-what-notifies-you).

With **Keyboard shortcuts** on in the same place, `Shift+Escape` or **Mark all as read** in **Sidebar options** marks everything read, and `Alt+Shift+Up/Down` moves through the unread conversations in the list. What you've read in channels and direct messages stays on that computer: marking everything read here doesn't mark it read on your others. See [Keybindings](./keybindings.md#commands-with-special-behavior).

### Choose what notifies you

Turn on **Notification schedule and keywords** in **Settings → Labs → Ping** first; it's off by default on each server. Your choices then follow you to every computer you sign in on where it's on. Set them on web or desktop.

- **Mute a conversation**: right-click it and choose **Mute and hide**, or pick **Nothing** from its bell. It stops notifying you and counting as unread, its row is dimmed, and mentions of you still show a number. What you had already muted on a computer is added the first time you open Ping there.
- **Pause notifications**: use the bell above your conversations, or **Settings → General**. Pick a time or **Custom time…**. The bell then shows when the pause ends, and its menu has **Resume notifications**.
- **Schedule**: in **Settings → General**, choose the days, hours and time zone in which Ping may notify you. Outside them, mentions and direct messages wait as unread.
- **Keywords**: also in **Settings → General**. A message with one of your words in a channel you're in is highlighted and notifies you like a mention. Words match whole, in upper or lower case. Keywords don't add to the count for confidential messages and aren't listed under **Activity**.

A mute, a pause, the schedule and Do Not Disturb also keep an invitation to a huddle from ringing. Reminders and failed scheduled messages still reach you during a pause, outside the schedule and from muted conversations, but not during Do Not Disturb.

### Link previews

Turn on **Link previews** under **Settings → Labs → Ping** to see a page's title, description and picture under a message that links to it. Up to three links in a message get one; links in code don't.

The computer you're connected to visits the page, so the site sees that computer's internet address and roughly when a message with the link was shown, but not who you are. Everyone's own computer does this for the messages they see. Pages on private networks are never visited.

- To hide the previews of a message you sent, for everyone, choose **Hide link previews** from its menu, or the **×** on one of them. **Show link previews** brings them back. It works from the computer you sent the message from.
- To stop them for yourself, turn off **Show link previews** in **Settings → Ping**.

### Summaries

Turn on **Summaries** under **Settings → Labs → Ping**, then choose **Summarize** at the top of a channel, direct message or thread, or type `/summarize` for the whole conversation. Pick what's unread or the last 1 to 30 days.

The messages are sent to the provider and model that write text such as thread titles, which you choose in **Settings → Threads**. The dialog names them before you start, and the messages go to no other provider: if that one can't run, the summary says why instead. If Codex can't run the chosen model on your account, it uses its own default and the summary names the model that wrote it. The model gets no tools, and providers that can't run without tools say so instead. Each point links to the messages it comes from. Leaving the conversation stops a summary that's still being written. Only you see the summary: it isn't posted or saved.

Confidential messages never get previews or summaries.

### Optional Ping controls on web and desktop

Turn on the features you need in **Settings → Labs → Ping**. Custom emoji, channel permissions and restoring channels require an updated Team Relay.

- **Channel controls**. Open **Channel details**. Channel admins can limit new posts or mentions of everyone to admins. Members can still reply in threads. Org admins can archive a channel or select **Restore channel** in an archived one.
- **Custom emoji**. Org admins can add, replace and remove images under **Ping → Org admin → Custom emoji**. Use a PNG, JPEG, GIF or WebP up to 256 KiB. Everyone can search the emoji picker by name, type `:shortcode:` or react with it.
- **Incoming webhooks**. In **Channel details**, choose **Manage incoming webhooks → Create webhook**. Copy the secret URL while it is visible. Anyone with it can post through your account to that channel. Send a JSON POST such as `{"text":"Build complete"}`. Simple Slack header, section, context and divider blocks are supported, with text as the fallback. Ping converts Slack links, bold and strikethrough and truncates long posts to the bot message limit. Messages start with **Webhook**. Keep this computer and its Team Relay tunnel on. This menu only lists URLs created on this computer. Check it to see when each URL was used or to revoke it. Replacing this computer’s Ping key invalidates all its webhook URLs.
- **More message actions**. A bot can offer buttons. Choosing one sends a signed reply to the bot in that thread. Each button lists who chose it. You can choose a button again. These buttons cannot approve a tool request.
- **Slash commands**. Type `/` in a channel or standard DM with a bot to see its commands. Choose one, add arguments and send. If several bots offer the same command, pick the bot by name. Built-in commands take precedence. The bot receives a mention with the command. A new top-level command in a channel starts a bot thread when mention wake-ups are enabled. A reply or DM continues the conversation.

To register commands or offer buttons, have the bot end its Ping post with a separate line like the second line below. Enable the corresponding switches on the bot's host and the reader's server. The latest command list from that bot in the conversation replaces its earlier list. Send `"commands":[]` to clear it. Omit `commands` to leave it unchanged.

```text
Which report should I prepare?
ping:{"buttons":[{"id":"weekly","label":"Weekly report"}],"commands":[{"name":"report","args":"period","help":"Prepare a report"}]}
```

### Search and people on web and desktop

Turn on **Settings → Labs → Ping → Search filters**. Press **Cmd/Ctrl+F** in Ping to search. Pick a filter or type it, for example `deploy from:@"Alice Lee" in:#release has:link`. Select a suggestion to complete a name. Remove a chip to clear that filter.

- Use `on:2026-12-10` for a day in your time zone. `after:` and `before:` exclude the dates you enter.
- Combine `has:file`, `has:link`, `has:reaction` and `is:thread` (replies). These filters check up to 200 candidate messages per page. Choose **Search older** to continue, even if a page has no matches. **Newer results** takes you back. When a full page falls in one second, search may skip other messages from that second. Confidential messages stay out of search.
- Choose **People** to find a coworker, open a profile or start a DM. **Files** searches file names when **Files and links** is also on.
- Press **Cmd/Ctrl+Alt+K** in Ping for the quick switcher. Type a conversation, person or view, use the arrow keys and press Enter. Escape closes it. The app-wide **Cmd/Ctrl+K** palette also finds Ping conversations.

Turn on **People directory** independently in the same Labs group. Open **People directory** in the Ping sidebar to filter by shared department or title. Guests see people they share channels with. If TruSphere cards are unavailable, you can still look up Ping names.

### Activity and followed threads

On web and desktop, turn on **Activity** or **Threads** under **Settings → Labs → Ping**. Each replaces its old sidebar shortcut. Open either from Ping or use **Jump to Activity** or **Jump to Threads** in the command palette. Choose **Back to chat** to return.

- **Activity** collects mentions, reactions to your messages, thread replies and channel invitations. Filter by **Mentions**, **Threads**, **Reactions** or **Apps** (bots). **All** also includes due reminders when Later is on. Open an item to read it, use the envelope to change its read status, or choose **Mark all read** across all filters.
- **Threads** puts unread replies first. Open a thread to reply. You follow threads you start, reply to or are mentioned in. Use **Follow thread** or **Unfollow thread** in a message menu or the bell in the thread. Your choice overrides automatic following. Reply alerts respect the conversation’s notification setting.

Both views cover the last 30 days and exclude confidential messages. Choose **Load older** at the bottom to see more. Each Activity filter searches the full 30 days. Read status and follow choices sync across computers. The first time you open Threads, existing replies count as read. Choose **Mark all read** in Threads to catch up again. Opening a channel only marks replies that also appeared in the channel. Opening a thread or replying catches you up in that thread.

### Later, drafts and scheduled messages

On web and desktop, turn these on separately in **Settings → Labs → Ping**.

- **Later** replaces Saved. Choose **Save for later** or **Remind me** from a message’s menu. In **Later**, add a personal to-do, choose a reminder, mark it done, archive it, reopen it or remove it. Reminders appear anywhere in The Hub and use your desktop notification settings. Removing a reminder keeps the item.
- **Synced drafts** keeps channel, standard DM and thread drafts across sessions and computers. Open **Drafts & sent → Drafts** and select the conversation to resume, or choose **Discard**. If another computer changes the draft, your edit stays on this device even after a reload. Send it, choose **Replace synced draft**, or **Discard local copy** to return to the synced version. Confidential drafts stay in this session. When you save a confidential message, Ping syncs only an encrypted reference to the conversation and message, without the text. Confidential messages cannot be scheduled or given reminders.
- **Scheduled messages** adds a menu beside Send. Choose a preset or a local date and time. The computer you scheduled on sends the message. If offline, it sends when it reconnects. On that computer, use **Drafts & sent → Scheduled** to edit, send now, cancel or see a failure. Opening an edit holds delivery. If you leave without saving, the saved version resumes within two minutes. Ping retries temporary storage rejections for up to an hour. You can cancel while it waits. You can remove a message if the sending computer is no longer linked. **Sent** includes messages from this session and scheduled messages delivered in the last 24 hours. A message sent at least a minute late is marked **Sent late**.
- With **Slash commands** and **Later**, try `/remind me check the plan tomorrow at 9am`. With **Scheduled messages** too, replace `me` with a picked person or a channel you’ve joined to schedule a message there.

## Huddles

A huddle is a call in a channel or standard DM. They need a relay that supports them. On an older one, starting a huddle says they aren't available yet. Turn them on for a computer under **Settings → Labs → Ping → Huddles**, then:

- Choose the headphones in a conversation's header to start a huddle or join the one that is running, or type `/huddle` there. The header and the sidebar show who is in it. Every member can join, also in a channel where only admins post.
- Mute, turn your camera on, or share your screen from the huddle's panel. Muting stops the sound from being sent. Two people can share a screen at once, without its sound.
- **Invite people** rings them, and they choose **Join** or **Decline**. Someone who isn't in the channel is added to it first, and can then read its messages.
- Choose your microphone, your speaker and noise reduction under **Huddle sound settings**. Not every browser can choose a speaker.
- **Show in a small window** keeps the huddle above your other apps. Browsers without picture-in-picture for pages don't offer it.

The huddle starts with a message in the conversation, and that message's thread is the huddle's chat. When the huddle ends, the thread or the message says how long it was and who joined. In a channel where you may not post, a huddle you start has no message or thread.

You stay in the huddle while the relay is away for a moment. It ends for you when this computer signs out of Ping, or gets another key or relay, and when someone removes you from the channel.

Up to **6 people** fit. Everyone sends their sound and video to everyone else, so with six people and everything on, each uploads about 5 Mbps. More people would need a media server, which Ping doesn't have.

**Some networks can't connect.** Sound and video go straight from one person to the other, and no server passes them on when that isn't possible. Some company networks, VPNs and mobile carriers block it. The panel then names who you can't hear and offers **Try again**; another network, such as a phone's hotspot, often works. To connect, the others in the huddle and the public servers that look up your address (Google's and Cloudflare's) see your IP address. The relay passes on how to connect in encrypted form, and doesn't store it.

Huddles aren't on the mobile apps, in confidential messages or in shared threads. There is no background blur.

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

In a conversation, long-press a message to react, reply, forward, copy or save it. **Reply** quotes the message. **Reply in thread** keeps the answers under it, in channels and direct messages, and on the main app swiping a message to the right does the same. Confidential messages have no threads. Muted and pinned conversations, saved messages and reminders stay on that phone. The main app's notifications also follow the mutes, pause, schedule and keywords you [set on a computer](#choose-what-notifies-you).

Google sign-in, both binding the key and starting a compliance session, runs in a browser. In the desktop app, open the same server in T3 Code on the web (see [Remote access](./remote-access.md)) and sign in there. The key belongs to the server, so it applies to the desktop app as well. A compliance session stays in the browser where you started it.
