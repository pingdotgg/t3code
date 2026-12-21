---- MODULE ThreadContinuity ----
(*
 * Formal TLA+ specification of the Thread Continuity pilot (contract -> lease -> admission ->
 * timeout sweep -> terminal finalization), modelled from the code, not from docs:
 *   - apps/server/src/continuity/ThreadContinuityService.ts
 *       upsertContract 2148, revokeContract 2302 (pause / resume / revoke), admitOnceUnlocked 1570,
 *       handleStopEvent 2674, handleRunTerminal 2751, finalizeTerminalLeaseRunUnlocked 2558,
 *       enforceActiveTimeouts 2761 (interrupt ladder -> forceStopThread)
 *   - apps/server/src/continuity/WorkspaceIsolation.ts  acquire/bind/releaseWorkspaceLease 661-768
 *   - apps/server/src/continuity/ContinuityPolicy.ts    evaluateThreadContinuity 244-815
 *   - apps/server/src/continuity/ThreadContinuityReactor.ts  event handlers + sweep 31-129
 *   - apps/server/src/orchestration-v2/Orchestrator.ts  continuityContinuationOfRunId guard 8865
 *
 * Abstractions (deliberate):
 *   - One canonical checkout root per thread (the policy refuses shared roots, ContinuityPolicy 712),
 *     so "one live lease per root" is one live lease per thread and cross-thread coupling is only
 *     the environment slot cap (MaxConc, ContinuityPolicy 288/795).
 *   - Every mutation that takes `admissionSemaphore` (upsert, revoke, evaluate/admit, stop/terminal
 *     handlers, timeout sweep) is serialized by the `Idle` guard; run progress, user Stop, user run
 *     start, settings and lease expiry are NOT under the semaphore and interleave freely.
 *   - Snooze, queued runs, cost cap, provider support, pending approvals are assumed satisfied.
 *   - Reactor events are one-slot-per-run sets; restart drops them (`domainEventsFromLatest`,
 *     Orchestrator.ts 21214, has no durable cursor).
 *
 * The invariants listed in ThreadContinuity.cfg hold. The predicates under "Known gaps" are
 * VIOLATED by the code as written; they are intentionally not in the .cfg (CI runs this file).
 * Their traces live in .scratch/night/tla/.
 *)
EXTENDS Naturals, FiniteSets

CONSTANTS Threads, MaxConc, Cap, MaxRev, MaxRun, MaxRestarts, ForceStopWorks

VARIABLES
  \* contract (thread_continuity_contracts row, one per thread)
  cSt, cRev, cAtt, cUnc, rcpt, stopSeen,
  \* runs of each thread (projection) and the reactor event queues
  rNo, rStat, rHung, stopReq, stopEvt, termEvts, pRun, scopeBad,
  \* workspace lease (thread_continuity_workspace_leases row) + volatile sweep memory
  lSt, lRun, lExp, decRun, retries, baseKnown,
  \* the single in-flight admission (admissionSemaphore holder)
  aStep, aT, aObs, aRev, aNew,
  \* environment
  cfgPaused, restarts,
  \* audit flags for the invariants
  badPausedAdmit, badStopAdmit, badCfgAdmit, lostFinalize

contractVars == <<cSt, cRev, cAtt, cUnc, rcpt, stopSeen>>
runVars == <<rNo, rStat, rHung, stopReq, stopEvt, termEvts, pRun, scopeBad>>
leaseVars == <<lSt, lRun, lExp, decRun, retries, baseKnown>>
admVars == <<aStep, aT, aObs, aRev, aNew>>
envVars == <<cfgPaused, restarts>>
flagVars == <<badPausedAdmit, badStopAdmit, badCfgAdmit, lostFinalize>>
vars == <<contractVars, runVars, leaseVars, admVars, envVars, flagVars>>

RunNos == 1..MaxRun
Terminal == {"completed", "failed", "interrupted"}
ContractStatuses == {"none", "active", "paused", "revoked", "completed"}
RunStatuses == {"none", "running", "completed", "failed", "interrupted"}

Latest(t) == IF rNo[t] = 0 THEN "none" ELSE rStat[t][rNo[t]]
Live(t) == lSt[t] # "none"
LiveCount == Cardinality({t \in Threads : Live(t)})
Idle == aStep = "idle"
Viol(t) == ~baseKnown[t] \/ scopeBad[t]
PauseIf(t) == IF cSt[t] = "active" THEN "paused" ELSE cSt[t]

