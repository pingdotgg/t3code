# Teams and Discord bridge

The bridge posts run outcomes and input-request status for specific T3 Code threads. Approved channel members can type `t3 status` or `t3 latest` as plain messages in the configured channel. The bridge posts replies in the same configured destination. Everyone who can read that channel can see the status and replies.

## Set up an environment

1. On the selected environment's host, create `teams-discord-bridge.json` in its T3 Code state directory. On Unix, the server account must own the file and its permissions must be private, such as `0600`. On Windows, grant access to the server account using file ACLs.
2. Configure either or both service objects below. Use explicit T3 Code thread IDs and Discord user IDs or Microsoft Entra user object IDs. Use a private destination channel whose members are allowed to see those threads' status.
3. In Settings → Plugins for that environment, install **Teams and Discord bridge** and enable it. The account needs environment maintenance and terminal operation permissions.

Disable the plugin before editing or rotating credentials, then enable it to load the new file. Disable or remove the plugin to stop its worker thread and outstanding requests. The configuration stays on the host so reinstalling can reuse it. Delete the file and revoke the provider credentials to decommission the bridge.

### Discord

Create a Discord bot and enable **Message Content Intent** for reading commands. Give it only **View Channel**, **Read Message History**, and **Send Messages** in the configured channel.

```json
{
  "discord": {
    "token": "REPLACE_WITH_BOT_TOKEN",
    "channelId": "123456789012345678",
    "userIds": ["123456789012345679"],
    "threadIds": ["REPLACE_WITH_T3_THREAD_ID"]
  }
}
```

### Microsoft Teams

Use an Entra application with `ChannelMessage.Read.Group` resource-specific consent granted through a Teams app installed in the target team. For outbound posts, create a Teams Workflows incoming webhook that accepts requests from anyone holding its URL and posts to the same team and channel. Keep that URL private. The app reads top-level channel posts, so enter commands as new posts. [Microsoft Graph channel messages](https://learn.microsoft.com/en-us/graph/api/channel-list-messages) · [Teams Workflows webhooks](https://support.microsoft.com/en-us/workflows/send-messages-in-teams-using-incoming-webhooks)

```json
{
  "teams": {
    "tenantId": "00000000-0000-0000-0000-000000000001",
    "clientId": "00000000-0000-0000-0000-000000000002",
    "clientSecret": "REPLACE_WITH_ENTRA_APP_SECRET",
    "teamId": "00000000-0000-0000-0000-000000000003",
    "channelId": "19:REPLACE_WITH_TEAMS_CHANNEL_ID@thread.tacv2",
    "userIds": ["00000000-0000-0000-0000-000000000004"],
    "threadIds": ["REPLACE_WITH_T3_THREAD_ID"],
    "workflowUrl": "https://REPLACE_WITH_WORKFLOW_HOST.logic.azure.com/REPLACE_WITH_SIGNED_PATH"
  }
}
```

## Delivery

The bridge subscribes to live milestones while enabled. Each channel worker polls the newest 25 messages every 10 seconds when idle and handles up to three commands per poll. Commands expire after 90 seconds and are deduplicated while the worker runs. Delivery is best-effort. A busy channel can move a command past the polling window, and the bridge skips events published while disabled or during a restart. Replies contain fixed status text. They carry no transcript, user input, credentials, thread title, or agent output.

## Package and lifecycle

The catalog and local install use the same `contributes.automation` entry. A local install copies the manifest and self-contained `.mjs` entrypoint into the selected environment. Server builds embed catalog workers. The worker runs under the server account, receives only its state directory and redacted milestones for the thread IDs it subscribes to, and exits when the plugin is disabled. Install workers from publishers you trust with terminal access to your environment.
