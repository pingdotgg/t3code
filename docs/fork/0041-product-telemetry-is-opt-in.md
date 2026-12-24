# 0041: Product telemetry is opt-in

- PR: [TrogonStack/t3code#252](https://github.com/TrogonStack/t3code/pull/252)
- Status: active

## What you can do now

- Run the server and apps without sending product usage events or relay connection traces
  anywhere: the telemetry level starts at Off until you pick Minimal or Full in Settings or set
  `T3CODE_TELEMETRY_TIER`.
- Send product usage events only to a server you choose. Opting in without
  `T3CODE_TELEMETRY_HOST` still sends nothing.
- Keep your installation free of a telemetry identifier until you opt in.
- A settings file whose telemetry choice cannot be read falls back to Off, not Minimal.

## Why

Upstream reports to its own endpoints by default. This fork has no reason to send usage data to
upstream, or anywhere, without the user's consent, and opting in should not quietly point at
upstream's ingest either.

## Upstream considerations

Not a candidate: upstream wants its default-on telemetry. The divergence is now small: the
default telemetry level, the missing default ingest host, and the unreadable-settings fallback,
plus the user telemetry doc and FAQ, which upstream edits often. A sync touching any of these has
to keep Off as the default and no default destination.
