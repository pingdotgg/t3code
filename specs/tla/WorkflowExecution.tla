---- MODULE WorkflowExecution ----
(*
 * Formal TLA+ specification of WorkflowEngine + WorkflowStateMachine:
 *   - apps/server/src/workflows/WorkflowStateMachine.ts
 *     (`ALLOWED_WORKFLOW_RUN_TRANSITIONS`, `ALLOWED_WORKFLOW_POOL_PLACE_TRANSITIONS`,
 *      `isTerminalWorkflowRunStatus`, `buildBroadcastWorkflowFrame`, `applyBroadcastWorkflowFrame`)
 *   - apps/server/src/workflows/WorkflowEngine.ts
 *     (`placesTaken`, `resumeRun`, `reconcile`, `wake`, `sweep`)
 *)
EXTENDS Naturals, FiniteSets

CONSTANTS Runs, Capacity, MaxRev

VARIABLES
  runStatus,
  runPlace,
  waitState,
  broadcastRev,
  subscriberRev

vars == <<runStatus, runPlace, waitState, broadcastRev, subscriberRev>>

RunStatuses == {"running", "waiting", "paused", "completed", "stopped", "skipped", "cancelled"}
TerminalStatuses == {"completed", "stopped", "skipped", "cancelled"}
PlaceStates == {"none", "queued", "held", "away", "returning"}
WaitStates == {"closed", "open", "signalled", "woken"}

HeldCount == Cardinality({r \in Runs : runPlace[r] = "held"})

AllowedRunTargets(s) ==
  CASE s = "running" -> {"waiting", "paused", "completed", "stopped", "skipped", "cancelled"}
    [] s = "waiting" -> {"running", "paused", "completed", "stopped", "skipped", "cancelled"}
    [] s = "paused"  -> {"running", "waiting", "cancelled", "stopped"}
    [] OTHER         -> {}

Init ==
  /\ runStatus = [r \in Runs |-> "running"]
  /\ runPlace = [r \in Runs |-> "none"]
  /\ waitState = "closed"
  /\ broadcastRev = 0
  /\ subscriberRev = 0

AskPoolPlace(r) ==
  /\ runStatus[r] = "running"
  /\ runPlace[r] = "none"
  /\ runPlace' = [runPlace EXCEPT ![r] = IF HeldCount < Capacity THEN "held" ELSE "queued"]
  /\ UNCHANGED <<runStatus, waitState, broadcastRev, subscriberRev>>

GrantQueuedPlace(r) ==
  /\ runStatus[r] = "running"
  /\ runPlace[r] = "queued"
  /\ HeldCount < Capacity
  /\ runPlace' = [runPlace EXCEPT ![r] = "held"]
  /\ UNCHANGED <<runStatus, waitState, broadcastRev, subscriberRev>>

WaitOnStep(r) ==
  /\ runStatus[r] = "running"
  /\ runStatus' = [runStatus EXCEPT ![r] = "waiting"]
  /\ UNCHANGED <<runPlace, waitState, broadcastRev, subscriberRev>>

ResumeFromWait(r) ==
  /\ runStatus[r] = "waiting"
  /\ runStatus' = [runStatus EXCEPT ![r] = "running"]
  /\ UNCHANGED <<runPlace, waitState, broadcastRev, subscriberRev>>

\* Pausing releases any held pool place (`held -> away`).
PauseRun(r) ==
  /\ runStatus[r] \in {"running", "waiting"}
  /\ runStatus' = [runStatus EXCEPT ![r] = "paused"]
  /\ runPlace' = [runPlace EXCEPT ![r] = IF runPlace[r] = "held" THEN "away" ELSE runPlace[r]]
  /\ UNCHANGED <<waitState, broadcastRev, subscriberRev>>

\* Resuming a paused run with an away place moves it to `returning` until capacity returns.
ResumePausedRun(r) ==
  /\ runStatus[r] = "paused"
  /\ runStatus' = [runStatus EXCEPT ![r] = "running"]
  /\ runPlace' = [runPlace EXCEPT ![r] = IF runPlace[r] = "away" THEN "returning" ELSE runPlace[r]]
  /\ UNCHANGED <<waitState, broadcastRev, subscriberRev>>

