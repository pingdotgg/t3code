---- MODULE ClientConnectionAndThread ----
(*
 * Formal TLA+ specification of SupervisorConnectionState + EnvironmentThreadState:
 *   - packages/client-runtime/src/connection/model.ts (`validateSupervisorConnectionState`)
 *   - packages/client-runtime/src/connection/supervisor.ts (`EnvironmentSupervisor`)
 *   - packages/client-runtime/src/state/threadState.ts (`validateEnvironmentThreadState`)
 *   - packages/client-runtime/src/state/threads.ts
 *     (`setConnecting`, `setReady`, `setDisconnected`, `setStreamError`, `setDeleted`, `setThread`)
 *)
EXTENDS Naturals

VARIABLES
  desired,
  network,
  connPhase,
  connStage,
  attempt,
  connGen,
  hasFailure,
  hasRetryAt,
  refusedCount,
  threadStatus,
  hasData,
  threadSeq,
  hasThreadError

vars == <<
  desired, network, connPhase, connStage, attempt, connGen, hasFailure, hasRetryAt, refusedCount,
  threadStatus, hasData, threadSeq, hasThreadError
>>

Networks == {"unknown", "offline", "online"}
ConnPhases == {"available", "offline", "connecting", "backoff", "connected", "blocked"}
ConnStages == {"none", "preparing", "opening", "synchronizing"}
ThreadStatuses == {"empty", "cached", "synchronizing", "live", "deleted"}

StatusWithoutLive(d) == IF d THEN "cached" ELSE "empty"

NextThreadOnConnecting(ts, err) ==
  IF ts = "deleted" \/ err THEN ts ELSE "synchronizing"

NextThreadOnReady(ts, err) ==
  IF ts = "live" \/ ts = "deleted" \/ err THEN ts ELSE "synchronizing"

NextThreadOnDisconnect(ts, d) ==
  IF ts = "deleted" THEN "deleted" ELSE StatusWithoutLive(d)

Init ==
  /\ desired = FALSE
  /\ network = "unknown"
  /\ connPhase = "available"
  /\ connStage = "none"
  /\ attempt = 0
  /\ connGen = 0
  /\ hasFailure = FALSE
  /\ hasRetryAt = FALSE
  /\ refusedCount = 0
  /\ threadStatus = "empty"
  /\ hasData = FALSE
  /\ threadSeq = 0
  /\ hasThreadError = FALSE

ConnectRequested ==
  /\ ~desired
  /\ desired' = TRUE
  /\ connGen' = IF connGen < 2 THEN connGen + 1 ELSE connGen
  /\ IF network = "offline"
     THEN
       /\ connPhase' = "offline"
       /\ connStage' = "none"
       /\ attempt' = attempt
       /\ threadStatus' = threadStatus
       /\ hasThreadError' = hasThreadError
     ELSE
       /\ connPhase' = "connecting"
       /\ connStage' = "preparing"
       /\ attempt' = 1
       /\ threadStatus' = NextThreadOnConnecting(threadStatus, hasThreadError)
       /\ hasThreadError' = IF threadStatus = "deleted" \/ hasThreadError THEN hasThreadError ELSE FALSE
  /\ hasFailure' = hasFailure
  /\ hasRetryAt' = FALSE
  /\ refusedCount' = 0
  /\ UNCHANGED <<network, hasData, threadSeq>>

AdvanceStage ==
  /\ connPhase = "connecting"
  /\ connStage \in {"preparing", "opening"}
  /\ connStage' = IF connStage = "preparing" THEN "opening" ELSE "synchronizing"
  /\ UNCHANGED <<desired, network, connPhase, attempt, connGen, hasFailure, hasRetryAt, refusedCount, threadStatus, hasData, threadSeq, hasThreadError>>

ConnectSucceeded ==
  /\ connPhase = "connecting"
  /\ connStage = "synchronizing"
  /\ connPhase' = "connected"
  /\ connStage' = "none"
  /\ hasFailure' = FALSE
  /\ hasRetryAt' = FALSE
  /\ refusedCount' = 0
  /\ threadStatus' = NextThreadOnReady(threadStatus, hasThreadError)
  /\ UNCHANGED <<desired, network, attempt, connGen, hasData, threadSeq, hasThreadError>>