Init ==
  /\ cSt = [t \in Threads |-> "none"]
  /\ cRev = [t \in Threads |-> 0]
  /\ cAtt = [t \in Threads |-> 0]
  /\ cUnc = [t \in Threads |-> FALSE]
  /\ rcpt = [t \in Threads |-> 0]
  /\ stopSeen = [t \in Threads |-> FALSE]
  /\ rNo = [t \in Threads |-> 0]
  /\ rStat = [t \in Threads |-> [n \in RunNos |-> "none"]]
  /\ rHung = [t \in Threads |-> FALSE]
  /\ stopReq = [t \in Threads |-> FALSE]
  /\ stopEvt = [t \in Threads |-> FALSE]
  /\ termEvts = [t \in Threads |-> {}]
  /\ pRun = [t \in Threads |-> 0]
  /\ scopeBad = [t \in Threads |-> FALSE]
  /\ lSt = [t \in Threads |-> "none"]
  /\ lRun = [t \in Threads |-> 0]
  /\ lExp = [t \in Threads |-> FALSE]
  /\ decRun = [t \in Threads |-> 0]
  /\ retries = [t \in Threads |-> 0]
  /\ baseKnown = [t \in Threads |-> FALSE]
  /\ aStep = "idle"
  /\ aT = CHOOSE t \in Threads : TRUE
  /\ aObs = 0
  /\ aRev = 0
  /\ aNew = 0
  /\ cfgPaused = FALSE
  /\ restarts = 0
  /\ badPausedAdmit = FALSE
  /\ badStopAdmit = FALSE
  /\ badCfgAdmit = FALSE
  /\ lostFinalize = FALSE

\* ---------------------------------------------------------------------------------------------
\* Environment: runs, user Stop, lease clock, settings (none of these take admissionSemaphore)
\* ---------------------------------------------------------------------------------------------

\* A user (or any non-continuity dispatch) starts a run: threads.dispatch, not under the semaphore.
UserStartRun(t) ==
  /\ rNo[t] < MaxRun
  /\ Latest(t) \in ({"none"} \cup Terminal)
  /\ rNo' = [rNo EXCEPT ![t] = @ + 1]
  /\ rStat' = [rStat EXCEPT ![t][rNo[t] + 1] = "running"]
  /\ \E h \in BOOLEAN : rHung' = [rHung EXCEPT ![t] = h]
  /\ stopReq' = [stopReq EXCEPT ![t] = FALSE]
  /\ UNCHANGED <<contractVars, stopEvt, termEvts, pRun, scopeBad, leaseVars, admVars, envVars, flagVars>>

RunFinish(t, s) ==
  /\ Latest(t) = "running"
  /\ ~rHung[t]
  /\ s \in {"completed", "failed"}
  /\ rStat' = [rStat EXCEPT ![t][rNo[t]] = s]
  /\ termEvts' = [termEvts EXCEPT ![t] = @ \cup {rNo[t]}]
  /\ UNCHANGED <<contractVars, rNo, rHung, stopReq, stopEvt, pRun, scopeBad, leaseVars, admVars, envVars, flagVars>>

\* Provider honours a recorded interrupt request.
RunInterrupted(t) ==
  /\ Latest(t) = "running"
  /\ stopReq[t]
  /\ ~rHung[t]
  /\ rStat' = [rStat EXCEPT ![t][rNo[t]] = "interrupted"]
  /\ termEvts' = [termEvts EXCEPT ![t] = @ \cup {rNo[t]}]
  /\ UNCHANGED <<contractVars, rNo, rHung, stopReq, stopEvt, pRun, scopeBad, leaseVars, admVars, envVars, flagVars>>

\* Human Stop: writes run_interrupt_request (stopReachedRun reads it) and queues the reactor event.
UserStop(t) ==
  /\ Latest(t) \in {"running", "completed"}
  /\ ~stopReq[t]
  /\ stopReq' = [stopReq EXCEPT ![t] = TRUE]
  /\ stopEvt' = [stopEvt EXCEPT ![t] = TRUE]
  /\ stopSeen' = [stopSeen EXCEPT ![t] = TRUE]
  /\ UNCHANGED <<cSt, cRev, cAtt, cUnc, rcpt, rNo, rStat, rHung, termEvts, pRun, scopeBad, leaseVars, admVars, envVars, flagVars>>

