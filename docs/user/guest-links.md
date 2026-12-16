# Guest links

Share one live thread with someone in their browser. They can join without a T3 account. Check the thread for sensitive information first. Every guest can see the conversation history, attachments, agent reasoning, plans, questions, and command output.

## Share a thread

1. Link the machine that hosts the thread to [T3 Connect](./remote-access.md) and keep it online.
2. On web, desktop, or mobile, open **Settings → Labs**. Turn on **Guest links** for that machine.
3. Choose **Share with guest** in the thread menu or command palette. On mobile, press and hold the thread to open its menu.
4. Choose a permission and select **Create link**.
5. Send the link privately to one person. The first browser to join gets access. The guest enters a name and can return in the same browser.

## Choose a permission

| Permission                     | What the guest can do                                                                                                                                                                                                                  |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **View only**                  | Follow the thread without sending messages or uploading files.                                                                                                                                                                         |
| **Require approval** (default) | Propose messages and files. Review each one at the end of the thread and choose **Send** or **Dismiss**.                                                                                                                               |
| **Trusted guest**              | Send messages and files directly to the agent. Messages join the queue while the agent is busy.                                                                                                                                        |
| **Full access**                | Send directly, answer questions and approval requests, view file diffs, stop runs, and manage the queue. The guest can edit their own queued messages and change the model, model options, permissions, and plan mode where available. |

With **Full access**, expand a file change in the thread and choose **Open diff** to see the recorded edits.

Choose **Trusted guest** or **Full access** only for someone you trust to direct the agent on your machine. Their requests can change files, run commands, and use your provider allowance. The link gives them no access to other threads, settings, the terminal, or the file browser.

Creating a guest link requires permission to manage access and read the thread. Direct messaging also requires permission to run the agent. **Full access** also requires permission to read files. If an option is missing, check the host's managed policy and update both the app and the host.

## Send messages and files

With **Trusted guest** or **Full access**, choose **Skills** or type `$` or `/` in the message box. Pick a skill to insert its `$name`. The list comes from the shared thread's current provider and workspace.

Inline messages can contain up to 120,000 characters. For **Require approval** and **Trusted guest**, the line that identifies the guest counts toward this limit. Pasting 32 KiB or more of text, or enough to exceed the limit, attaches a text file. To paste as text instead, press **Ctrl+Shift+V** or **Cmd+Shift+V** on Mac. The inline limit still applies.

You can attach PNG, JPEG, GIF, and WebP images and other nonempty files.

- **Require approval** and **Trusted guest** allow up to 4 files totaling 10 MiB per message. Files awaiting approval can total up to 20 MiB. Dismissing a message or ending the link deletes its pending files.
- **Full access** allows up to 100 files totaling 256 MiB per message. Each image can be up to 10 MiB, with 80 MiB for all images combined. Each other file can be up to 50 MiB.

## Change or end access

New links have no expiration date. Older links keep their original expiration.

Choose **Stop sharing** to revoke a link permanently. Archiving or deleting the thread also ends access. To change permissions, send or dismiss any waiting messages and create a new link. This ends the previous link.

Turning off **Guest links** in **Settings → Labs** blocks existing links on that machine until you turn it back on. Guests can then reopen links that are still valid.
