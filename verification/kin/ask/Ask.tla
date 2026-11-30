------------------------------- MODULE Ask -------------------------------
(* One ask: a record one person, or the company's owner level, answers with a tap, and the
   catalogue action its protected button
   runs (prepare seals what the card shows, check compares it with the record now, run does it).
   Written before the code (one-ask packages C1, C2, F1, F2), as the rules that code may not break.
   Each action names the service operation it stands for; under apps/server/src/kin they will be
   questions/KinAsks.ts (C1) and widgets/actionCatalogue.ts (F1). Rhea is the owner, Meera a
   co-owner, Zoya a member; Finance ("fin") and the Chief of staff ("cos") ask; the Chief of staff
   is the group chat's first lead. A restart loses every in-memory fact and keeps only committed rows
   and the outbox. Time is in ticks: an ask's due day is one tick after it is asked, and it expires
   one tick after that (seven days, scaled). Broken names a deliberately broken variant; "none" is
   the design. *)
EXTENDS Integers, FiniteSets

CONSTANTS Broken, NSlots, Troubles, Askers

Slots == 1..NSlots
People == {"rhea", "meera", "zoya"}
Devices == {1, 2}           \* the person's phone and laptop
OwnerLevel == {"owner", "co"}
Lead == "cos"               \* the group chat's first lead
Records == {"pay", "task"}  \* what the protected and the ordinary entry read
Ended == {"answered", "withdrawn", "replaced", "expired", "moot"}
Owners == "owners"          \* an ask addressed to the owner level, not to one person
Delay == 1                  \* due_at: the person's next working day
Week == 1                   \* expires_at = due_at + 7 days
Horizon == 2
\* The first ask is asked from the group chat during Rhea's quiet hours; later ones from the
\* person's own chat with the agent, by day. Neither fact changes what the design does.
Where(a) == IF a = 1 THEN "group" ELSE "own"
Quiet(a) == a = 1

