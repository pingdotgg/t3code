# Guest links

Share a live thread with one or more guests. Guests see messages and agent activity without an account, and you approve each message they send before it runs.

## Prerequisites and sharing

- Enable **Settings → Labs → Guest links** on the host machine (turning it off pauses all active guest links on that machine).
- Link the host to [T3 Connect](./remote-access.md) and keep it online while the guest uses the link.

1. Open the thread's menu (or command palette / mobile long-press) and choose **Share with guest**.
2. Set the **Guest limit** (default **1**) or choose **No limit**, then create and copy the link. Send the same link to everyone you want to invite. The link expires after 24 hours.
3. Guest messages appear at the end of the thread (**Request** in the sidebar). Choose **Send** to run as a normal turn (in the thread's current permission mode—review text and files first) or **Dismiss**. Only you and the sender see a pending request. Once you send it, everyone in the thread sees the message and the guest's name.

If **Guest limit** and **No limit** are missing, you can still create a link for one guest. Update the host server to invite multiple guests with the same link.

For group links, the thread shows how many guests have joined since you created the link. Leaving doesn’t free a spot. Guests can return in the same session without taking another spot. Joining from another device or after clearing cookies uses a new spot.

Choose **Stop sharing** anytime to revoke immediately. Archiving the thread, generating a new link, or unlinking T3 Connect also ends the link.

## What guests can see and attach

- **Visible**: Thread messages, files, agent replies, images, reasoning, plans, questions, and command output. Anything the agent printed is visible—only share threads you're comfortable exposing.
- **Restricted**: No diffs, file browser, model switching, forking, reverting, or answering approvals/questions.
- **Attachments**: Up to 4 files (10 MB total) per message (PNG, JPEG, GIF, WebP images + other files), up to 20 MB total across pending unapproved messages. Dismissing or ending the link deletes pending files.
