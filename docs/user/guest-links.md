# Guest links

Share a single thread with a teammate in their browser—no account required. Guests see messages and agent activity stream live. By default, any message they send waits for your approval before running.

## Prerequisites and sharing

- Enable **Settings → Labs → Guest links** on the host machine (turning it off pauses all active guest links on that machine).
- Link the host to [T3 Connect](./remote-access.md) and keep it online while the guest uses the link.

1. Open the thread's menu (or command palette / mobile long-press) and choose **Share with guest**.
2. Pick the link's options, then create it:
   - **Expires in**: 1 hour, 24 hours (default), 7 days, or 30 days.
   - **Guests**: how many browsers can join (1–10, default 1). Each guest enters their own name, and you see who sent each message.
   - **Token budget** (optional, required for automatic sending): a whole number of tokens. Once the thread has used this many tokens since the link was created, guests can no longer send messages.
   - **Send guest messages automatically** (off by default, needs a token budget): guest messages run right away, without your review, in the thread's current permission mode. Only turn this on for people you trust with that mode.
3. Send the copied link to the people you chose.
4. Unless messages are sent automatically, guest messages appear at the end of the thread (**Request** in the sidebar). Choose **Send** to run as a normal turn (in the thread's current permission mode—review text and files first) or **Dismiss**.

Choose **Stop sharing** anytime to revoke immediately. Archiving the thread, generating a new link, or unlinking T3 Connect also ends the link.

## What guests can see and attach

- **Visible**: Thread messages, files, agent replies, images, reasoning, plans, questions, and command output. Anything the agent printed is visible—only share threads you're comfortable exposing.
- **Restricted**: No diffs, file browser, model switching, forking, reverting, or answering approvals/questions.
- **Attachments**: Up to 4 files (10 MB total) per message (PNG, JPEG, GIF, WebP images + other files), up to 20 MB total across pending unapproved messages. Dismissing or ending the link deletes pending files.