ConnectTransientFailed ==
  /\ connPhase = "connecting"
  /\ connStage' = "none"
  /\ hasFailure' = TRUE
  /\ refusedCount' = 0
  /\ IF network = "offline"
     THEN /\ connPhase' = "offline" /\ hasRetryAt' = FALSE
     ELSE /\ connPhase' = "backoff" /\ hasRetryAt' = TRUE
  /\ threadStatus' = NextThreadOnDisconnect(threadStatus, hasData)
  /\ threadSeq' = IF NextThreadOnDisconnect(threadStatus, hasData) = "empty" THEN 0 ELSE threadSeq
  /\ UNCHANGED <<desired, network, attempt, connGen, hasData, hasThreadError>>

ConnectedSessionDropped ==
  /\ connPhase = "connected"
  /\ connStage' = "none"
  /\ hasFailure' = TRUE
  /\ refusedCount' = 0
  /\ IF network = "offline"
     THEN /\ connPhase' = "offline" /\ hasRetryAt' = FALSE
     ELSE /\ connPhase' = "backoff" /\ hasRetryAt' = TRUE
  /\ threadStatus' = NextThreadOnDisconnect(threadStatus, hasData)
  /\ threadSeq' = IF NextThreadOnDisconnect(threadStatus, hasData) = "empty" THEN 0 ELSE threadSeq
  /\ UNCHANGED <<desired, network, attempt, connGen, hasData, hasThreadError>>

ConnectBlocked ==
  /\ connPhase = "connecting"
  /\ connPhase' = "blocked"
  /\ connStage' = "none"
  /\ hasFailure' = TRUE
  /\ hasRetryAt' = FALSE
  /\ refusedCount' = 0
  /\ threadStatus' = NextThreadOnDisconnect(threadStatus, hasData)
  /\ threadSeq' = IF NextThreadOnDisconnect(threadStatus, hasData) = "empty" THEN 0 ELSE threadSeq
  /\ UNCHANGED <<desired, network, attempt, connGen, hasData, hasThreadError>>

RetryFromBackoff ==
  /\ connPhase = "backoff"
  /\ desired
  /\ network /= "offline"
  /\ connPhase' = "connecting"
  /\ connStage' = "preparing"
  /\ hasRetryAt' = FALSE
  /\ attempt' = IF attempt < 2 THEN attempt + 1 ELSE attempt
  /\ threadStatus' = NextThreadOnConnecting(threadStatus, hasThreadError)
  /\ UNCHANGED <<desired, network, connGen, hasFailure, refusedCount, hasData, threadSeq, hasThreadError>>

NetworkOffline ==
  /\ network /= "offline"
  /\ network' = "offline"
  /\ IF connPhase \in {"connecting", "backoff", "connected"}
     THEN
       /\ connPhase' = "offline"
       /\ connStage' = "none"
       /\ hasRetryAt' = FALSE
       /\ refusedCount' = 0
       /\ threadStatus' = NextThreadOnDisconnect(threadStatus, hasData)
       /\ threadSeq' = IF NextThreadOnDisconnect(threadStatus, hasData) = "empty" THEN 0 ELSE threadSeq
     ELSE
       /\ connPhase' = connPhase
       /\ connStage' = connStage
       /\ hasRetryAt' = hasRetryAt
       /\ refusedCount' = refusedCount
       /\ threadStatus' = threadStatus
       /\ threadSeq' = threadSeq
  /\ UNCHANGED <<desired, attempt, connGen, hasFailure, hasData, hasThreadError>>

NetworkOnline ==
  /\ network /= "online"
  /\ network' = "online"
  /\ IF connPhase = "offline" /\ desired
     THEN
       /\ connPhase' = "connecting"
       /\ connStage' = "preparing"
       /\ hasRetryAt' = FALSE
       /\ threadStatus' = NextThreadOnConnecting(threadStatus, hasThreadError)
     ELSE
       /\ connPhase' = connPhase
       /\ connStage' = connStage
       /\ hasRetryAt' = hasRetryAt
       /\ threadStatus' = threadStatus
  /\ UNCHANGED <<desired, attempt, connGen, hasFailure, refusedCount, hasData, threadSeq, hasThreadError>>

RecordRefusedRoute ==
  /\ connPhase = "connected"
  /\ refusedCount = 0
  /\ refusedCount' = 1
  /\ UNCHANGED <<desired, network, connPhase, connStage, attempt, connGen, hasFailure, hasRetryAt, threadStatus, hasData, threadSeq, hasThreadError>>