ScopeBreach(t) ==
  /\ Live(t)
  /\ ~scopeBad[t]
  /\ scopeBad' = [scopeBad EXCEPT ![t] = TRUE]
  /\ UNCHANGED <<contractVars, rNo, rStat, rHung, stopReq, stopEvt, termEvts, pRun, leaseVars, admVars, envVars, flagVars>>

ExpireLease(t) ==
  /\ Live(t)
  /\ ~lExp[t]
  /\ lExp' = [lExp EXCEPT ![t] = TRUE]
  /\ UNCHANGED <<contractVars, runVars, lSt, lRun, decRun, retries, baseKnown, admVars, envVars, flagVars>>

\* Settings `threadContinuity.paused` (read once per snapshot, ContinuityPolicy 783).
ToggleCfgPause ==
  /\ cfgPaused' = ~cfgPaused
  /\ UNCHANGED <<contractVars, runVars, leaseVars, admVars, restarts, flagVars>>

\* Process restart: DB rows persist; semaphore, sweep memory, reactor queue vanish.
RestartServer ==
  /\ restarts < MaxRestarts
  /\ restarts' = restarts + 1
  /\ aStep' = "idle"
  /\ aT' = CHOOSE t \in Threads : TRUE
  /\ aObs' = 0
  /\ aRev' = 0
  /\ aNew' = 0
  /\ retries' = [t \in Threads |-> 0]
  /\ baseKnown' = [t \in Threads |-> FALSE]
  /\ stopEvt' = [t \in Threads |-> FALSE]
  /\ termEvts' = [t \in Threads |-> {}]
  /\ UNCHANGED <<contractVars, rNo, rStat, rHung, stopReq, pRun, scopeBad, lSt, lRun, lExp, decRun, cfgPaused, flagVars>>

\* ---------------------------------------------------------------------------------------------
\* Contract commands (admissionSemaphore held: `Idle`)
\* ---------------------------------------------------------------------------------------------

\* upsertContract 2148-2299: new revision, status active, attempts reset, uncertainty cleared
\* (decision rows are joined on contract_revision, 1018/loadUncertainThreads).
UpsertContract(t) ==
  /\ Idle
  /\ cRev[t] < MaxRev
  /\ cSt' = [cSt EXCEPT ![t] = "active"]
  /\ cRev' = [cRev EXCEPT ![t] = @ + 1]
  /\ cAtt' = [cAtt EXCEPT ![t] = 0]
  /\ cUnc' = [cUnc EXCEPT ![t] = FALSE]
  /\ rcpt' = [rcpt EXCEPT ![t] = 0]
  /\ stopSeen' = [stopSeen EXCEPT ![t] = FALSE]
  /\ UNCHANGED <<runVars, leaseVars, admVars, envVars, flagVars>>

\* revokeContract 2302-2415 with status in {paused, revoked, completed}: NO guard on the previous
\* status (2338-2349). Unbound leases are released, bound runs get interruptThread (errors ignored).
RevokeTo(t, s) ==
  /\ Idle
  /\ cSt[t] # "none"
  /\ s \in {"paused", "revoked", "completed"}
  /\ cSt' = [cSt EXCEPT ![t] = s]
  /\ lSt' = [lSt EXCEPT ![t] = IF @ = "unbound" THEN "none" ELSE @]
  /\ lRun' = [lRun EXCEPT ![t] = IF lSt[t] = "unbound" THEN 0 ELSE @]
  /\ stopReq' = [stopReq EXCEPT ![t] = IF lSt[t] = "bound" /\ Latest(t) = "running" /\ lRun[t] = rNo[t] THEN TRUE ELSE @]
  /\ stopEvt' = [stopEvt EXCEPT ![t] = IF lSt[t] = "bound" /\ Latest(t) = "running" /\ lRun[t] = rNo[t] THEN TRUE ELSE @]
  /\ UNCHANGED <<cRev, cAtt, cUnc, rcpt, stopSeen, rNo, rStat, rHung, termEvts, pRun, scopeBad, lExp, decRun, retries, baseKnown, admVars, envVars, flagVars>>

\* revokeContract with status active: only from paused (2330-2347).
ResumeContract(t) ==
  /\ Idle
  /\ cSt[t] = "paused"
  /\ cSt' = [cSt EXCEPT ![t] = "active"]
  /\ stopSeen' = [stopSeen EXCEPT ![t] = FALSE]
  /\ UNCHANGED <<cRev, cAtt, cUnc, rcpt, runVars, leaseVars, admVars, envVars, flagVars>>

