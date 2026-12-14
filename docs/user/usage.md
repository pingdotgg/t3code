# Usage and limits

Track token usage, cache hit rates, estimated API-equivalent costs, and pooled subscription quotas across all connected environments.

- **Open Usage**: Click **Usage** in the sidebar, press `mod+u` (web/desktop outside terminals), or pick **Usage** on mobile.
- **Quick shortcuts** (web/desktop on Usage): `C` (Cost), `T` (Tokens), `L` (Limits), `mod+Shift+1/2/3/4` (24h / 7d / 30d / 90d), `Esc` (back).

## Understand your usage

Usage aggregates history across Codex, Claude Code, Grok Build, OpenCode, Antigravity, Pi, and Muse Code from your selected environments. Estimates reflect API-equivalent rates (not your subscription bill); **Premium** shows Fast/Ultrafast surcharge, and **Other** shows unsplit provider-reported costs.

- **Usage access** lets T3 Code read local history for the agents you allow. On desktop and web, **Limits** shows available balances even if another agent still needs permission. Open **Cost** or **Tokens** to answer pending requests. You can change your answer in **Settings → Providers → Usage access**. Grok Build, OpenCode Go, and Antigravity limits, Claude reset credits, and matching Claude limits to your account read the agent's sign-in, so they also wait for this permission.
- **Retention**: Servers keep scanned usage history for **92 days** by default (preserving Claude history after Claude's 30-day cleanup). Change `usageHistoryRetentionDays` in `<t3-home>/userdata/settings.json` (e.g. `365` or `"unlimited"`; views show up to 90 days).
- **Legacy Grok Build ACP**: Usage history stays visible for instances previously granted usage access.
- **Custom data directories**: Honors `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`, `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`, `OPENCODE_DATA_DIR`, `ANTIGRAVITY_DATA_DIR`, and `XDG_DATA_HOME` (Muse). Use absolute or `~/` paths. Set `T3CODE_HOST_ID` to pin a container's host identity.
- **Exclusions**: Codex and Claude Code 2.0.63+ text-generation runs (titles, commits, PR text, review guides) are not included.

## Custom model prices and filtering

- In **Usage → Cost** or **Tokens**, use the environment and provider filters to choose which history to include. Open the environment menu and select **Model prices** to set prices per million tokens or map a model alias to another model. You can also click **Set price** on an unpriced model.
- **Filter models**: Add `usageModelFilter` to `<t3-home>/userdata/settings.json` (applied before **Map to**):

```json
{
  "usageModelFilter": {
    "include": [{ "provider": "claude", "model": "orbit-1" }, { "model": "orbit-2" }],
    "exclude": [{ "model": "drift-9" }]
  }
}
```

## Subscription limits

On desktop and web, **Usage → Limits** shows all connected environments together. Each account has one row with its balances and reset times. Filters in **Cost** and **Tokens** do not affect this view.

- If several machines report the same account, T3 Code shows the latest reading once and names the machine that supplied it. Separate workspaces stay separate, even when they share an email.
- A **locked** balance becomes usable when the other limit clears. Its own refill can happen at a different time. **Last reported** means the reset time has passed. Refresh to get the current balance.
- To see how much quota you have used, turn on **Settings → General → Display → Show usage consumed**.
- Select **Use reset** beside a banked Codex or Claude credit and confirm to spend it. Claude resets are unavailable on macOS Keychain logins.
- **In chat**: Run `/usage-limits` in the composer to view the current model's snapshot without running the agent, or enable **Settings → Appearance → Thread details → Usage limits** (web/desktop). Drag the grip at an item's left edge to move it on the thread details card.
- **Provider notes**:
  - **OpenCode**: OpenCode 2 servers with usage reporting show Go allowances and Console budgets for the connected workspace. Local servers can also report Go usage from a Go API key (`OPENCODE_API_KEY`).
  - **Grok Build**: Reports monthly Auto + API quotas via `CURSOR_AUTH_TOKEN` or default-endpoint sign-in/`CURSOR_API_KEY`.
  - **Antigravity**: Google sign-ins report 5-hour and weekly limits through `agy usage` (Antigravity 1.5.22 or newer). Gemini has its own limits. Claude and GPT share a separate allowance. T3 Code matches the account across machines when each reports the same email. Without an email, the account can appear more than once.
  - **Muse Code**: Reports session/weekly limits after running in a thread (not persisted across restarts).
  - Pure API-key accounts generally do not report subscription limits.
- **Mobile widget**: Add the **Subscription usage** widget on iOS or Android to monitor Codex and Claude quotas from your home screen.

## Connect a CLIProxyAPI hub

Open **Settings → Providers → Usage providers → Add hub**, choose the environment, and enter the hub URL and management key. Pools Codex, Claude, and Grok accounts under **Usage → Limits** (including Codex **Use reset**). Configure the provider's endpoint to the same URL if you want threads to display that hub's limits.

## Connect an HTTP quota source

Open **Settings → Providers → Usage providers → Add HTTP source** with a GET endpoint (and optional bearer token) returning:

```json
{
  "version": 1,
  "accounts": [
    {
      "id": "primary",
      "label": "My coding plan",
      "providerInstanceId": "work-codex",
      "windows": [
        {
          "id": "monthly",
          "kind": "monthly",
          "label": "Monthly budget",
          "usedPercent": 35,
          "resetsAt": "2026-12-01T00:00:00Z"
        }
      ]
    }
  ]
}
```

`kind` is `session`, `weekly`, `monthly`, or `other`. Setting `providerInstanceId` binds the quota windows to that instance's thread details card.

## Automatic failover across accounts

When you have multiple provider instances (for example, several subscriptions or API accounts), you can configure the server to continue a usage-limited thread on the next available account automatically—even when no client is connected.

Add `usageLimitFailover` to `<t3-home>/userdata/settings.json` (changes reload automatically):

```json
{
  "usageLimitFailover": {
    "enabled": true,
    "waitForReset": true,
    "pools": [
      {
        "name": "claude",
        "members": [
          { "instanceId": "claude-a", "model": "claude-sonnet-4-6" },
          { "instanceId": "claude-b", "model": "claude-sonnet-4-6" }
        ]
      },
      {
        "name": "codex",
        "members": [
          { "instanceId": "codex-a", "model": "gpt-5.4" },
          { "instanceId": "codex-b", "model": "gpt-5.4" }
        ]
      }
    ]
  }
}
```

- **Selection order**: When a run hits a usage limit, the server tries other usable members of the same pool first (picking the one with the most remaining usage when known, otherwise listed order), then walks the remaining pools in circular order.
- **Same-home resume and handoff**: Switching between instances that share a provider home resumes natively; switching across drivers hands off context automatically and releases any held queue.
- **When every account is spent**: With `waitForReset: true` (the default), the server schedules the thread to resume on the account with the earliest reset time a provider reported, and posts a notice on the thread timeline. An account that failed without reporting a reset, such as an API account with no credit left, is skipped for a while (1 hour, or 6 hours for a spent balance or quota) and is never waited on. If no account reports a reset, the thread stays failed and the server tries again when a skipped account's time is up.
- **What counts as a usage limit**: A spent subscription allowance, a spent credit balance or quota, and an HTTP 429 reported as the error's code. A crash, a timeout, or a per-minute throttle message does not switch accounts.
- **What it leaves alone**: A thread you stopped, a snoozed, archived or settled thread, a subagent thread (limit recovery resumes those), a thread on an instance listed in no pool, and a failure older than 24 hours.
- **Missed failures**: The server re-checks failed threads every two minutes, so a limit that landed during a restart is still picked up.
- **Queued messages**: After a switch, messages you queued behind the limit are sent, as when you press Resume.
- **A mistake in the file**: A pool or member that does not parse is dropped; the rest of the settings file still loads.
