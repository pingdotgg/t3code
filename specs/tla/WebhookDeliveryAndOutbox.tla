---- MODULE WebhookDeliveryAndOutbox ----
(*
 * Formal TLA+ specification of WebhookDeliveryStateMachine + EffectOutboxV2:
 *   - apps/server/src/scheduledTasks/WebhookDeliveryStateMachine.ts
 *     (`ALLOWED_WEBHOOK_DELIVERY_TRANSITIONS`, `isTerminalWebhookDeliveryState`,
 *      `recoverWebhookDeliveryStateOnStartup`)
 *   - apps/server/src/orchestration-v2/EffectOutbox.ts
 *     (`claimNext`, `succeed`, `retry`, `fail`, `cancelUnsettled`, `reconcileAfterProcessLoss`)
 *)
EXTENDS Naturals

CONSTANTS Effects, Workers, MaxAttempts

VARIABLES
  wState,
  wRunsStarted,
  wCrashed,
  wCrashCount,
  wStrandedAfterCrash,
  eStatus,
  eType,
  eLease,
  eAttempt,
  eHasCompletedAt

vars == <<
  wState, wRunsStarted, wCrashed, wCrashCount, wStrandedAfterCrash,
  eStatus, eType, eLease, eAttempt, eHasCompletedAt
>>

WebhookStates == {"pending", "dispatching", "running", "completed", "failed"}
WebhookTerminal == {"completed", "failed"}
EffectStatuses == {"pending", "running", "succeeded", "failed", "cancelled"}
EffectTerminal == {"succeeded", "failed", "cancelled"}

Init ==
  /\ wState = "pending"
  /\ wRunsStarted = 0
  /\ wCrashed = FALSE
  /\ wCrashCount = 0
  /\ wStrandedAfterCrash = FALSE
  /\ eStatus = [e \in Effects |-> "pending"]
  /\ eType = [e \in Effects |-> IF e = "e1" THEN "process_bound" ELSE "replay_safe"]
  /\ eLease = [e \in Effects |-> "none"]
  /\ eAttempt = [e \in Effects |-> 0]
  /\ eHasCompletedAt = [e \in Effects |-> FALSE]

\* --- WebhookDeliveryStateMachine actions ---

WebhookClaimDispatch ==
  /\ ~wCrashed
  /\ wState = "pending"
  /\ wState' = "dispatching"
  /\ UNCHANGED <<wRunsStarted, wCrashed, wCrashCount, wStrandedAfterCrash, eStatus, eType, eLease, eAttempt, eHasCompletedAt>>

WebhookCrashDuringDispatch ==
  /\ ~wCrashed
  /\ wCrashCount = 0
  /\ wState = "dispatching"
  /\ wCrashed' = TRUE
  /\ wCrashCount' = 1
  /\ UNCHANGED <<wState, wRunsStarted, wStrandedAfterCrash, eStatus, eType, eLease, eAttempt, eHasCompletedAt>>

\* Models recoverWebhookDeliveryStateOnStartup (`dispatching` -> `pending`).
WebhookRecoverStartup ==
  /\ wCrashed
  /\ wState' = IF wState = "dispatching" THEN "pending" ELSE wState
  /\ wCrashed' = FALSE
  /\ UNCHANGED <<wRunsStarted, wCrashCount, wStrandedAfterCrash, eStatus, eType, eLease, eAttempt, eHasCompletedAt>>

WebhookStartRun ==
  /\ ~wCrashed
  /\ wState = "dispatching"
  /\ wRunsStarted = 0
  /\ wState' = "running"
  /\ wRunsStarted' = wRunsStarted + 1
  /\ UNCHANGED <<wCrashed, wCrashCount, wStrandedAfterCrash, eStatus, eType, eLease, eAttempt, eHasCompletedAt>>

WebhookPrepareFailed ==
  /\ ~wCrashed
  /\ wState = "dispatching"
  /\ wState' = "failed"
  /\ UNCHANGED <<wRunsStarted, wCrashed, wCrashCount, wStrandedAfterCrash, eStatus, eType, eLease, eAttempt, eHasCompletedAt>>

