# Usage and limits

Open **Usage** from the sidebar or the command palette, or press `mod+u` on web and
desktop when the terminal is not focused. Press it again to close Usage. Customize **Usage: Toggle** in
**Settings → Keybindings**. When several providers report limits, hover over or
focus **Usage** to see the tightest current limit for each. Open the button to
compare their windows. When only one provider reports a limit, the button shows
a meter once that limit has 25% or less left.

On mobile, choose **Usage** in the workspace navigation.

## Understand your usage

**Usage** combines Codex, Claude Code, Grok Build, OpenCode, Antigravity, Pi, Muse Code, and Cursor history
from your connected environments. It shows token use, cache savings, model breakdowns, and estimated API-equivalent
cost, split by token type and by speed. These estimates are not your subscription bill.
**Premium** is what Fast and Ultrafast requests cost above standard rates. Cost that cannot be
split, such as a provider-reported cost for a model without public rates, shows as **Other**.
Select a model under **Breakdown** to see its trend, cache hit rate, and cost per million tokens.

On web and desktop, the seven-day view can use daily buckets or a rolling 168-hour
window. Switching to hourly includes the same time of day seven days ago, so its totals
can differ from the calendar-day view.

Totals depend on the history available on each server. Grok turns without a saved completed-turn
record are missing from the totals.
Text generation (thread titles, commit messages, PR text, branch names and review guides) is not in
the totals for Codex or Claude Code 2.0.63 and newer, because those runs save no session history.

The server keeps scanned usage history for 92 days by default. Claude Code deletes its own
transcripts after 30 days, so for older Claude usage this history is the only record left. To keep
it longer, set `usageHistoryRetentionDays` in `<T3 home>/userdata/settings.json` to a number of days
such as `365`, or to `"unlimited"`. Usage views still show at most 90 days. Lowering the value
prunes older history on the next refresh, and raising it again does not bring pruned history back.
While `settings.json` cannot be read, nothing is pruned.

OpenCode reads its SQLite database and older JSON history. Antigravity reads local conversation
databases, including the default T3-managed profile. Set `OPENCODE_DATA_DIR` or
`ANTIGRAVITY_DATA_DIR` on the server to read a different data directory. Separate multiple
paths with commas.

Cursor reads account usage from Cursor's API for the account you signed in with in T3 or set as
`CURSOR_API_KEY`. This includes headless T3 sessions and desktop usage across machines; the same
account counts once across connected environments. T3 does not estimate missing tokens from
conversation text.

Usage includes each configured account's history, including disabled accounts. Custom homes follow
the account's home setting or its `CODEX_HOME`, `CLAUDE_CONFIG_DIR`, or `GROK_HOME` environment
variable. Pi reads `~/.pi/agent/sessions`, or the `sessions` directory under
`PI_CODING_AGENT_DIR`. Set `PI_CODING_AGENT_SESSION_DIR` to read a different session directory.
To include sessions saved through `--session-dir` or Pi's `sessionDir` setting, set this environment
variable to the same directory. Pi includes recorded tool and summary costs under `Tools/summaries`.
Muse Code reads native session history, including child sessions, from the home reported by the
configured Muse CLI. Its environment settings, including `XDG_DATA_HOME`, apply. Models without
known prices still contribute tokens and appear as unpriced; set custom prices to estimate their cost.
Use absolute paths or `~/` paths in the account's environment settings; relative environment paths
depend on each project's working directory and cannot be reliably discovered by Usage. Accounts
sharing a history directory count once.

The server saves its first hostname in `<T3 home>/usage-host-id`, so a recreated container keeps
its usage identity when T3 home is persisted. Set `T3CODE_HOST_ID` to choose the identity
explicitly.

When your app and server support different providers, usage totals may cover only the providers
your app understands. Update the app to include newly supported providers.

On web and desktop, use the environment dropdown to filter costs, tokens, and limits. All
environments are selected by default. The dropdown shows which environments are still scanning;
results appear as each one responds, and figures still updating are dimmed. Cursor shows its last
saved totals first, then updates them when Cursor's API responds.

If recent work is missing or a new model shows no cost, refresh to rescan session history and
update model pricing.

## Scheduled task groups

