# Privacy and diagnostics

Kaapcode keeps its diagnostics local. This build has product analytics, relay connection traces, automatic crash and feedback reports, and OpenTelemetry export disabled. Settings carried over from earlier builds cannot enable those uploads.

## Inspect diagnostics

Open **Settings → Maintenance → Diagnostics** to inspect an environment's logs, traces, and resource history. On mobile, **Diagnostics** shows recent startup crashes. You can copy a crash report for manual sharing.

## Connected services

Cloud agent providers receive the prompts and context needed to run your requests. T3 Connect relays remote connections when you enable it. If you enable **Publish agent activity**, the relay receives project and thread titles, model names, and turn status for [mobile notifications and live activities](./mobile-notifications.md).
