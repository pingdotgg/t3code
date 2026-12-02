# Formal TLA+ Specifications

This directory contains formal TLA+ specifications and TLC-compatible `.cfg` model configurations for high-value concurrent and lifecycle state machines in `mncode`. The Node runner exhaustively checks the configured bounds with `everystate`. Runtime trace checks for selected models live in `apps/server/src/formal/TlaConformance.test.ts`.

## Verification Commands

```bash
# Run every spec via the Node runner (auto-detects everystate)
node scripts/verify-tla.ts --require-everystate

# Run TypeScript runtime trace conformance + pure-TS invariant checks
cd apps/server && vp test run src/formal/TlaConformance.test.ts
```

## Specifications

| Spec                        | Real Source Mapping                                                                                                                                                                                                                                                                         | Key Safety Invariants                                                                                                                         | Liveness / Temporal Properties                                                       | Exhaustive State Count (Depth, Time)                              |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ | ----------------------------------------------------------------- |
| `ScheduledTaskLifecycle`    | `apps/server/src/scheduledTasks/ScheduledTaskService.ts` (`withTaskLifecycleLock`, `liveTaskGenerations`, `upsert`, `saveTask`, `runTask`, `deleteTask`, `deleteForThread`, `markCompleted`) + `apps/server/src/bots/BotService.ts` (`delete`, `deletedScheduleTaskIds`, `prepareDispatch`) | `TypeOK`, `NoZombieGeneration`, `NoStaleDispatch`, `NoStaleRunStamp`, `NoUpdateResurrection`                                                  | `InFlightUpsertDrains`, `InFlightRunDrains`                                          | `478` distinct / `1,302` generated (`depth 16`, `0.38s`)          |
| `BotHandoffAndLifecycle`    | `apps/server/src/bots/BotStateMachines.ts`, `BotHandoffService.ts`, `BotService.ts`, `Mncode002_Bots.ts`                                                                                                                                                                                    | `TypeOK`, `DeletedBotNoActiveSchedules`, `DeletedBotNoHandoffs`, `NoSelfHandoff`, `DepthBounded`, `ActiveHandoffAcyclic`                      | `DeletedBotPermanent`, `TerminalHandoffAbsorbing`                                    | `238,589` distinct / `2,414,699` generated (`depth 13`, `17.89s`) |
| `RunAndProviderSession`     | `apps/server/src/orchestration-v2/RunStateMachine.ts`, `ProviderSessionStateMachine.ts`                                                                                                                                                                                                     | `TypeOK`, `RunFieldsConsistent`, `IdleCountdownRequiresZeroBusy`, `NeverReleaseWhileBusy`, `NeverRevokeSharedCredential`                      | `RunTerminalNoBackward`, `SessionClosedAbsorbing`, `EventuallyRunTerminates`         | `460` distinct / `2,571` generated (`depth 11`, `1.22s`)          |
| `WorkflowExecution`         | `apps/server/src/workflows/WorkflowStateMachine.ts`, `WorkflowEngine.ts`                                                                                                                                                                                                                    | `TypeOK`, `PoolCapacityBound`, `PausedRunHoldsNoPlace`, `TerminalRunHoldsNoPlace`, `SubscriberNeverAhead`                                     | `TerminalStatusAbsorbing`, `PoolPlaceValidTransitions`, `EventuallyAllRunsTerminate` | `5,400` distinct / `49,675` generated (`depth 15`, `1.42s`)       |
| `ClientConnectionAndThread` | `packages/client-runtime/src/connection/model.ts`, `supervisor.ts`, `packages/client-runtime/src/state/threadState.ts`, `threads.ts`                                                                                                                                                        | `TypeOK`, `SupervisorStateValid`, `ThreadStateValid`                                                                                          | `DeletedThreadAbsorbing`                                                             | `1,218` distinct / `6,539` generated (`depth 17`, `0.07s`)        |
| `WebhookDeliveryAndOutbox`  | `apps/server/src/scheduledTasks/WebhookDeliveryStateMachine.ts`, `apps/server/src/orchestration-v2/EffectOutbox.ts`                                                                                                                                                                         | `TypeOK`, `WebhookAtMostOnce`, `WebhookNoStrandedDispatching`, `OutboxLeaseConsistency`, `OutboxCompletedAtConsistency`, `OutboxFifoOrdering` | `TerminalStatesAbsorbing`, `EventuallyAllSettle`                                     | `1,339` distinct / `4,287` generated (`depth 15`, `0.28s`)        |

