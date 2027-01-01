# OpenCode

Choose **Set up** on Welcome or **Settings → Providers → OpenCode** to install OpenCode 2 on the host. Its free models need no account. To use your own subscription or API key, sign in under **Settings → Providers → OpenCode**. You can also install 2.0.18+ yourself (`npm install -g @opencode/cli`) and run `opencode auth login`. Version 1.14.19+ has limited support. **Don't run both versions together.** Version 2 converts the shared database, so T3 Code doesn't install it on a computer with OpenCode 1 data. The updater doesn't switch major versions.

## Local or external server

- **Managed local server** (default): Leave **Server URL** empty. Uses your configured password, `OPENCODE_SERVER_PASSWORD`, or a generated password.
- **External server**: Set **Server URL** and password in provider settings (does not forward local `OPENCODE_SERVER_PASSWORD`).
- **Updating a local service**: When **Server URL** points to a local OpenCode background service (using its exact host/port—`127.0.0.1` for `0.0.0.0`, `[::1]` for `[::]`, not `localhost`), T3 Code upgrades the CLI and restarts the service (interrupting active turns; configure service env vars with `opencode service set env <name> <value>`). Other external servers must be restarted manually.

## Approvals and compaction

**Allow for workspace** applies to all sessions sharing it. Prefer **Allow once** on shared servers. Auto behaves like Supervised.

Use `/compact` manually. Background compaction can use tokens even for unused summaries. On 2.3.1+ change **Settings → Labs → Background compaction** and restart the managed server. Configure external servers directly.

T3 Code passes unparseable `OPENCODE_CONFIG_CONTENT` (such as an unquoted `{env:CONFIG}`) through unchanged. Background compaction can then stay on with Labs off. Set `compaction.background` to `false` in OpenCode to disable it.

Restart external servers yourself and refresh provider status after updates or credential changes.
