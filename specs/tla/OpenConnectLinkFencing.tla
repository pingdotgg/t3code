---- MODULE OpenConnectLinkFencing ----
EXTENDS Naturals, Sequences

CONSTANT MaxRevision
VARIABLES operations, edge, index, edgeReplies, indexReplies, acknowledged

vars == <<operations, edge, index, edgeReplies, indexReplies, acknowledged>>
Stores == [revision : 0..MaxRevision, active : BOOLEAN]
Revisions == 1..Len(operations)

Init ==
  /\ operations = <<>>
  /\ edge = [revision |-> 0, active |-> FALSE]
  /\ index = [revision |-> 0, active |-> FALSE]
  /\ edgeReplies = {}
  /\ indexReplies = {}
  /\ acknowledged = 0

Issue(kind) ==
  /\ Len(operations) < MaxRevision
  /\ IF kind = "unlink"
       THEN IF Len(operations) = 0 THEN FALSE ELSE operations[Len(operations)] = "link"
       ELSE IF Len(operations) = 0 THEN TRUE
            ELSE operations[Len(operations)] = "link" \/ acknowledged = Len(operations)
  /\ operations' = Append(operations, kind)
  /\ UNCHANGED <<edge, index, edgeReplies, indexReplies, acknowledged>>

\* The Edge registers before the index write. Unlink sends the index batch first.
\* Retained operation revisions can be delivered again even after a reply was observed.
DeliverEdge(r) ==
  /\ IF operations[r] = "link" THEN TRUE ELSE r \in indexReplies
  /\ IF operations[r] = "link"
       THEN (r > edge.revision \/ (r = edge.revision /\ edge.active))
       ELSE r >= edge.revision
  /\ edge' = [revision |-> r, active |-> operations[r] = "link"]
  /\ edgeReplies' \in {edgeReplies, edgeReplies \cup {r}}
  /\ UNCHANGED <<operations, index, indexReplies, acknowledged>>

DeliverIndex(r) ==
  /\ IF operations[r] = "link" THEN r \in edgeReplies ELSE TRUE
  /\ r >= index.revision
  /\ index' = [revision |-> r, active |-> operations[r] = "link"]
  /\ indexReplies' \in {indexReplies, indexReplies \cup {r}}
  /\ UNCHANGED <<operations, edge, edgeReplies, acknowledged>>

AcknowledgeUnlink(r) ==
  /\ r = Len(operations)
  /\ operations[r] = "unlink"
  /\ r > acknowledged
  /\ r \in indexReplies \cap edgeReplies
  /\ acknowledged' = r
  /\ UNCHANGED <<operations, edge, index, edgeReplies, indexReplies>>

Next ==
  \/ Issue("link")
  \/ Issue("unlink")
  \/ \E r \in Revisions : DeliverEdge(r) \/ DeliverIndex(r) \/ AcknowledgeUnlink(r)

Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ operations \in UNION {[1..n -> {"link", "unlink"}] : n \in 0..MaxRevision}
  /\ edge \in Stores
  /\ index \in Stores
  /\ edgeReplies \subseteq Revisions
  /\ indexReplies \subseteq Revisions
  /\ acknowledged \in {0} \cup Revisions

AcknowledgedUnlinkFenced ==
  acknowledged > 0 =>
    /\ edge.revision >= acknowledged
    /\ index.revision >= acknowledged
    /\ (edge.active => edge.revision > acknowledged)
    /\ (index.active => index.revision > acknowledged)

====