DisconnectRequested ==
  /\ desired
  /\ desired' = FALSE
  /\ connPhase' = "available"
  /\ connStage' = "none"
  /\ hasFailure' = FALSE
  /\ hasRetryAt' = FALSE
  /\ refusedCount' = 0
  /\ threadStatus' = NextThreadOnDisconnect(threadStatus, hasData)
  /\ threadSeq' = IF NextThreadOnDisconnect(threadStatus, hasData) = "empty" THEN 0 ELSE threadSeq
  /\ UNCHANGED <<network, attempt, connGen, hasData, hasThreadError>>

ThreadSnapshotLoaded ==
  /\ connPhase \in {"connecting", "connected"}
  /\ threadStatus /= "deleted"
  /\ threadSeq < 2
  /\ hasData' = TRUE
  /\ threadSeq' = threadSeq + 1
  /\ threadStatus' = IF hasThreadError THEN "cached" ELSE "live"
  /\ UNCHANGED <<desired, network, connPhase, connStage, attempt, connGen, hasFailure, hasRetryAt, refusedCount, hasThreadError>>

\* Models the intended deleted-guard on setStreamError: deleted threads never acquire a stream error.
ThreadSyncStreamError ==
  /\ connPhase = "connected"
  /\ threadStatus /= "deleted"
  /\ hasThreadError' = TRUE
  /\ threadStatus' = StatusWithoutLive(hasData)
  /\ threadSeq' = IF StatusWithoutLive(hasData) = "empty" THEN 0 ELSE threadSeq
  /\ UNCHANGED <<desired, network, connPhase, connStage, attempt, connGen, hasFailure, hasRetryAt, refusedCount, hasData>>

ThreadDeleted ==
  /\ threadStatus /= "deleted"
  /\ threadStatus' = "deleted"
  /\ hasData' = FALSE
  /\ hasThreadError' = FALSE
  /\ UNCHANGED <<desired, network, connPhase, connStage, attempt, connGen, hasFailure, hasRetryAt, refusedCount, threadSeq>>

IdleStutter ==
  /\ connPhase \in {"available", "blocked", "connected"}
  /\ UNCHANGED vars

Next ==
  \/ ConnectRequested
  \/ AdvanceStage
  \/ ConnectSucceeded
  \/ ConnectTransientFailed
  \/ ConnectedSessionDropped
  \/ ConnectBlocked
  \/ RetryFromBackoff
  \/ NetworkOffline
  \/ NetworkOnline
  \/ RecordRefusedRoute
  \/ DisconnectRequested
  \/ ThreadSnapshotLoaded
  \/ ThreadSyncStreamError
  \/ ThreadDeleted
  \/ IdleStutter

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(AdvanceStage \/ ConnectSucceeded)

TypeOK ==
  /\ desired \in BOOLEAN
  /\ network \in Networks
  /\ connPhase \in ConnPhases
  /\ connStage \in ConnStages
  /\ attempt \in 0..2
  /\ connGen \in 0..2
  /\ hasFailure \in BOOLEAN
  /\ hasRetryAt \in BOOLEAN
  /\ refusedCount \in 0..1
  /\ threadStatus \in ThreadStatuses
  /\ hasData \in BOOLEAN
  /\ threadSeq \in 0..2
  /\ hasThreadError \in BOOLEAN

\* Mirrors packages/client-runtime/src/connection/model.ts#validateSupervisorConnectionState.
SupervisorStateValid ==
  /\ (connPhase = "connecting") <=> (connStage /= "none")
  /\ (connPhase = "connecting") => (desired /\ ~hasRetryAt)
  /\ (connPhase = "backoff") <=> hasRetryAt
  /\ (connPhase = "connected") => (desired /\ ~hasFailure)
  /\ (connPhase /= "connected") => (refusedCount = 0)
  /\ (connPhase = "available") => (~desired /\ ~hasFailure)
  /\ (connPhase = "blocked") => hasFailure

\* Mirrors packages/client-runtime/src/state/threadState.ts#validateEnvironmentThreadState + deleted error safety.
ThreadStateValid ==
  /\ (threadStatus = "empty") => (~hasData /\ threadSeq = 0)
  /\ (threadStatus = "cached") => hasData
  /\ (threadStatus = "live") => hasData
  /\ (threadStatus = "deleted") => (~hasData /\ ~hasThreadError)

DeletedThreadAbsorbing ==
  [][threadStatus = "deleted" => threadStatus' = "deleted"]_vars

====
