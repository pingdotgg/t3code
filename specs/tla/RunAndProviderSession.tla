---- MODULE RunAndProviderSession ----
(*
 * Formal TLA+ specification of OrchestrationV2Run + ProviderSession lifecycle:
 *   - apps/server/src/orchestration-v2/RunStateMachine.ts
 *     (`ALLOWED_RUN_TRANSITIONS`, `isTerminalRunStatus`, `checkRunInvariants`, `transitionRun`)
 *   - apps/server/src/orchestration-v2/ProviderSessionStateMachine.ts
 *     (`ALLOWED_PROVIDER_SESSION_TRANSITIONS`, `canReleaseForIdleGeneration`,
 *      `canStartIdleCountdown`, `shouldRevokeMcpCredential`)
 *)
EXTENDS Naturals

CONSTANT MaxGen

VARIABLES
  runStatus,
  queuePosition,
  hasCompletedAt,
  attemptActive,
  sessionPhase,
  busyTurns,
  idleGen,
  timerGen,
  credShared,
  credRevoked

vars == <<
  runStatus, queuePosition, hasCompletedAt, attemptActive,
  sessionPhase, busyTurns, idleGen, timerGen, credShared, credRevoked
>>

RunStatuses == {
  "queued", "preparing", "starting", "running", "waiting",
  "completed", "failed", "interrupted", "cancelled", "rolled_back"
}
TerminalRunStatuses == {"completed", "failed", "interrupted", "cancelled", "rolled_back"}
SessionPhases == {"opening", "active", "idle_countdown", "releasing", "closed"}

AllowedRunTargets(s) ==
  CASE s = "queued"      -> {"preparing", "starting", "running", "failed", "cancelled"}
    [] s = "preparing"   -> {"starting", "running", "waiting", "completed", "failed", "interrupted", "cancelled"}
    [] s = "starting"    -> {"running", "waiting", "completed", "failed", "interrupted", "cancelled"}
    [] s = "running"     -> {"waiting", "completed", "failed", "interrupted", "cancelled", "rolled_back"}
    [] s = "waiting"     -> {"running", "starting", "completed", "failed", "interrupted", "cancelled", "rolled_back"}
    [] s = "completed"   -> {"rolled_back"}
    [] s = "failed"      -> {"rolled_back"}
    [] s = "interrupted" -> {"rolled_back"}
    [] s = "cancelled"   -> {"rolled_back"}
    [] OTHER             -> {}

Init ==
  /\ runStatus = "queued"
  /\ queuePosition = 1
  /\ hasCompletedAt = FALSE
  /\ attemptActive = FALSE
  /\ sessionPhase = "opening"
  /\ busyTurns = 0
  /\ idleGen = 0
  /\ timerGen = 0
  /\ credShared = FALSE
  /\ credRevoked = FALSE

RunTransition(nextStatus) ==
  /\ nextStatus \in AllowedRunTargets(runStatus)
  /\ runStatus' = nextStatus
  /\ queuePosition' = 0
  /\ hasCompletedAt' = (nextStatus \in TerminalRunStatuses)
  /\ attemptActive' = (nextStatus \notin TerminalRunStatuses)
  /\ UNCHANGED <<sessionPhase, busyTurns, idleGen, timerGen, credShared, credRevoked>>

SessionOpened ==
  /\ sessionPhase = "opening"
  /\ sessionPhase' = "active"
  /\ UNCHANGED <<runStatus, queuePosition, hasCompletedAt, attemptActive, busyTurns, idleGen, timerGen, credShared, credRevoked>>

SessionAbortOpening ==
  /\ sessionPhase = "opening"
  /\ sessionPhase' = "releasing"
  /\ UNCHANGED <<runStatus, queuePosition, hasCompletedAt, attemptActive, busyTurns, idleGen, timerGen, credShared, credRevoked>>

SessionTurnStart ==
  /\ sessionPhase \in {"active", "idle_countdown"}
  /\ busyTurns < 2
  /\ idleGen < MaxGen
  /\ sessionPhase' = "active"
  /\ busyTurns' = busyTurns + 1
  /\ idleGen' = idleGen + 1
  /\ UNCHANGED <<runStatus, queuePosition, hasCompletedAt, attemptActive, timerGen, credShared, credRevoked>>

SessionTurnEnd ==
  /\ sessionPhase = "active"
  /\ busyTurns > 0
  /\ idleGen < MaxGen
  /\ LET nextBusy == busyTurns - 1
         nextGen == idleGen + 1
     IN /\ busyTurns' = nextBusy
        /\ idleGen' = nextGen
        /\ sessionPhase' = IF nextBusy = 0 THEN "idle_countdown" ELSE "active"
        /\ timerGen' = IF nextBusy = 0 THEN (IF timerGen > 0 THEN timerGen ELSE nextGen) ELSE timerGen
  /\ UNCHANGED <<runStatus, queuePosition, hasCompletedAt, attemptActive, credShared, credRevoked>>