\* ---------------------------------------------------------------------------------------------
\* Admission (admitOnceUnlocked 1570-2080) split at the awaits that let non-semaphore actions in
\* ---------------------------------------------------------------------------------------------

\* ContinuityPolicy.evaluateThreadContinuity -> destination can_resume && canAutoAdmitInPilot,
\* then the RECEIPT_REUSE_OUTCOMES lookup (1627-1660). `LiveCount < MaxConc` is
\* `environmentSlotBusy` (activePilotCount counts every unreleased lease, own stale one included).
Eligible(t) ==
  /\ cSt[t] = "active"
  /\ Latest(t) = "completed"
  /\ ~stopReq[t]
  /\ ~cUnc[t]
  /\ cAtt[t] < Cap
  /\ rcpt[t] # rNo[t]
  /\ LiveCount < MaxConc
  /\ ~cfgPaused

AdmitSnapshot(t) ==
  /\ Idle
  /\ Eligible(t)
  /\ aStep' = "snapped"
  /\ aT' = t
  /\ aObs' = rNo[t]
  /\ aRev' = cRev[t]
  /\ UNCHANGED <<aNew, contractVars, runVars, leaseVars, envVars, flagVars>>

\* sql.withTransaction 1798-1880: acquireWorkspaceLease then status / revision / cap checks.
\* acquireWorkspaceLease refuses only a live lease of ANOTHER thread (WorkspaceIsolation 681-690);
\* a lease of the same thread is overwritten with admitted_run_id = NULL.
ReserveOk(t) ==
  /\ cSt[t] = "active"
  /\ cRev[t] = aRev
  /\ cAtt[t] < Cap

AdmitReserve ==
  /\ aStep = "snapped"
  /\ ReserveOk(aT)
  /\ aStep' = "reserved"
  /\ cAtt' = [cAtt EXCEPT ![aT] = @ + 1]
  /\ lostFinalize' = (lostFinalize \/ lSt[aT] = "bound")
  /\ lSt' = [lSt EXCEPT ![aT] = "unbound"]
  /\ lRun' = [lRun EXCEPT ![aT] = 0]
  /\ lExp' = [lExp EXCEPT ![aT] = FALSE]
  /\ decRun' = [decRun EXCEPT ![aT] = 0]
  /\ retries' = [retries EXCEPT ![aT] = 0]
  /\ baseKnown' = [baseKnown EXCEPT ![aT] = FALSE]
  /\ scopeBad' = [scopeBad EXCEPT ![aT] = FALSE]
  /\ UNCHANGED <<cSt, cRev, cUnc, rcpt, stopSeen, rNo, rStat, rHung, stopReq, stopEvt, termEvts, pRun, aT, aObs, aRev, aNew, envVars, badPausedAdmit, badStopAdmit, badCfgAdmit>>

\* Reserve found revoked / paused / changed / cap reached: lease released, refusal recorded (1827-1862).
AdmitRefuse ==
  /\ aStep = "snapped"
  /\ ~ReserveOk(aT)
  /\ aStep' = "idle"
  /\ UNCHANGED <<contractVars, runVars, leaseVars, aT, aObs, aRev, aNew, envVars, flagVars>>

\* Server-side guard of message.dispatch with continuityContinuationOfRunId (Orchestrator 8865-8888):
\* source run completed, still the latest executed run, nothing active/queued, no Stop on it.
DispatchGuard(t) ==
  /\ Latest(t) = "completed"
  /\ rNo[t] = aObs
  /\ ~stopReq[t]
  /\ rNo[t] < MaxRun

NewPilotRun(t) ==
  /\ rNo' = [rNo EXCEPT ![t] = @ + 1]
  /\ rStat' = [rStat EXCEPT ![t][rNo[t] + 1] = "running"]
  /\ \E h \in BOOLEAN : rHung' = [rHung EXCEPT ![t] = h]
  /\ stopReq' = [stopReq EXCEPT ![t] = FALSE]
  /\ pRun' = [pRun EXCEPT ![t] = rNo[t] + 1]
  /\ badPausedAdmit' = (badPausedAdmit \/ cSt[t] # "active" \/ cRev[t] # aRev)
  /\ badStopAdmit' = (badStopAdmit \/ stopReq[t])
  /\ badCfgAdmit' = (badCfgAdmit \/ cfgPaused)

