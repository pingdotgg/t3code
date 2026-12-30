# Guest links

Share a single thread with a teammate in their browser—no account required. Guests see messages and agent activity stream live, and any message they send waits for your approval before running.

## Prerequisites and sharing

- Enable **Settings → Labs → Guest links** on the host machine (turning it off pauses all active guest links on that machine).
- Link the host to [T3 Connect](./remote-access.md) and keep it online while the guest uses the link.

1. Open the thread's menu (or command palette / mobile long-press) and choose **Share → Share with guest…**. When it is the only way to share, it shows without the **Share** step.
2. Send the copied link to one person (works in one browser and expires after 24 hours).
3. Guest messages appear at the end of the thread (**Request** in the sidebar). Choose **Send** to run as a normal turn (in the thread's current permission mode—review text and files first) or **Dismiss**.

Choose **Stop sharing** in the thread anytime to revoke immediately. To see every shared thread, open **Settings → Sharing & access** and pick the machine (on mobile, one list covers every machine the filter shows). **Shared threads** lists each link that has not expired, used or not, and when it ends, with its own **Stop sharing** (on mobile, tap the thread). Archiving the thread, generating a new link, or unlinking T3 Connect also ends the link.

## What guests can see and attach

- **Visible**: Thread messages, files, agent replies, images, reasoning, plans, questions, and command output. Anything the agent printed is visible—only share threads you're comfortable exposing.
- **Restricted**: No diffs, file browser, model switching, forking, reverting, or answering approvals/questions. Threads that read [personal Slack](./personal-slack.md) messages (and forks of them) cannot be shared with guests.
- **Attachments**: Up to 4 files (10 MB total) per message (PNG, JPEG, GIF, WebP images + other files), up to 20 MB total across pending unapproved messages. Dismissing or ending the link deletes pending files.
