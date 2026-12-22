---- MODULE UsageLimitFailover ----
(*
 * Formal TLA+ specification of account rotation / usage-limit failover, modelled from the code:
 *   - apps/server/src/orchestration-v2/UsageLimitRecoveryWorker.ts  sweep 155-455
 *       cooldown batch 213-226, candidate loop 249-420, suppression/permanent-settle 189-198, 255-420
 *   - apps/server/src/orchestration-v2/usageLimitRecovery.ts  usageLimitFailoverChainState 17-48,
 *       limitFailoverCommand 50-85 (commandId nonce = nowMs)
 *   - packages/shared/src/accountRotation.ts  chooseUsageLimitFailoverSelection 618-730
 *       (current + attempted + cooldown instances are blocked, exhausted usage windows skipped)
 *   - apps/server/src/quotaPool/ProviderQuotaPoolService.ts  recordUsageLimit 246, getCooldownInstanceIds 289
 *       (cooldown map is an in-memory Ref: lost on restart)
 *   - apps/server/src/orchestration-v2/Orchestrator.ts  failover admission guard 8698-8763
 *       permanentBlocker (stopped / alreadyContinued / settled ...) returns SUCCESS after a no-op
 *       metadata event; transientBlocker (manual snooze / pending request) throws.
 *   - apps/server/src/orchestration-v2/ProjectionStore.ts  getLimitRecoveryCandidates 6992-7200
 *       (a failed run inside the 10 min failover window is a candidate; Stop does not exclude it)
 *
 * Abstractions: one failed run per thread at a time; `maxAutoSwitchesPerChain` is MaxSwitch;
 * subagent settlement, same-instance auto-resume arming and cost-pool delegation are not modelled
 * (Stop disarms auto-resume in Orchestrator 15955-15990 / 20926-20938, outside this model).
 * The worker reads providers, cooldown set and preferences ONCE per sweep (cool only changes while no sweep is in flight). The provider usage snapshot is assumed to lag (never shows the fresh failure): the cooldown set is then the only guard, which is the case the code comment (Worker 213-215) is about..
 *
 * Invariants in UsageLimitFailover.cfg hold. "Known gaps" are VIOLATED by the code and are not in
 * the .cfg; traces live in .scratch/night/tla/.
 *)
EXTENDS Naturals, FiniteSets

CONSTANTS Threads, Insts, MaxSwitch, MaxRid, MaxRestarts

VARIABLES
  \* latest run of each thread (projection)
  tInst, tSt, rid, sw, att, inWin, stopped, snooze, conts, noops,
  \* in-memory cooldown (cool)
  cool,
  \* worker memory and the in-flight sweep
  supp, dueIdle, phase, pend, cand, picked, acted, restarts,
  \* audit flags
  badSnooze, badStop, badBatchTarget, badFreshTarget

threadVars == <<tInst, tSt, rid, sw, att, inWin, stopped, snooze, conts, noops>>
provVars == <<cool>>
workerVars == <<supp, dueIdle, phase, pend, cand, picked, acted>>
flagVars == <<badSnooze, badStop, badBatchTarget, badFreshTarget>>
vars == <<threadVars, provVars, workerVars, restarts, flagVars>>

Status == {"idle", "running", "failed", "done"}
NoPick == "none"
\* Each thread keeps its own account for new runs (a user switching accounts by hand is a fresh chain,
\* not a failover, and only multiplies the state space). cfg uses Threads = {"t1", "t2"}.
Home(t) == IF t = "t1" THEN "a" ELSE "b"

Cands == {t \in Threads : tSt[t] = "failed" /\ inWin[t]}

Init ==
  /\ tInst = [t \in Threads |-> CHOOSE i \in Insts : TRUE]
  /\ tSt = [t \in Threads |-> "idle"]
  /\ rid = [t \in Threads |-> 0]
  /\ sw = [t \in Threads |-> 0]
  /\ att = [t \in Threads |-> {}]
  /\ inWin = [t \in Threads |-> FALSE]
  /\ stopped = [t \in Threads |-> FALSE]
  /\ snooze = [t \in Threads |-> FALSE]
  /\ conts = [t \in Threads |-> 0]
  /\ noops = [t \in Threads |-> 0]
  /\ cool = [i \in Insts |-> FALSE]
  /\ supp = [t \in Threads |-> FALSE]
  /\ dueIdle = FALSE
  /\ phase = "idle"
  /\ pend = {}
  /\ cand = [t \in Threads |-> 0]
  /\ picked = [t \in Threads |-> NoPick]
  /\ acted = FALSE
  /\ restarts = 0
  /\ badSnooze = FALSE
  /\ badStop = FALSE
  /\ badBatchTarget = FALSE
  /\ badFreshTarget = FALSE