AdmitDispatchOk ==
  /\ aStep = "reserved"
  /\ DispatchGuard(aT)
  /\ NewPilotRun(aT)
  /\ aStep' = "dispatched"
  /\ aNew' = rNo[aT] + 1
  /\ baseKnown' = [baseKnown EXCEPT ![aT] = TRUE]
  /\ UNCHANGED <<contractVars, stopEvt, termEvts, scopeBad, lSt, lRun, lExp, decRun, retries, aT, aObs, aRev, envVars, lostFinalize>>

\* PRECONDITION_REJECTION_TAGS (1948-1985): release the lease, give the attempt back.
AdmitDispatchRejected ==
  /\ aStep = "reserved"
  /\ ~DispatchGuard(aT)
  /\ lSt' = [lSt EXCEPT ![aT] = "none"]
  /\ lRun' = [lRun EXCEPT ![aT] = 0]
  /\ cAtt' = [cAtt EXCEPT ![aT] = IF @ > 0 THEN @ - 1 ELSE 0]
  /\ aStep' = "idle"
  /\ UNCHANGED <<cSt, cRev, cUnc, rcpt, stopSeen, runVars, lExp, decRun, retries, baseKnown, aT, aObs, aRev, aNew, envVars, flagVars>>

\* Any other dispatch failure (1987-2008): lease and attempt kept, pilot_uncertain recorded.
\* The provider may or may not have started the run.
AdmitDispatchUncertain(started) ==
  /\ aStep = "reserved"
  /\ DispatchGuard(aT)
  /\ cUnc' = [cUnc EXCEPT ![aT] = TRUE]
  /\ rcpt' = [rcpt EXCEPT ![aT] = aObs]
  /\ aStep' = "idle"
  /\ IF started
       THEN NewPilotRun(aT)
       ELSE UNCHANGED <<rNo, rStat, rHung, stopReq, pRun, badPausedAdmit, badStopAdmit, badCfgAdmit>>
  /\ UNCHANGED <<cSt, cRev, cAtt, stopSeen, stopEvt, termEvts, scopeBad, leaseVars, aT, aObs, aRev, aNew, envVars, lostFinalize>>

\* bindLeaseRunId succeeded (two tries, 2011-2030) and pilot_admitted receipt recorded.
AdmitBindOk ==
  /\ aStep = "dispatched"
  /\ lSt' = [lSt EXCEPT ![aT] = "bound"]
  /\ lRun' = [lRun EXCEPT ![aT] = aNew]
  /\ decRun' = [decRun EXCEPT ![aT] = aNew]
  /\ rcpt' = [rcpt EXCEPT ![aT] = aObs]
  /\ aStep' = "idle"
  /\ UNCHANGED <<cSt, cRev, cAtt, cUnc, stopSeen, runVars, lExp, retries, baseKnown, aT, aObs, aRev, aNew, envVars, flagVars>>

\* Both bind attempts failed: pilot_uncertain with admitted_run_id; sweep recovers it (2790-2806).
AdmitBindFailed ==
  /\ aStep = "dispatched"
  /\ decRun' = [decRun EXCEPT ![aT] = aNew]
  /\ cUnc' = [cUnc EXCEPT ![aT] = TRUE]
  /\ rcpt' = [rcpt EXCEPT ![aT] = aObs]
  /\ aStep' = "idle"
  /\ UNCHANGED <<cSt, cRev, cAtt, stopSeen, runVars, lSt, lRun, lExp, retries, baseKnown, aT, aObs, aRev, aNew, envVars, flagVars>>

\* ---------------------------------------------------------------------------------------------
\* Reactor events (handleStopEvent / handleRunTerminal, each under the semaphore)
\* ---------------------------------------------------------------------------------------------

\* run_interrupt_request completed -> handleStopEvent({terminal:false}) 2674-2748: unbound leases
\* released, bound lease kept, contract active -> paused.
ReactorStop(t) ==
  /\ Idle
  /\ stopEvt[t]
  /\ stopEvt' = [stopEvt EXCEPT ![t] = FALSE]
  /\ cSt' = [cSt EXCEPT ![t] = PauseIf(t)]
  /\ lSt' = [lSt EXCEPT ![t] = IF @ = "unbound" THEN "none" ELSE @]
  /\ lRun' = [lRun EXCEPT ![t] = IF lSt[t] = "unbound" THEN 0 ELSE @]
  /\ UNCHANGED <<cRev, cAtt, cUnc, rcpt, stopSeen, rNo, rStat, rHung, stopReq, termEvts, pRun, scopeBad, lExp, decRun, retries, baseKnown, admVars, envVars, flagVars>>