WebhookComplete ==
  /\ ~wCrashed
  /\ wState = "running"
  /\ wState' = "completed"
  /\ UNCHANGED <<wRunsStarted, wCrashed, wCrashCount, wStrandedAfterCrash, eStatus, eType, eLease, eAttempt, eHasCompletedAt>>

WebhookFail ==
  /\ ~wCrashed
  /\ wState = "running"
  /\ wState' = "failed"
  /\ UNCHANGED <<wRunsStarted, wCrashed, wCrashCount, wStrandedAfterCrash, eStatus, eType, eLease, eAttempt, eHasCompletedAt>>

\* --- EffectOutboxV2 actions (per-thread FIFO over e1 then e2) ---

OutboxClaim(e, w) ==
  /\ eStatus[e] = "pending"
  /\ eAttempt[e] < MaxAttempts
  /\ \A other \in Effects : eStatus[other] /= "running"
  /\ (e = "e2" => eStatus["e1"] \in EffectTerminal)
  /\ eStatus' = [eStatus EXCEPT ![e] = "running"]
  /\ eLease' = [eLease EXCEPT ![e] = w]
  /\ eAttempt' = [eAttempt EXCEPT ![e] = @ + 1]
  /\ UNCHANGED <<wState, wRunsStarted, wCrashed, wCrashCount, wStrandedAfterCrash, eType, eHasCompletedAt>>

OutboxSucceed(e, w) ==
  /\ eStatus[e] = "running"
  /\ eLease[e] = w
  /\ eStatus' = [eStatus EXCEPT ![e] = "succeeded"]
  /\ eLease' = [eLease EXCEPT ![e] = "none"]
  /\ eHasCompletedAt' = [eHasCompletedAt EXCEPT ![e] = TRUE]
  /\ UNCHANGED <<wState, wRunsStarted, wCrashed, wCrashCount, wStrandedAfterCrash, eType, eAttempt>>

OutboxRetry(e, w) ==
  /\ eStatus[e] = "running"
  /\ eLease[e] = w
  /\ eAttempt[e] < MaxAttempts
  /\ eStatus' = [eStatus EXCEPT ![e] = "pending"]
  /\ eLease' = [eLease EXCEPT ![e] = "none"]
  /\ UNCHANGED <<wState, wRunsStarted, wCrashed, wCrashCount, wStrandedAfterCrash, eType, eAttempt, eHasCompletedAt>>

OutboxFail(e, w) ==
  /\ eStatus[e] = "running"
  /\ eLease[e] = w
  /\ eStatus' = [eStatus EXCEPT ![e] = "failed"]
  /\ eLease' = [eLease EXCEPT ![e] = "none"]
  /\ eHasCompletedAt' = [eHasCompletedAt EXCEPT ![e] = TRUE]
  /\ UNCHANGED <<wState, wRunsStarted, wCrashed, wCrashCount, wStrandedAfterCrash, eType, eAttempt>>

OutboxCancelUnsettled(e) ==
  /\ eStatus[e] \in {"pending", "running"}
  /\ eStatus' = [eStatus EXCEPT ![e] = "cancelled"]
  /\ eLease' = [eLease EXCEPT ![e] = "none"]
  /\ eHasCompletedAt' = [eHasCompletedAt EXCEPT ![e] = TRUE]
  /\ UNCHANGED <<wState, wRunsStarted, wCrashed, wCrashCount, wStrandedAfterCrash, eType, eAttempt>>