VARIABLES
  clock, up,
  troubles,    \* restarts, role changes, record edits and the bank credit so far (the bound)
  role,        \* the role table now (t24): "owner", "co", "member", "gone"
  rev,         \* revision of each record a catalogue entry reads
  live,        \* live payment rows standing for the one client transfer (F2)
  orig,        \* the original payment row is still the live one
  banked,      \* the bank credit for that transfer was confirmed
  st,          \* kin_asks state: "none", "open", or an ending
  version,     \* "v1" an ask; "v0" a legacy question with a promised default (honoured to drain)
  asker,
  person,      \* who it is addressed to: one person, or Owners (a company-level entry only)
  where,
  act,         \* the catalogue button it carries: "none", "prot", "ord" ("old": legacy plan)
  about,       \* the record it is about (replacement is per asker and about)
  shown,       \* the record revision prepare sealed onto the card
  key,         \* the request it was made for (a retry of that request is the same ask)
  askedAt,
  cardRole,    \* only in role-at-card: the person's role when the card was made
  cardOwners,  \* only in owners-at-card: who was owner level when the card was made
  ring,        \* the push: "none", "held" (a ring row with notBefore), "lost"
  rings,
  msg,         \* the person wrote words in reply to it (an old phone's answer)
  runs,        \* times its catalogue entry ran
  ranStale,    \* an entry ran while the record differed from what the card showed
  via,         \* how it was answered: "-", "tap", "words", "default"
  byWho, byRole,
  leak,        \* someone other than its person read its content
  ends,        \* outbox rows written for its ending (to the asker)
  obDone,      \* that row was consumed by the asker's turn
  told, toldTo,
  mem,         \* in-memory facts (only broken variants keep anything here); a restart clears it
  inflight     \* only in check-then-run: taps checked but not yet committed

world == <<clock, up, troubles, role, rev, live, orig, banked>>
shape == <<version, asker, person, where, act, about, shown, key, askedAt, cardRole, cardOwners>>
answer == <<msg, runs, ranStale, via, byWho, byRole, leak>>
outbox == <<ends, obDone, told, toldTo>>
vars == <<world, st, shape, ring, rings, answer, outbox, mem, inflight>>

Blank(v) == [a \in Slots |-> v]

Init ==
  \E legacy \in BOOLEAN :
    /\ clock = 0 /\ up = TRUE /\ troubles = 0
    /\ role = [p \in People |-> CASE p = "rhea" -> "owner" [] p = "meera" -> "co" [] OTHER -> "member"]
    /\ rev = [r \in Records |-> 0]
    /\ live = 1 /\ orig = TRUE /\ banked = FALSE
    \* A legacy question already open at deploy, its task's done promised as a default.
    /\ st = [a \in Slots |-> IF legacy /\ a = 1 THEN "open" ELSE "none"]
    /\ version = [a \in Slots |-> IF legacy /\ a = 1 THEN "v0" ELSE "v1"]
    /\ asker = Blank("fin")
    /\ person = [a \in Slots |-> IF legacy /\ a = 1 THEN "zoya" ELSE "rhea"]
    /\ where = Blank("own")
    /\ act = [a \in Slots |-> IF legacy /\ a = 1 THEN "old" ELSE "none"]
    /\ about = [a \in Slots |-> IF legacy /\ a = 1 THEN "task" ELSE "pay"]
    /\ shown = Blank(0) /\ key = [a \in Slots |-> a] /\ askedAt = Blank(0)
    /\ cardRole = Blank("-") /\ cardOwners = Blank({})
    /\ ring = Blank("none") /\ rings = Blank(0)
    /\ msg = Blank(FALSE) /\ runs = Blank(0) /\ ranStale = Blank(FALSE)
    /\ via = Blank("-") /\ byWho = Blank("-") /\ byRole = Blank("-") /\ leak = Blank(FALSE)
    /\ ends = Blank(0) /\ obDone = Blank(FALSE) /\ told = Blank(0) /\ toldTo = Blank("-")
    /\ mem = {} /\ inflight = {}

Bump(f, S) == [b \in Slots |-> IF b \in S THEN f[b] + 1 ELSE f[b]]
\* A closed ask's held ring is dropped with it (C2: no ring for an ask already closed).
Hush(S) == [b \in Slots |-> IF b \in S /\ ring[b] = "held" THEN "none" ELSE ring[b]]
\* wake-in-memory: the ending's wake is kicked from memory, not found again by a start-up scan.
WakeMem(S) == IF Broken = "wake-in-memory" THEN {<<"w", b>> : b \in S} ELSE {}
Room == clock + Delay + Week <= Horizon

(* KinAsks.open, in the asking tool's own transaction: the record, its card in the person's own
   chat (and a contentless line by reference in the asking chat), its sealed plan, its ring, and
   the replacement of the asker's open ask about the same record. *)
Open(a, k, ag, p, w, x, ab, q) ==
  LET same == {b \in Slots : b # a /\ st[b] = "open" /\ version[b] = "v1"
                              /\ asker[b] = ag /\ about[b] = ab}
      old == IF Broken = "replace-two-steps" THEN {} ELSE same
      later == IF Broken = "replace-two-steps" THEN {<<"rp", b>> : b \in same} ELSE {}
  IN
  /\ st' = [b \in Slots |-> IF b = a THEN "open" ELSE IF b \in old THEN "replaced" ELSE st[b]]
  /\ ends' = Bump(ends, old)
  /\ ring' = [b \in Slots |-> IF b = a THEN (IF q THEN "held" ELSE "none") ELSE Hush(old)[b]]
  /\ rings' = [rings EXCEPT ![a] = IF q THEN 0 ELSE 1]
  /\ asker' = [asker EXCEPT ![a] = ag]
  /\ person' = [person EXCEPT ![a] = p]
  /\ where' = [where EXCEPT ![a] = w]
  /\ act' = [act EXCEPT ![a] = x]
  /\ about' = [about EXCEPT ![a] = ab]
  /\ shown' = [shown EXCEPT ![a] = IF x \in {"prot", "ord"} THEN rev[ab] ELSE 0]
  /\ key' = [key EXCEPT ![a] = k]
  /\ askedAt' = [askedAt EXCEPT ![a] = clock]
  /\ cardRole' = [cardRole EXCEPT ![a] =
       IF Broken = "role-at-card" /\ p \in People THEN role[p] ELSE "-"]
  /\ cardOwners' = [cardOwners EXCEPT ![a] =
       IF Broken = "owners-at-card" THEN {o \in People : role[o] \in OwnerLevel} ELSE {}]
  /\ mem' = mem \cup later \cup WakeMem(old)
            \cup (IF Broken = "dedupe-in-memory" THEN {<<"k", a>>} ELSE {})
            \cup (IF Broken = "timer-in-memory" THEN {<<"t", a>>} ELSE {})
            \cup (IF Broken = "hold-card" /\ q THEN {<<"c", a>>} ELSE {})
  /\ UNCHANGED <<world, version, answer, obDone, told, toldTo, inflight>>

