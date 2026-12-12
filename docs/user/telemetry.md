# Product usage data and diagnostics

RuCode sends product usage events and relay connection traces only after you opt in. This telemetry is off by default. Product usage events and relay connection traces exclude prompts, responses, file contents, and credentials. You can choose to include conversation text in [agent feedback](#agent-feedback).

## Product usage events

The server sends usage events to `ingest.t3.codes` under a hashed random install ID (plus a hashed T3 Connect account ID when signed in, and random client device IDs). Events contain provider, catalog model name (non-catalog models report as custom), reasoning effort, permission mode, turn/request outcome, duration, release channel, and token counts.

## Enable telemetry

- **Server or CLI**. Set `T3CODE_TELEMETRY_ENABLED=true` before starting. Set it to `false` or remove it and restart to turn telemetry off. `DO_NOT_TRACK=1` takes precedence.
- **Desktop app**. Export `T3CODE_TELEMETRY_ENABLED=true` in your shell profile on macOS or Linux, or set it as a user environment variable on Windows, then restart the app.
- **Managed policy**. Administrators can disable telemetry with `"telemetry": false` in [managed policy](./managed-policy.md#other-capabilities) for servers and desktop apps.
- **RuCode mobile app**. Manage **Send crash reports** and **Send connection traces** separately in **Settings → About RuCode → Diagnostics** on your phone.

## Relay connection diagnostics

T3 Connect sends connection timings, request paths, environment/thread IDs, and error types (no addresses, logs, or stack frames) to Axiom. On RuCode hosts, these traces require the telemetry opt-in above. `T3CODE_OTEL_SDK_DISABLED` or `OTEL_SDK_DISABLED` can disable export.

## Agent feedback

Agent feedback reports bugs or missing capabilities to upstream T3 Code. When server telemetry is enabled, reports go to T3 Code's ingest service at `ingest.t3.codes`. Configure **Settings → Labs → Agent feedback**:

- **Off** (default): Feedback tools and `t3 feedback` are disabled.
- **When I ask**: Agents submit a report only when you ask, shown as an interactive approval card before anything leaves your machine.
- **Automatic**: Also sends minimal automated reports (problem kind + tool/command name only—no text or conversation) when an agent hits a T3 tool failure; enables `t3 feedback` CLI reporting (up to 10/hour).

Approval cards show exact payloads (expected/actual/workaround, turn outline with no text, and optional **Include the conversation** up to 16 KB). File paths, usernames, hostnames, git remotes, and secret-like strings are scrubbed before saving, and reports use one-off random IDs. Inspect local reports with `t3 feedback list [--json]`.

## Agent activity for mobile notifications

**Settings → Sharing & access → Publish agent activity** sends project/thread titles, model names, and turn status to the T3 Connect relay for [mobile notifications and live activities](./mobile-notifications.md). This is independent of telemetry—turn it off directly on the host if you don't want it.

## Export diagnostics to your own OpenTelemetry receiver

Open **Settings → Maintenance → Diagnostics** (per environment) and enter OTLP HTTP endpoints (e.g. `http://localhost:4318/v1/traces`), save, and restart the server. Use **Test** to verify connectivity.

`T3CODE_OTLP_*_URL` and standard `OTEL_EXPORTER_OTLP_*` env vars override saved settings (use `T3CODE_OTLP_HEADERS` / `T3CODE_OTLP_PROTOCOL=http/protobuf` or the standard `OTEL_EXPORTER_OTLP_*` equivalents for auth and protobuf). Saved endpoints are sent without headers (neither `T3CODE_OTLP_HEADERS` nor `OTEL_EXPORTER_OTLP_*HEADERS`). For a collector that needs auth headers, set its endpoint with `T3CODE_OTLP_*_URL` plus `T3CODE_OTLP_HEADERS`, or with `OTEL_EXPORTER_OTLP_ENDPOINT` / `OTEL_EXPORTER_OTLP_<SIGNAL>_ENDPOINT` plus the matching `OTEL_EXPORTER_OTLP_[<SIGNAL>_]HEADERS`.
