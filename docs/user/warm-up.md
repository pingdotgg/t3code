# Provider warm-up

Warm up selected provider accounts with a remembered plain-text prompt (`ping` by default) directly from **Settings → Warm-up**, from **Usage**, or via the command palette. Warm-up runs one-shot requests directly against each chosen account without creating chat threads or falling back to other accounts.

## Pool setup and default models

Add any configured provider account to the warm-up pool (including multiple accounts for the same provider). When adding an account, T3 Code pre-selects its fast/small text-generation default model when available in that account's live model list, falling back to the account's default or first available model. You can change any row's model from its dropdown.

Your warm-up prompt and pool entries are stored on the server environment, so they survive restarts and stay in sync across web, desktop, and remote clients.

## Sending and selection

- Check the accounts you want to warm up, or use **Select all** and **Deselect all**.
- Select **Send now** to send the remembered prompt to the checked supported entries.
- Each row shows live status (`idle`, `running`, `succeeded`, or `failed`), the last run and last success timestamps, and any error message.
- Only one warm-up request can run per row at a time; triggering **Send now** again while a row is running leaves it untouched.

## Startup and 5-hour scheduling

Each row has two independent background toggles handled by the server scheduler even when no UI window is open:

- **On daemon start**: Runs after server startup recovery unless the row already succeeded within the last 5 hours.
- **Every 5 hours**: Tracks its own schedule per account. Every successful run (manual, startup, or scheduled) sets that row's next run to 5 hours after completion without resetting other rows.
- When a startup or 5-hour scheduled run fails, T3 Code preserves the previous last-success timestamp, records the error, and retries with bounded backoff (5, 15, 30, then 60 minutes) rather than waiting 5 hours.

## Unsupported providers and profiles

Warm-up uses each driver's direct one-shot text generation path and never falls back to another account or provider:

- Supported: Codex, Claude, Antigravity (runs in an isolated temporary profile without loading global hooks, MCP servers, or plugins while reusing the account's auth and credentials), Cursor, OpenCode (1.x and 2.x), Pi, Muse Code, and ACP Registry agents.
- Unsupported: `fx` and `kiro` do not currently support one-shot text generation and appear disabled in the pool.
- Unauthenticated Antigravity accounts must sign in before they can run warm-up requests, and any unavailable account shows the reason directly on the row.
