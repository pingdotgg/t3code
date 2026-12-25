# Connectors

Connect a service to T4 once and every agent on that machine can use it: Claude,
Codex, and Antigravity. Add one in **Settings → Connectors**
with the service's MCP server URL. Services publish these in their docs, for
example `https://mcp.linear.app/mcp`.

- **Sign-in:** choose **Sign in with browser** for services that sign you in on
  their own page, such as Linear and Notion. T4 opens that page and saves the
  connector when you finish there. Choose **API key or token** for servers that
  take a key in a header. Most use `Authorization` with the value
  `Bearer <your key>`.
- **Browser sign-in returns to your T4.** The service sends your browser back to
  the address you use to reach this machine, and some services accept only
  `https` addresses or `localhost`. If the service refuses the sign-in, connect
  from the desktop app on that machine or over T3 Connect, or use an API key. A
  service that only signs in apps it has approved in advance needs an API key
  too.
- **Signed out?** A connector that says the service signed T4 out needs you to
  choose **Edit**, then **Sign in** again.
- **Saving checks it works.** T4 connects and lists the server's tools before it
  saves, so a wrong URL or key shows up right away. The key stays on the machine
  running T4 and is never shown again.
- **Or connect from a chat.** Ask for something a service covers, such as
  "What's on my calendar tomorrow?" If it isn't connected yet, the agent shows a
  **Connect** button in the chat and carries on once you've signed in.
- **Agents find tools by searching.** Agents search your connectors when they
  need a service, so adding many connectors doesn't slow down every chat. If an
  agent says it can't reach a service you've connected, ask it to search
  connectors.
- **Tools change?** Refresh a connector to pick up tools the service added. A
  connector that stops answering or rejects its key shows **Not working** with
  the reason.

## Google

Choose **Connect Google** and sign in with your Google account. Agents can then
search and read Gmail, write drafts, send mail, list and create Calendar events,
find and read Drive files, create Docs, and look up Contacts. Google returns you
to a T4 page that asks you to confirm which T4 should get the sign-in; continue
only if you just started connecting Google. To switch accounts or fix a
connection marked **Not working**, choose **Reconnect**. Removing the connector
deletes its saved access from your T4. You can also revoke it from your Google
Account's security settings.

## What agents may do

Agents act as your connected account. They can read by themselves, and T4 asks
you before they change anything, in every permission mode, including full access.
With Google, drafts, new documents and events without guests don't ask, because
only you see them. Email and invitations always do.

The question appears in the chat and shows who it goes to and all it says. If you
decline, nothing happens and the agent is told not to try another way. You can
answer Claude and Codex from any device. For other agents, T4 keeps the request
in the chat and does it itself once you approve in a browser or the desktop app.

Under each connector in **Settings → Connectors**, choose what agents can do:

- **Read, and ask before changes** is the default. For Google it's **Read and
  draft, and ask before sending**.
- **Only read** keeps agents from changing anything.
- **Everything, without asking** suits services where a wrong change is easy to
  undo.

The menu beside it sets which projects can use the connector. Teammates' agents
can read it too, so turn it off for projects you share if it holds private mail.
What their agents want to send waits in their chat for you.

Apps outside T4 that work through it, such as Claude Desktop, can read but can't
make changes T4 would ask about, because T4 can't show you the question there.

These rules stop mistakes and most tricks, such as an email that tells an agent
to forward your mail. They aren't a wall against an agent that sets out to get
around them: with full access it can run any command on the machine T4 runs on,
or start a chat in another project. Teammates you made admins can answer in your
chats too.

## Muse personal agent

Open **Muse** from the web or desktop sidebar, or from **Settings → Muse**
on mobile. Choose **New Thread** and give it a title to start a separate Muse
conversation on that environment. The Muse worker picks up queued messages
asynchronously. T4 shows its progress and opens Muse for approvals when the
worker includes an approval link.

To connect the worker, open **Settings → Connectors → Muse bridge** on web or
desktop. On mobile, the token controls are on **Settings → Muse**. Choose
**Generate** and copy the token when it appears. **Regenerate** replaces the
worker's token. **Revoke** removes its access.