\* run.updated terminal. interrupted -> handleStopEvent({terminal:true}) (releases unbound or this
\* run's lease and pauses); completed/failed -> handleRunTerminal -> finalizeTerminalLeaseRunUnlocked
\* 2558-2672: scope check ONLY when a bound lease row for the run exists (2562-2593).
ReactorTerm(t, n) ==
  /\ Idle
  /\ n \in termEvts[t]
  /\ termEvts' = [termEvts EXCEPT ![t] = @ \ {n}]
  /\ IF rStat[t][n] = "interrupted"
       THEN /\ lSt' = [lSt EXCEPT ![t] = IF @ = "unbound" \/ (@ = "bound" /\ lRun[t] = n) THEN "none" ELSE @]
            /\ lRun' = [lRun EXCEPT ![t] = IF lSt[t] = "unbound" \/ (lSt[t] = "bound" /\ lRun[t] = n) THEN 0 ELSE @]
            /\ cSt' = [cSt EXCEPT ![t] = PauseIf(t)]
       ELSE /\ lSt' = [lSt EXCEPT ![t] = IF @ = "bound" /\ lRun[t] = n THEN "none" ELSE @]
            /\ lRun' = [lRun EXCEPT ![t] = IF lSt[t] = "bound" /\ lRun[t] = n THEN 0 ELSE @]
            /\ cSt' = [cSt EXCEPT ![t] =
                 IF rStat[t][n] = "completed" /\ lSt[t] = "bound" /\ lRun[t] = n /\ Viol(t)
                   THEN PauseIf(t) ELSE @]
  /\ UNCHANGED <<cRev, cAtt, cUnc, rcpt, stopSeen, rNo, rStat, rHung, stopReq, stopEvt, pRun, scopeBad, lExp, decRun, retries, baseKnown, admVars, envVars, flagVars>>

\* ---------------------------------------------------------------------------------------------
\* enforceActiveTimeouts (2761-2955), one live lease at a time
\* ---------------------------------------------------------------------------------------------

SweepStep(t) ==
  /\ Idle
  /\ Live(t)
  /\ LET run == IF lSt[t] = "bound" THEN lRun[t] ELSE decRun[t]
         term == run # 0 /\ rStat[t][run] \in Terminal
         viol == run # 0 /\ ~lExp[t] /\ Viol(t)
         exceeded == lExp[t] \/ viol
         live == run # 0 /\ Latest(t) = "running" /\ run = rNo[t]
     IN
     \/ \* terminal run found: finalize (2810-2820 then 2558)
        /\ term
        /\ lSt' = [lSt EXCEPT ![t] = "none"]
        /\ lRun' = [lRun EXCEPT ![t] = 0]
        /\ retries' = [retries EXCEPT ![t] = 0]
        /\ cSt' = [cSt EXCEPT ![t] = IF rStat[t][run] = "completed" /\ Viol(t) THEN PauseIf(t) ELSE @]
        /\ UNCHANGED <<cRev, cAtt, cUnc, rcpt, stopSeen, runVars, lExp, decRun, baseKnown, admVars, envVars, flagVars>>
     \/ \* nothing exceeded: only the runId recovery from the decision row (2790-2806)
        /\ ~term /\ ~exceeded
        /\ lSt[t] = "unbound" /\ run # 0
        /\ lSt' = [lSt EXCEPT ![t] = "bound"]
        /\ lRun' = [lRun EXCEPT ![t] = run]
        /\ UNCHANGED <<contractVars, runVars, lExp, decRun, retries, baseKnown, admVars, envVars, flagVars>>
     \/ \* exceeded on an unbound lease: release, never touch an unrelated run (2878-2889)
        /\ ~term /\ exceeded /\ run = 0
        /\ lSt' = [lSt EXCEPT ![t] = "none"]
        /\ lRun' = [lRun EXCEPT ![t] = 0]
        /\ retries' = [retries EXCEPT ![t] = 0]
        /\ UNCHANGED <<contractVars, runVars, lExp, decRun, baseKnown, admVars, envVars, flagVars>>
     \/ \* interrupt ladder attempts 0..4: pause on violation, record budget, interruptThread (2923-2955)
        /\ ~term /\ exceeded /\ run # 0 /\ retries[t] < 5
        /\ retries' = [retries EXCEPT ![t] = @ + 1]
        /\ lSt' = [lSt EXCEPT ![t] = "bound"]
        /\ lRun' = [lRun EXCEPT ![t] = run]
        /\ cSt' = [cSt EXCEPT ![t] = IF viol THEN PauseIf(t) ELSE @]
        /\ stopReq' = [stopReq EXCEPT ![t] = IF live THEN TRUE ELSE @]
        /\ stopEvt' = [stopEvt EXCEPT ![t] = IF live THEN TRUE ELSE @]
        /\ UNCHANGED <<cRev, cAtt, cUnc, rcpt, stopSeen, rNo, rStat, rHung, termEvts, pRun, scopeBad, lExp, decRun, baseKnown, admVars, envVars, flagVars>>
     \/ \* sixth sweep: pause + forceStopThread, errors ignored (2893-2921)
        /\ ~term /\ exceeded /\ run # 0 /\ retries[t] = 5
        /\ retries' = [retries EXCEPT ![t] = 6]
        /\ lSt' = [lSt EXCEPT ![t] = "bound"]
        /\ lRun' = [lRun EXCEPT ![t] = run]
        /\ cSt' = [cSt EXCEPT ![t] = PauseIf(t)]
        /\ IF ForceStopWorks /\ live
             THEN /\ rStat' = [rStat EXCEPT ![t][run] = "interrupted"]
                  /\ termEvts' = [termEvts EXCEPT ![t] = @ \cup {run}]
             ELSE UNCHANGED <<rStat, termEvts>>
        /\ UNCHANGED <<cRev, cAtt, cUnc, rcpt, stopSeen, rNo, rHung, stopReq, stopEvt, pRun, scopeBad, lExp, decRun, baseKnown, admVars, envVars, flagVars>>
     \* retries > 5: `continue` (2891): no transition. That is the absorbing end of the ladder.

