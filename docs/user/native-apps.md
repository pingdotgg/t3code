# Native apps on Linux

You can let local agents in a T4 project ask to open **KCalc** or show a **plain-text note** in Zenity on your desktop. Access starts off. Each request needs your approval on the host, even if you're using T4 from another device.

1. Open **T4 Native Apps** from the application launcher on the Linux computer running T4.
2. Choose **Allow a new action**, select the project or company, then choose one action. Check the project ID before allowing requests.
3. Start a new thread in that project. For example, ask the agent to open KCalc or show a short checklist as a native note.
4. Review the project, agent, thread and proposed action on the desktop. A note shows its full text. Check **Allow this action once** and choose **Allow once**, or decline.

Use **Stop** to close the app T4 opened. To withdraw access, open **T4 Native Apps** and choose **Revoke** for that project and action. Revoking also closes a pending review or active window. Only one request can run at a time, and it expires after five minutes.

The agent receives a completion or refusal, without seeing your screen, calculations or other windows. Notes are limited to 4,000 characters. The tool doesn't accept commands, file paths to open or keystrokes. Agents with independent full access to the computer can still use other operating system tools.

If a window doesn't appear, check that T4 runs in your signed-in graphical session. The host needs Zenity and SQLite's command-line tool for setup, plus KCalc for the calculator action. Use an active local thread outside plan mode. Linked and external agents can't request these actions. If the host is headless, complete the step manually.