(* An agent (or Kin itself) asks one person, or (for a company-level entry) the owner level.
   Refused, storing nothing, for a person no longer here, and for a protected entry whose person is
   not owner level now. A protected entry reads the payment; the
   ordinary one (task.done) the task. *)
Ask(a, ag, p, x, ab) ==
  /\ up /\ st[a] = "none" /\ (a > 1 => st[a - 1] # "none")
  \* The first ask is Meera's (a co-owner the owner may demote) or the owner level's.
  /\ a = 1 => p \in {"meera", Owners}
  /\ p \in People => role[p] # "gone"
  \* Only a company-level entry is addressed to the owner level; a protected entry addressed to
  \* one person stands for a personal one (that person's own mailbox mail).
  /\ p = Owners => x = "prot"
  /\ x = "prot" => ((p \in People => role[p] \in OwnerLevel) /\ ab = "pay")
  /\ x = "ord" => ab = "task"
  /\ x = "none" => ab = "pay"   \* a plain question; about the payment, so a protected ask's replaceable
  /\ Room
  /\ Open(a, a, ag, p, Where(a), x, ab, Quiet(a))

(* The same request again: the tool call retried after its result was lost (a restart before the
   result, the turn run again). The design finds the stored ask by its request key whatever its
   state and posts nothing; the broken variants look only among open asks, or in memory. *)
Retry(a) ==
  /\ up /\ st[a] # "none" /\ version[a] = "v1" /\ Room
  /\ \/ Broken = "dedupe-open-only" /\ st[a] # "open"
     \/ Broken = "dedupe-in-memory" /\ <<"k", a>> \notin mem
  /\ \E b \in Slots :
       /\ st[b] = "none" /\ (b > 1 => st[b - 1] # "none")
       /\ Open(b, key[a], asker[a], person[a], where[a], act[a], about[a], Quiet(a))

(* Only in replace-two-steps: the older ask is closed after the new one committed. *)
ReplaceLater(b) ==
  /\ up /\ <<"rp", b>> \in mem /\ st[b] = "open"
  /\ st' = [st EXCEPT ![b] = "replaced"]
  /\ ends' = [ends EXCEPT ![b] = @ + 1]
  /\ ring' = Hush({b})
  /\ mem' = (mem \ {<<"rp", b>>}) \cup WakeMem({b})
  /\ UNCHANGED <<world, shape, rings, answer, obDone, told, toldTo, inflight>>

(* Any ending but an answer: one transaction closes the record and its card, drops its ring and
   writes one outbox row to the asker. *)
EndOne(a, e, m) ==
  /\ st' = [st EXCEPT ![a] = e]
  /\ ends' = [ends EXCEPT ![a] = @ + 1]
  /\ ring' = Hush({a})
  /\ mem' = m \cup WakeMem({a})

Role(p) == IF p \in People THEN role[p] ELSE "-"

Stale(a) == act[a] \in {"prot", "ord"} /\ shown[a] # rev[about[a]]

(* The catalogue entry's run, inside the answer's transaction. The protected entry is F2's payment
   correction: take the payment back and record it again, linked by `corrects`, in one step; the
   ordinary one closes the task. Each moves the revision its own check reads. *)
Run(a) ==
  /\ runs' = [runs EXCEPT ![a] = @ + 1]
  /\ ranStale' = [ranStale EXCEPT ![a] = @ \/ Stale(a)]
  /\ rev' = IF act[a] \in {"prot", "ord"} /\ Broken # "rerun-same-revision"
              THEN [rev EXCEPT ![about[a]] = @ + 1] ELSE rev
  /\ live' = IF act[a] = "prot" /\ Broken = "record-then-take-back" THEN live + 1 ELSE live
  /\ orig' = IF act[a] = "prot" /\ Broken # "record-then-take-back" THEN FALSE ELSE orig

RunMem(a, b) ==
  IF b = "act" /\ act[a] = "prot" /\ Broken = "record-then-take-back" THEN {<<"tb", a>>} ELSE {}

(* KinAsks.answer: the ending, the answer, the entry's run when its button was chosen, and one
   outbox row to the asker, in one transaction. *)
Answer(who, a, b, how, m) ==
  /\ st' = [st EXCEPT ![a] = "answered"]
  /\ via' = [via EXCEPT ![a] = how]
  /\ byWho' = [byWho EXCEPT ![a] = who]
  /\ byRole' = [byRole EXCEPT ![a] = Role(who)]
  /\ ends' = [ends EXCEPT ![a] = @ + 1]
  /\ ring' = Hush({a})
  /\ mem' = m \cup WakeMem({a}) \cup RunMem(a, b)
  /\ IF b = "act" THEN Run(a) ELSE UNCHANGED <<runs, ranStale, rev, live, orig>>
  /\ UNCHANGED <<clock, up, troubles, role, banked, shape, rings, msg, leak,
                 obDone, told, toldTo>>

(* Who may tap, read at the tap from the role table now. A personal ask: only its person, never
   removed, and owner level for a protected entry. An owner-level ask: anyone owner level now.
   A refused tap changes nothing (the card says who can). *)
MayTap(p, a) ==
  IF person[a] = Owners
    THEN \/ IF Broken = "owners-at-card" THEN p \in cardOwners[a] ELSE role[p] \in OwnerLevel
         \/ Broken = "teammate-taps-owners" /\ role[p] # "gone"
    ELSE LET r == IF Broken = "role-at-card" THEN cardRole[a] ELSE role[p] IN
         /\ \/ p = person[a]
            \/ Broken = "other-tapper" /\ where[a] = "group" /\ role[p] # "gone"
            \/ Broken = "personal-by-owner-level" /\ act[a] = "prot" /\ role[p] \in OwnerLevel
         /\ r # "gone"
         /\ act[a] = "prot" => r \in OwnerLevel

(* kin.widgets.act on the ask's card, from either of the person's devices (or anyone's, refused);
   an owner-level ask's card, from any owner-level person's Waiting on you. The first tap wins.
   A tap on a closed ask or an old revision changes nothing. The catalogue's check runs first: a
   record changed since prepare refuses, runs nothing and ends the ask moot. *)
Tap(p, d, a, b) ==
  /\ up
  /\ st[a] = "open" \/ (Broken = "rerun-same-revision" /\ st[a] = "answered" /\ b = "act")
  /\ b = "act" => act[a] # "none"
  /\ MayTap(p, a)
  /\ IF b = "act" /\ Stale(a) /\ Broken # "no-check"
       THEN /\ EndOne(a, "moot", mem)
            /\ UNCHANGED <<world, shape, rings, answer, obDone, told, toldTo, inflight>>
     ELSE IF b = "act" /\ (Broken = "check-then-run"
                           \/ (Broken = "owners-both-run" /\ person[a] = Owners))
       THEN /\ IF Broken = "check-then-run" THEN <<d, a, p>> \notin inflight
               ELSE \A t \in inflight : t[2] = a => t[3] # p
            /\ inflight' = inflight \cup {<<d, a, p>>}
            /\ UNCHANGED <<world, st, shape, ring, rings, answer, outbox, mem>>
     ELSE Answer(p, a, b, "tap", mem) /\ UNCHANGED inflight

(* Only in check-then-run and owners-both-run: a checked tap commits later, without looking again. *)
Commit(d, a, p) ==
  /\ up /\ <<d, a, p>> \in inflight
  /\ inflight' = inflight \ {<<d, a, p>>}
  /\ Answer(p, a, "act", "tap", mem)

(* The person replies in words (an old phone that draws only the legacy card, or a typed yes): an
   ordinary message in their own chat with the asker, which wakes the asker. It settles nothing. *)
Words(a) ==
  /\ up /\ st[a] = "open" /\ version[a] = "v1" /\ ~msg[a]
  /\ msg' = [msg EXCEPT ![a] = TRUE]
  /\ IF Broken = "reply-settles"
       THEN LET S == {b \in Slots : st[b] = "open" /\ version[b] = "v1" /\ person[b] = person[a]} IN
            /\ st' = [b \in Slots |-> IF b \in S THEN "answered" ELSE st[b]]
            /\ via' = [b \in Slots |-> IF b \in S THEN "words" ELSE via[b]]
            /\ byWho' = [b \in Slots |-> IF b \in S THEN person[a] ELSE byWho[b]]
            /\ byRole' = [b \in Slots |-> IF b \in S THEN Role(person[a]) ELSE byRole[b]]
            /\ ends' = Bump(ends, S)
            /\ ring' = Hush(S)
            /\ mem' = mem \cup WakeMem(S)
       ELSE UNCHANGED <<st, via, byWho, byRole, ends, ring, mem>>
  /\ UNCHANGED <<world, shape, rings, runs, ranStale, leak, obDone, told, toldTo, inflight>>

(* kin_ask close with an answer, by the asker, in the turn the person's words woke: only an ask
   with no protected entry, only one its person wrote words to, and it runs no entry. *)
AgentAnswer(a, b) ==
  /\ up /\ st[a] = "open" /\ version[a] = "v1"
  /\ msg[a] \/ Broken = "close-without-words"
  /\ act[a] # "prot" \/ Broken = "words-answer-protected"
  /\ b = "act" => (act[a] # "none" /\ Broken = "words-answer-protected")
  /\ Answer(person[a], a, b, "words", mem)
  /\ UNCHANGED inflight

(* kin_ask close, withdrawn, by its asker. *)
Withdraw(a) ==
  /\ up /\ st[a] = "open" /\ version[a] = "v1"
  /\ EndOne(a, "withdrawn", mem)
  /\ UNCHANGED <<world, shape, rings, answer, obDone, told, toldTo, inflight>>

(* KinAsks.expire on the sweep: past expires_at, still open, it ends expired; nothing runs. *)
Expire(a) ==
  /\ up /\ st[a] = "open" /\ version[a] = "v1"
  /\ clock >= askedAt[a] + Delay + Week
  /\ Broken = "timer-in-memory" => <<"t", a>> \in mem
  /\ EndOne(a, "expired", mem)
  /\ runs' = IF Broken = "expire-runs" /\ act[a] # "none" THEN [runs EXCEPT ![a] = @ + 1] ELSE runs
  /\ UNCHANGED <<world, shape, rings, msg, ranStale, via, byWho, byRole, leak, obDone, told, toldTo,
                 inflight>>

(* The person was removed: their open personal asks end moot (the hook may run after the role
   write; until it does, the tap check already refuses them). An owner-level ask is never mooted by
   one person leaving: the owner is always owner level. *)
MootGone(a) ==
  /\ up /\ st[a] = "open" /\ version[a] = "v1" /\ person[a] \in People /\ role[person[a]] = "gone"
  /\ EndOne(a, "moot", mem)
  /\ UNCHANGED <<world, shape, rings, answer, obDone, told, toldTo, inflight>>

(* The legacy due pass (openQuestions.ts settleDue / takeDefault), fenced to version-0 rows: a
   promised default is taken once at its day. Unfenced, it also reaches a version-1 ask. *)
TakeDefault(a) ==
  /\ up /\ st[a] = "open" /\ clock >= askedAt[a] + Delay
  /\ \/ version[a] = "v0"
     \/ Broken = "unfenced-legacy-pass" /\ act[a] \in {"prot", "ord"}
  /\ Answer("kin", a, "act", "default", mem)
  /\ UNCHANGED inflight

(* Only in migrate-legacy: an open legacy question with a promised default becomes a version-1
   ask at deploy (design 4.2), which has no default. *)
Migrate(a) ==
  /\ Broken = "migrate-legacy"
  /\ up /\ st[a] = "open" /\ version[a] = "v0"
  /\ version' = [version EXCEPT ![a] = "v1"]
  /\ act' = [act EXCEPT ![a] = "none"]
  /\ UNCHANGED <<world, st, asker, person, where, about, shown, key, askedAt, cardRole, cardOwners,
                 ring, rings,
                 answer, outbox, mem, inflight>>

(* Who may read an ask's content: a personal ask, its person; an owner-level ask, anyone owner
   level at the read (from their own Waiting on you, never another person's chat). *)
Readable(p, a) == IF person[a] = Owners THEN role[p] \in OwnerLevel ELSE p = person[a]

(* kin.asks.get: the client asks for the card by id to draw it in place where the group line is.
   Only someone who may read it gets it; anyone else gets not_found. *)
ReadById(p, a) ==
  /\ up /\ st[a] # "none" /\ ~Readable(p, a) /\ role[p] # "gone"
  /\ \/ Readable(p, a)
     \/ Broken = "read-by-membership" /\ where[a] = "group" /\ person[a] # Owners
     \/ Broken = "teammate-reads-owners" /\ person[a] = Owners
  /\ leak' = [leak EXCEPT ![a] = TRUE]
  /\ UNCHANGED <<world, st, shape, ring, rings, msg, runs, ranStale, via, byWho, byRole, outbox, mem,
                 inflight>>

(* A group member reads the asking chat's line (its history, stream copy, push and the group
   agent's read). The line names who asked whom and carries no content. *)
ReadLine(p, a) ==
  /\ Broken = "line-content"
  /\ up /\ st[a] # "none" /\ where[a] = "group" /\ ~Readable(p, a) /\ role[p] # "gone"
  /\ leak' = [leak EXCEPT ![a] = TRUE]
  /\ UNCHANGED <<world, st, shape, ring, rings, msg, runs, ranStale, via, byWho, byRole, outbox, mem,
                 inflight>>

(* Closed and told, an ask keeps only its ending, request key and asker: nothing reads the rest
   again, and every rule about it was already checked in the states before. One copy per ending. *)
Forget(a) ==
  /\ person' = [person EXCEPT ![a] = "rhea"]
  /\ where' = [where EXCEPT ![a] = "own"]
  /\ act' = [act EXCEPT ![a] = "none"]
  /\ about' = [about EXCEPT ![a] = "pay"]
  /\ shown' = [shown EXCEPT ![a] = 0]
  /\ cardRole' = [cardRole EXCEPT ![a] = "-"]
  /\ cardOwners' = [cardOwners EXCEPT ![a] = {}]
  /\ msg' = [msg EXCEPT ![a] = FALSE]
  /\ runs' = [runs EXCEPT ![a] = 0]
  /\ ranStale' = [ranStale EXCEPT ![a] = FALSE]
  /\ via' = [via EXCEPT ![a] = "-"]
  /\ byWho' = [byWho EXCEPT ![a] = "-"]
  /\ byRole' = [byRole EXCEPT ![a] = "-"]
  /\ leak' = [leak EXCEPT ![a] = FALSE]
  /\ UNCHANGED <<version, asker, key, askedAt>>

(* The asker's turn takes the ending's outbox row (KinEventQueue, dedupe ask:<id>:<ending>): the
   row is marked consumed in the same transaction that finishes the turn, and a start-up scan finds
   every unconsumed row. *)
Target(a) == IF Broken = "wake-chat-lead" /\ where[a] = "group" THEN Lead ELSE asker[a]

Deliver(a) ==
  /\ up /\ ends[a] >= 1 /\ ~obDone[a] /\ <<"d", a>> \notin mem
  /\ Broken = "wake-in-memory" => <<"w", a>> \in mem
  /\ told' = [told EXCEPT ![a] = @ + 1]
  /\ toldTo' = [toldTo EXCEPT ![a] = Target(a)]
  /\ IF Broken = "deliver-unmarked"
       THEN /\ mem' = mem \cup {<<"d", a>>}
            /\ UNCHANGED <<obDone, shape, answer>>
       ELSE /\ obDone' = [obDone EXCEPT ![a] = TRUE]
            /\ mem' = mem \ {<<"w", a>>}
            /\ Forget(a)
  /\ UNCHANGED <<world, st, ring, rings, ends, inflight>>


(* Only in deliver-unmarked: the row is marked consumed after the turn, in a step of its own. *)
MarkDone(a) ==
  /\ up /\ <<"d", a>> \in mem
  /\ obDone' = [obDone EXCEPT ![a] = TRUE]
  /\ mem' = mem \ {<<"d", a>>}
  /\ UNCHANGED <<world, st, shape, ring, rings, answer, ends, told, toldTo, inflight>>

(* C2: the held ring goes at the person's morning, once (KinPushSender's later push). *)
Ring(a) ==
  /\ up /\ ring[a] = "held" /\ clock > askedAt[a]
  /\ rings' = [rings EXCEPT ![a] = @ + 1]
  /\ ring' = [ring EXCEPT ![a] = IF Broken = "ring-twice" THEN "held" ELSE "none"]
  /\ mem' = mem \ {<<"c", a>>}
  /\ UNCHANGED <<world, st, shape, answer, outbox, inflight>>

(* Only in record-then-take-back: the correction's take-back, after its new row committed. *)
TakeBackLater(a) ==
  /\ up /\ <<"tb", a>> \in mem
  /\ live' = live - 1 /\ orig' = FALSE
  /\ mem' = mem \ {<<"tb", a>>}
  /\ UNCHANGED <<clock, up, troubles, role, rev, banked, st, shape, ring, rings,
                 answer, outbox, inflight>>

(* The owner changes a co-owner's or member's role, or removes them. *)
SetRole(p, r) ==
  /\ up /\ troubles < Troubles
  /\ p \in {"meera", "zoya"} /\ r # role[p]
  /\ role' = [role EXCEPT ![p] = r]
  /\ troubles' = troubles + 1
  /\ UNCHANGED <<clock, up, rev, live, orig, banked, st, shape, ring, rings, answer,
                 outbox, mem, inflight>>

(* The record changes underneath: the task is edited, or the payment is taken back by hand. *)
EditRecord(r) ==
  /\ up /\ troubles < Troubles
  /\ rev' = [rev EXCEPT ![r] = @ + 1]
  /\ troubles' = troubles + 1
  /\ IF r = "pay" /\ live >= 1 THEN live' = live - 1 /\ orig' = FALSE ELSE UNCHANGED <<live, orig>>
  /\ UNCHANGED <<clock, up, role, banked, st, shape, ring, rings, answer,
                 outbox, mem, inflight>>

(* The bank credit for the same transfer is confirmed: it records the money only when no live row
   already stands for it, following `corrects` links; the broken matcher looks for the original row. *)
BankCredit ==
  /\ up /\ ~banked /\ troubles < Troubles
  /\ banked' = TRUE /\ troubles' = troubles + 1
  /\ LET seen == IF Broken = "bank-ignores-corrects" THEN orig ELSE live >= 1 IN
     IF seen THEN UNCHANGED <<live, rev>>
     ELSE live' = live + 1 /\ rev' = [rev EXCEPT !["pay"] = @ + 1]
  /\ UNCHANGED <<clock, up, role, orig, st, shape, ring, rings, answer,
                 outbox, mem, inflight>>

Tick ==
  /\ clock < Horizon
  /\ clock' = clock + 1
  /\ UNCHANGED <<up, troubles, role, rev, live, orig, banked, st, shape, ring,
                 rings, answer, outbox, mem, inflight>>

(* A restart: memory goes; rows and the outbox stay. *)
Stop ==
  /\ up /\ troubles < Troubles
  /\ up' = FALSE /\ troubles' = troubles + 1
  /\ mem' = {} /\ inflight' = {}
  /\ ring' = IF Broken = "ring-in-memory"
               THEN [a \in Slots |-> IF ring[a] = "held" THEN "lost" ELSE ring[a]] ELSE ring
  /\ UNCHANGED <<clock, role, rev, live, orig, banked, st, shape, rings, answer,
                 outbox>>

Start ==
  /\ ~up /\ up' = TRUE
  /\ UNCHANGED <<clock, troubles, role, rev, live, orig, banked, st, shape, ring,
                 rings, answer, outbox, mem, inflight>>

Next ==
  \/ \E a \in Slots, ag \in Askers, p \in People \cup {Owners}, x \in {"none", "prot", "ord"},
       ab \in Records : Ask(a, ag, p, x, ab)
  \/ \E a \in Slots : Retry(a) \/ ReplaceLater(a) \/ Words(a) \/ Withdraw(a) \/ Expire(a)
                      \/ MootGone(a) \/ TakeDefault(a) \/ Migrate(a) \/ Deliver(a) \/ MarkDone(a)
                      \/ Ring(a) \/ TakeBackLater(a)
  \/ \E a \in Slots, b \in {"act", "plain"} : AgentAnswer(a, b)
  \/ \E p \in People, d \in Devices, a \in Slots, b \in {"act", "plain"} : Tap(p, d, a, b)
  \/ \E p \in People, d \in Devices, a \in Slots : Commit(d, a, p)
  \/ \E p \in People, a \in Slots : ReadById(p, a) \/ ReadLine(p, a)
  \/ \E p \in People, r \in {"co", "member", "gone"} : SetRole(p, r)
  \/ \E r \in Records : EditRecord(r)
  \/ BankCredit \/ Tick \/ Stop \/ Start

Fairness ==
  /\ WF_vars(Tick) /\ WF_vars(Start)
  /\ \A a \in Slots : WF_vars(Expire(a)) /\ WF_vars(TakeDefault(a)) /\ WF_vars(Deliver(a))

Spec == Init /\ [][Next]_vars /\ Fairness

\* A CONSTRAINT: a broken variant can repeat without end; TLC stops exploring past two.
Bounded == \A a \in Slots : runs[a] <= 2 /\ ends[a] <= 2 /\ told[a] <= 2 /\ rings[a] <= 2

------------------------------------------------------------------------------------------------
\* Rules, in the owner's words in view.ts.

\* One record per request, and never two open asks from one asker about one record.
OneRecord ==
  /\ \A a, b \in Slots : (a # b /\ st[a] # "none" /\ st[b] # "none") => key[a] # key[b]
  /\ \A a, b \in Slots :
       (a # b /\ st[a] = "open" /\ st[b] = "open" /\ version[a] = "v1" /\ version[b] = "v1")
         => ~(asker[a] = asker[b] /\ about[a] = about[b])

AtMostOneRun == \A a \in Slots : runs[a] <= 1

ExactlyOneOutcome ==
  \A a \in Slots :
    /\ ends[a] = (IF st[a] \in Ended THEN 1 ELSE 0)
    /\ told[a] <= 1
    /\ told[a] > 0 => toldTo[a] = asker[a]

WhoMayAnswer ==
  \A a \in Slots :
    /\ via[a] = "tap" =>
         IF person[a] = Owners
           THEN byWho[a] \in People /\ byRole[a] \in OwnerLevel
           ELSE /\ byWho[a] = person[a] /\ byRole[a] # "gone"
                /\ act[a] = "prot" => byRole[a] \in OwnerLevel
    /\ (act[a] = "prot" /\ st[a] = "answered") => via[a] = "tap"
    /\ ~leak[a]

StaleRunsNothing == \A a \in Slots : ~ranStale[a]

NoAutoForMoneyOrMail ==
  \A a \in Slots :
    /\ (runs[a] > 0 /\ via[a] # "tap") => (version[a] = "v0" /\ via[a] = "default")
    /\ st[a] = "expired" => runs[a] = 0

OldPhoneWords == \A a \in Slots : via[a] = "words" => (msg[a] /\ act[a] # "prot")

ToldLaterOnce ==
  \A a \in Slots :
    /\ rings[a] <= 1
    /\ ring[a] # "lost"
    /\ st[a] = "open" => <<"c", a>> \notin mem

CorrectionOnce == live <= 1

\* Liveness, under weak fairness of the sweep, the outbox, the clock and the host coming back.
AlwaysEnds == \A a \in Slots : st[a] = "open" ~> st[a] \in Ended
OutcomeArrives == \A a \in Slots : st[a] \in Ended ~> told[a] >= 1
PromisedDefaultHonoured ==
  \A a \in Slots : (st[a] = "open" /\ version[a] = "v0") ~> st[a] = "answered"
=============================================================================
