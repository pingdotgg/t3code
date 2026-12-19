# Council Foundation

Council Foundation is the durable domain and persistence layer for native Council sessions inside T3 Code. It sits directly on T3 Code's `effect/Schema` contracts, Effect services, and SQLite persistence (`SqlClient` / `NodeSqliteClient`) without adding a separate execution runtime, generic event bus, thread store, or WebSocket transport.

## Modes

Exact `CouncilMode` literals in [`packages/contracts/src/council.ts`](../../packages/contracts/src/council.ts):

- `ask` — independent second-opinion review.
- `backforth` — multi-round critique across independent models.
- `handoff` — isolated workspace execution reviewed by the host before integration.
- `loop` — structured plan, review, implementation, verification, inspection, and approval loop.

## Contracts

Defined in [`packages/contracts/src/council.ts`](../../packages/contracts/src/council.ts) and re-exported from [`packages/contracts/src/index.ts`](../../packages/contracts/src/index.ts):

- Branded IDs: `CouncilSessionId`, `CouncilParticipantId`, `CouncilMessageId`, `CouncilFindingId`, `CouncilEventId` (reusing `ProjectId`, `ThreadId`, and `ProviderInstanceId` from existing contracts).
- Enums: `CouncilMode`, `CouncilSessionStatus`, `CouncilParticipantRole` (`host | reviewer | builder | inspector`), `CouncilParticipantStatus` (`pending | ready | running | completed | failed | cancelled`), `CouncilFindingSeverity` (`high | medium | low`), `CouncilFindingDisposition` (`pending | accepted | rejected | deferred`), and `CouncilEventType`.
- Entities: `CouncilSession`, `CouncilParticipant`, `CouncilMessage` (non-negative integer `round`, exact verbatim `content`, nullable `metadata`), `CouncilFinding` (starts `pending`), `CouncilEvent`, and `CouncilSessionSnapshot`.
- Input/option schemas for all `CouncilStore` operations.

## Database Migration

Registered as migration **`165`** (`CouncilFoundation`) in [`apps/server/src/persistence/Migrations.ts`](../../apps/server/src/persistence/Migrations.ts) and implemented in [`apps/server/src/persistence/Migrations/165_CouncilFoundation.ts`](../../apps/server/src/persistence/Migrations/165_CouncilFoundation.ts):

| Table                  | Purpose                                                                                        | Key constraints & indexes                                                                                                                                                                                                                      |
| ---------------------- | ---------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `council_sessions`     | Session metadata, lifecycle status, revision, failure reason, optional idempotency key         | `CHECK` on `mode`, `status`, `revision >= 1`; indexes on `(project_id, updated_at DESC, session_id)`, `(host_thread_id, updated_at DESC, session_id)`, `(status, updated_at DESC, session_id)`; partial unique `(project_id, idempotency_key)` |
| `council_participants` | Session participants linked optionally to provider instance, model, and T3 thread              | `CHECK` on `role`, `status`; `UNIQUE (session_id, participant_id)`; partial unique `(session_id) WHERE role = 'host'` (at most one host per session); session and thread lookup indexes                                                        |
| `council_messages`     | Exact per-round message content and optional JSON metadata                                     | `CHECK (round >= 0)` and `json_valid(metadata_json)`; composite FK `(session_id, participant_id)` → `council_participants` preventing cross-session references; chronological and round indexes                                                |
| `council_findings`     | Structured findings with severity, optional file path, evidence, proposed fix, and disposition | `CHECK` on `severity`, `disposition`; nullable composite FK `(session_id, participant_id)` → `council_participants`; filter and chronological indexes                                                                                          |
| `council_events`       | Durable per-session event journal                                                              | `CHECK (sequence >= 1)`, `event_type`, and `json_valid(payload_json)`; `UNIQUE (session_id, sequence)`                                                                                                                                         |

Project and thread IDs (`project_id`, `host_thread_id`, `thread_id`) intentionally do not carry SQLite foreign keys to `orchestration_v2_projection_threads` or project projection tables, which are soft-deleted projections without foreign-key references anywhere in existing V2 migrations.

## `CouncilStore` Service

Implemented in [`apps/server/src/council/CouncilStore.ts`](../../apps/server/src/council/CouncilStore.ts).

`CouncilStore.layer` requires only `SqlClient.SqlClient` and `SecureRandom.SecureRandom`, so it is exported standalone without modifying `runtimeLayer.ts` or server bootstrap in this milestone.

Operations:

