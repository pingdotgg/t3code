# Linear agent

Cross-cutting decisions only. Behavior for users is in [linear-agent.md](../user/linear-agent.md).

## Storage

The agent's tables live in `persistence/LinearAgentSchema.ts`, a fork schema module, never a numbered
migration (see [fork/upstream-update.md](../../fork/upstream-update.md#schema-rule)). A Linear
session maps to either a thread or a pipeline run.

## Mirroring to Linear

- **The projection is the source of truth.** Reactors reconcile from the projection. Orchestration
  events are only triggers, so a missed event costs latency, not data.
- **The cursor is a table.** What was mirrored is the rows in `linear_agent_mirrored`, written in
  the same transaction as the outbox row. A crash can never leave an activity queued without its
  cursor, or the other way round.
- **FIFO outbox, idempotent ids.** Each activity gets a deterministic id: `sessionId:seq` hashed to a
  UUID. A retry after a crash sends the same id, so Linear deduplicates it.
- **Rate limit.** A token bucket per organization, 2 per second with a burst of 5.
- **One writer per session.** The webhook handler and the mirror both change a session's pending
  questions and state, so both run under the same per-session lock from `LinearAgentSessions`.
- **Only the latest run ends a session.** A follow-up can queue a second run behind the first, so an
  older run's completion posts its answer but leaves the session open.
- **Idle hosts run nothing.** The outbox and mirror start only when a workspace is installed or work
  is still pending, and they wake on writes instead of polling.
- **Coalescing.** Ephemeral thoughts go out at most once per 3 seconds. A newer ephemeral or plan
  activity replaces one that is not sent yet. Nothing else is dropped.

## Trust

Every prompt is checked, not only the one that created the session: the master switch, the team
route and the allowed users apply to the person who wrote the prompt. A refused session stays
ended, so a reply in Linear can never start work that was refused.

## Deadlines

Linear expects the webhook to be acknowledged in under 5 seconds and a first activity in under 10.
A session goes stale after 30 minutes without one. After 20 minutes of silence J4 posts an
ephemeral "Still working" so it does not go stale during a long step.

The webhook route persists the delivery, acknowledges, and processes asynchronously. Never do work
before the acknowledgement.

## Tokens

Refresh is single-flight per organization, and Linear rotates the refresh token. The new pair is
persisted before it is used. If the response was lost, the same refresh token is retried, which
Linear honors for 30 minutes.
