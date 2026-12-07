# Braintrust prompts and agent tracing

T3 Code can load system prompts from Braintrust on the server (for Claude Code, Codex, and Antigravity) and turn on Braintrust's `bt trace` plugins for Claude Code and Codex, so sessions, turns, tool calls, token counts, and estimated cost appear in your Braintrust project.

## Environment variables

Set these on the T3 Code server:

- `BRAINTRUST_API_KEY` — Braintrust API key. It stays in the server environment and is never written to `policy.json`.
- `BRAINTRUST_PROJECT` — Braintrust project name (for example `plana-development`).
- `BRAINTRUST_API_URL` — Braintrust API base URL (defaults to `https://api-eu.braintrust.dev`).
- `BRAINTRUST_ENVIRONMENT` — Optional Braintrust environment slug (`development`, `staging`, `production`) to pin prompt versions instead of using the latest.

Optional overrides:

- `T3CODE_BRAINTRUST_SYSTEM_PROMPT_SLUG` — Default system prompt slug (placeholder default: `t3-plana-system`).
- `T3CODE_BRAINTRUST_PORTFOLIO_PROMPT_SLUG` — Prompt slug for chats outside a project (falls back to the default slug).
- `T3CODE_BRAINTRUST_PROPERTY_PROMPT_SLUG` — Prompt slug for project chats (falls back to the default slug). `{{property_name}}` in the prompt is replaced with the project name.
- `T3CODE_BRAINTRUST_PROMPT_CACHE_TTL_MS` — How long a fetched prompt is reused, in milliseconds (default `60000`).
- `T3CODE_BRAINTRUST_TRACING` — Set to `false` to stop passing Braintrust credentials to agents. On by default when an API key and project are set.
- `T3CODE_BRAINTRUST_TRACE_PROJECT` — Send traces to a different project than prompts.
- `T3CODE_BRAINTRUST_TRACE_AGENTS` — Comma-separated agents to trace (`claude,codex`).

Non-secret defaults can also live in `policy.json` under `braintrust` (see [Managed policy](managed-policy.md#braintrust-prompts-and-tracing)). If a configured prompt slug does not exist in Braintrust, chats continue without it and T3 Code checks again after the cache TTL.

## Turn on tracing for a host

1. Install the Braintrust CLI so `bt` is on the `PATH` of the T3 Code server: `npm i -g @braintrust/bt` (other installers are in the [Braintrust CLI quickstart](https://docs.braintrust.dev/reference/cli/quickstart)). The tracing plugins call `bt` during every agent session.
2. Export `BRAINTRUST_API_KEY` and `BRAINTRUST_PROJECT`.
3. Run `bt trace enable claude --project "$BRAINTRUST_PROJECT"` and the same for `codex`, or run `node agent-packages/braintrust-trace/scripts/setup-bt-trace.mjs`, which does both.

New agent sessions are traced; sessions that were already running are not. `bt trace doctor <agent>` checks tracing, and `bt trace disable <agent>` turns it off.

Antigravity receives Braintrust system prompts, but T3 Code does not turn on its tracing yet.
