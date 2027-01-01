# OpenCode

On the host install OpenCode 2.0.18+ (`npm install -g @opencode/cli`), run `opencode auth login` and enable **Settings → Providers → OpenCode**. Version 1.14.19+ has limited support. **Don't run both versions together.** Version 2 converts the shared database. The updater doesn't switch major versions.

## Local or external server

- **Managed local server** (default): Leave **Server URL** empty. Uses your configured password, `OPENCODE_SERVER_PASSWORD`, or a generated password.
- **External server**: Set **Server URL** and password in provider settings (does not forward local `OPENCODE_SERVER_PASSWORD`).
- **Updating a local service**: When **Server URL** points to a local OpenCode background service (using its exact host/port—`127.0.0.1` for `0.0.0.0`, `[::1]` for `[::]`, not `localhost`), T3 Code upgrades the CLI and restarts the service (interrupting active turns; configure service env vars with `opencode service set env <name> <value>`). Other external servers must be restarted manually.

## Approvals and compaction

**Approvals** follow [permission modes](./permission-modes.md). By default, reading `.env` or `.env.local` asks for approval in restricted modes. Reading `.env.example` is allowed. **Allow for workspace** applies across all OpenCode sessions sharing that workspace. Use **Allow once** on shared servers.

Use `/compact` manually. Background compaction can use tokens even for unused summaries. On 2.3.1+ change **Settings → Labs → Background compaction** and restart the managed server. Configure external servers directly.

T3 Code passes unparseable `OPENCODE_CONFIG_CONTENT` (such as an unquoted `{env:CONFIG}`) through unchanged. Background compaction can then stay on with Labs off. Set `compaction.background` to `false` in OpenCode to disable it.

Restart external servers yourself and refresh provider status after updates or credential changes.

## Auto permissions

Choose **Auto** to use OpenCode’s native permission defaults and configuration on the machine running the agent. OpenCode evaluates its own user, project and agent rules. Its defaults may allow shell commands, network requests and file changes without a prompt. Use **Supervised** for approval prompts when opening an unfamiliar repository.

AK Code keeps Plan mode, managed limits and disabled tools in force. On OpenCode 2, changing modes updates the loaded session and running subagents. An approval already on screen still needs a decision.

For example, add these rules to your OpenCode 2 user configuration to allow listing files, ask before a push, and deny recursive forced deletion.

```json
{
  "permissions": [
    { "action": "shell", "resource": "ls *", "effect": "allow" },
    { "action": "shell", "resource": "git push *", "effect": "ask" },
    { "action": "shell", "resource": "rm -rf *", "effect": "deny" }
  ]
}
```

On OpenCode 1.x, use `"permission": { "bash": { "ls *": "allow", "git push *": "ask", "rm -rf *": "deny" } }`.