\* ---------------------------------------------------------------------------------------------
\* Environment (users, providers, time). Every event that `affectsLimitRecovery` (Worker 36-44)
\* invalidates the DueHint, so the next 5 s tick re-runs the sweep.
\* ---------------------------------------------------------------------------------------------

\* A user (or any non-failover dispatch) starts a fresh run: a new chain with no continuation.
StartRun(t, i) ==
  /\ tSt[t] \in {"idle", "failed", "done"}
  /\ rid[t] < MaxRid
  /\ tInst' = [tInst EXCEPT ![t] = i]
  /\ tSt' = [tSt EXCEPT ![t] = "running"]
  /\ rid' = [rid EXCEPT ![t] = @ + 1]
  /\ sw' = [sw EXCEPT ![t] = 0]
  /\ att' = [att EXCEPT ![t] = {i}]
  /\ inWin' = [inWin EXCEPT ![t] = FALSE]
  /\ stopped' = [stopped EXCEPT ![t] = FALSE]
  /\ conts' = [conts EXCEPT ![t] = 0]
  /\ noops' = [noops EXCEPT ![t] = 0]
  /\ supp' = [supp EXCEPT ![t] = FALSE]
  /\ dueIdle' = FALSE
  /\ UNCHANGED <<snooze, provVars, phase, pend, cand, picked, acted, restarts, flagVars>>

RunFail(t) ==
  /\ tSt[t] = "running"
  /\ tSt' = [tSt EXCEPT ![t] = "failed"]
  /\ inWin' = [inWin EXCEPT ![t] = TRUE]
  /\ conts' = [conts EXCEPT ![t] = 0]
  /\ noops' = [noops EXCEPT ![t] = 0]
  /\ dueIdle' = FALSE
  /\ UNCHANGED <<tInst, rid, sw, att, stopped, snooze, cool, supp, phase, pend, cand, picked, acted, restarts, flagVars>>

RunDone(t) ==
  /\ tSt[t] = "running"
  /\ tSt' = [tSt EXCEPT ![t] = "done"]
  /\ UNCHANGED <<tInst, rid, sw, att, inWin, stopped, snooze, conts, noops, provVars, workerVars, restarts, flagVars>>

\* Human Stop: hasRunInterruptRequest (stopReachedRun) is true for the latest run from now on,
\* including a Stop that lands before the usage-limit failure does (Orchestrator 20926).
UserStop(t) ==
  /\ tSt[t] \in {"running", "failed"}
  /\ ~stopped[t]
  /\ stopped' = [stopped EXCEPT ![t] = TRUE]
  /\ dueIdle' = FALSE
  /\ UNCHANGED <<tInst, tSt, rid, sw, att, inWin, snooze, conts, noops, provVars, supp, phase, pend, cand, picked, acted, restarts, flagVars>>

\* Manual snooze (thread.snooze / thread.unsnooze). Unsnooze clears that thread's suppression
\* (Worker 128-139).
ToggleSnooze(t) ==
  /\ snooze' = [snooze EXCEPT ![t] = ~@]
  /\ supp' = [supp EXCEPT ![t] = IF snooze[t] THEN FALSE ELSE @]
  /\ dueIdle' = FALSE
  /\ UNCHANGED <<tInst, tSt, rid, sw, att, inWin, stopped, conts, noops, provVars, phase, pend, cand, picked, acted, restarts, flagVars>>

CoolExpire(i) ==
  /\ phase = "idle"
  /\ cool[i]
  /\ cool' = [cool EXCEPT ![i] = FALSE]
  /\ supp' = [t \in Threads |-> FALSE]
  /\ dueIdle' = FALSE
  /\ UNCHANGED <<threadVars, phase, pend, cand, picked, acted, restarts, flagVars>>

\* The 10 min LIMIT_FAILOVER_WINDOW_MS ends.
WindowExpire(t) ==
  /\ inWin[t]
  /\ inWin' = [inWin EXCEPT ![t] = FALSE]
  /\ dueIdle' = FALSE
  /\ UNCHANGED <<tInst, tSt, rid, sw, att, stopped, snooze, conts, noops, provVars, supp, phase, pend, cand, picked, acted, restarts, flagVars>>

SettingsChange ==
  /\ supp' = [t \in Threads |-> FALSE]
  /\ dueIdle' = FALSE
  /\ UNCHANGED <<threadVars, provVars, phase, pend, cand, picked, acted, restarts, flagVars>>

\* Process restart: cooldowns, suppression, sweep state are in memory; runs and chains persist.
Restart ==
  /\ restarts < MaxRestarts
  /\ phase = "idle"
  /\ restarts' = restarts + 1
  /\ cool' = [i \in Insts |-> FALSE]
  /\ supp' = [t \in Threads |-> FALSE]
  /\ phase' = "idle"
  /\ pend' = {}
  /\ picked' = [t \in Threads |-> NoPick]
  /\ acted' = FALSE
  /\ dueIdle' = FALSE
  /\ UNCHANGED <<threadVars, cand, flagVars>>

