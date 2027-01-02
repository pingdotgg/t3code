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

Use `/usage-limits` for the current model. Pure API keys rarely report quotas. Antigravity can count the same Google account once per environment. It hides Claude and GPT limits until you use some of them. To always see them, turn on **Other models** in the **…** menu next to Antigravity. **Use reset** spends banked Codex or Claude reset credits where supported.

## Connect a CLIProxyAPI hub

Open **Settings → Providers → Usage sources → Add source → CLIProxyAPI hub** (**Add usage source** on mobile), choose the environment, and enter the hub URL and management key. Pools Codex, Claude, and Grok accounts under **Usage → Limits** (including Codex **Use reset**). Configure the provider's endpoint to the same URL if you want threads to display that hub's limits.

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

### Include tokens and costs

An HTTP source can add an optional `usageHistory` field alongside `version` and `accounts`. For example, this response reports one request with no quota windows.

```json
{
  "version": 1,
  "accounts": [],
  "usageHistory": {
    "datasetId": "example-gateway/work",
    "records": [
      {
        "timestampMs": 1796169600000,
        "model": "example-model",
        "sessionId": "session-1",
        "totals": {
          "uncachedInputTokens": 100,
          "cachedInputTokens": 50,
          "cacheCreationTokens": 0,
          "outputTokens": 20,
          "reasoningTokens": 5
        },
        "costUsd": 0.002
      }
    ]
  }
}
```

The Tokens and Cost views group these records under **HTTP**. Use Unix milliseconds and non-negative token counts. Output includes reasoning tokens. Omit `costUsd` to use model pricing. A reported zero means the request was free. Custom prices still take precedence.

Each refresh replaces the snapshot, including on failure or removal. Include every record once, up to 5,000 records and 1 MiB for the entire response. For larger histories, group by session, model and time interval before sending. Use the same stable, globally unique `datasetId` on machines reporting the same data and different IDs for independent feeds. Keep IDs opaque and omit prompts and credentials. Do not also report requests already counted by a built-in reader.
