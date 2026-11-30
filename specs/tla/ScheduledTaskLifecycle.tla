---- MODULE ScheduledTaskLifecycle ----
(*
 * Formal TLA+ specification of ScheduledTaskService lifecycle concurrency:
 *   - apps/server/src/scheduledTasks/ScheduledTaskService.ts
 *     (`withTaskLifecycleLock`, `liveTaskGenerations`, `ensureTaskGeneration`,
 *      `upsert`, `saveTask`, `runTask`, `deleteTask`, `deleteForThread`, `markCompleted`)
 *   - apps/server/src/bots/BotService.ts (`delete`, `deletedScheduleTaskIds`, `prepareDispatch`)
 *
 * Models concurrent upsert (create/update), runTask (pre-read -> markRunning ->
 * prepareDispatch generation check -> launch -> markCompleted), and deleteTask,
 * including same-millisecond ABA delete + recreate (`clock` need not advance).
 *)
EXTENDS Naturals, FiniteSets

CONSTANTS MaxEpoch, MaxGen

VARIABLES
  clock,
  dbExists,
  dbCreatedAt,
  dbRunStatus,
  dbRunStartedAt,
  nextGen,
  liveGen,
  upsertPhase,
  upsertSnapExists,
  upsertSnapCreatedAt,
  upsertSnapGen,
  runPhase,
  runSnapCreatedAt,
  runSnapGen,
  runStartedAt,
  deletedGens,
  checkedStaleDispatch,
  stampedStaleRow,
  resurrectedViaUpdate

vars == <<
  clock, dbExists, dbCreatedAt, dbRunStatus, dbRunStartedAt,
  nextGen, liveGen,
  upsertPhase, upsertSnapExists, upsertSnapCreatedAt, upsertSnapGen,
  runPhase, runSnapCreatedAt, runSnapGen, runStartedAt,
  deletedGens, checkedStaleDispatch, stampedStaleRow, resurrectedViaUpdate
>>

Init ==
  /\ clock = 1
  /\ dbExists = FALSE
  /\ dbCreatedAt = 0
  /\ dbRunStatus = "none"
  /\ dbRunStartedAt = 0
  /\ nextGen = 0
  /\ liveGen = 0
  /\ upsertPhase = "idle"
  /\ upsertSnapExists = FALSE
  /\ upsertSnapCreatedAt = 0
  /\ upsertSnapGen = 0
  /\ runPhase = "idle"
  /\ runSnapCreatedAt = 0
  /\ runSnapGen = 0
  /\ runStartedAt = 0
  /\ deletedGens = {}
  /\ checkedStaleDispatch = FALSE
  /\ stampedStaleRow = FALSE
  /\ resurrectedViaUpdate = FALSE

\* Time may advance or stay constant (allowing same-millisecond ABA delete + recreate).
ClockTick ==
  /\ clock < MaxEpoch
  /\ clock' = clock + 1
  /\ UNCHANGED <<
       dbExists, dbCreatedAt, dbRunStatus, dbRunStartedAt,
       nextGen, liveGen,
       upsertPhase, upsertSnapExists, upsertSnapCreatedAt, upsertSnapGen,
       runPhase, runSnapCreatedAt, runSnapGen, runStartedAt,
       deletedGens, checkedStaleDispatch, stampedStaleRow, resurrectedViaUpdate
     >>

\* Upsert step 1 (under withTaskLifecycleLock): read current task & ensure generation.
UpsertBegin ==
  /\ upsertPhase = "idle"
  /\ (~dbExists => nextGen < MaxGen)
  /\ IF dbExists
     THEN
       /\ (liveGen = 0 => nextGen < MaxGen)
       /\ LET assignedGen == IF liveGen > 0 THEN liveGen ELSE nextGen + 1
          IN /\ nextGen' = IF liveGen > 0 THEN nextGen ELSE nextGen + 1
             /\ liveGen' = assignedGen
             /\ upsertSnapExists' = TRUE
             /\ upsertSnapCreatedAt' = dbCreatedAt
             /\ upsertSnapGen' = assignedGen
     ELSE
       /\ nextGen' = nextGen
       /\ liveGen' = liveGen
       /\ upsertSnapExists' = FALSE
       /\ upsertSnapCreatedAt' = 0
       /\ upsertSnapGen' = 0
  /\ upsertPhase' = "computed"
  /\ UNCHANGED <<
       clock, dbExists, dbCreatedAt, dbRunStatus, dbRunStartedAt,
       runPhase, runSnapCreatedAt, runSnapGen, runStartedAt,
       deletedGens, checkedStaleDispatch, stampedStaleRow, resurrectedViaUpdate
     >>

