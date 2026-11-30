# One ask and the catalogue tap (`node scripts/kin-model.ts ask`)

Written before the code (one-ask C1, C2, F1, F2), as what that code may never do. It replaces the questions model, which is frozen until H1 deletes it with the code it describes.

**Rules.**

- `OneRecord`: one request makes one ask record and one card, however often the agent's call is retried (found by its request key whatever the ask's state); a newer ask from the same agent about the same record closes the older one in the same transaction. _Harm:_ two cards for one question, or two live cards that each act on the same thing.
- `AtMostOneRun`: a catalogue entry runs at most once per ask, under every order of the person's two devices, another person's tap, expiry, withdrawal, replacement, a restart and the record changing. _Harm:_ money recorded or mail sent twice.
- `ExactlyOneOutcome`: every ending writes exactly one outbox row to the asker in the ending's own transaction, and the asker's turn takes it exactly once, also across a restart between the commit and the wake; no other agent in the chat is told instead. _Harm:_ an agent that never learns the answer, learns it twice, or the wrong agent acting on it.
- `WhoMayAnswer`: only the ask's person answers, checked at the tap against the role table as it is then; a protected entry needs that person to be owner level at that moment and their own tap (never an agent, words, a reaction, a schedule or a key); nobody else reads a private ask's content, by id or through the asking chat's line. _Harm:_ a demoted or removed person, or a teammate in the group, moving money; a private question read by the group.
- `StaleRunsNothing`: `check` compares the sealed plan with the record now; if it changed since `prepare`, nothing runs and the ask ends as no longer needed. _Harm:_ a tap acting on figures the card no longer shows.
- `NoAutoForMoneyOrMail`: expiry runs nothing; only a version-0 question's promised default is ever taken, by the old due pass, never a new ask's button. _Harm:_ money or mail moved because nobody answered.
- `OldPhoneWords`: words (an old phone, a typed yes, a reaction) wake the asker and settle nothing; the asker's `close` with an answer works only on a non-protected ask whose person wrote to it, and runs no entry. _Harm:_ a reply settling a different question, or a typed yes moving money.
- `ToldLaterOnce` (C2): the card posts at once; only the ring waits for quiet hours, rings at most once, and its row survives a restart. _Harm:_ dropped cards (today's card hold) and double or lost rings.
- `CorrectionOnce` (F2): the same money is recorded at most once across a correction, a take-back and the bank credit. _Harm:_ one payment counted twice.
- `AlwaysEnds`, `OutcomeArrives`, `PromisedDefaultHonoured` (liveness, weak fairness on the clock, the host starting again, the expiry sweep, the legacy due pass and the outbox): every open ask ends, at the latest by expiry seven days after its due day; every ending reaches its asker; a default promised before the change is still taken (or the question answered). _Harm:_ asks open forever, answers that never come back, promises broken at deploy.

**Bound.** Default: two asks by Finance (the first to Meera, a co-owner, from the team chat in her quiet hours; the second to anyone, from their own chat), each plain, with the protected entry (a payment correction) or with the ordinary one (`task.done`); or a legacy question with a promised default instead of the first. Two devices, three people, the clock to expiry, and one trouble: a restart, a role change (Meera or Zoya demoted, promoted or removed), a record edit (the task edited or the payment taken back by hand), or the bank credit. 132,811 states; all twelve rules in about 90 s. `--bound wide`: two troubles and a second asker (the Chief of staff, the team chat's lead), 3,578,836 states: invariants about 2.5 min, each property about 18 min. `--variants`: 25/25 caught, about 80 s.

**Model choices.**

- An ask is asked at day 0; due at day 1; expires at day 2 (seven days scaled to one tick).
- A refused tap (wrong person, wrong role, closed ask, old revision) is no step: it changes nothing.
- `prepare` is the revision sealed on the card (`shown`); every entry's `run` moves the revision its own `check` reads, so a second run of the same plan is always stale. Dropping only the open-ask check therefore breaks nothing (checked ad hoc); `rerun-same-revision` drops both.
- The protected entry is F2's payment correction: take back and record again, linked by `corrects`, in the tap's transaction. The bank credit records money only when no live row stands for it, following `corrects`.
- A closed ask whose ending its asker has taken keeps only its ending, key and asker (`Forget`); nothing reads the rest again.
- Removal ends a person's open asks as no longer needed through a hook that may run after the role write; the tap check refuses them before it does. A demotion ends nothing: the ask stays open until it expires or is withdrawn, and its protected button refuses.
- Withdrawn and replaced are the asker's own acts: their outbox row is written like every ending; whether it wakes the asker is a cost choice the model does not read.

**Left out.**

- The due-day wake: one outbox row with its own dedupe key, the same shape as an ending's, closing and running nothing.
- Words typed in the team chat by an old phone that shows only the line: an ordinary group message for the group's lead (see the report).
- The about record closing, a hand save to a field, the asker retired, a connection removed: each is one more `moot` ending in the same transaction, the shape `MootGone` already has.
- Blocks, layout, the always-read text, the cap of five open asks per person, Waiting on you's rows, the statement and signed-approval cards, mail's own send record (the send model), and money beyond one transfer (the money model).

**Covers** (written before the code; C1 adds `questions/KinAsks.ts` and F1 adds `widgets/actionCatalogue.ts` here when they land): `apps/server/src/kin/questions/openQuestions.ts` (the legacy due pass, fenced to version 0), `apps/server/src/kin/widgets/cardPlans.ts` (sealed plans), `apps/server/src/kin/widgets/cardActions.ts` (the runs).

**Fixed** (in the design, before any code):

1. A retried `kin_ask` must find its ask by request key in any state, not only an open one: `dedupe-open-only` posts a second card after the first was answered or withdrawn (3 steps).
2. Design §4.2 moved every open question onto the new life at deploy; that drops defaults the reconciled design says are honoured until they drain: `migrate-legacy` (5 steps). A version-0 question with a promised default stays on the legacy path.