Next ==
  \/ \E t \in Threads :
       UserStartRun(t) \/ UserStop(t) \/ RunInterrupted(t) \/ ScopeBreach(t) \/ ExpireLease(t)
       \/ UpsertContract(t) \/ ResumeContract(t) \/ AdmitSnapshot(t)
       \/ ReactorStop(t) \/ SweepStep(t)
       \/ (\E s \in {"completed", "failed"} : RunFinish(t, s))
       \/ (\E s \in {"paused", "revoked", "completed"} : RevokeTo(t, s))
       \/ (\E n \in RunNos : ReactorTerm(t, n))
  \/ AdmitReserve \/ AdmitRefuse
  \/ AdmitDispatchOk \/ AdmitDispatchRejected
  \/ AdmitDispatchUncertain(TRUE) \/ AdmitDispatchUncertain(FALSE)
  \/ AdmitBindOk \/ AdmitBindFailed
  \/ ToggleCfgPause
  \/ RestartServer

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ \A t \in Threads :
       /\ WF_vars(RunFinish(t, "completed") \/ RunFinish(t, "failed"))
       /\ WF_vars(RunInterrupted(t))
       /\ WF_vars(ExpireLease(t))
       /\ WF_vars(SweepStep(t))
       /\ WF_vars(ReactorStop(t))
       /\ WF_vars(\E n \in RunNos : ReactorTerm(t, n))
  /\ WF_vars(AdmitReserve \/ AdmitRefuse)
  /\ WF_vars(AdmitDispatchOk \/ AdmitDispatchRejected \/ AdmitDispatchUncertain(TRUE) \/ AdmitDispatchUncertain(FALSE))
  /\ WF_vars(AdmitBindOk \/ AdmitBindFailed)

\* ---------------------------------------------------------------------------------------------
\* Invariants that HOLD (listed in ThreadContinuity.cfg)
\* ---------------------------------------------------------------------------------------------

