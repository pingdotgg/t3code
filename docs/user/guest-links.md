# Guest links

Share a single thread with a teammate in their browser—no account required. Guests see messages and agent activity stream live, and any message they send waits for your approval before running.

## Prerequisites and sharing

- Enable **Settings → Labs → Guest links** on the host machine (turning it off pauses all active guest links on that machine).
- Link the host to [T3 Connect](./remote-access.md) and keep it online while the guest uses the link.

1. Open the thread's menu (or command palette / mobile long-press) and choose **Share with guest**.
2. Send the copied link to one person (works in one browser and expires after 24 hours).
3. Guest messages appear at the end of the thread (**Request** in the sidebar). Choose **Send** to run as a normal turn (in the thread's current permission mode—review text and files first) or **Dismiss**.

## Stop sharing

Choose **Stop sharing** anytime to revoke a link immediately, also before a guest joins. It is in the shared thread and in **Share with guest**.

To see every shared thread on a machine, open **Settings → Sharing & access → Shared threads** (on mobile: **Settings → Environments**, then the machine). Each one has its own **Stop sharing**. The list shows only links that have not expired, including invitations that no guest has used. An expired link leaves the list by itself. It stays on its thread with the guest's messages, and you can clear it there with **Stop sharing** or replace it with a new link.

A machine on an older T3 Code version does not fill this list. To stop one of its links, open the shared thread and choose **Stop sharing** there.

Archiving the thread, generating a new link, or unlinking T3 Connect also ends the link.

## What guests can see and attach

- **Visible**: Thread messages, files, agent replies, images, reasoning, plans, questions, and command output. Anything the agent printed is visible—only share threads you're comfortable exposing.
- **Restricted**: No diffs, file browser, model switching, forking, reverting, or answering approvals/questions.
- **Attachments**: Up to 4 files (10 MB total) per message (PNG, JPEG, GIF, WebP images + other files), up to 20 MB total across pending unapproved messages. Dismissing or ending the link deletes pending files.