On web and desktop, **Scheduled task groups** lists each group of scheduled tasks (see
[Group scheduled tasks](thread-sidebar.md#group-scheduled-tasks)) with its runs, failed runs,
usage-limited runs and estimated cost for the selected period and environments. A failed run is
one that could not start, or whose chat failed or stopped for a reason other than a usage limit
or your **Stop**. The cost counts the tokens of each run's own turns at the same model prices as
the rest of **Usage**; work a run hands to other chats counts there instead. Runs with a turn that
has no token counts or no known price are listed as unpriced. Environments running an older
T3.CodeShip are named and left out.

## Set custom model prices

On web or desktop, open the environment dropdown on **Usage**, then choose **Model prices** to add,
edit, or reset a model's estimated price. **Apply to** starts with your current Usage filter;
choose all environments or select individual destinations. Enter the exact model ID and USD
rates per million input and output tokens. You can enter any model ID, including models
without public pricing. When a model on **Usage** has no known price, select it under
**Breakdown** and choose **Set price** to open this table with that model added.

Cache read and cache write rates are optional and use the input rate when blank. Enter `0` for
tokens that are free. Saved prices replace automatic pricing for all of that environment's
history and are shared with clients connected to it. When environments have different prices,
cells show **Mixed**. Edit rates directly in the table, then choose **Save changes** to apply all
edited rows. Untouched cells keep each environment's rate. Select one environment to inspect its
prices. **Reset to automatic** marks a model's override for removal when you save; you can undo
it before saving.

To count one model as another, such as a preview model under its released name, enter the target
model ID under **Map to**. The mapped model no longer appears on **Usage**: its tokens and cost
move to the target model and use the target's price. Clear **Map to** or reset the row to show
the model on its own again.

Each destination reports whether the change saved. Offline or unavailable environments are
marked **Not saved**. Reconnect them and choose **Retry failed saves** to finish the same change
without writing again to environments that already saved. Changes are not queued after you close
the dialog.

## Show only some models

To count only some models, or to leave some out, add `usageModelFilter` to the server's
`settings.json` in its `userdata` directory, such as `~/.t3/userdata/settings.json`:

```json
{
  "usageModelFilter": {
    "include": [{ "provider": "claude", "model": "orbit-1" }, { "model": "orbit-2" }],
    "exclude": [{ "model": "drift-9" }]
  }
}
```

`include` keeps only the listed models and `exclude` leaves the listed models out. `provider` is
one of `claude`, `codex`, `cursor`, `grok`, `opencode`, `antigravity`, `pi`, or `muse`; omit it
to match a model ID from any provider. Use the model ID that Usage shows without **Map to**, such
as a provider-prefixed ID for Pi. Filters apply before **Map to**, so a model you leave out is not
counted under its mapped name. Usage applies each environment's own filter. Remove the setting to
show every model again.

If the setting is invalid, Usage ignores it and shows every model, and the next save of any other
setting removes it from `settings.json`.

## Use your Claude API credits

Claude Max, Ultra and Team plans include API credits that expire each billing cycle without
rolling over. Max grants $100 and Ultra $200 monthly. Team grants $20 per Standard seat and
$100 per Premium seat, pooled up to $500. Use the amount and expiry shown in your Console org,
including any partial first-cycle grant.

On claude.ai, open **Settings → Billing → API credits** (Team owners use **Organization settings
→ Billing**) and link a Console organization. Keep auto-reload off and use an organization with
only granted credit, so a missed estimate still cannot reach a card. Each plan links to one
organization, and each organization receives credits from one plan.

In **Settings → Providers & models** on web or desktop, open your existing Claude subscription account and fill in its **API credits key**, **Monthly API credit grant (USD)** and **API credit cycle end**. **Use included API credits** is enabled by default, so you do not need a separate account or extra toggle. Keys stay in the server's secret store. Existing separate pay-per-use Claude API credit accounts are consolidated automatically into their linked Claude subscription accounts on startup. CodeShip never claims credits, creates keys or enables auto-reload.

CodeShip's Claude Agent SDK runs can spend these credits with an API key. The credits also cover `claude -p` with that key, but do not cover interactive Claude Code or extra usage. Codex stays plan-only because ChatGPT subscriber API credits do not cover Codex, including API-key runs. Codex and Antigravity have no pay-per-use billing, so CodeShip never uses their subscriber credits beyond the plan.
See [Claude's credit coverage](https://support.claude.com/en/articles/17154008) and
[OpenAI's credit coverage](https://help.openai.com/en/articles/20001626-api-credits-benefit-for-eligible-chatgpt-subscriptions).

CodeShip spends each Claude account's subscription windows and included monthly API credits in expiry order: subscription plan windows that reset sooner run first, and once plan windows are limited (or when a monthly API credit grant expires sooner than remaining plan windows), turns automatically spend that account's included API credits across regular chats, Auto, account switching at usage limits, scheduled tasks and delegation. Turn off **Use included API credits** on an account to pause spending its API credits without disabling its subscription login.

CodeShip stops spending an account's API credits once its estimated spend this cycle reaches the grant less a 10% safety margin, even while Anthropic still accepts calls, and does not use those credits again until the next cycle. Usage shows **Grant used: stopped by CodeShip**. Spend that cannot be fully estimated, such as a model without a price or incomplete history, counts as spent. Raising the grant lifts the stop when the estimate is back under the new cap.

When Anthropic reports that the credit balance is too low, the account's API credits stay blocked until its next monthly cycle or a successful call. After credits arrive early, **Check API credit** runs a tiny billable request when that credit is next in expiry order; it does not run for an account CodeShip stopped at its grant. When a failed call reports a payment or charge instead, CodeShip turns off **Use included API credits** for that account (leaving its subscription plan enabled) and shows why. Turn off auto-reload in Console billing, turn **Use included API credits** back on, then use **Check API credit** to lift the stop. Restarting CodeShip or signing in again does not clear a spent balance.

## API credits on Usage

In **Usage**, choose **Cost** or **Tokens** to see **Claude API credits**. It shows one row per Claude account with configured API credits, including its grant, spend this cycle, estimated remaining credit, expiry and state: **Has balance**, **Paused** or **Spent**, plus a collapsible **Not linked** block with setup steps for Claude plans without API credits configured. Each connected environment reports its own configured accounts.

The page and agent capabilities use the same figures. Spend is estimated with model prices from the tokens of the Claude sessions that ran on API credits in the current cycle, plus auxiliary generation and explicit credit checks. Subscription plan turns and API-credit turns share the same Claude account and history folder, and CodeShip's launch journal counts only API-credit sessions against the grant. Missing prices or incomplete history are marked and stop API credit spending.

Other Claude usage on the machine, such as `claude` in a terminal, counts against an account's API credit grant only while one of its API-credit CodeShip sessions is open, because CodeShip cannot tell whose it is. These estimates cannot see the key used in a terminal at other times, in other apps or on other machines, so give each organization's key to one CodeShip machine and use it only there. Each Claude account needs its own API credits key.

## Track subscription limits

**Usage → Limits** pools every subscription account it can see per provider, so with several Codex
or Claude accounts across your enabled environments and hubs you can compare them and read one
pooled number per window.

On web and desktop, providers with multiple accounts start with **All accounts**. Open
**Account shares** to read each account’s remaining share of the full pool for each window,
in the same order as the stacked bar. Each window also shows the total left, its pace, and how
much the next reset restores. With several model-specific windows, **Models** shows a pooled
reading for each one.

The accounts closest to running out appear first. On wide screens, compare them in a table with
a column for each limit window. On narrower screens, each account has a card with its windows
and a **Reset credits** disclosure when it reports credits. Select a window with a click, tap
or Enter to see the account's plan, where it is signed in, the reset time and any other model
windows. A **Models** reading shows the tightest model window and lists the others in its details.

On mobile, each window has a card with how much of the pool is left and a bar with one segment per
account, kept in the same position across windows. The hatched part of a segment is what the next
reset restores. On a narrow screen, numbered rows below the bar show each account's quota,
countdown and reset credits. Tap a segment or row for the account's details.

Codex and Claude accounts with banked reset credits show the count, when the next one expires and
**Use reset**, or one line and **Use** for each kind of reset the provider names: on web and desktop
in the account's **Reset credits** column or disclosure, on mobile under the window cards and in
the account's details. On web and desktop, you can resize the window during confirmation or
while the reset is running and still see its result. A reset applies to the whole account at once: new threads and account switching can use it
right away. When the provider takes the credit but its new limits cannot be read back yet, CodeShip
says so; refresh to see them. When the machine's login has switched to another
account, it uses nothing and says so.

To redeem resets without asking, turn on **Redeem usage resets automatically** in **Settings →
Recovery**. It is off by default and applies to every Claude and Codex account on that machine.
When an account's limit is out, CodeShip waits if the limit's plan reset is at most **Wait at most
N hours for a plan reset** away (48 by default), and otherwise redeems a banked reset that clears
that limit. It takes the one that expires first, never a paused one, and redeems one that would
expire unused when a limit it clears runs out for the last time before it expires, whatever the wait.
Automatic redemption also waits while another available account of the same provider can run
an affected model using ordinary plan capacity or API credit. This priority takes precedence even
when a banked reset is about to expire. Nothing is redeemed while the account can still be used,
such as when ChatGPT's app limit stopped it, and Claude's weekly 5-hour reset is left for **Use reset**. After a redemption the account's usage is read again and threads waiting on it
continue; a redemption that used nothing is tried again after 15 minutes. Agents see the last one in `usage`.
Codex redeems a limit once even when the account is on several machines. Claude cannot tell two
machines apart, so turn it on on one machine per Claude account.
Claude accounts list the resets Claude's own `/limit-reset` shows. CodeShip asks it in a hidden
terminal at most every six hours and again when the account reaches a limit, and asking never uses
a reset.

The same account signed in on more than one environment, or reported by a hub as well, counts once.
Filter with the environment dropdown to see what a single machine has.

Each provider says when its limits were last checked, going by its oldest reading; on web, hover
it for the exact time. An account read only on an environment that isn't connected keeps its last
reading, and the provider names that environment and how old the reading is until it reconnects. For a provider with two or more accounts, a line under its name says
whether account switching is enabled under **Settings → Threads → When a thread hits a usage limit** and which account a limited thread continues
on, judged from the last reading. On web and desktop, its link opens that setting.

When a Claude or Codex account has no overall weekly quota left, its pooled session contribution
shows 0% left. The next refill depends on both reset times: an exhausted session must also reset,
and a partly spent session may only regain its unused portion when the week resets. A session
with no running reset time becomes usable when the week resets. A missing or stale weekly reset
time has no refill estimate; refresh Limits for a new reading. Claude's model-specific weekly
allowances keep their reported values.

Codex accounts you [connect with ChatGPT](./providers-codex.md#connect-with-chatgpt) spend the
same allowance as Codex's own login for the account, but ChatGPT shares their limits only with
that login. **Limits kept by ChatGPT** under Codex lists each such account with the machines whose
limits it cannot read yet. Choose **Read limits** on a machine and sign in as that account once:
T3.CodeShip keeps that login for the account on that machine, only to read its limits and use its
reset credits, and leaves your Codex CLI and Codex Desktop logins alone. The account then gets a
bar, and on that machine [account switching](./providers-codex.md#codex-says-i-hit-a-usage-limit)
skips it before it runs out and knows when it resets. Disconnecting the account removes that
login too. A Codex CLI login of the same account on a machine, as its own Codex provider or in
`~/.codex` for the first account you connected there, is read the same way.

Opening Limits checks the selected connected environments automatically. Each client waits at
least five minutes between automatic checks of an environment, including after a failed check.
If a window still looks stale, refresh Limits to re-check every provider and hub.

Auto uses the quota windows that apply to the selected model. A shared window can cover
several models or sign-ins. When Auto selects a model for new work, the conversation
shows its reason and any reset that affected the decision. A partial or unknown reading
means the provider did not supply enough current information to measure all its limits.

Pick `/usage-limits` from the composer's command menu, or send it as a message, to check the
current model's limits without leaving the conversation. The result opens above the composer and
closes when you dismiss it or send your next message. It uses the same snapshot as **Usage → Limits**, so it does not run the agent or refresh
anything. The command is offered only for providers that appear under **Usage → Limits**.

On web and desktop the thread details card can keep them in view: turn on **Usage limits** in **Settings → Chat & diffs → Thread details**, or right-click the card.
The card shows how much is left in each limit window of the
current provider account. Some windows, such as a weekly Opus limit, count only one model. Hover a
row to see when it resets and your pace. **Context window** shows the thread's
context use against the model's limit. A tick on the bar marks where the provider compacts
automatically, when it reports that point.

OpenCode 2 servers with usage reporting show Go allowances and Console budgets for the connected workspace. Local servers can also report Go usage from a Go API key (`OPENCODE_API_KEY`). Cursor reports
its monthly allowance, including separate Auto and API usage, for `CURSOR_AUTH_TOKEN` when it is set,
otherwise for the account you signed in with in T3 or set as `CURSOR_API_KEY`.
Sign-in and API keys report limits only with Cursor's default API endpoint. If you configure a custom
Cursor endpoint, use an explicit `CURSOR_AUTH_TOKEN` for limits.

Grok reports the remaining subscription allowance and reset time for its current billing period
after signing in with `grok login`. Explicit `XAI_API_KEY` connections and custom authentication
or endpoint configurations do not report subscription limits.

Antigravity reports the 5-hour and weekly windows of its Gemini and Claude/GPT quotas for a Google sign-in on
Antigravity 1.5.22 or newer. When it cannot report them, Limits says why instead of leaving the account out.

Muse Code reports its session and weekly windows and its tier once the Muse CLI has run in a thread.
Until then it shows no limits. Readings are not kept across a server restart.

API-key accounts may not report subscription limits. This also applies to Claude connections
using a proxy through `ANTHROPIC_AUTH_TOKEN`.

## Connect a CLIProxyAPI hub

To see pooled accounts, open **Settings → Providers & models → Usage providers → Add hub**. Choose the
environment that will connect to the hub and enter its URL and management key.

The hub's Codex, Claude and xAI (shown as Grok) accounts appear under **Usage → Limits**;
accounts for other providers, including Antigravity, are not read. Codex accounts show banked reset credits; select an
account and choose **Use reset** to redeem one. No hub plugin is required.

This connection supplies usage information; configure
the provider separately to send agent requests through the hub. A thread uses the hub's limits and
reset times only when its provider's endpoint has the same address as the hub, for example
`http://127.0.0.1:8317` for both. Remove the hub from the same settings section when you no longer
need it.

## Connect an HTTP quota source

In **Settings → Providers & models → Usage providers → Add HTTP source**, choose the environment that can
reach your quota server and enter the full endpoint URL. If the endpoint requires authentication,
supply a bearer token. The selected T3 environment sends a read-only GET with
`Accept: application/json` and shows the result in **Usage → Limits**.

Return JSON in this format, with stable IDs for accounts and their windows.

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

Set `kind` to `session`, `weekly`, `monthly`, or `other`. Use a percentage from 0 to 100 and
omit `resetsAt` when the reset time is unknown. Your quota server handles the upstream provider
credentials and APIs. Set the optional `providerInstanceId` to the exact instance ID configured for that environment
in **Settings → Providers & models**. The account’s quota windows then appear in the
thread details usage card on web and desktop when that instance is selected. Accounts without
a binding still appear in **Usage → Limits**.

## Subscription usage widget

Add **Subscription usage** from your iOS or Android widget gallery to see remaining Codex and
Claude quotas. Tap it to open **Usage → Limits**; on Android this works while T3 is running in
the background, otherwise open the app from the launcher. On iOS, use **Edit Widget** to choose
Session, Weekly, or both for each provider. Reopen T3 to refresh expired readings.

## Keyboard shortcuts

On web and desktop, open Usage from the command palette. While on Usage,
press `C`, `T`, or `L` for Cost, Tokens, or Limits while not typing in a field.
Use `Ctrl+Shift+1/2/3/4` (`Cmd+Shift+1/2/3/4` on macOS) for the past
24 hours, 7 days, 30 days, or 90 days. Period shortcuts do nothing on Limits.
Press `Escape` to return to your last thread. Customize these shortcuts in
**Settings → Keybindings**.
