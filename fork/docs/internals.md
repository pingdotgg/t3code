# Fork internals

These notes document internals of changes this fork carries on top of upstream T3 Code.

## Outbox order and long timers

A thread's effects run in outbox order. A pending effect blocks every later effect of its thread,
even when its `available_at` time is hours away. Title generation has its own lane. Use a
[Scheduler](../../apps/server/src/scheduling/Scheduler.ts) sweep for a long timer, as in
[UsageLimitRecoveryWorker](../../apps/server/src/orchestration-v2/UsageLimitRecoveryWorker.ts), not
a delayed outbox effect.

## Antigravity context summarization

A fixed MCP tool schema does not reach every stored Antigravity conversation. Before a turn in a
long conversation, `agy` runs context summarization with the tool declarations stored with that
conversation's last generation, not with the live MCP tool list.

Only the last `gen_metadata` row of `conversations/<id>.db` in the agent's app folder holds the full
request. When `agy` stores a new row, it shrinks the earlier rows. If that last row declares a
schema that Gemini rejects, every later turn fails with the same 400 error. `agy` logs the failure
as `pre-invocation hook: context summarization:`. Because the failed turn stores no new generation,
the conversation never recovers. A short conversation skips summarization and recovers on its next
turn.

While no turn can start on the thread, take a SQLite `.backup` of `conversations/<id>.db` and delete
that last `gen_metadata` row. Deleting that one row heals the conversation no matter how many turns
failed, and the transcript in `steps` stays.

Keep advertised schemas within what Gemini accepts, as
[the advertised schema transform](../../apps/server/src/mcp/advertisedJsonSchema.ts) does.
