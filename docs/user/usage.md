# Usage and limits

Open **Usage** (`mod+u`) and enable **Show in Usage** for each provider you want scanned under **Settings → Providers**. This allows reading local history and, for some providers, sign-in data. Costs estimate API prices and can differ from your bill. `/wrapped` shows your year.

Scanned history defaults to 92 days. Change `usageHistoryRetentionDays` in `userdata/settings.json`. Views cover up to 90 days.

## Read usage from the CLI

Run these commands on the machine hosting your T3 Code server. Each prints one JSON object for the running local environment. Use `--base-dir /path/to/t3-home` or `T3CODE_HOME` to select another local server.

```sh
t3 usage limits
t3 usage tokens
t3 usage cost --since 2026-09-01 --until 2026-09-26
```

`limits` reads cached quotas, counts duplicate accounts once, and reports remaining percentages, reset times, and when each account was checked. HTTP quotas appear under `quotaSources`. Check `notices` for failed readings. The command never refreshes providers or spends reset credits.

Dates are inclusive UTC. Check `unpricedRecords` for missing prices and `accessRequests` for providers awaiting permission.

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

**Usage → Limits** pools subscription quotas per provider across connected environments and hubs (deduplicating the same account signed in on multiple machines).

Use `/usage-limits` for the current model. Pure API keys rarely report quotas. Antigravity can count the same Google account once per environment. **Use reset** spends banked Codex or Claude reset credits where supported.

- **Out of usage**: New threads start on the **Fallback model** (**Settings → Threads**) when the default model's account is out of usage. To move threads between several accounts as their usage runs out, put those accounts in a placement profile (**Settings → Profiles**) and pick the profile in the model picker. New threads start on the first account in profile order, and skip an account only when it would reach its switch point within the hour with one more thread. When an account's remaining allowance would not cover the next usage reading and a compaction at its current pace, the profile moves running threads onto another provider (or compacts the last thread in place before a weekly limit so it switches cheaply once the limit is hit); when the next account is on the same provider instance, running threads run all the way to the limit and move on failure. If the limit resets within half an hour, the thread waits on its account instead and resumes on its own at the reset; stopping the thread cancels that resume. A profile also moves a thread whose model its provider cannot route, such as a gateway account that was disabled, and skips that account for ten minutes before trying it again. An account a provider refused comes back as soon as its next usage reading shows room, so a gateway pool with other members left is not skipped until the refused member resets. A subagent in a profile moves the same way, and the thread that started it hears only its final result.
- **Several environments**: With more than one environment selected, **Settings → Profiles** shows the profiles and rules of all of them as one list and saves each change to every one. If two environments have a different profile or rule for the same thing, the list shows one of them, and saving gives it to both.
- **Claude API keys**: A key behind a CLIProxy usage source shows its prepaid credit, such as **Credit · $4.00 of $5.00**. Profiles move threads off the key before the credit runs out. The monthly API credit of a Max, Ultra or Team plan doesn't pay for Claude Code, so it shows **not for Claude Code** and profiles skip that key for Claude Code threads.
- **Account rules**: To keep part of an account for yourself, add it under **Settings → Profiles → Rules** and set a **5-hour minimum** or **Weekly minimum**, or a **Credit minimum** for a Claude API key with prepaid credit. An account that can't have a rule stays in the **Add account** menu with the reason, such as not being in a profile. Before the account falls below its minimum, threads in a profile compact and move to the next account. If no other account is free, they pause and resume when the limit resets, or sooner if you lower the minimum. A compaction that already runs may finish, so an account can end slightly below its minimum. Pick the model itself instead of a profile to use the part you kept. Turn on **Schedule banked reset** to redeem one of the account's banked resets once its weekly limit runs out, or 30 seconds before the reset expires, while T3 Code runs. Running out of the 5-hour limit alone never uses one. Turn on **Auto-start 5-hour window** to have T3 Code send a tiny request as soon as a 5-hour window ends. The next window then counts from that moment instead of from your next message, so its reset comes sooner. Linked environments send one request between them. The request also starts the weekly window if none is running.

## Connect a CLIProxyAPI hub

Open **Settings → Providers → Usage sources → Add source → CLIProxyAPI hub** (**Add usage source** on mobile), choose the environment, and enter the hub URL and management key. Codex, Claude, and Grok accounts appear under **Usage → Limits**. Select an eligible Codex or Claude account to redeem a banked reset. Configure the provider's endpoint to the same URL if you want threads to display that hub's limits.

If Claude threads run through the hub, also [set it up to keep Claude's prompt cache](./providers-claude.md#openrouter-and-local-routers).

## Connect an HTTP quota source

Open **Settings → Providers → Usage sources → Add source → HTTP quota source** (**Add usage source** on mobile) with a GET endpoint (and optional bearer token) returning:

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