\* Upsert step 2a (under withTaskLifecycleLock): saveTask with requireExisting = FALSE.
UpsertSaveCreate ==
  /\ upsertPhase = "computed"
  /\ ~upsertSnapExists
  /\ nextGen < MaxGen
  /\ dbExists' = TRUE
  /\ dbCreatedAt' = IF dbExists THEN dbCreatedAt ELSE clock
  /\ dbRunStatus' = IF dbExists THEN dbRunStatus ELSE "never"
  /\ dbRunStartedAt' = IF dbExists THEN dbRunStartedAt ELSE 0
  /\ nextGen' = nextGen + 1
  /\ liveGen' = nextGen + 1
  /\ upsertPhase' = "idle"
  /\ upsertSnapExists' = FALSE
  /\ upsertSnapCreatedAt' = 0
  /\ upsertSnapGen' = 0
  /\ UNCHANGED <<
       clock, runPhase, runSnapCreatedAt, runSnapGen, runStartedAt,
       deletedGens, checkedStaleDispatch, stampedStaleRow, resurrectedViaUpdate
     >>

\* Upsert step 2b (under withTaskLifecycleLock): saveTask with requireExisting = TRUE.
\* Guarded by `liveGen = upsertSnapGen` and `dbExists`: stale updates after delete/recreate fail cleanly.
UpsertSaveUpdate ==
  /\ upsertPhase = "computed"
  /\ upsertSnapExists
  /\ IF dbExists /\ upsertSnapGen > 0 /\ liveGen = upsertSnapGen
     THEN
       /\ dbExists' = TRUE
       /\ resurrectedViaUpdate' = resurrectedViaUpdate
     ELSE
       /\ dbExists' = dbExists
       /\ resurrectedViaUpdate' = resurrectedViaUpdate
  /\ upsertPhase' = "idle"
  /\ upsertSnapExists' = FALSE
  /\ upsertSnapCreatedAt' = 0
  /\ upsertSnapGen' = 0
  /\ UNCHANGED <<
       clock, dbCreatedAt, dbRunStatus, dbRunStartedAt, nextGen, liveGen,
       runPhase, runSnapCreatedAt, runSnapGen, runStartedAt,
       deletedGens, checkedStaleDispatch, stampedStaleRow
     >>

\* RunTask step 1 (under withTaskLifecycleLock; serialized per task by activeRuns).
RunPreRead ==
  /\ runPhase = "idle"
  /\ dbExists
  /\ (liveGen = 0 => nextGen < MaxGen)
  /\ LET assignedGen == IF liveGen > 0 THEN liveGen ELSE nextGen + 1
     IN /\ nextGen' = IF liveGen > 0 THEN nextGen ELSE nextGen + 1
        /\ liveGen' = assignedGen
        /\ runSnapCreatedAt' = dbCreatedAt
        /\ runSnapGen' = assignedGen
  /\ runPhase' = "pre_read"
  /\ runStartedAt' = 0
  /\ UNCHANGED <<
       clock, dbExists, dbCreatedAt, dbRunStatus, dbRunStartedAt,
       upsertPhase, upsertSnapExists, upsertSnapCreatedAt, upsertSnapGen,
       deletedGens, checkedStaleDispatch, stampedStaleRow, resurrectedViaUpdate
     >>

\* RunTask step 2 (outside lock): markRunning in SQLite (`WHERE task_id = ...`).
RunMarkRunning ==
  /\ runPhase = "pre_read"
  /\ IF dbExists
     THEN
       /\ dbRunStatus' = "running"
       /\ dbRunStartedAt' = clock
       /\ runStartedAt' = clock
       /\ runPhase' = "marked_running"
       /\ runSnapCreatedAt' = runSnapCreatedAt
       /\ runSnapGen' = runSnapGen
     ELSE
       /\ dbRunStatus' = dbRunStatus
       /\ dbRunStartedAt' = dbRunStartedAt
       /\ runStartedAt' = 0
       /\ runPhase' = "idle"
       /\ runSnapCreatedAt' = 0
       /\ runSnapGen' = 0
  /\ UNCHANGED <<
       clock, dbExists, dbCreatedAt, nextGen, liveGen,
       upsertPhase, upsertSnapExists, upsertSnapCreatedAt, upsertSnapGen,
       deletedGens, checkedStaleDispatch, stampedStaleRow, resurrectedViaUpdate
     >>

\* RunTask step 3 (under withTaskLifecycleLock): prepareDispatch guard (`createdAt` AND `liveGen`).
RunPrepareDispatch ==
  /\ runPhase = "marked_running"
  /\ IF dbExists /\ dbCreatedAt = runSnapCreatedAt /\ liveGen = runSnapGen
     THEN
       /\ runPhase' = "pre_launch_checked"
       /\ checkedStaleDispatch' = (checkedStaleDispatch \/ (runSnapGen \in deletedGens))
       /\ runSnapCreatedAt' = runSnapCreatedAt
       /\ runSnapGen' = runSnapGen
       /\ runStartedAt' = runStartedAt
     ELSE
       /\ runPhase' = "idle"
       /\ checkedStaleDispatch' = checkedStaleDispatch
       /\ runSnapCreatedAt' = 0
       /\ runSnapGen' = 0
       /\ runStartedAt' = 0
  /\ UNCHANGED <<
       clock, dbExists, dbCreatedAt, dbRunStatus, dbRunStartedAt, nextGen, liveGen,
       upsertPhase, upsertSnapExists, upsertSnapCreatedAt, upsertSnapGen,
       deletedGens, stampedStaleRow, resurrectedViaUpdate
     >>

