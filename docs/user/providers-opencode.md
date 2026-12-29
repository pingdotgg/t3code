# OpenCode

Run OpenCode **1.14.19+** or **OpenCode 2.0.18+** in T3 Code. Install and authenticate OpenCode on the server machine, then enable it in **Settings → Providers** (see [provider setup](./install.md#providers)).

## OpenCode 1.x vs. 2.x

T3 Code detects your installed version automatically. OpenCode 1.x has **Limited support**.

- OpenCode 2 ships as a separate package (`@opencode/cli`, e.g. `npm install -g @opencode/cli`). T3 Code's update button upgrades your installed package without switching 1.x to 2.x.
- When you steer an active turn in OpenCode 2, T3 asks OpenCode to move blocking shell commands and eligible Code Mode scripts to the background. OpenCode can then read your message while the work continues. Queuing a message leaves the work in the foreground.
- Do not run 1.x and 2.x side by side on the same machine—OpenCode 2 converts the shared database on first run. Existing 1.x threads continue on 2.x.

## Local or external server

- **Managed local server** (default): Leave **Server URL** empty. Uses your configured password, `OPENCODE_SERVER_PASSWORD`, or a generated password.
- **External server**: Set **Server URL** and password in provider settings (does not forward local `OPENCODE_SERVER_PASSWORD`).
- **Updating a local service**: When **Server URL** points to a local OpenCode background service (using its exact host/port—`127.0.0.1` for `0.0.0.0`, `[::1]` for `[::]`, not `localhost`), T3 Code upgrades the CLI and restarts the service (interrupting active turns; configure service env vars with `opencode service set env <name> <value>`). Other external servers must be restarted manually.

## Import existing sessions

The [Welcome page](./welcome-page.md#projects-and-conversation-import) can import sessions you started in OpenCode 2.

- Leave **Server URL** empty. If you keep OpenCode's database elsewhere, set `XDG_DATA_HOME` or `OPENCODE_DB` in the provider's environment.
- OpenCode 1 sessions can be imported once OpenCode 2 has converted them.
- Archived sessions, `/btw` side threads and undone messages are left out. Undoing a message in OpenCode after the import does not remove it from the thread.
- Claude Code sessions that only OpenCode ran are left out while the project has OpenCode sessions to import.
- If a session's worktree is gone, T3 Code asks you to [choose a folder](./thread-sidebar.md#move-a-thread-on-the-same-machine) when you send a message.

## Compaction, approvals, and catalog refresh

- **Compaction**: Send `/compact` manually, or configure `compaction` (`auto`, `buffer`, `keep.tokens`) in `opencode.json` on OpenCode 2.
- **Background compaction**: Turn on **Settings → Labs → Background compaction** to prepare a summary before the context fills up. Preparing a summary uses tokens even if you never need it.
  - On OpenCode 1.x, T3 Code prepares the summary in a copy of the session.
  - On OpenCode 2.3.1+, OpenCode prepares the summary itself. The switch takes effect the next time T3 Code starts the OpenCode server. It leaves running sessions alone and respects `compaction.background: false` and `compaction.auto: false`. If you set **Server URL**, configure background compaction on that server instead.
    - If T3 Code can't parse `OPENCODE_CONFIG_CONTENT`, for example because it contains an unquoted `{env:CONFIG}` substitution, it passes the value to OpenCode unchanged. Background compaction can stay on even with Labs off. To disable it, set `compaction.background` to `false` in OpenCode's configuration.
  - On OpenCode 2.1.4 through 2.3.0, only OpenCode's experimental `background_compaction` flag controls this feature. Earlier 2.x versions lack it. Upgrade to 2.3.1 or later to use the Labs switch.
- **Approvals**: Follows [permission modes](./permission-modes.md); **Auto** behaves like **Supervised**. Reading `.env` / `.env.local` asks for approval in restricted modes (`.env.example` is allowed). **Allow for workspace** applies across all OpenCode sessions sharing that workspace—use **Allow once** on shared servers.
- **Refreshing provider status**: After upgrading OpenCode outside T3 Code or changing credentials or config, select **Refresh provider status** (web/desktop) or pull down on **Settings → Providers** (mobile). This lets T3 Code detect the new version and settings. Local helper caches clear after 30 seconds of inactivity. External servers may need a restart. Project-specific models in `opencode.json` load when opening that project's model picker.