\* Models EffectOutboxV2.reconcileAfterProcessLoss:
\*   - process_bound pending/running -> cancelled
\*   - replay_safe running -> pending (lease cleared)
OutboxReconcileProcessLoss ==
  /\ \E e \in Effects :
       \/ (eType[e] = "process_bound" /\ eStatus[e] \in {"pending", "running"})
       \/ (eType[e] = "replay_safe" /\ eStatus[e] = "running" /\ eAttempt[e] < MaxAttempts)
  /\ eStatus' = [e \in Effects |->
       IF eType[e] = "process_bound" /\ eStatus[e] \in {"pending", "running"} THEN "cancelled"
       ELSE IF eType[e] = "replay_safe" /\ eStatus[e] = "running" /\ eAttempt[e] < MaxAttempts THEN "pending"
       ELSE IF eType[e] = "replay_safe" /\ eStatus[e] = "running" /\ eAttempt[e] = MaxAttempts THEN "failed"
       ELSE eStatus[e]]
  /\ eLease' = [e \in Effects |->
       IF (eType[e] = "process_bound" /\ eStatus[e] \in {"pending", "running"})
          \/ (eType[e] = "replay_safe" /\ eStatus[e] = "running")
       THEN "none"
       ELSE eLease[e]]
  /\ eHasCompletedAt' = [e \in Effects |->
       IF (eType[e] = "process_bound" /\ eStatus[e] \in {"pending", "running"})
          \/ (eType[e] = "replay_safe" /\ eStatus[e] = "running" /\ eAttempt[e] = MaxAttempts)
       THEN TRUE
       ELSE eHasCompletedAt[e]]
  /\ UNCHANGED <<wState, wRunsStarted, wCrashed, wCrashCount, wStrandedAfterCrash, eType, eAttempt>>

TerminalStutter ==
  /\ ~wCrashed
  /\ wState \in WebhookTerminal
  /\ \A e \in Effects : eStatus[e] \in EffectTerminal
  /\ UNCHANGED vars

Next ==
  \/ WebhookClaimDispatch
  \/ WebhookCrashDuringDispatch
  \/ WebhookRecoverStartup
  \/ WebhookStartRun
  \/ WebhookPrepareFailed
  \/ WebhookComplete
  \/ WebhookFail
  \/ \E e \in Effects, w \in Workers :
       OutboxClaim(e, w) \/ OutboxSucceed(e, w) \/ OutboxRetry(e, w) \/ OutboxFail(e, w)
  \/ \E e \in Effects : OutboxCancelUnsettled(e)
  \/ OutboxReconcileProcessLoss
  \/ TerminalStutter

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(WebhookRecoverStartup)
  /\ WF_vars(WebhookClaimDispatch \/ WebhookStartRun \/ WebhookComplete \/ WebhookFail)
  /\ \A e \in Effects, w \in Workers : WF_vars(OutboxClaim(e, w) \/ OutboxSucceed(e, w) \/ OutboxFail(e, w))

TypeOK ==
  /\ wState \in WebhookStates
  /\ wRunsStarted \in 0..2
  /\ wCrashed \in BOOLEAN
  /\ wCrashCount \in 0..1
  /\ wStrandedAfterCrash \in BOOLEAN
  /\ eStatus \in [Effects -> EffectStatuses]
  /\ eType \in [Effects -> {"process_bound", "replay_safe"}]
  /\ eLease \in [Effects -> (Workers \cup {"none"})]
  /\ eAttempt \in [Effects -> 0..MaxAttempts]
  /\ eHasCompletedAt \in [Effects -> BOOLEAN]

WebhookAtMostOnce == wRunsStarted <= 1

WebhookNoStrandedDispatching == ~wStrandedAfterCrash /\ (~wCrashed => wState /= "dispatching" \/ wRunsStarted = 0)

OutboxLeaseConsistency ==
  \A e \in Effects : (eStatus[e] = "running") <=> (eLease[e] /= "none")

OutboxCompletedAtConsistency ==
  \A e \in Effects : (eStatus[e] \in EffectTerminal) <=> eHasCompletedAt[e]

OutboxFifoOrdering ==
  /\ ~(eStatus["e1"] = "running" /\ eStatus["e2"] = "running")
  /\ (eStatus["e2"] = "running" => eStatus["e1"] \in EffectTerminal)

TerminalStatesAbsorbing ==
  [][ /\ (wState \in WebhookTerminal => wState' = wState)
      /\ (\A e \in Effects : eStatus[e] \in EffectTerminal => eStatus'[e] = eStatus[e]) ]_vars

EventuallyAllSettle ==
  <>((~wCrashed /\ wState \in WebhookTerminal) /\ (\A e \in Effects : eStatus[e] \in EffectTerminal))

====
