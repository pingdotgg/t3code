---- MODULE McpApprovalLifecycle ----
EXTENDS Naturals

VARIABLES status, expired, hashValid, scopeValid, execCount, execGuardHeld

vars == <<status, expired, hashValid, scopeValid, execCount, execGuardHeld>>
Statuses == {"pending", "approved", "denied", "expired", "refused_at_execution", "executed"}

Init ==
  /\ status = "pending"
  /\ expired = FALSE
  /\ hashValid = TRUE
  /\ scopeValid = TRUE
  /\ execCount = 0
  /\ execGuardHeld = TRUE

ExpireClock ==
  /\ ~expired
  /\ expired' = TRUE
  /\ UNCHANGED <<status, hashValid, scopeValid, execCount, execGuardHeld>>

TamperHash ==
  /\ hashValid
  /\ hashValid' = FALSE
  /\ UNCHANGED <<status, expired, scopeValid, execCount, execGuardHeld>>

RevokeScope ==
  /\ scopeValid
  /\ scopeValid' = FALSE
  /\ UNCHANGED <<status, expired, hashValid, execCount, execGuardHeld>>

Approve ==
  /\ status = "pending"
  /\ ~expired
  /\ status' = "approved"
  /\ UNCHANGED <<expired, hashValid, scopeValid, execCount, execGuardHeld>>

Deny ==
  /\ status = "pending"
  /\ ~expired
  /\ status' = "denied"
  /\ UNCHANGED <<expired, hashValid, scopeValid, execCount, execGuardHeld>>

ExpireRow ==
  /\ status \in {"pending", "approved"}
  /\ expired
  /\ status' = "expired"
  /\ UNCHANGED <<expired, hashValid, scopeValid, execCount, execGuardHeld>>

RefuseAtExecution ==
  /\ status = "approved"
  /\ ~expired
  /\ (~hashValid \/ ~scopeValid)
  /\ status' = "refused_at_execution"
  /\ UNCHANGED <<expired, hashValid, scopeValid, execCount, execGuardHeld>>

Execute ==
  /\ status = "approved"
  /\ execCount = 0
  /\ ~expired
  /\ hashValid
  /\ scopeValid
  /\ status' = "executed"
  /\ execCount' = execCount + 1
  /\ execGuardHeld' = (~expired /\ hashValid /\ scopeValid)
  /\ UNCHANGED <<expired, hashValid, scopeValid>>

Next ==
  \/ ExpireClock
  \/ TamperHash
  \/ RevokeScope
  \/ Approve
  \/ Deny
  \/ ExpireRow
  \/ RefuseAtExecution
  \/ Execute

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ status \in Statuses
  /\ expired \in BOOLEAN
  /\ hashValid \in BOOLEAN
  /\ scopeValid \in BOOLEAN
  /\ execCount \in 0..1
  /\ execGuardHeld \in BOOLEAN

ExecuteRequiresApprovedAndHashAndLiveScope == execCount > 0 => (status = "executed" /\ execGuardHeld)
AtMostOnceExecution == execCount <= 1
ExpiredNeverExecutes == (status = "expired") => execCount = 0

====