## OpenConnect link fencing

`OpenConnectLinkFencing` follows the versioned link and unlink commands in
`UserVaultDO.provisionEnvironment`, `UserVaultDO.processDeletionOutbox`, and
`EnvironmentEdgeDO`. A provision writes Edge before D1. An unlink writes D1 before Edge and
acknowledges only after both reply. The model allows each write to be delayed, delivered again,
or applied without a reply. After an acknowledged unlink, each store stays inactive unless it
accepts a higher revision from an intentional relink.

TLC 2.19 and the suite runner checked 3,125 distinct states across five revisions. Removing either
store’s fence produced a counterexample. The model covers one account and environment and assumes
atomic writes within each store. Legacy requests without revision stamps and eventual completion
during outages are outside the model.

## Negative Control (Planted ABA Bug)

Removing the `liveGen = runSnapGen` generation check in `ScheduledTaskLifecycle.tla#RunPrepareDispatch` (relying solely on `dbCreatedAt = runSnapCreatedAt`) triggers an immediate safety failure (`everystate` exit `12`, `NoStaleDispatch` violated at depth `9`, `127` distinct states):

1. `UpsertBegin` + `UpsertSaveCreate` at `clock = 1` (`liveGen = 1`, `dbCreatedAt = 1`)
2. `RunPreRead` + `RunMarkRunning` captures `runSnapGen = 1`, `runSnapCreatedAt = 1`
3. `DeleteTask` deletes generation `1` (`deletedGens = {1}`)
4. `UpsertBegin` + `UpsertSaveCreate` recreates the task at the same `clock = 1` (`liveGen = 2`, `dbCreatedAt = 1`)
5. `RunPrepareDispatch` observes `dbCreatedAt = runSnapCreatedAt` (`1 = 1`) and allows stale dispatch of deleted generation `1`.

## Implicit FSM Gaps Discovered in Production Code

1. **`ScheduledTaskService.setEnabled` (`apps/server/src/scheduledTasks/ScheduledTaskService.ts:1800-1847`)**: Does not acquire `withTaskLifecycleLock(input.id)` and its SQL `UPDATE ... WHERE task_id = ${input.id}` does not check `created_at` or `liveTaskGenerations`. A concurrent `delete` + same-ID `upsert` (or `upsert` schedule edit) can be overwritten by a racing `setEnabled`.
2. **`BotHandoffService.create` vs `BotService.delete` (`apps/server/src/bots/BotHandoffService.ts:78-283`, `apps/server/src/bots/BotService.ts:736-783`)**: `BotHandoffService.create` acquires its own `lock` instead of coordinating with `BotService.writeLock` / `deletingBotIds`. If `BotService.delete(toBotId)` deletes the bot and cascades `bot_handoffs` between `store.upsertHandoff(workingHandoff)` and `botService.launchThread`, the failure handler (`line 266`) attempts `store.upsertHandoff(failedHandoff)` referencing a deleted `to_bot_id` (FK violation `io_error`, or orphaned row if FK checks are disabled).
3. **`EnvironmentThreadState` `setStreamError` & `validateEnvironmentThreadState` (`packages/client-runtime/src/state/threads.ts:457-471`, `packages/client-runtime/src/state/threadState.ts:50-52`)**: Unlike `setConnecting` (`line 428`) and `setReady` (`line 437`), `setStreamError` does not short-circuit on `current.status === "deleted"`, so a stream teardown error arriving right after `setDeleted()` attaches `error: Option.some(message)` onto a `"deleted"` thread state, and `validateEnvironmentThreadState` does not forbid `Option.isSome(state.error)` for `"deleted"`.
