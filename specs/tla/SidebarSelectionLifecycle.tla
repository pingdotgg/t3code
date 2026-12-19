---- MODULE SidebarSelectionLifecycle ----
EXTENDS Naturals, FiniteSets

VARIABLES phase, selected, activeBatch, newerSelected, confirmCount, permission, preservedOk

vars == <<phase, selected, activeBatch, newerSelected, confirmCount, permission, preservedOk>>
Phases == {"idle", "selecting", "confirming", "executing"}

Init ==
  /\ phase = "idle"
  /\ selected = {}
  /\ activeBatch = {}
  /\ newerSelected = {}
  /\ confirmCount = 0
  /\ permission = TRUE
  /\ preservedOk = TRUE

EnterSelection ==
  /\ phase = "idle"
  /\ phase' = "selecting"
  /\ UNCHANGED <<selected, activeBatch, newerSelected, confirmCount, permission, preservedOk>>

ToggleThread(t) ==
  /\ phase \in {"selecting", "confirming", "executing"}
  /\ IF t \in selected
       THEN /\ selected' = selected \ {t}
            /\ newerSelected' = newerSelected \ {t}
            /\ activeBatch' = IF phase = "executing" THEN activeBatch \ {t} ELSE activeBatch
       ELSE /\ selected' = selected \cup {t}
            /\ newerSelected' = IF phase = "executing" THEN newerSelected \cup {t} ELSE newerSelected
            /\ activeBatch' = activeBatch
  /\ UNCHANGED <<phase, confirmCount, permission, preservedOk>>

ClearSelection ==
  /\ phase \in {"selecting", "confirming"}
  /\ phase' = "idle"
  /\ selected' = {}
  /\ newerSelected' = {}
  /\ confirmCount' = 0
  /\ UNCHANGED <<activeBatch, permission, preservedOk>>

SetPermission(p) ==
  /\ permission # p
  /\ permission' = p
  /\ IF ~p /\ phase = "confirming"
       THEN /\ phase' = "selecting"
            /\ confirmCount' = 0
       ELSE UNCHANGED <<phase, confirmCount>>
  /\ UNCHANGED <<selected, activeBatch, newerSelected, preservedOk>>

RequestConfirm ==
  /\ phase = "selecting"
  /\ permission = TRUE
  /\ selected # {}
  /\ confirmCount = 0
  /\ phase' = "confirming"
  /\ confirmCount' = 1
  /\ UNCHANGED <<selected, activeBatch, newerSelected, permission, preservedOk>>

CancelConfirm ==
  /\ phase = "confirming"
  /\ phase' = "selecting"
  /\ confirmCount' = 0
  /\ UNCHANGED <<selected, activeBatch, newerSelected, permission, preservedOk>>

StartBatch ==
  /\ phase \in {"selecting", "confirming"}
  /\ permission = TRUE
  /\ selected # {}
  /\ activeBatch = {}
  /\ phase' = "executing"
  /\ activeBatch' = selected
  /\ newerSelected' = {}
  /\ confirmCount' = 0
  /\ UNCHANGED <<selected, permission, preservedOk>>

FinishBatch ==
  /\ phase = "executing"
  /\ LET remaining == selected \ activeBatch
     IN /\ selected' = remaining
        /\ preservedOk' = (newerSelected \subseteq remaining)
  /\ phase' = "selecting"
  /\ activeBatch' = {}
  /\ newerSelected' = {}
  /\ UNCHANGED <<confirmCount, permission>>

Next ==
  \/ EnterSelection
  \/ \E t \in {"a", "b"} : ToggleThread(t)
  \/ ClearSelection
  \/ \E p \in BOOLEAN : SetPermission(p)
  \/ RequestConfirm
  \/ CancelConfirm
  \/ StartBatch
  \/ FinishBatch

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ phase \in Phases
  /\ selected \subseteq {"a", "b"}
  /\ activeBatch \subseteq {"a", "b"}
  /\ newerSelected \subseteq {"a", "b"}
  /\ confirmCount \in 0..1
  /\ permission \in BOOLEAN
  /\ preservedOk \in BOOLEAN

NoOverlappingBulkMutation == (phase = "executing") => (confirmCount = 0)
NewerSelectionPreservedOnBatchEnd == preservedOk
NoDuplicateConfirmation == (phase = "confirming") <=> (confirmCount = 1)
RevokedPermissionBlocksAction == (phase = "confirming") => permission

====