\* RunTask step 4 (outside lock): launch + markCompleted (`WHERE task_id = ... AND last_run_at = startedAtIso`).
RunDispatchAndComplete ==
  /\ runPhase = "pre_launch_checked"
  /\ IF dbExists /\ dbRunStatus = "running" /\ dbRunStartedAt = runStartedAt
     THEN
       /\ dbRunStatus' = "succeeded"
       /\ stampedStaleRow' = (stampedStaleRow \/ (liveGen /= runSnapGen))
     ELSE
       /\ dbRunStatus' = dbRunStatus
       /\ stampedStaleRow' = stampedStaleRow
  /\ runPhase' = "idle"
  /\ runSnapCreatedAt' = 0
  /\ runSnapGen' = 0
  /\ runStartedAt' = 0
  /\ UNCHANGED <<
       clock, dbExists, dbCreatedAt, dbRunStartedAt, nextGen, liveGen,
       upsertPhase, upsertSnapExists, upsertSnapCreatedAt, upsertSnapGen,
       deletedGens, checkedStaleDispatch, resurrectedViaUpdate
     >>

\* DeleteTask / DeleteForThread (under withTaskLifecycleLock): deletes SQLite row & clears liveTaskGenerations.
DeleteTask ==
  /\ dbExists
  /\ dbExists' = FALSE
  /\ dbCreatedAt' = 0
  /\ dbRunStatus' = "none"
  /\ dbRunStartedAt' = 0
  /\ deletedGens' = IF liveGen > 0 THEN deletedGens \cup {liveGen} ELSE deletedGens
  /\ liveGen' = 0
  /\ UNCHANGED <<
       clock, nextGen,
       upsertPhase, upsertSnapExists, upsertSnapCreatedAt, upsertSnapGen,
       runPhase, runSnapCreatedAt, runSnapGen, runStartedAt,
       checkedStaleDispatch, stampedStaleRow, resurrectedViaUpdate
     >>

\* Bounded horizon stuttering step once generation budget is exhausted in idle state.
IdleStutter ==
  /\ nextGen = MaxGen
  /\ ~dbExists
  /\ upsertPhase = "idle"
  /\ runPhase = "idle"
  /\ UNCHANGED vars

Next ==
  \/ ClockTick
  \/ UpsertBegin
  \/ UpsertSaveCreate
  \/ UpsertSaveUpdate
  \/ RunPreRead
  \/ RunMarkRunning
  \/ RunPrepareDispatch
  \/ RunDispatchAndComplete
  \/ DeleteTask
  \/ IdleStutter

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(UpsertSaveCreate)
  /\ WF_vars(UpsertSaveUpdate)
  /\ WF_vars(RunMarkRunning)
  /\ WF_vars(RunPrepareDispatch)
  /\ WF_vars(RunDispatchAndComplete)

TypeOK ==
  /\ clock \in 1..MaxEpoch
  /\ dbExists \in BOOLEAN
  /\ dbCreatedAt \in 0..MaxEpoch
  /\ dbRunStatus \in {"none", "never", "running", "succeeded", "failed"}
  /\ dbRunStartedAt \in 0..MaxEpoch
  /\ nextGen \in 0..MaxGen
  /\ liveGen \in 0..MaxGen
  /\ upsertPhase \in {"idle", "computed"}
  /\ upsertSnapExists \in BOOLEAN
  /\ upsertSnapCreatedAt \in 0..MaxEpoch
  /\ upsertSnapGen \in 0..MaxGen
  /\ runPhase \in {"idle", "pre_read", "marked_running", "pre_launch_checked"}
  /\ runSnapCreatedAt \in 0..MaxEpoch
  /\ runSnapGen \in 0..MaxGen
  /\ runStartedAt \in 0..MaxEpoch
  /\ deletedGens \subseteq (1..MaxGen)
  /\ checkedStaleDispatch \in BOOLEAN
  /\ stampedStaleRow \in BOOLEAN
  /\ resurrectedViaUpdate \in BOOLEAN

NoZombieGeneration ==
  /\ (~dbExists => (liveGen = 0 /\ dbCreatedAt = 0 /\ dbRunStatus = "none"))
  /\ (dbExists => (liveGen \notin deletedGens /\ dbCreatedAt > 0))

NoStaleDispatch == ~checkedStaleDispatch

NoStaleRunStamp == ~stampedStaleRow

NoUpdateResurrection == ~resurrectedViaUpdate

InFlightUpsertDrains == (upsertPhase /= "idle") ~> (upsertPhase = "idle")
InFlightRunDrains == (runPhase /= "idle") ~> (runPhase = "idle")

====
