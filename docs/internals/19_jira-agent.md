# Jira agent

Cross-cutting decisions only. Behavior for users is in [jira-agent.md](../user/jira-agent.md).
Shared pieces with the Linear agent live in `apps/server/src/issueAgent`; see
[18_linear-agent.md](18_linear-agent.md) for the mirror and trust rules both follow.

## Ingestion

- **Polling is the source of truth.** Per issue, the poller compares changelog and comments against
  stored cursors and emits events. The webhook only wakes it for one issue key and takes nothing else
  from the payload, so a lost or duplicate delivery costs latency, never data. A first sighting
  seeds cursors from now minus the margin, so old history never replays.
- **Creation writes no history.** Jira logs no changelog entry for the labels and assignee an issue
  is created with, so a first sighting of an issue created inside the window reports them as the
  creator's changes, under a fixed synthetic history id so a redelivery dedupes.
- **Data Center history names users by key.** Assignee entries carry the user key
  (`JIRAUSER10100`), not the username, so the account stores both from `/myself`.
- **Webhook route.** Verify the path token, and the HMAC when a secret is set, then store the
  delivery durably, acknowledge, and process asynchronously.
- **Comment-only starts need the webhook.** The poller's JQL cannot find an issue that has no
  trigger and no session.

## Own comments

Our comments are recognised by comment ids stored in the mirror table, never by author: the agent
account may be a person's own. If a POST may have succeeded but the answer was lost, the retry first
looks for the outbox row's idempotency marker (a comment property on Cloud, a text fallback on Data
Center) in the issue's recent comments. The marker is random per row and only a comment written by
the agent account with exactly that marker counts, so a person cannot plant one to have their
comment taken as the agent's.

## Storage

Tables live in `persistence/JiraAgentSchema.ts`, a fork schema module, never a numbered migration
(see [fork/upstream-update.md](../../fork/upstream-update.md#schema-rule)). The mirror keys and the
outbox row are written in one transaction, so a crash cannot leave one without the other.

## Intervals and limits

- Poll every 30 s; every 5 min as a safety sweep while a webhook delivered within the last 10 min.
- The poll window reaches back 2 min before the cursor, to absorb clock skew and slow indexing.
- Status comment edits are throttled to one per 30 s per session; the last state is always flushed.
- Per site, 5 requests per second with a burst of 10; a 429 honours `Retry-After`.
- Idle hosts run nothing: no accounts, switch off, policy off and no pending work means no poller.
