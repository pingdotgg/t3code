# Usage-limit recovery through a CLIProxyAPI hub

## Problem & Goal

When every Claude account behind a CLIProxyAPI hub was cooling down, Claude Code ended the turn with:

```text
API Error: 503 auth_unavailable: no auth available (providers=claude, model=claude-fable-5-2; last upstream error: rate_limit_error: This request would exceed your account's rate limit. Please try again later.); check Claude auth/key session and cooldown state via /v0/management/auth-files. …
```

mTalk stored it as `provider_error` with no reset time, so Auto-resume and Snooze never armed and the thread sat on the error until someone sent it again.

Goal: a limited thread always gets a reset time, so Auto-resume picks it back up without a person.

## Upstream Prior Art

- pingdotgg/t3code#26574 (closed by #36238) covered CLIProxyAPI reset times missing from thread recovery. A comment there reports this same 503 `auth_unavailable` envelope and notes the hub's `auth-files` cooldowns as the only source of the recovery time. Upstream `main` still has no handling for `auth_unavailable`.
- The existing hub fallback (`UsageLimitResetFallback`) infers a reset only when every routed account shows a spent 5-hour or weekly window. In the case that prompted this work, two of four accounts were spent and the other two were on short throttles, so the fallback returned nothing.

## Decision

A recovery ladder in the provider-event ingestor, for any `usage_limit` failure that reached it without a reset:

1. Reset reported by the provider, or a spent usage window on every routed hub account (existing).
2. The hub's own cooldowns (`/v0/management/auth-files` → `cooldowns[].retry_at`). The pool refills when the first routed account clears all of its credential cooldowns and its cooldowns for this model. If a routed account has no live cooldown, nothing is inferred. An account with a live 401, 402 or 403 cooldown is skipped: it stays refused after that cooldown, so it is not the one that recovers.
3. Backoff, only while Auto-resume is on: 5, 15, 30, then 60 minutes, stepping up with each auto-resumed run that hits a limit again (`usageLimitContinuationOfRunId` chain). A user's own send starts over at 5 minutes. With Auto-resume off nothing retries, so no time is guessed and the thread keeps "retry manually". ChatGPT sharing caps never get a backoff: only a person can raise them.

The time is decided when the turn fails: turning Auto-resume on later does not reach a thread that already failed without a reset, and a guess stored while it was on stays after it is turned off.

Cancelling auto-resume on one thread leaves its guessed time in place, so its banner then reads "Resets <time>". A guessed time also holds an automatic queued start for that provider after another provider has run in the thread, until the user sends or resumes. Marking guessed times in the contract would fix both and is left for a UI follow-up.

A hub cooldown is used as reported, without the backoff, because it is the hub's own retry time; a hub that keeps reporting very short cooldowns gets retried about that often.

A cooldown that ends within 10 seconds is pushed to 10 seconds out: the failed run is stamped complete after the lookup, and a reset at or before that stamp would never arm.

Any `503 auth_unavailable: no auth available` from the hub counts as a usage limit, whatever the "last upstream error" says, because that text can come from a different account than the one that will recover first. Option considered: only `rate_limit_error`. That leaves mixed pools stuck; with the backoff, a pool blocked for another reason retries at most hourly. The trade-off: the thread shows "Usage limit reached", not the hub's text, which names the last upstream error.

The backoff applies to every provider's usage limits without a reset, so no limited thread is left on "retry manually" while Auto-resume is on. It has no end: a limit that never reports a reset is retried hourly until it clears or someone stops it. Codex hub error parsing and new UI were out of scope.

## Implementation

- `apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts` — classifies the hub's 503 as a retryable `usage_limit`.
- `apps/server/src/usage/cliproxyApi.ts` — reads each account's cooldowns, decoded apart from the usage read so a shape change there cannot break it.
- `apps/server/src/usage/UsageLimitSources.ts` — `hubPoolCooldownResetAt`, called after the usage-window lookup.
- `apps/server/src/orchestration-v2/ProviderEventIngestor.ts` — the backoff step, gated on Auto-resume through `UsageLimitResetFallback.autoResume`.
- `packages/shared/src/usageLimits.ts` — `hubModelIds`, the one rule for the model ids a hub routes by.

These touch upstream files and fit upstream's design, so they are candidates to offer back on #26574.
