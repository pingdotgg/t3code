# OpenCode

On the host install OpenCode 2.0.18+ (`npm install -g @opencode/cli`), run `opencode auth login` and enable **Settings → Providers → OpenCode**. Version 1.14.19+ has limited support. **Don't run both versions together.** Version 2 converts the shared database. The updater doesn't switch major versions.

## Agents

On OpenCode 2, choose which of your primary agents runs the thread from the model options, next to **Reasoning**. You can switch agents between turns. Without a choice, T3 Code uses OpenCode's `default_agent`. **Plan mode** always runs OpenCode's plan agent and returns to your agent when you turn it off.

## Local or external server

- **Managed local server** (default): Leave **Server URL** empty. Uses your configured password, `OPENCODE_SERVER_PASSWORD`, or a generated password.
- **External server**: Set **Server URL** and password in provider settings (does not forward local `OPENCODE_SERVER_PASSWORD`).
- **Updating a local service**: When **Server URL** points to a local OpenCode background service (using its exact host/port—`127.0.0.1` for `0.0.0.0`, `[::1]` for `[::]`, not `localhost`), T3 Code upgrades the CLI and restarts the service (interrupting active turns; configure service env vars with `opencode service set env <name> <value>`). Other external servers must be restarted manually.

## Approvals and compaction

**Allow for workspace** applies to all sessions sharing it. Prefer **Allow once** on shared servers. Auto behaves like Supervised.

Use `/compact` manually. Background compaction can use tokens even for unused summaries. On 2.3.1+ change **Settings → Labs → Background compaction** and restart the managed server. Configure external servers directly.

T3 Code passes unparseable `OPENCODE_CONFIG_CONTENT` (such as an unquoted `{env:CONFIG}`) through unchanged. Background compaction can then stay on with Labs off. Set `compaction.background` to `false` in OpenCode to disable it.

Restart external servers yourself and refresh provider status after updates or credential changes.
