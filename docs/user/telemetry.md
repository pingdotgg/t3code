# Product usage data and diagnostics

Choose **Off**, **Minimal** (the default), or **Full** for telemetry. Usage events do not include prompts, responses or file contents. You can include conversation text in an [agent feedback](#agent-feedback) report that you preview and approve.

Change the level in **Settings → General → Privacy & telemetry** in the web and desktop apps. Settings lists a computer only when its level differs from this device. The mobile app has no level: the computer a phone is connected to sends the usage events, at that computer's level.

## Levels

- **Minimal** sends [individual usage events](#what-minimal-sends) with hashed IDs. [T3 Connect diagnostics](#separate-diagnostics) are also on.
- **Full** adds [custom model names and more diagnostics](#what-full-adds), such as crash and performance reports. A custom model name [can reveal a private deployment](#what-full-can-reveal). Full takes effect as soon as you select it.
- [**Off**](#turning-telemetry-off) stops usage events, automatic error reports, connection diagnostics and agent feedback delivery. T3 Code sends no event when you turn telemetry off. The mobile app's own reports have [separate switches](#separate-diagnostics).

### What Minimal sends

- **App and host:** app version, release channel, operating system, CPU architecture, WSL distribution family (such as Ubuntu or "other"), server mode, and client type.
- **Clients:** surface (web, desktop, mobile, or CLI), browser name, device type and model, how the client connects, and the number of threads and projects.
- **Turns:** provider, catalog model name, reasoning effort, service tier, permission and interaction mode, how the turn started (for example scheduled or by a subagent), outcome, duration, and token counts.
- **Tools and features:** names of T3 tools that agents call, their outcome and error code, delegated task results, some feature names, and the outcome of ChatGPT sign-in and account transfer.
- **Links:** hashed IDs that link an install to its devices and T3 Connect account. See [Identifiers](#identifiers).

Each event has its own ID and timestamp. Minimal omits custom model names. No level sends repository names. A model name is sent when T3 Code's bundled catalog has it, or when the provider's own list has it and you sign in to the vendor directly: a personal Google account or Gemini API key for Antigravity, a ChatGPT or OpenAI API key account for Codex, a Claude subscription or Anthropic API key for Claude. A direct sign-in can list early-access models, and their names are then sent. Any other model appears as `custom:<driver>`, for example `custom:codex`. This covers a custom endpoint or gateway, a cloud deployment such as Bedrock, Gemini Enterprise or Agent Platform, and a sign-in that T3 Code cannot identify. Grok Build, Kiro and Muse Code have no bundled catalog, so they use the provider's own list in the same way. Mobile crash reporting is separate from the error reports that Full adds.

### What Full adds

- Custom model names, after filtering.
- Provider sign-in type (such as a Claude plan, an API key or a custom endpoint), the number of provider instances, and the provider drivers you enabled.
- Names of settings you changed from their default, never their values. This includes the Labs features you turned on.
- How many tool calls of each kind a turn made: commands, file changes, file searches, web searches, subagents, and other tools. Never a command or a file path.
- How many times a turn used each tool from a fixed list: the built-in tools of a provider, such as Read and Grep, and T3 Code's own tools. Every other tool is counted together as "other". Full never sends the name of an MCP server or of a custom tool.
- The version of the provider CLI, when it is a plain version number.
- Time to first output, how long the database took to open at startup, and event-loop stall signals with memory use.
- A summary of slow operations, at most once every 6 hours: how many app requests and Git operations ran, their typical and slowest times, the 10 slowest of each by name, and the size of the database file. Live updates that stay open are not counted. The names are the names of the operations in T3 Code's code. The summary has no arguments, paths, branch names or SQL.
- A count each time a provider process stops by itself during a turn, with the provider name.
- A count when the desktop window's process dies or the server did not stop cleanly, with a reason from a fixed list. T3 Code sends at most one of these an hour for each.
- The result of a server update: committed, rolled back or failed, with the two version numbers.
- Automatic error reports: the error class or failure code, up to 8 T3 Code source file names with line numbers, a fingerprint, and a repeat count. Reports about a provider run add the provider and model. Reports never include the error message or the full stack.

## Identifiers

Usage events use pseudonymous IDs.

- **Install ID.** When telemetry is enabled, each server or desktop install creates a random ID in the `anonymous-id` file in its state directory (`~/.t3/userdata/anonymous-id` by default). Events carry a SHA-256 hash of it. Anyone with the raw ID and the stored events can match them.
- **Device and account IDs.** As a client connects, it can give the host hashes of a random device ID and the signed-in T3 Connect account ID. The web and desktop apps do this only when their telemetry is on. The mobile app always does, and the host sends them on only at Minimal or Full. A host can also read its own linked account. The host sends these hashes to ingest only in a link event. Ingest replaces each with a keyed hash before storing or forwarding the event.

These IDs let us estimate how many people use T3 Code across devices. They link usage events from one install over time. T3 Code does not use your Claude, OpenAI, or other provider account to identify you.

## What Full can reveal

A custom model name can reveal a private deployment, an internal proxy, or a company name. T3 Code filters out URLs, spaces, unusual characters and common token and email patterns. When it recognizes a local model path, it keeps only the file name. Filtering cannot catch every sensitive value. Treat the name as sent.

If this is sensitive, keep Minimal or choose Off.

## How your choice applies

Your choice is saved on this device. T3 Code also writes it to each connected host that you can change and that is not locked. Settings lists a host when its level differs from this device.

- **Lowering** applies at once to those hosts. Later, a device with the lower choice also lowers a host when it connects, unless the host has a newer choice. This uses the time of each choice, so device clocks can change the result. A tie goes to the more private level.
- **Choosing Full** applies immediately to this device and to your connected computers that are below Full. If one of them is Off, T3 Code asks first, and only the computers you select change. A host that connects later keeps its level. To include it, apply Full again.
- **Raising to Minimal** asks first, and applies only to the hosts you select. Hosts you did not select keep their level. Lowering this device never raises a host that is lower, unless you select it.
- **Not changed:** read-only connections, offline hosts, hosts locked by an [environment variable or managed policy](#environment-variables-and-managed-policies), and hosts too old for the three levels. When T3 Code asks you to confirm a change, it lists each with the reason. Change a read-only host on the host itself. Old hosts ignore the saved choice, so turn them off with an environment variable. A host that keeps its level also keeps what this device told it when it connected (its hashed ID, app version and operating system, and at Full the names of its Labs toggles) until this device connects again.
- **Paused hosts:** a desktop app sends nothing until your login shell answers (see [below](#environment-variables-and-managed-policies)). Settings shows it as paused with its saved choice. Full does not raise it, and a raise to Minimal does not select it by default.
- **Failed saves:** a host that does not accept the change is listed as not changed. If this device cannot save a lower level, it uses the lower level until you reload or restart the app, and you can apply the level again to retry. If it cannot save a higher level, no host is raised.
- **Unreadable settings:** if a saved choice exists but cannot be read when T3 Code starts, T3 Code uses Off until it can. A server that is running keeps the last level it read.

## Turning telemetry off

T3 Code saves Off on this device and sends the setting to [connected computers you can change](#how-your-choice-applies). Each device or host that applies Off stops sending telemetry, drops queued events and cancels retries. Turning telemetry back on does not send the discarded events.

Requests already in progress can finish. Off does not:

- [delete data already sent](#your-data),
- stop your own [OpenTelemetry export](#export-diagnostics-to-your-own-opentelemetry-receiver) or local logs,
- stop [agent activity](#agent-activity-for-mobile-notifications), which has its own setting,
- stop traffic that features need, such as provider requests, T3 Connect, and update checks.

## Environment variables and managed policies

These take precedence over the saved setting and lock it. In the desktop app and in a browser opened from that server, Settings then shows the locked level, cannot change it, and names what locks it. That device also sends nothing above the locked level to other computers it connects to. The lock stays on that computer: it is not saved as your choice and does not change other computers.

- **Server / CLI:** set `T3CODE_TELEMETRY_TIER=off|minimal|full`, `T3CODE_TELEMETRY_ENABLED=false`, or `DO_NOT_TRACK=1` before starting. Precedence: managed policy, then `DO_NOT_TRACK`, then `T3CODE_TELEMETRY_ENABLED=false`, then `T3CODE_TELEMETRY_TIER`, then `T3CODE_TELEMETRY_ENABLED=true`, then CI detection, then the saved setting. An unknown `T3CODE_TELEMETRY_TIER` value means Off. `T3CODE_TELEMETRY_ENABLED=true` turns a saved Off into Minimal. CI environments (`CI`, `GITHUB_ACTIONS`, `GITLAB_CI`, `JENKINS_URL`, and others) default to Off unless one of the two T3 Code variables is set.
- **Desktop app:** set the variables in your login shell profile (macOS and Linux) or PowerShell profile (Windows), then restart the app. The app sends no telemetry until it reads them from your own login shell: `SHELL`, or your account's login shell when `SHELL` is not set. Another shell can supply `PATH`, but it does not end the wait. If your shell fails or never answers, telemetry stays paused. Check that Settings shows the level as locked. With the WSL backend on Windows, the app passes the variables to WSL once, when it starts the backend, and does not wait for your PowerShell profile. Set them as Windows user environment variables instead.
- **Managed policy:** administrators can set `"telemetry": false` in [managed policy](./managed-policy.md#other-capabilities) for servers and desktop apps.

Builds from before the three levels ignore the saved setting. Use `T3CODE_TELEMETRY_ENABLED=false` for those.

## Tandem usage data

This covers The Hub on Truly Free accounts. It is separate from the levels above: Off, the environment variables and `DO_NOT_TRACK` do not stop it. Managed policy and CI do.

While Tandem is on and collection is enabled for your TruSphere account, your computer sends Truly Free what Tandem does: steps, times, errors and counts, tied to your TruSphere user ID. It never sends audio, what you said, message text, contact names, what is on your screen, window titles, web addresses or file paths. Records are deleted after 90 days.

To pause it, choose **Snooze for 24 hours** in **Settings → Tandem → Tandem usage data**, on desktop, web or mobile. It turns back on by itself 24 hours later. There is no permanent off switch.

## Separate diagnostics

These go to a different place than usage events.

- **T3 Connect connection diagnostics.** At Minimal and Full, the server, desktop and web apps send connection traces to the T3 Connect relay, which stores them in Axiom. They contain step timings, request paths, environment and thread IDs, error types, an app session ID, and the app version. They leave out addresses, logs, error messages, and stack frames. Off, the server environment variables above, or `T3CODE_OTEL_SDK_DISABLED` / `OTEL_SDK_DISABLED` stop them. Traces that are waiting to be sent when you choose Off are dropped.
- **Mobile crash reports and connection traces.** The mobile app sends crash and error reports and its own connection traces through the T3 Connect relay to Axiom. Crash reports contain the error message, the stack trace, session and install IDs, app and device details, and startup and screen timing. **Send crash reports** and **Send connection traces** in **Settings → About T3 Code → Diagnostics** turn them off. A computer's telemetry level does not change them.
- **On-device crash details.** The phone can keep raw crash details, including error messages, on the device. **Copy crash report** in **Settings → About T3 Code → Diagnostics** copies them for you to share. Read the report before you share it.

## Where data goes and how long we keep it

- **Current builds** send usage events to `ingest.t3.codes/v2/events`. The ingest service keeps only the fields it allows for each event and level. It does not store your IP address, location, network, or user agent with these events. Our network provider and the ingest service see your IP address to deliver requests and limit abuse.
- **Older builds** use an earlier endpoint. For those events, the ingest service also stores IP address, city, region, country, timezone, network owner, and user agent. IP address, city, and user agent are set to expire after about 30 days, but this can take longer. The other fields stay with the event.
- **Usage events** are set to expire five years after we receive them. Removal runs in the background, so it can take longer. Archive copies are cleaned in a separate pass after the same five years. The links between an install and its devices or account have no fixed expiry, because we need them to find your events when you ask for a copy or a deletion.
- **PostHog.** Very old builds sent events directly to PostHog, and earlier events may still be there. The ingest service can also forward events to PostHog.
- **Axiom** connection traces and mobile crash reports are set to expire after about 30 days.

## Your data

Email [privacy@t3.tools](mailto:privacy@t3.tools) to ask for a copy of your data or to delete it. Include:

- the contents of the `anonymous-id` file from each computer that runs T3 Code,
- your T3 Connect account email, if you signed in.

We use these IDs to find your usage events. Mobile crash reports, connection traces and agent feedback reports do not carry these IDs, so we may not be able to find those reports.

## Agent feedback

Ask your agent to report a T3 Code bug or missing capability to the T3 team. Choose how reports are sent in **Settings → Maintenance → Agent feedback**.

- **When I ask** (default) shows you a report when you ask for one. Nothing is sent until you approve it.
- **Off** disables feedback tools and `t3 feedback`.
- **Automatic** also lets agents report T3 Code problems on their own. These reports can include the problem kind, tool or command name, error code, provider, and model. They exclude report and conversation text. This mode enables `t3 feedback` CLI reporting (up to 10 reports per hour).

A report you approve contains what the agent expected, what happened, and any workaround (up to 300 characters each), plus an outline of recent turns without their text. If you select **Include the conversation**, it also contains up to 16 KB of conversation text. A report sent without a card contains only the problem kind, the tool or command name, the error code when known, and the provider and model.

Before saving a report, T3 Code tries to remove your home folder, username, hostname, workspace paths, branch, project title, Git remotes, and secret-like strings. This is best effort, so read the preview. Reports are sent without your install ID or host details.

T3 Code keeps a copy of each report on your machine. See them with `t3 feedback list [--json]`. Reports leave your machine only while telemetry is Minimal or Full. When it is Off, the card says the report was not sent.

## Agent activity for mobile notifications

**Settings → Sharing & access → Publish agent activity** sends project and thread titles, model names, and turn status to the T3 Connect relay for [mobile notifications and live activities](./mobile-notifications.md). This is not telemetry, and the telemetry level does not change it. Turn it off on the host if you don't want it.

## Export diagnostics to your own OpenTelemetry receiver

This sends traces, metrics, and logs to a receiver that you run. It is separate from T3 Code telemetry, and Off does not stop it.

Open **Settings → Maintenance → Diagnostics** (per environment), enter OTLP HTTP endpoints (for example `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to check the connection.

`T3CODE_OTLP_*_URL` and the standard `OTEL_EXPORTER_OTLP_*` variables override saved settings. For auth and protobuf, use `T3CODE_OTLP_HEADERS` / `T3CODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents.

Saved endpoints are sent without headers. For a receiver that needs auth headers, set its endpoint with `T3CODE_OTLP_*_URL` plus `T3CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
