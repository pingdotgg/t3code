# Usage and limits

Track token usage, cache hit rates, estimated API-equivalent costs, and pooled subscription quotas across all connected environments.

- **Open Usage**: Click **Usage** in the sidebar, press `mod+u` (web/desktop outside terminals), or pick **Usage** on mobile.
- **Quick shortcuts** (web/desktop on Usage): `C` (Cost), `T` (Tokens), `L` (Limits), `mod+Shift+1/2/3/4` (24h / 7d / 30d / 90d), `Esc` (back).

## Understand your usage

Usage aggregates history across Codex, Claude Code, Grok Build, OpenCode, Antigravity, Pi, and Muse Code from your selected environments. Estimates reflect API-equivalent rates (not your subscription bill); **Premium** shows Fast/Ultrafast surcharge, and **Other** shows unsplit provider-reported costs.

- **Usage access**: T3 Code reads an agent's local history only for agents you have turned on and allowed. The first time you open Usage, it asks which agents to include; change your answer per agent in **Settings → Providers → Usage access** (web/desktop). Grok Build, OpenCode Go, and Antigravity limits, Claude reset credits, and matching Claude limits to your account read the agent's sign-in, so they also wait for this permission.
- **History**: Usage keeps recorded totals without an expiration date. Collection starts with history the providers can still supply. The underlying transcript scan cache keeps 92 days by default. Its `usageHistoryRetentionDays` setting is independent of the saved history.
- **Legacy Grok Build ACP**: Usage history stays visible for instances previously granted usage access.
- **Custom data directories**: Honors `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `GROK_HOME`, `PI_CODING_AGENT_DIR` / `PI_CODING_AGENT_SESSION_DIR`, `OPENCODE_DATA_DIR`, `ANTIGRAVITY_DATA_DIR`, and `XDG_DATA_HOME` (Muse). Use absolute or `~/` paths. Set `T3CODE_HOST_ID` to pin a container's host identity.
- **Exclusions**: Codex and Claude Code 2.0.63+ text-generation runs (titles, commits, PR text, review guides) are not included.

## Historical reports and subscriptions

Open **Usage → Usage calculation** and choose **API cost**, **Subscription**, or **Tokens**. **Last year**, **All time**, and **Custom** ranges read the saved history, so they include usage whose transcripts are gone. In **Custom**, pick inclusive start and end dates, or choose **All history**. Above the historical chart, choose **Line** to see usage per day or hour (web and desktop) or **Cumulative** to see the running total. The model breakdown opens with a bar of each model's share, grouped by provider.

Choose **Subscription → Monthly payments** to enter the amount actually paid per provider and calendar month in USD. Choose the payment environment to use the same ledger from different clients. Payments stay on that environment and are available to sessions with permission to edit its settings. An empty amount is unknown. Zero records a free month. **Full payments for the included months** counts each affected provider-month once across machines. **Subscription cost for the period** includes the fraction of the calendar month selected. Each day’s cost is allocated by the provider’s token usage across models and environments, and the model breakdown shows each model's attributed cost and cost per million tokens. Days with no recorded tokens appear as **No attributable usage**.

**Settings → Connections → Environments → Usage synchronization** shows where a copy was saved and when. Choose **Synchronize now** on a connected environment with an eligible destination to request a copy immediately. Clients copy usage among connected environments they can maintain and read diagnostics from. A server with a full-access link can also pull its peer’s archive while no client is open. The latest saved copy remains available when its source is offline. A machine that disconnects before a copy completes can reconcile when it reconnects.

## Inspect one thread

On web and desktop, the thread details card shows an estimated cost for the thread and its
subagents. Select it to open the usage breakdown. You can hide it in **Settings → Appearance →
Thread details**.

You can also choose **View usage** in a thread's menu, or in the menu beside a
subagent in the work log or Lineage. The **Tasks & usage** side panel combines the thread
and its subagents, including descendants on connected environments. Forks and side chats
are separate. Expand a row to inspect its tasks, or open **View tasks** to start there.
The progress count describes reported steps; different agents' lists can overlap.

Usage comes from recorded turns. Missing provider reports, unavailable children, and limits on
large families are marked as partial. Input includes cache tokens, and output includes reasoning.
Extra provider usage that may overlap child turns is flagged; its token counts are not displayed
or included in the totals.

Cost is an estimate at standard API rates for turns with one reported model. Missing cache
breakdowns are treated as uncached input. Mixed or unknown models and turns whose aggregate
cannot establish the context pricing tier stay unpriced. This estimate
can differ from Usage's transcript-based history and does not represent a subscription charge.
Subscription limits are account-wide across threads and devices. Providers do not report how
much of a subscription's quota an individual thread consumed.

## Custom model prices and filtering

- **Custom prices & model mapping**: Open the environment dropdown on **Usage → Model prices** (or click **Set price** on an unpriced model) to set USD per million input/output/cache tokens, or set **Map to** to merge a preview/alias model ID into a target model's totals.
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

**Usage → Limits** pools subscription quotas per provider across connected environments and hubs (deduplicating the same account signed in on multiple machines). Choose **Weekly chart** to compare recorded quota use with the pace that would use the allowance by its reset. Dots mark recorded readings. When there’s no reading from the start of the cycle, the line connects 0% at the start to the first reading.

- **In chat**: Run `/usage-limits` in the composer to view the current model's snapshot without running the agent, or enable **Settings → Appearance → Thread details → Usage limits** (web/desktop). Drag the grip at an item's left edge to move it on the thread details card.
- **Reset credits**: Click an account segment/row to inspect plan details and redeem banked Codex/Claude reset credits via **Use reset** (Claude resets unavailable on macOS Keychain logins).
- **Provider notes**:
  - **OpenCode**: OpenCode 2 servers with usage reporting show Go allowances and Console budgets for the connected workspace. Local servers can also report Go usage from a Go API key (`OPENCODE_API_KEY`).
  - **Grok Build**: Reports monthly Auto + API quotas via `CURSOR_AUTH_TOKEN` or default-endpoint sign-in/`CURSOR_API_KEY`.
  - **Antigravity**: Google sign-ins report the Gemini and Claude/GPT 5-hour and weekly limits through `agy usage`, which needs Antigravity 1.5.22 or newer. The same Google account is not matched across environments, so it can appear once per environment.
  - **Muse Code**: Reports session and weekly limits after running in a thread.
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
