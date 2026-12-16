# Jira agent

Cross-cutting decisions only. Behavior for users is in [jira-agent.md](../user/jira-agent.md).
Shared pieces with the Linear agent live in `apps/server/src/issueAgent`; see
[18_linear-agent.md](18_linear-agent.md) for the mirror and trust rules both follow.

## Ingestion

- **Polling is the source of truth.** Per issue, the poller compares changelog and comments against
  stored cursors and emits events. The webhook only wakes it for one issue key and takes nothing else
  from the payload, so a lost or duplicate delivery costs latency, never data. A first sighting
  seeds cursors from the start of the search window (now minus the margin at setup), so history
  from before setup never replays.
- **The window always moves on.** A failing issue is retried on its own and stored like a webhook
  delivery, so one bad issue cannot freeze the search and a restart does not lose the retry. An
  issue that is gone or hidden from the account stops its session quietly, because Jira rejects
  the whole JQL when one `key in` entry no longer exists.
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

Our comments are recognised by the comment ids the outbox stores, never by author: the agent
account may be a person's own. If a POST may have succeeded but the answer was lost, the retry first
looks for the outbox row's idempotency marker (a comment property on Cloud, a text fallback on Data
Center) in the issue's recent comments. The marker is random per row and only a comment written by
the agent account with exactly that marker counts, so a person cannot plant one to have their
comment taken as the agent's.

## Storage

Tables live in `persistence/JiraAgentSchema.ts`, a fork schema module, never a numbered migration
(see [fork/upstream-update.md](../../fork/upstream-update.md#schema-rule)). The mirror keys and the
outbox row are written in one transaction, so a crash cannot leave one without the other.

## Trust

A project with no route, or a switched-off route, is ignored without a comment: with two agent
accounts on one site, or a webhook filter that must keep listing disabled routes so it never widens
to the whole site, a refusal there would be noise next to another account's work. People without an
id, Jira Service Management portal customers and apps are always refused, because "anyone with
access" on a service project would otherwise include outsiders.

## Intervals and limits

The values live next to the code that uses them (`JiraAgentPoller.ts`, `mirrorPlan.ts`,
`JiraAgentSiteLimiter.ts`). The reasons:

- Polling is frequent only while no webhook has delivered lately; once one has, polling drops to a
  slow safety sweep.
- The window reaches back a margin before the last poll, because Jira's search index lags and
  clocks drift. A hit whose `updated` has not moved since it was read is skipped.
- Status comment edits are throttled per session, and the last state is always flushed, so a busy
  run cannot flood the issue's history.
- The request budget is per site, not per account, because Jira rate-limits by site; every page of
  a paged read pays, and a 429 honours `Retry-After`.
- An idle host starts nothing: with no accounts, the switch off or the policy off, and no session or
  outbox work, neither the poller nor the mirror runs.