TypeOK ==
  /\ cSt \in [Threads -> ContractStatuses]
  /\ cRev \in [Threads -> 0..MaxRev]
  /\ cAtt \in [Threads -> 0..Cap]
  /\ cUnc \in [Threads -> BOOLEAN]
  /\ rcpt \in [Threads -> 0..MaxRun]
  /\ stopSeen \in [Threads -> BOOLEAN]
  /\ rNo \in [Threads -> 0..MaxRun]
  /\ rStat \in [Threads -> [RunNos -> RunStatuses]]
  /\ rHung \in [Threads -> BOOLEAN]
  /\ stopReq \in [Threads -> BOOLEAN]
  /\ stopEvt \in [Threads -> BOOLEAN]
  /\ termEvts \in [Threads -> SUBSET RunNos]
  /\ pRun \in [Threads -> 0..MaxRun]
  /\ scopeBad \in [Threads -> BOOLEAN]
  /\ lSt \in [Threads -> {"none", "unbound", "bound"}]
  /\ lRun \in [Threads -> 0..MaxRun]
  /\ lExp \in [Threads -> BOOLEAN]
  /\ decRun \in [Threads -> 0..MaxRun]
  /\ retries \in [Threads -> 0..6]
  /\ baseKnown \in [Threads -> BOOLEAN]
  /\ aStep \in {"idle", "snapped", "reserved", "dispatched"}
  /\ aT \in Threads
  /\ aObs \in 0..MaxRun
  /\ aRev \in 0..MaxRev
  /\ aNew \in 0..MaxRun
  /\ cfgPaused \in BOOLEAN
  /\ restarts \in 0..MaxRestarts
  /\ badPausedAdmit \in BOOLEAN
  /\ badStopAdmit \in BOOLEAN
  /\ badCfgAdmit \in BOOLEAN
  /\ lostFinalize \in BOOLEAN

\* attempts_used never exceeds the cap (reserve txn 1865-1880, give-back clamps at 0).
AttemptsBounded == \A t \in Threads : cAtt[t] <= Cap

\* maxConcurrentPerEnvironment: live leases (one per root) never exceed the slot cap.
SlotBounded == LiveCount <= MaxConc

\* A paused/revoked/completed (or re-versioned) contract never dispatches a pilot run.
PausedAdmitsNothing == ~badPausedAdmit

\* A Stop recorded on the source run is never overridden by an auto-admission.
StopNeverOverridden == ~badStopAdmit

\* An unbound lease carries no run; a bound lease points at an existing run.
LeaseShapeValid ==
  \A t \in Threads :
    /\ (lSt[t] = "unbound" => lRun[t] = 0)
    /\ (lSt[t] = "bound" => lRun[t] \in 1..rNo[t])
    /\ (lSt[t] = "none" => lRun[t] = 0)

\* Revoked is reopened to active only through a new revision (upsert); resume needs paused.
RevokedReactivatedOnlyByUpsert ==
  [][\A t \in Threads : (cSt[t] = "revoked" /\ cSt'[t] = "active") => cRev'[t] > cRev[t]]_vars

\* The pilot budget (attempts) never grows without a new revision or an admission.
AttemptsNeverGrowWithoutAdmission ==
  [][\A t \in Threads : cAtt'[t] > cAtt[t] => (aStep = "snapped" /\ aT = t /\ aStep' = "reserved")]_vars

\* Every lease is eventually released (assumes forceStopThread works, ForceStopWorks = TRUE).
LeaseEventuallyReleased == \A t \in Threads : (lSt[t] # "none") ~> (lSt[t] = "none")

\* ---------------------------------------------------------------------------------------------
\* Known gaps: VIOLATED by the current code, deliberately NOT in the .cfg.
\* Run them with the scratch cfgs in .scratch/night/tla/ (everystate -continue).
\* ---------------------------------------------------------------------------------------------

\* G1: acquireWorkspaceLease overwrites the same thread's live bound lease (WorkspaceIsolation 681-694),
\*     so a finished pilot run that was not finalized yet loses its scope check forever.
GapNoLostFinalize == ~lostFinalize

\* G2: a revoked contract can be re-paused (RevokeTo has no source-status guard) and then resumed,
\*     bypassing "create a new revision" (ContinuityPolicy 654-662).
GapRevokedExitOnlyByNewRevision ==
  [][\A t \in Threads : (cSt[t] = "revoked" /\ cSt'[t] # "revoked") => cRev'[t] > cRev[t]]_vars

\* G3: settings pause is read once at the snapshot; nothing re-reads it before dispatch.
GapCfgPauseAdmitsNothing == ~badCfgAdmit

\* G4: a user Stop pauses the contract only through a volatile reactor event.
GapStopPausesContract == \A t \in Threads : (stopSeen[t] /\ ~stopEvt[t]) => cSt[t] # "active"

\* G5: every running pilot run keeps a lease that names it (bound, or recoverable from a decision),
\*     unless the dispatch was explicitly recorded as uncertain.
GapPilotRunTracked ==
  \A t \in Threads :
    (pRun[t] # 0 /\ rStat[t][pRun[t]] = "running" /\ ~(aStep = "dispatched" /\ aT = t)) =>
      (cUnc[t] \/ (lSt[t] # "none" /\ (lRun[t] = pRun[t] \/ decRun[t] = pRun[t])))

====
