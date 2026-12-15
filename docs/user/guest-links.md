# Guest links

Share a single live thread with a teammate in their browser. They can follow messages and agent activity without a T3 account. You both see the same thread.

## Prerequisites and sharing

- Enable **Settings → Labs → Guest links** on the host machine (turning it off pauses all active guest links on that machine).
- Link the host to [T3 Connect](./remote-access.md) and keep it online while the guest uses the link.

1. Open the thread's menu (or command palette / mobile long-press) and choose **Share with guest**.
2. Choose how much access to give this guest.
3. Choose **Create link** and send it privately to one person. The first browser to join gets access. The link expires 24 hours after creation.

| Access                         | What the guest can do                                                                                               |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| **View only**                  | Follow the thread without sending messages or uploading files.                                                      |
| **Require approval** (default) | Send you a request. Review the message and its files at the end of the thread, then choose **Send** or **Dismiss**. |
| **Trusted guest**              | Send messages and files straight to the agent. If the agent is busy, the message joins the queue.                   |

Only choose **Trusted guest** for someone you trust to run the agent with this thread’s permissions. Their requests can change files, run commands and use your provider allowance. You need permission to run the agent to create a trusted link. The guest still can’t approve the agent’s requests.

In a trusted link, choose **Skills** or type `$` or `/` in the message box. Pick a skill to add its `$name` to your message, then send it. The list comes from the agent and workspace running the shared thread. It includes enabled skills you can invoke there, even when you open the link on a different device.

Choose **Stop sharing** to revoke access immediately. To change access, create a new link. This ends the previous link. Links created before this update still require approval. Archiving the thread or unlinking T3 Connect also ends the link.

## If sharing is missing

Open **Settings → Labs** for the machine that hosts the thread and turn on **Guest links**. Sign in to T3 Connect if prompted. Creating links requires permission to manage access and read the thread. A managed policy can also disable sharing.

If you can create a link but can’t choose its access level, update both the app you’re using and the host. Older versions require approval for each message.

## What guests can see and attach

- **Visible**: Thread messages, files, agent replies, images, reasoning, plans, questions, and command output. Anything the agent printed is visible—only share threads you're comfortable exposing.
- **Restricted**: No diffs, file browser, model switching, forking, reverting, or answering approvals/questions.
- **Attachments**: Up to 4 files (10 MB total) per message (PNG, JPEG, GIF, WebP images + other files), up to 20 MB total across pending unapproved messages. Dismissing or ending the link deletes pending files.