\* ---------------------------------------------------------------------------------------------
\* The worker sweep
\* ---------------------------------------------------------------------------------------------

\* Read candidates, providers and the cooldown set once; batch-record a cooldown for EVERY failed
\* candidate before any replacement is picked (Worker 213-232).
SweepStart ==
  /\ phase = "idle"
  /\ ~dueIdle
  /\ Cands # {}
  /\ phase' = "batch"
  /\ pend' = Cands
  /\ cand' = [t \in Threads |-> IF t \in Cands THEN rid[t] ELSE 0]
  /\ cool' = [i \in Insts |-> cool[i] \/ \E t \in Cands : tInst[t] = i]
  /\ acted' = FALSE
  /\ UNCHANGED <<threadVars, supp, dueIdle, picked, restarts, flagVars>>

\* Nothing to do: record the idle hint until the next invalidation (Worker 457).
SweepIdle ==
  /\ phase = "idle"
  /\ ~dueIdle
  /\ Cands = {}
  /\ dueIdle' = TRUE
  /\ UNCHANGED <<threadVars, provVars, supp, phase, pend, cand, picked, acted, restarts, flagVars>>

\* Per thread: manual snooze skips (Worker 258-267); suppressed skips; cap reached suppresses
\* (277-290); otherwise choose a target that is not current, attempted, cooling or exhausted.
Usable(t) ==
  {i \in Insts : i # tInst[t] /\ i \notin att[t] /\ ~cool[i]}

Decide(t) ==
  /\ phase = "batch"
  /\ t \in pend
  /\ picked[t] = NoPick
  /\ \/ /\ snooze[t]
        /\ pend' = pend \ {t}
        /\ UNCHANGED <<supp, picked>>
     \/ /\ ~snooze[t] /\ supp[t]
        /\ pend' = pend \ {t}
        /\ UNCHANGED <<supp, picked>>
     \/ /\ ~snooze[t] /\ ~supp[t] /\ sw[t] >= MaxSwitch
        /\ supp' = [supp EXCEPT ![t] = TRUE]
        /\ pend' = pend \ {t}
        /\ UNCHANGED picked
     \/ /\ ~snooze[t] /\ ~supp[t] /\ sw[t] < MaxSwitch /\ Usable(t) = {}
        /\ supp' = [supp EXCEPT ![t] = TRUE]
        /\ pend' = pend \ {t}
        /\ UNCHANGED picked
     \/ /\ ~snooze[t] /\ ~supp[t] /\ sw[t] < MaxSwitch
        /\ \E i \in Usable(t) :
             /\ picked' = [picked EXCEPT ![t] = i]
             /\ UNCHANGED <<pend, supp>>
  /\ UNCHANGED <<threadVars, provVars, phase, cand, acted, dueIdle, restarts, flagVars>>

\* threads.dispatch of limitFailoverCommand: the server re-reads live state (Orchestrator 8698-8763).
\*   permanentBlocker -> metadata no-op, returns SUCCESS (worker counts it as "dispatched")
\*   transientBlocker -> throws; worker sets suppression
\*   otherwise        -> a continuation run on the chosen instance
Dispatch(t) ==
  /\ phase = "batch"
  /\ t \in pend
  /\ picked[t] # NoPick
  /\ LET i == picked[t]
         permanent == stopped[t] \/ tSt[t] # "failed" \/ cand[t] # rid[t] \/ rid[t] >= MaxRid
         transient == snooze[t]
     IN
     \/ /\ permanent
        /\ noops' = [noops EXCEPT ![t] = IF @ < 2 THEN @ + 1 ELSE @]
        /\ acted' = TRUE
        /\ UNCHANGED <<tInst, tSt, rid, sw, att, inWin, stopped, conts, supp, flagVars>>
     \/ /\ ~permanent /\ transient
        /\ supp' = [supp EXCEPT ![t] = TRUE]
        /\ UNCHANGED <<tInst, tSt, rid, sw, att, inWin, stopped, conts, noops, acted, flagVars>>
     \/ /\ ~permanent /\ ~transient
        /\ tInst' = [tInst EXCEPT ![t] = i]
        /\ tSt' = [tSt EXCEPT ![t] = "running"]
        /\ rid' = [rid EXCEPT ![t] = @ + 1]
        /\ sw' = [sw EXCEPT ![t] = @ + 1]
        /\ att' = [att EXCEPT ![t] = @ \cup {i}]
        /\ inWin' = [inWin EXCEPT ![t] = FALSE]
        /\ stopped' = [stopped EXCEPT ![t] = FALSE]
        /\ conts' = [conts EXCEPT ![t] = @ + 1]
        /\ acted' = TRUE
        /\ badSnooze' = (badSnooze \/ snooze[t])
        /\ badStop' = (badStop \/ stopped[t])
        /\ badBatchTarget' = (badBatchTarget \/ \E u \in Threads : u # t /\ cand[u] # 0 /\ cand[u] = rid[u] /\ tSt[u] = "failed" /\ tInst[u] = i)
        /\ badFreshTarget' = (badFreshTarget \/ \E u \in Threads : u # t /\ cand[u] # rid[u] /\ tSt[u] = "failed" /\ tInst[u] = i)
        /\ UNCHANGED <<noops, supp>>
  /\ picked' = [picked EXCEPT ![t] = NoPick]
  /\ pend' = pend \ {t}
  /\ UNCHANGED <<snooze, provVars, phase, cand, dueIdle, restarts>>

\* A sweep that acted does NOT record an idle hint (Worker 453: `if (acted) return`).
SweepEnd ==
  /\ phase = "batch"
  /\ pend = {}
  /\ phase' = "idle"
  /\ dueIdle' = ~acted
  /\ cand' = [t \in Threads |-> 0]
  /\ UNCHANGED <<threadVars, provVars, supp, pend, picked, acted, restarts, flagVars>>

Next ==
  \/ \E t \in Threads :
       RunFail(t) \/ RunDone(t) \/ UserStop(t) \/ ToggleSnooze(t) \/ WindowExpire(t)
       \/ Decide(t) \/ Dispatch(t)
       \/ StartRun(t, Home(t))
  \/ \E i \in Insts : CoolExpire(i)
  \/ SettingsChange
  \/ Restart
  \/ SweepStart \/ SweepIdle \/ SweepEnd

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(\E t \in Threads : Decide(t) \/ Dispatch(t))
  /\ WF_vars(SweepEnd)

\* ---------------------------------------------------------------------------------------------
\* Invariants that HOLD (listed in UsageLimitFailover.cfg)
\* ---------------------------------------------------------------------------------------------

TypeOK ==
  /\ tInst \in [Threads -> Insts]
  /\ tSt \in [Threads -> Status]
  /\ rid \in [Threads -> 0..MaxRid]
  /\ sw \in [Threads -> 0..MaxSwitch]
  /\ att \in [Threads -> SUBSET Insts]
  /\ inWin \in [Threads -> BOOLEAN]
  /\ stopped \in [Threads -> BOOLEAN]
  /\ snooze \in [Threads -> BOOLEAN]
  /\ conts \in [Threads -> 0..2]
  /\ noops \in [Threads -> 0..2]
  /\ cool \in [Insts -> BOOLEAN]
  /\ supp \in [Threads -> BOOLEAN]
  /\ dueIdle \in BOOLEAN
  /\ phase \in {"idle", "batch"}
  /\ pend \subseteq Threads
  /\ cand \in [Threads -> 0..MaxRid]
  /\ picked \in [Threads -> (Insts \cup {NoPick})]
  /\ acted \in BOOLEAN
  /\ restarts \in 0..MaxRestarts
  /\ badSnooze \in BOOLEAN
  /\ badStop \in BOOLEAN
  /\ badBatchTarget \in BOOLEAN
  /\ badFreshTarget \in BOOLEAN

\* maxAutoSwitchesPerChain: a chain never exceeds the cap.
ChainCapRespected == \A t \in Threads : sw[t] <= MaxSwitch

\* Every switch lands on an account the chain has not used: |attempted| = switches + 1.
NoRevisitedAccount == \A t \in Threads : (tSt[t] # "idle" => Cardinality(att[t]) = sw[t] + 1)

\* A user Stop on the failed run is never overridden by an automatic switch.
StopNeverOverridden == ~badStop

\* A manual snooze is never overridden by an automatic switch.
SnoozeNeverOverridden == ~badSnooze

\* Simultaneous failures in one sweep never switch onto each other's account.
NoSwitchOntoBatchFailed == ~badBatchTarget

\* A failed run gets at most one failover continuation.
AtMostOneContinuation == \A t \in Threads : conts[t] <= 1

\* Every sweep ends.
SweepTerminates == (phase = "batch") ~> (phase = "idle")

\* ---------------------------------------------------------------------------------------------
\* Known gaps: VIOLATED by the code, deliberately NOT in the .cfg
\* ---------------------------------------------------------------------------------------------

\* G1: the server answers a permanent blocker (Stop) with success, the worker treats it as a
\*     dispatch, remembers nothing and keeps `acted = true`, so the thread is re-dispatched every
\*     tick until the 10 min window closes.
GapNoPermanentNoopRetry == \A t \in Threads : noops[t] <= 1

\* G2: a failure that lands after the sweep read its cooldown/provider snapshot is invisible to it.
GapNoSwitchOntoFreshFailure == ~badFreshTarget

====