SessionScheduleIdle ==
  /\ sessionPhase = "active"
  /\ busyTurns = 0
  /\ timerGen = 0
  /\ idleGen < MaxGen
  /\ sessionPhase' = "idle_countdown"
  /\ idleGen' = idleGen + 1
  /\ timerGen' = idleGen + 1
  /\ UNCHANGED <<runStatus, queuePosition, hasCompletedAt, attemptActive, busyTurns, credShared, credRevoked>>

\* Models canReleaseForIdleGeneration: only transitions to releasing if busyTurns = 0 and idleGen = timerGen.
SessionIdleTimerFires ==
  /\ timerGen > 0
  /\ busyTurns = 0
  /\ idleGen = timerGen
  /\ sessionPhase \in {"active", "idle_countdown"}
  /\ sessionPhase' = "releasing"
  /\ timerGen' = 0
  /\ UNCHANGED <<runStatus, queuePosition, hasCompletedAt, attemptActive, busyTurns, idleGen, credShared, credRevoked>>

\* Stale timer dropped safely when busyTurns > 0 or idleGen /= timerGen.
SessionIdleTimerDropped ==
  /\ timerGen > 0
  /\ (busyTurns > 0 \/ idleGen /= timerGen)
  /\ timerGen' = 0
  /\ UNCHANGED <<runStatus, queuePosition, hasCompletedAt, attemptActive, sessionPhase, busyTurns, idleGen, credShared, credRevoked>>

\* Models shouldRevokeMcpCredential: revokes only if not shared elsewhere.
SessionClose ==
  /\ sessionPhase = "releasing"
  /\ sessionPhase' = "closed"
  /\ timerGen' = 0
  /\ credRevoked' = (credRevoked \/ ~credShared)
  /\ UNCHANGED <<runStatus, queuePosition, hasCompletedAt, attemptActive, busyTurns, idleGen, credShared>>

ToggleCredShared ==
  /\ sessionPhase /= "closed"
  /\ credShared' = ~credShared
  /\ UNCHANGED <<runStatus, queuePosition, hasCompletedAt, attemptActive, sessionPhase, busyTurns, idleGen, timerGen, credRevoked>>

TerminalStutter ==
  /\ runStatus \in TerminalRunStatuses
  /\ sessionPhase = "closed"
  /\ UNCHANGED vars

Next ==
  \/ \E nextStatus \in RunStatuses : RunTransition(nextStatus)
  \/ SessionOpened
  \/ SessionAbortOpening
  \/ SessionTurnStart
  \/ SessionTurnEnd
  \/ SessionScheduleIdle
  \/ SessionIdleTimerFires
  \/ SessionIdleTimerDropped
  \/ SessionClose
  \/ ToggleCredShared
  \/ TerminalStutter

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(\E s \in TerminalRunStatuses : RunTransition(s))
  /\ WF_vars(SessionClose)

TypeOK ==
  /\ runStatus \in RunStatuses
  /\ queuePosition \in {0, 1}
  /\ hasCompletedAt \in BOOLEAN
  /\ attemptActive \in BOOLEAN
  /\ sessionPhase \in SessionPhases
  /\ busyTurns \in 0..2
  /\ idleGen \in 0..MaxGen
  /\ timerGen \in 0..MaxGen
  /\ credShared \in BOOLEAN
  /\ credRevoked \in BOOLEAN

\* Matches RunStateMachine.checkRunInvariants.
RunFieldsConsistent ==
  /\ (runStatus = "queued") <=> (queuePosition = 1)
  /\ (runStatus \in TerminalRunStatuses) <=> hasCompletedAt
  /\ (runStatus \in TerminalRunStatuses) => ~attemptActive

IdleCountdownRequiresZeroBusy ==
  sessionPhase = "idle_countdown" => busyTurns = 0

NeverReleaseWhileBusy ==
  sessionPhase \in {"releasing", "closed"} => busyTurns = 0

NeverRevokeSharedCredential ==
  credRevoked => ~credShared

RunTerminalNoBackward ==
  [][(runStatus \in TerminalRunStatuses) => (runStatus' = runStatus \/ runStatus' = "rolled_back")]_vars

SessionClosedAbsorbing ==
  [][(sessionPhase = "closed") => (sessionPhase' = "closed")]_vars

EventuallyRunTerminates ==
  <>(runStatus \in TerminalRunStatuses)

====
