# Guest links

Share one live thread with a teammate in their browser. They can join without an account. You choose how long the link lasts and whether the guest can view, propose messages or start agent turns.

## Prerequisites and sharing

- Enable **Settings → Labs → Guest links** on the host machine (turning it off pauses all active guest links on that machine).
- Link the host to [T3 Connect](./remote-access.md) and keep it online while the guest uses the link.

1. Open the thread's menu (or command palette / mobile long-press) and choose **Share with guest**.
2. Choose an access level and a duration, then create the link. The defaults are **Review each message** and 24 hours. Enter a whole number of minutes, hours or days between 1 minute and 30 days. The clock starts at creation.
3. Check the expiry and send the link privately to one trusted person. The first browser to join gets the selected access. Joining late leaves only the remaining time.

Creating a new link ends the previous one. Existing links keep their original expiry and permissions after an upgrade. Older hosts offer only the modes and duration they support.

## Choose what guests can do

- **View only** lets guests follow the conversation without sending messages or files.
- **Review each message** shows each proposal under **Request**. Review the text and files, then choose **Send** to start a turn in the thread's current permission mode or **Dismiss** to discard it.
- **Direct chat** lets a trusted guest start a turn without waiting for you to click **Send**. Their messages and attachments go directly to the agent and can use your provider quota. You still handle tool approvals and questions. You need permission to run the thread and must switch it to [Supervised](./permission-modes.md) before creating the link.

- **Full access** lets the guest instruct the agent to run commands and edit files with your permissions, including outside the project if the agent can reach them. Share only with someone you trust. Set the thread to [Full access](./permission-modes.md) before choosing **Create full access link**. If you just changed permissions in the composer, send a message to apply them first. The provider or administrator may still require confirmation.

Direct chat needs Supervised and a Full access link needs Full access. Changing the thread mode pauses messages from a mismatched link. The guest can retry after the correct mode is restored and the thread is idle. A busy thread, queued work or a pending approval blocks direct messages. These messages never wait in the queue.

Choose **Stop sharing** to revoke access. A running turn continues after revocation or expiry. Stop it separately if needed. Archiving the thread, creating a replacement link or unlinking T3 Connect also ends the link.

## Names and messages

The thread shows the guest name as a sender label. New messages go to the agent without an automatic name or sender prefix. Guest messages beginning with a slash are quoted as text to keep them from running as commands. Earlier messages and any names typed into the conversation stay in its history.

## What guests can see and attach

- **Visible**: Thread messages, files, agent replies, images, reasoning, plans, questions, and command output. Anything the agent printed is visible—only share threads you're comfortable exposing.
- **Restricted**: No diffs, file browser, model switching, forking, reverting, or answering approvals/questions.
- **Attachments**: Up to 4 files (10 MB total) per message (PNG, JPEG, GIF, WebP images + other files), up to 20 MB total across pending unapproved messages. Dismissing or ending the link deletes pending files.