ReacquireReturningPlace(r) ==
  /\ runStatus[r] = "running"
  /\ runPlace[r] = "returning"
  /\ HeldCount < Capacity
  /\ runPlace' = [runPlace EXCEPT ![r] = "held"]
  /\ UNCHANGED <<runStatus, waitState, broadcastRev, subscriberRev>>

FinishRun(r, term) ==
  /\ term \in AllowedRunTargets(runStatus[r])
  /\ term \in TerminalStatuses
  /\ runStatus' = [runStatus EXCEPT ![r] = term]
  /\ runPlace' = [runPlace EXCEPT ![r] = "none"]
  /\ UNCHANGED <<waitState, broadcastRev, subscriberRev>>

OpenWait ==
  /\ waitState = "closed"
  /\ waitState' = "open"
  /\ UNCHANGED <<runStatus, runPlace, broadcastRev, subscriberRev>>

SignalWait ==
  /\ waitState = "open"
  /\ waitState' = "signalled"
  /\ UNCHANGED <<runStatus, runPlace, broadcastRev, subscriberRev>>

WakeWait ==
  /\ waitState = "signalled"
  /\ waitState' = "woken"
  /\ UNCHANGED <<runStatus, runPlace, broadcastRev, subscriberRev>>

PublishFrame ==
  /\ broadcastRev < MaxRev
  /\ broadcastRev' = broadcastRev + 1
  /\ UNCHANGED <<runStatus, runPlace, waitState, subscriberRev>>

SubscriberCatchUp ==
  /\ subscriberRev < broadcastRev
  /\ subscriberRev' = broadcastRev
  /\ UNCHANGED <<runStatus, runPlace, waitState, broadcastRev>>

TerminalStutter ==
  /\ \A r \in Runs : runStatus[r] \in TerminalStatuses
  /\ waitState \in {"closed", "woken"}
  /\ subscriberRev = broadcastRev
  /\ UNCHANGED vars

Next ==
  \/ \E r \in Runs :
       \/ AskPoolPlace(r)
       \/ GrantQueuedPlace(r)
       \/ WaitOnStep(r)
       \/ ResumeFromWait(r)
       \/ PauseRun(r)
       \/ ResumePausedRun(r)
       \/ ReacquireReturningPlace(r)
       \/ \E term \in TerminalStatuses : FinishRun(r, term)
  \/ OpenWait
  \/ SignalWait
  \/ WakeWait
  \/ PublishFrame
  \/ SubscriberCatchUp
  \/ TerminalStutter

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ \A r \in Runs : WF_vars(GrantQueuedPlace(r) \/ ReacquireReturningPlace(r))
  /\ \A r \in Runs : WF_vars(\E term \in TerminalStatuses : FinishRun(r, term))
  /\ WF_vars(WakeWait)
  /\ WF_vars(SubscriberCatchUp)

TypeOK ==
  /\ runStatus \in [Runs -> RunStatuses]
  /\ runPlace \in [Runs -> PlaceStates]
  /\ waitState \in WaitStates
  /\ broadcastRev \in 0..MaxRev
  /\ subscriberRev \in 0..MaxRev

PoolCapacityBound == HeldCount <= Capacity

PausedRunHoldsNoPlace ==
  \A r \in Runs : runStatus[r] = "paused" => runPlace[r] /= "held"

TerminalRunHoldsNoPlace ==
  \A r \in Runs : runStatus[r] \in TerminalStatuses => runPlace[r] = "none"

SubscriberNeverAhead == subscriberRev <= broadcastRev

TerminalStatusAbsorbing ==
  [][\A r \in Runs : runStatus[r] \in TerminalStatuses => runStatus'[r] = runStatus[r]]_vars

PoolPlaceValidTransitions ==
  [][\A r \in Runs :
       \/ runPlace'[r] = runPlace[r]
       \/ runPlace'[r] = "none"
       \/ (runPlace[r] = "none" /\ runPlace'[r] \in {"queued", "held"})
       \/ (runPlace[r] = "queued" /\ runPlace'[r] = "held")
       \/ (runPlace[r] = "held" /\ runPlace'[r] = "away")
       \/ (runPlace[r] = "away" /\ runPlace'[r] = "returning")
       \/ (runPlace[r] = "returning" /\ runPlace'[r] \in {"held", "away"})]_vars

EventuallyAllRunsTerminate ==
  <>(\A r \in Runs : runStatus[r] \in TerminalStatuses)

====