- Sessions: `createSession`, `getSession`, `getSessionSnapshot`, `listSessions`, `transitionSession`
- Participants: `addParticipant`, `getParticipant`, `listParticipants`, `updateParticipantStatus`
- Messages: `appendMessage`, `listMessages`
- Findings: `addFinding`, `listFindings`, `updateFindingDisposition`
- Events: `listEvents(sessionId, afterSequence?)`

Typed errors (`Schema.TaggedError`): `CouncilSessionNotFoundError`, `CouncilParticipantNotFoundError`, `CouncilFindingNotFoundError`, `CouncilInvalidTransitionError`, `CouncilConflictError` (`duplicate_id | idempotency_key | multiple_hosts | cross_session_reference | revision_mismatch`), `CouncilValidationError`, and `CouncilStorageError`.

Read methods run under `NodeSqliteClient.readOnly`; `getSessionSnapshot` executes inside a read-only transaction for a consistent view.

## Lifecycle Transitions

Enforced by `COUNCIL_SESSION_TRANSITIONS` / `canTransitionCouncilSession` in contracts and inside `CouncilStore.transitionSession`:

- `created` → `running`, `failed`, `cancelled`
- `running` → `waiting_approval`, `completed`, `failed`, `cancelled`
- `waiting_approval` → `running`, `completed`, `failed`, `cancelled`
- `completed`, `failed`, `cancelled` → terminal (no outgoing transitions)

Disallowed transitions fail with `CouncilInvalidTransitionError` and append no event.

## Event Journal, Idempotency, and Concurrency

- **Atomic state + event writes:** Every mutation executes in `sql.withTransaction(...)`. Event insert failures roll back the entity write.
- **Event types:** `session.created`, `session.status_changed`, `participant.created`, `participant.status_changed`, `message.created`, `finding.created`, `finding.disposition_changed`.
- **Sequence allocation:** `council_events.sequence` is allocated inside the write transaction as `COALESCE(MAX(sequence), 0) + 1` per session. `NodeSqliteClient` uses `BEGIN IMMEDIATE` and a single-permit writer semaphore, preventing sequence collisions and partial writes under concurrent mutations.
- **Idempotency:**
  - `createSession` matches by `sessionId` or `(projectId, idempotencyKey)`: identical payloads return the existing session with no new events; differing payloads fail with `CouncilConflictError`.
  - `addParticipant`, `appendMessage`, and `addFinding` match by entity ID (comparing canonical JSON for `metadata`): identical retries return the existing row with no new events; differing payloads fail with `CouncilConflictError`.
  - `transitionSession`, `updateParticipantStatus`, and `updateFindingDisposition` accept an optional `eventId`; retrying the same `eventId` with matching session, event type, and payload returns the current row without appending a duplicate event or bumping `revision`.
- **Optimistic concurrency:** `transitionSession` accepts `expectedRevision` and checks `WHERE session_id = ? AND revision = ?`, failing with `CouncilConflictError` (`revision_mismatch`) when stale.

## Not Implemented Yet

This milestone does not implement:

- Provider or CLI subprocess invocation.
- `ask`, `backforth`, `handoff`, or `loop` orchestration.
- Provider permission switches, read-only reviewer enforcement, or connector restrictions.
- Builder worktree creation.
- Plan approval execution, SHA-256 plan binding, or inspection fingerprints.
- Server RPC handlers, WebSocket/streaming endpoints, or `runtimeLayer.ts` wiring.
- Council panel or Council Live UI.

Note: Participant roles such as `reviewer` are stored metadata only; they do not enforce read-only access at the provider boundary yet.

## Verification Commands

```sh
# Contracts tests
.\node_modules\.bin\vp.cmd run --filter @t3tools/contracts test

# Migration and CouncilStore tests
.\node_modules\.bin\vp.cmd test run apps/server/src/persistence/Migrations.test.ts apps/server/src/council/CouncilStore.test.ts

# Format, Effect lint, and type checks on changed files
.\node_modules\.bin\effect-tsgo.cmd vp check packages/contracts/src/council.ts packages/contracts/src/council.test.ts packages/contracts/src/index.ts apps/server/src/persistence/Migrations/165_CouncilFoundation.ts apps/server/src/persistence/Migrations.ts apps/server/src/persistence/Migrations.test.ts apps/server/src/council/CouncilStore.ts apps/server/src/council/CouncilStore.test.ts

# Full branch check
.\node_modules\.bin\vp.cmd run check:changed
```
