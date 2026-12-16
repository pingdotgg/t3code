---
name: backend-services
description: Build and change APIs, services, workers and data stores that stay correct under failure, load and deploys. Use when adding or changing an endpoint, job, queue consumer, database query or schema, external integration, or service configuration; or when a change affects latency, consistency, observability or rollout.
paths:
  [
    "*migrations/*",
    "*.sql",
    "*Dockerfile*",
    "*docker-compose*",
    "*compose.y*ml",
    "*/api/*",
    "*/handlers/*",
    "*/server/*",
    "*/services/*",
    "*/workers/*",
    "*/jobs/*",
    "*.tf",
    "*k8s*",
    "*helm*",
  ]
---

# Backend services

Services fail between the lines of the happy path: a timeout that retries a non-idempotent write, a
migration that locks a table, a deploy where old and new versions run side by side. Design for those
moments and prove the important ones.

## Activate when

- Adding or changing an endpoint, RPC, background job, queue consumer, cron task or webhook.
- Changing a database schema, query, index, transaction or cache.
- Adding an external call, changing timeouts, retries, configuration, or deployment shape.

## Inputs and assumptions

- The API contract and its consumers (load `contract-guardian` for any change they can observe).
- Data ownership, consistency requirements and SLOs from `AGENTS.md`; unknown numbers stay `TBD`.
- Credentials come from the environment or a secret manager at runtime; never from code or fixtures.

## Outputs

- The change with explicit failure semantics: timeouts on every network call, bounded retries with
  backoff and jitter only for idempotent operations, idempotency keys where clients may retry writes.
- Migrations in expand/contract form: add new structures, deploy code that handles both, backfill,
  then remove the old in a later change; each step reversible and safe while old and new versions
  run together.
- Tests: unit tests for logic, integration tests against a real database or service container for
  queries and transactions, and a contract test for changed interfaces.
- Observability for new paths: structured logs without secrets or personal data, a metric for rate,
  errors and duration, and trace propagation where the service uses tracing.

## Permissions and restrictions

Never run migrations, backfills or deploys against production, or read production data, without
explicit approval. Do not log tokens, passwords or personal data. Do not widen network access,
IAM permissions or CORS to make something work. Destructive schema steps (drop, rename, type
narrowing) need approval and a verified backup or restore path.

## Workflow

1. Map callers, data ownership, transactions and failure modes of the area (`eng impact`).
2. Define behavior under failure first: what happens on timeout, duplicate delivery, partial write,
   dependency outage, and during a rolling deploy.
3. Keep handlers thin; put domain logic where it can be unit-tested without the network.
4. Validate every input at the boundary; paginate and bound every list; limit request and payload
   sizes; apply rate limits where abuse is possible.
5. For schema changes, write the expand step and its rollback; check lock behavior on realistic
   table sizes; add indexes concurrently where the database supports it.
6. Run unit and integration tests; for latency-sensitive paths, measure before and after with the
   same workload (`performance-engineer`).
7. Plan the rollout: feature flag or staged deploy, health and readiness checks, graceful shutdown
   that drains in-flight work, and the rollback command.

## Verification

- Integration tests ran against the real database or service container, not only mocks.
- Failure cases are tested: timeout, retry of a duplicate request, dependency error.
- Migrations applied and rolled back on a disposable database; old code works against the new schema.
- New logs, metrics or traces were observed locally for the changed path.

## Failure and escalation

- No disposable database or container runtime available: run unit tests, mark integration tests and
  migration checks unverified, and say what is needed to run them.
- A change needs a data backfill or a destructive step: stop and get approval with the plan, its
  duration estimate and the rollback.
- An SLO or capacity number is unknown: ask; do not invent one to justify a design.

## Done when

Failure semantics are explicit and tested, migrations are reversible and compatible across the
rolling deploy, integration tests ran against real dependencies, the new path is observable, and the
rollout and rollback are written down.
