---- MODULE StretchBudgetLifecycle ----
EXTENDS Naturals, FiniteSets

CONSTANTS MaxLive, MaxTotal, MaxRuns
VARIABLES status, liveDelegates, totalDelegates, runsCount, pauseTokenIssued, pauseTokenConsumed, seenRuns, lastAcquireWhenPaused

vars == <<status, liveDelegates, totalDelegates, runsCount, pauseTokenIssued, pauseTokenConsumed, seenRuns, lastAcquireWhenPaused>>
RunIds == 1..MaxRuns

Init ==
  /\ status = "active"
  /\ liveDelegates = 0
  /\ totalDelegates = 0
  /\ runsCount = 0
  /\ pauseTokenIssued = FALSE
  /\ pauseTokenConsumed = FALSE
  /\ seenRuns = {}
  /\ lastAcquireWhenPaused = FALSE

AcquireLease ==
  /\ status = "active"
  /\ IF totalDelegates >= MaxTotal
       THEN /\ status' = "paused"
            /\ pauseTokenIssued' = TRUE
            /\ UNCHANGED <<liveDelegates, totalDelegates, runsCount, pauseTokenConsumed, seenRuns, lastAcquireWhenPaused>>
       ELSE IF liveDelegates < MaxLive
              THEN /\ liveDelegates' = liveDelegates + 1
                   /\ totalDelegates' = totalDelegates + 1
                   /\ UNCHANGED <<status, runsCount, pauseTokenIssued, pauseTokenConsumed, seenRuns, lastAcquireWhenPaused>>
              ELSE UNCHANGED vars

ReleaseLease ==
  /\ liveDelegates > 0
  /\ liveDelegates' = liveDelegates - 1
  /\ UNCHANGED <<status, totalDelegates, runsCount, pauseTokenIssued, pauseTokenConsumed, seenRuns, lastAcquireWhenPaused>>

RecordUsage(r) ==
  /\ r \notin seenRuns
  /\ seenRuns' = seenRuns \cup {r}
  /\ runsCount' = runsCount + 1
  /\ IF status = "active" /\ runsCount' >= MaxRuns
       THEN /\ status' = "paused"
            /\ pauseTokenIssued' = TRUE
            /\ UNCHANGED <<liveDelegates, totalDelegates, pauseTokenConsumed, lastAcquireWhenPaused>>
       ELSE UNCHANGED <<status, liveDelegates, totalDelegates, pauseTokenIssued, pauseTokenConsumed, lastAcquireWhenPaused>>

RedeliverUsage(r) ==
  /\ r \in seenRuns
  /\ UNCHANGED vars

ConsumePauseToken ==
  /\ status = "paused"
  /\ pauseTokenIssued = TRUE
  /\ pauseTokenConsumed = FALSE
  /\ status' = "continued"
  /\ pauseTokenConsumed' = TRUE
  /\ UNCHANGED <<liveDelegates, totalDelegates, runsCount, pauseTokenIssued, seenRuns, lastAcquireWhenPaused>>

Next ==
  \/ AcquireLease
  \/ ReleaseLease
  \/ \E r \in RunIds : RecordUsage(r) \/ RedeliverUsage(r)
  \/ ConsumePauseToken

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ status \in {"active", "paused", "continued"}
  /\ liveDelegates \in 0..MaxLive
  /\ totalDelegates \in 0..MaxTotal
  /\ runsCount \in 0..MaxRuns
  /\ pauseTokenIssued \in BOOLEAN
  /\ pauseTokenConsumed \in BOOLEAN
  /\ seenRuns \subseteq RunIds
  /\ lastAcquireWhenPaused \in BOOLEAN

LiveDelegatesBounded == liveDelegates <= MaxLive
TotalDelegatesBounded == totalDelegates <= MaxTotal
PausedBlocksNewLeases == ~lastAcquireWhenPaused
PauseTokenSingleUse == pauseTokenConsumed => pauseTokenIssued /\ status = "continued"
RunUsageIdempotent == runsCount = Cardinality(seenRuns)

====
