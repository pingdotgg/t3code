import {
  formatKinWhen,
  KIN_TEXT_LOCALE,
  KinChatId,
  kinRateShown,
  type KinChoiceOutcome,
  KinPersonId,
  KinWidgetId,
  KinAgentId,
  type KinOrgId,
  type KinPulseFact,
  ThreadId,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import { KinChatService } from "../chat/KinChatService.ts";
import * as LeadAccess from "../lead/LeadAccess.ts";
import * as Reach from "../lead/Reach.ts";
import { accessSql, ownerLevel, ownerLevelPeople } from "../people/KinAccess.ts";
import { holdFor } from "../triggers/quietHold.ts";
import { storedWorkHours } from "../triggers/quietHours.ts";
import {
  FACT_CARD_KIND_LIST,
  type FactCardPlan,
  type InvoiceChoicePlan,
  type PaymentTerms,
  isFactCard,
  plansOf,
  type DuePlan,
  type NoticePlan,
  sealPlans,
  type StallPlan,
  type WaitedPlan,
} from "../widgets/cardPlans.ts";
import { dayIn, formatMoney } from "../work/money.ts";
import { noticeDay } from "../work/crm.ts";
import { daysOverdue, endOfDay, recordName, startOfDay } from "../work/recordRows.ts";
import { shortDay } from "../work/statements/bankKnown.ts";
import { paymentChanged, sameChoicePayment } from "../work/statements/creditPayment.ts";
import { rateMoney } from "../work/statements/invoiceCredits.ts";
import { crmSees, teamGuard, viewSees } from "../work/teamView.ts";
import { draftersFor } from "./draftWake.ts";
import { daysAgoText, daysText, type SenseContext, type SensedFact } from "./senses/shared.ts";
import { handledOf, storedRows } from "./factState.ts";
import { markTold } from "./told.ts";
import { DAY_MS, thresholds, toMs } from "./thresholds.ts";

/*
 * Kin's own card about a pulse fact, posted to the one person who can answer it, in their direct
 * chat with an agent: every word is Kin's, each tap runs a sealed plan (`factCardTaps.ts`), and the
 * card closes by itself once its fact stops being true.
 */

/** An unanswered nudge holds off the next for this long, as an agent's nudge does (`nudge.ts`). */
const NUDGE_BACK_OFF_MS = 7 * DAY_MS;
/** The longest a host ask may live (`KinAsks.open`): a card that runs out comes back while its fact stands. */
const ASK_LIFE_MS = 30 * DAY_MS;
const QUESTION_MAX = 240;
const ACTION_LINE_MAX = 200;
const clamp = (text: string, max: number) =>
  text.length <= max ? text : `${text.slice(0, max - 1)}…`;
/** "Thu 26 Nov" in `zone`. */
const dayWord = (ms: number, zone: string) =>
  formatKinWhen(ms, "day", { zone, locale: KIN_TEXT_LOCALE }).replace(/,/g, "");

const sameChoiceLine = (payment: PaymentTerms) => {
  const money = (minor: number) => formatMoney({ minor, currency: payment.currency });
  const parts = (payment.splits ?? [payment]).map(({ amountMinor, key, owedAfterMinor }) =>
    owedAfterMinor === 0
      ? `${money(amountMinor)} settles ${key}`
      : `${money(amountMinor)} goes toward the ${money(amountMinor + owedAfterMinor)} owed on ${key}`,
  );
  if (payment.leftMinor) parts.push(`${money(payment.leftMinor)} stays as the client's credit`);
  if (parts.length === 1)
    return payment.owedAfterMinor === 0
      ? `Records ${money(payment.amountMinor)}, which settles ${payment.key}.`
      : `Records ${money(payment.amountMinor)} toward the ${money(payment.amountMinor + payment.owedAfterMinor)} owed on ${payment.key}.`;
  const listed =
    parts.length === 2
      ? parts.join(" and ")
      : `${parts.slice(0, -1).join(", ")}, and ${parts.at(-1)}`;
  return `Records ${money(payment.amountMinor)}: ${listed}.`;
};

/** The card's button and the line under it, for each sealed answer. */
export const factCardShown = (plan: FactCardPlan) => {
  switch (plan.kind) {
    case "move_due":
      return {
        label: `Move to ${plan.toDay}`,
        line: `${plan.key}'s due day becomes ${plan.toDay}; its tasks don't change`,
      };
    case "keep_due":
      return {
        label: "Leave it",
        line: `${plan.key} stays due ${plan.fromDay}; Avalon Flow doesn't ask again for this day`,
      };
    case "stall_answer":
      return plan.answer === "still"
        ? { label: "Still on it", line: `Avalon Flow asks again on ${plan.day} if it hasn't moved` }
        : { label: "Done", line: `Mark ${plan.key} done` };
    case "waited_answer":
      return waitedShown(plan);
    case "invoice_choice": {
      const { payment } = plan;
      if (payment === null) return { label: "None of these", line: "" };
      const label = clamp(
        recordName(payment.key, payment.number === payment.key ? null : payment.number),
        80,
      );
      if (payment.rate === undefined || payment.received === undefined)
        return {
          label: (payment.splits?.length ?? 0) > 1 ? "Split across invoices" : label,
          line: sameChoiceLine(payment),
        };
      const owed = rateMoney({ minor: payment.amountMinor, currency: payment.currency });
      return {
        label,
        line: `${owed} owed. Records ${rateMoney(payment.received)} received for it, at ${kinRateShown(payment.rate)}.`,
      };
    }
    case "notice_renew":
      return {
        label: "Let it renew",
        line: "Nothing is sent; Avalon Flow doesn't ask you about this notice day again",
      };
  }
};

const waitedShown = (plan: WaitedPlan) => {
  switch (plan.answer) {
    case "done":
      return {
        label: "Done",
        line: `${plan.holder.name} is told it's done and gets ${plan.key} back`,
      };
    case "by":
      return {
        label: `By ${plan.day}`,
        line: `${plan.holder.name} is told; it comes back after ${plan.day} if it still waits on you`,
      };
    case "not_mine":
      return {
        label: "Not mine",
        line: `${plan.holder.name} is told it doesn't wait on you, to change who it does`,
      };
  }
};

/** What an unanswered card says once its fact stopped being true. */
const closedOutcome = (plan: FactCardPlan): KinChoiceOutcome => {
  if (plan.kind === "invoice_choice") return paymentChanged(plan.key, plan.payment?.key);
  const text = (() => {
    switch (plan.kind) {
      case "waited_answer":
        return `${plan.key} no longer waits on you.`;
      case "stall_answer":
        return `${plan.key} moved on.`;
      case "move_due":
      case "keep_due":
        return `${plan.key} no longer needs a new date.`;
      case "notice_renew":
        return `${plan.key}'s notice day no longer stands, so this was closed.`;
    }
  })();
  return { title: "No longer needed", text };
};

type CardOption = { readonly label: string; readonly plan?: FactCardPlan };
/**
 * The kinds whose card is an ask (`KinAsks`): every answer is sealed. Stuck and Give notice wake
 * their agent through the card's own tap (`ChatWake.wakeFactCard`), which an ask's answer can't
 * carry, and None of these has no outcome, so those cards stay plain choice cards.
 */
const ASKED_KINDS: ReadonlySet<FactCardPlan["kind"]> = new Set([
  "waited_answer",
  "move_due",
  "keep_due",
]);

/** Every fact card's sealed plans in the org, with whether its card is still open. */
const factCardRows = Effect.fn("KinFactCards.rows")(function* (orgId: KinOrgId) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    widgetId: string;
    factKey: string;
    round: number;
    personId: string;
    kind: string;
    answer: string;
    ran: string | null;
    open: number;
    outcome: string | null;
  }>`SELECT p.widget_id AS "widgetId", json_extract(p.plan_json, '$.factKey') AS "factKey",
      json_extract(p.plan_json, '$.round') AS round,
      json_extract(p.plan_json, '$.personId') AS "personId",
      json_extract(p.plan_json, '$.kind') AS kind,
      json_extract(p.plan_json, '$.answer') AS answer, p.ran_message_id AS ran,
      w.closed_at IS NULL AS open, json_extract(w.state_json, '$.outcome.title') AS outcome
    FROM kin_card_plans p JOIN kin_widgets w ON w.org_id = p.org_id AND w.widget_id = p.widget_id
    WHERE p.org_id = ${orgId}
      AND json_extract(p.plan_json, '$.kind') IN ${sql.in(FACT_CARD_KIND_LIST)}
    ORDER BY p.widget_id, p.option_id`;
});
type CardRow = Effect.Success<ReturnType<typeof factCardRows>>[number];
/** A card closed with "Nothing was done" asked nothing: it counts for no one. */
export const DID_NOTHING = "Nothing was done";
/** An ask that ran out unanswered (`KinAsks.expire`) is asked again while its fact stands. */
const EXPIRED = "Expired";
const askedNothing = (row: CardRow) => row.outcome === DID_NOTHING || row.outcome === EXPIRED;
const asked = (
  posted: ReadonlyArray<CardRow>,
  factKey: string,
  personId?: string,
  round?: number,
) =>
  posted.some(
    (row) =>
      row.factKey === factKey &&
      (personId === undefined || row.personId === personId) &&
      (round === undefined || row.round === round) &&
      !askedNothing(row),
  );

/**
 * Whether a teammate's nudge of `day` is still free (`kin_pulse_nudges`), so an agent's text nudge
 * and Kin's card never both arrive: not when they were nudged that day, or their last nudge in the
 * past week went unanswered.
 */
const nudgeFree = Effect.fn("KinFactCards.nudgeFree")(function* (input: {
  readonly orgId: KinOrgId;
  readonly personId: KinPersonId;
  readonly at: number;
  readonly day: string;
}) {
  const sql = yield* SqlClient.SqlClient;
  const { orgId, personId, at } = input;
  const [last] = yield* sql<{ day: string; chatId: string; sentAt: number }>`SELECT day,
      chat_id AS "chatId", sent_at AS "sentAt"
    FROM kin_pulse_nudges WHERE org_id = ${orgId} AND person_id = ${personId}
    ORDER BY sent_at DESC LIMIT 1`;
  if (last?.day === input.day) return false;
  if (last === undefined || at - last.sentAt >= NUDGE_BACK_OFF_MS) return true;
  const [answered] = yield* sql`SELECT 1 FROM kin_messages
    WHERE org_id = ${orgId} AND chat_id = ${last.chatId} AND author_person_id = ${personId}
      AND origin_json IS NULL
      AND created_at > ${DateTime.formatIso(DateTime.makeUnsafe(last.sentAt))} LIMIT 1`;
  return answered !== undefined;
});

/** A teammate's card is their nudge of the day: claims it in the caller's transaction, or false. */
const claimNudge = Effect.fn("KinFactCards.claimNudge")(function* (input: {
  readonly orgId: KinOrgId;
  readonly personId: KinPersonId;
  readonly agentId: KinAgentId;
  readonly chatId: KinChatId;
  readonly factKey: string;
  readonly at: number;
  readonly day: string;
}) {
  if (!(yield* nudgeFree(input))) return false;
  const sql = yield* SqlClient.SqlClient;
  const claimed = yield* sql`INSERT INTO kin_pulse_nudges (org_id, person_id, day, agent_id,
      chat_id, fact_key, sent_at)
    VALUES (${input.orgId}, ${input.personId}, ${input.day}, ${input.agentId}, ${input.chatId},
      ${input.factKey}, ${input.at})
    ON CONFLICT (org_id, person_id, day) DO NOTHING RETURNING day`;
  return claimed.length > 0;
});

/**
 * Each teammate's nudge of the day, read once a pass: once it is spent, their other facts are
 * skipped before anything about them is read.
 */
const nudgeBudget = (ctx: SenseContext, level: ReadonlySet<string>) => {
  const free = new Map<string, boolean>();
  return {
    free: Effect.fn("KinFactCards.budgetFree")(function* (personId: KinPersonId) {
      if (level.has(personId)) return true;
      const known = free.get(personId);
      if (known !== undefined) return known;
      const sql = yield* SqlClient.SqlClient;
      const [person] = yield* sql<{ zone: string | null }>`SELECT time_zone AS zone
        FROM kin_people WHERE org_id = ${ctx.orgId} AND person_id = ${personId}`;
      const now = yield* nudgeFree({
        orgId: ctx.orgId,
        personId,
        at: ctx.at,
        day: dayIn(ctx.at, person?.zone ?? ctx.zone),
      });
      free.set(personId, now);
      return now;
    }),
    spend: (personId: KinPersonId) => {
      if (!level.has(personId)) free.set(personId, false);
    },
  };
};
type NudgeBudget = ReturnType<typeof nudgeBudget>;

/**
 * Posts one card about a fact to `personId` in their direct chat with `agentId` (else the team
 * agent), plans sealed in its transaction: nothing outside their hours (a later pass posts it) or
 * once asked for this fact and round. The next card about a fact posts through it.
 * @public
 */
export const postFactCard = Effect.fn("KinFactCards.post")(function* (input: {
  readonly ctx: SenseContext;
  readonly personId: KinPersonId;
  readonly agentId: KinAgentId;
  readonly factKey: string;
  readonly round: number;
  readonly question: string;
  readonly detail?: string;
  readonly whileOpen?: string;
  readonly options: ReadonlyArray<CardOption>;
  readonly posted: ReadonlyArray<CardRow>;
}) {
  const { ctx, personId } = input;
  const { orgId, at } = ctx;
  const chats = yield* Effect.serviceOption(KinChatService);
  if (Option.isNone(chats)) return undefined;
  if (asked(input.posted, input.factKey, personId, input.round)) return undefined;
  // Each card that did nothing or ran out on this fact and round needs a key of its own for the next.
  const tries = new Set(
    input.posted
      .filter(
        (row) =>
          row.factKey === input.factKey &&
          row.round === input.round &&
          row.personId === personId &&
          askedNothing(row),
      )
      .map((row) => row.widgetId),
  ).size;
  if ((yield* holdFor({ orgId, personId, chatId: undefined })) !== undefined) return undefined;
  const sql = yield* SqlClient.SqlClient;
  const via = yield* Reach.carrierFor(orgId, personId, input.agentId);
  if (via === null) return undefined;
  const [lead] = yield* sql<{ threadId: string; ownerPersonId: string }>`SELECT
      l.thread_id AS "threadId", a.owner_person_id AS "ownerPersonId"
    FROM kin_leads l JOIN kin_agents a ON a.org_id = l.org_id AND a.agent_id = l.agent_id
      AND a.retired_at IS NULL
    WHERE l.org_id = ${orgId} AND l.agent_id = ${via} AND l.thread_id IS NOT NULL`;
  if (lead === undefined) return undefined;
  const [person] = yield* sql<{ zone: string | null }>`SELECT time_zone AS zone FROM kin_people
    WHERE org_id = ${orgId} AND person_id = ${personId} AND removed_at IS NULL`;
  if (person === undefined) return undefined;
  const chat = chats.value;
  // A teammate's card spends their one nudge of the day (`claimNudge`), whatever it is about.
  const teammate = !(yield* ownerLevel(orgId, personId));
  return yield* sql
    .withTransaction(
      Effect.gen(function* () {
        const [open] = yield* sql<{ chatId: string }>`SELECT c.chat_id AS "chatId" FROM kin_chats c
          JOIN kin_chat_members m ON m.org_id = c.org_id AND m.chat_id = c.chat_id
            AND m.principal_kind = 'person' AND m.person_id = ${personId} AND m.left_at IS NULL
          WHERE c.org_id = ${orgId} AND c.kind = 'direct'
            AND c.direct_key = ${LeadAccess.directKey(personId, via)}
          ORDER BY c.chat_id LIMIT 1`;
        const chatId =
          open !== undefined
            ? KinChatId.make(open.chatId)
            : (yield* chat.createDirect(
                { _tag: "person", orgId, personId },
                { orgId, agentId: via },
              )).chatId;
        if (
          teammate &&
          !(yield* claimNudge({
            orgId,
            personId,
            agentId: via,
            chatId,
            factKey: input.factKey,
            at,
            day: dayIn(at, person.zone ?? ctx.zone),
          }))
        )
          return undefined;
        const clientId = `kin-fact-card:${input.factKey}:${input.round}:${personId}${tries === 0 ? "" : `:${tries}`}`;
        const sealed = input.options.flatMap((one) => (one.plan === undefined ? [] : [one.plan]));
        if (
          sealed.length === input.options.length &&
          sealed.every((plan) => ASKED_KINDS.has(plan.kind))
        ) {
          // Kin's own ask: no agent asked it, so none is told; its subject closing ends it.
          const card = yield* chat.openHostAsk({
            source: "host",
            orgId,
            agentId: via,
            to: personId,
            about: [sealed[0]!.key],
            clientId,
            expiresAt: (yield* Clock.currentTimeMillis) + ASK_LIFE_MS,
            render: () => ({
              question: clamp(input.question, QUESTION_MAX),
              ...(input.detail === undefined ? {} : { detail: input.detail }),
              options: sealed.map((plan) => ({
                label: factCardShown(plan).label,
                kind: undefined,
              })),
              plans: sealed.map((plan) => ({ plan, ...factCardShown(plan) })),
              ...(input.whileOpen === undefined ? {} : { extras: { whileOpen: input.whileOpen } }),
            }),
          });
          return { widgetId: card.widgetId, messageId: card.messageId };
        }
        const shown = input.options.map((one) =>
          one.plan === undefined ||
          (one.plan.kind === "invoice_choice" && one.plan.payment === null)
            ? undefined
            : factCardShown(one.plan),
        );
        const card = yield* chat.ask(
          {
            _tag: "agent",
            hostPosted: true,
            orgId,
            agentId: via,
            ownerPersonId: KinPersonId.make(lead.ownerPersonId),
            threadId: ThreadId.make(lead.threadId),
          },
          {
            chatId,
            clientMessageId: clientId,
            question: clamp(input.question, QUESTION_MAX),
            ...(input.detail === undefined ? {} : { detail: input.detail }),
            ...(input.whileOpen === undefined ? {} : { whileOpen: input.whileOpen }),
            options: input.options.map((one) => ({ label: one.label })),
            actions: shown,
            untilAnswered: true,
            forChat: true,
            silent: true,
          },
        );
        yield* sealPlans({
          orgId,
          chatId,
          widgetId: card.widgetId,
          plans: input.options.flatMap((one, index) =>
            one.plan === undefined ? [] : [{ optionId: `option-${index + 1}`, plan: one.plan }],
          ),
          now: at,
        });
        return { widgetId: card.widgetId, messageId: card.messageId };
      }),
    )
    .pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Kin couldn't post its card about a fact", { orgId, cause }).pipe(
          Effect.as(undefined),
        ),
      ),
    );
});

/**
 * Every open fact card whose fact stopped being true closes, saying so: its way out when the
 * thing it asked about moved on without a tap. A waited-on card also closes once its fact is
 * someone else's: the task waits on another person under the same key.
 */
const settleFactCards = Effect.fn("KinFactCards.settle")(function* (
  orgId: KinOrgId,
  posted: ReadonlyArray<CardRow>,
  standing: ReadonlySet<string>,
  actors: ReadonlyMap<string, string | undefined>,
  inHand: ReadonlySet<string>,
  invoiceChoices: ReadonlySet<string>,
  level: ReadonlySet<string>,
) {
  const chats = yield* Effect.serviceOption(KinChatService);
  if (Option.isNone(chats)) return;
  const handed = (row: CardRow) =>
    row.kind === "notice_renew" && standing.has(row.factKey) && inHand.has(row.factKey);
  const gone = [
    ...new Set(
      posted
        .filter(
          (row) =>
            row.open === 1 &&
            (!standing.has(row.factKey) ||
              (row.kind === "waited_answer" && actors.get(row.factKey) !== row.personId) ||
              (row.kind === "invoice_choice" &&
                (!invoiceChoices.has(row.factKey) || !level.has(row.personId))) ||
              handed(row)),
        )
        .map((row) => row.widgetId),
    ),
  ];
  for (const widgetId of gone) {
    const plan = [...(yield* plansOf(orgId, widgetId)).values()].find(isFactCard);
    if (plan === undefined) continue;
    const row = posted.find((one) => one.widgetId === widgetId);
    const outcome =
      row !== undefined && handed(row)
        ? {
            title: "No longer needed",
            text: `${plan.key}'s notice day is already in hand, so this was closed.`,
          }
        : closedOutcome(plan);
    yield* chats.value
      .closeReplaced({ orgId, widgetId: KinWidgetId.make(widgetId), outcome })
      .pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Kin couldn't close a card whose fact cleared", { orgId, cause }),
        ),
      );
  }
});

/** The first of their working days after today, and the day a week on, as "By" answers offer. */
const answerDays = (at: number, zone: string, workHours: string | null) => {
  const days = storedWorkHours(workHours)?.days ?? [1, 2, 3, 4, 5];
  const today = Date.parse(dayIn(at, zone));
  const dayAfter = (n: number) => DateTime.makeUnsafe(today + n * DAY_MS);
  const next =
    [1, 2, 3, 4, 5, 6, 7]
      .map(dayAfter)
      .find((day) => days.includes(DateTime.getPartUtc(day, "weekDay"))) ?? dayAfter(1);
  return [next, dayAfter(7)].map((day) => {
    const start = startOfDay(DateTime.formatIsoDate(day), zone);
    // The day's end is the next day's start, which a clock change may move off 24 hours.
    const end = startOfDay(DateTime.formatIsoDate(DateTime.add(day, { days: 1 })), zone);
    return { until: end, word: dayWord(start, zone) };
  });
};

/**
 * A person's task that has waited on a teammate too long: one card to them, through the Chief of
 * staff, once per wait. Not for owner-level people (their check-ins tell it), a wait on an agent, a
 * task they can't see, or an agent's task (its own question to them is the ask).
 */
const waitedCards = Effect.fn("KinFactCards.waited")(function* (input: {
  readonly ctx: SenseContext;
  readonly open: ReadonlyArray<KinPulseFact>;
  readonly sees: (
    personId: KinPersonId,
    facts: ReadonlyArray<KinPulseFact>,
  ) => Effect.Effect<ReadonlyArray<{ readonly key: string }>, SqlError, SqlClient.SqlClient>;
  readonly level: ReadonlySet<string>;
  readonly posted: ReadonlyArray<CardRow>;
  readonly budget: NudgeBudget;
}) {
  const { ctx } = input;
  const { orgId, chief } = ctx;
  if (chief === undefined) return;
  const sql = yield* SqlClient.SqlClient;
  for (const fact of input.open) {
    if (fact.sense !== "waiting_long" || fact.subject.recordId === undefined) continue;
    if (fact.actor._tag !== "person" || input.level.has(fact.actor.personId)) continue;
    const personId = fact.actor.personId;
    if (asked(input.posted, fact.key, personId)) continue;
    if (!(yield* input.budget.free(personId))) continue;
    const [row] = yield* sql<{
      key: string;
      title: string;
      rev: number;
      ownerId: string;
      holder: string | null;
      name: string;
      zone: string | null;
      workHours: string | null;
    }>`SELECT r.key, r.title, r.rev, r.owner_id AS "ownerId", h.display_name AS holder,
        p.display_name AS name,
        p.time_zone AS zone, p.work_hours_json AS "workHours"
      FROM kin_records r
      JOIN kin_people p ON p.org_id = r.org_id AND p.person_id = ${personId}
        AND p.removed_at IS NULL
      LEFT JOIN kin_people h ON h.org_id = r.org_id AND h.person_id = r.owner_id
        AND h.removed_at IS NULL
      WHERE r.org_id = ${orgId} AND r.record_id = ${fact.subject.recordId}
        AND r.owner_kind = 'person' AND r.state = 'waiting' AND r.waiting_on_kind = 'person'
        AND r.waiting_on_id = ${personId}`;
    if (row === undefined || row.holder === null || row.ownerId === personId) continue;
    if ((yield* input.sees(personId, [fact])).length === 0) continue;
    const days = Math.max(1, fact.measure?.value ?? 1);
    const base = {
      factKey: fact.key,
      round: 0,
      personId,
      personName: row.name,
      agentId: chief,
      recordId: fact.subject.recordId,
      key: row.key,
      title: row.title,
      rev: row.rev,
      holder: { personId: row.ownerId, name: row.holder },
    };
    const plan = (answer: WaitedPlan["answer"], day?: { until: number; word: string }) =>
      ({
        kind: "waited_answer",
        answer,
        ...base,
        until: day?.until ?? null,
        day: day?.word ?? null,
      }) satisfies WaitedPlan;
    const [next, week] = answerDays(ctx.at, row.zone ?? ctx.zone, row.workHours);
    const options = [plan("done"), plan("by", next), plan("by", week), plan("not_mine")].map(
      (one) => ({ label: factCardShown(one).label, plan: one }),
    );
    const card = yield* postFactCard({
      ctx,
      personId,
      agentId: chief,
      factKey: fact.key,
      round: 0,
      question: `${row.holder}'s ${row.key} ${row.title} has waited on you for ${daysText(days)}. Where is it?`,
      options,
      posted: input.posted,
    });
    if (card !== undefined) input.budget.spend(personId);
  }
});

/** A stalled-task card's question. Kin's evals quote it. */
export const stallQuestion = (input: {
  readonly key: string;
  readonly title: string;
  readonly days: number;
}) =>
  `${input.key} ${input.title} has been in progress with no change for ${daysText(input.days)}. Where is it?`;

/**
 * A task a teammate holds that has been in progress with no change: one card to them, through the
 * Chief of staff, as their nudge of the day. Still on it holds it until then, after which Kin asks
 * once more; Stuck is a plain answer, so its tap wakes the agent to ask what is in the way. Not for
 * owner-level holders (their check-ins tell it).
 */
const stallCards = Effect.fn("KinFactCards.stalled")(function* (input: {
  readonly ctx: SenseContext;
  readonly open: ReadonlyArray<KinPulseFact>;
  readonly sees: (
    personId: KinPersonId,
    facts: ReadonlyArray<KinPulseFact>,
  ) => Effect.Effect<ReadonlyArray<{ readonly key: string }>, SqlError, SqlClient.SqlClient>;
  readonly level: ReadonlySet<string>;
  readonly posted: ReadonlyArray<CardRow>;
  readonly budget: NudgeBudget;
}) {
  const { ctx } = input;
  const { orgId, chief } = ctx;
  if (chief === undefined) return;
  const sql = yield* SqlClient.SqlClient;
  const after = toMs((yield* thresholds(orgId))("stalled_after_days"));
  for (const fact of input.open) {
    if (fact.sense !== "task_stalled" || fact.subject.recordId === undefined) continue;
    if (fact.actor._tag !== "person" || input.level.has(fact.actor.personId)) continue;
    const personId = fact.actor.personId;
    // Each Still on it that ran asks once more after it, as its line says.
    const round = input.posted.filter(
      (row) =>
        row.factKey === fact.key &&
        row.personId === personId &&
        row.answer === "still" &&
        row.ran !== null &&
        row.outcome !== DID_NOTHING,
    ).length;
    if (asked(input.posted, fact.key, personId, round)) continue;
    if (!(yield* input.budget.free(personId))) continue;
    const [row] = yield* sql<{
      key: string;
      title: string;
      rev: number;
      name: string;
      zone: string | null;
    }>`SELECT r.key, r.title, r.rev, p.display_name AS name, p.time_zone AS zone
      FROM kin_records r
      JOIN kin_people p ON p.org_id = r.org_id AND p.person_id = r.owner_id
        AND p.removed_at IS NULL
      WHERE r.org_id = ${orgId} AND r.record_id = ${fact.subject.recordId}
        AND r.state = 'doing' AND r.owner_kind = 'person' AND r.owner_id = ${personId}`;
    if (row === undefined) continue;
    if ((yield* input.sees(personId, [fact])).length === 0) continue;
    const until = ctx.at + after;
    const base = {
      factKey: fact.key,
      round,
      personId,
      personName: row.name,
      agentId: chief,
      recordId: fact.subject.recordId,
      key: row.key,
      title: row.title,
      rev: row.rev,
      until,
      day: dayWord(until, row.zone ?? ctx.zone),
    };
    const plans = (["still", "done"] as const).map(
      (answer) => ({ kind: "stall_answer", answer, ...base }) satisfies StallPlan,
    );
    const card = yield* postFactCard({
      ctx,
      personId,
      agentId: chief,
      factKey: fact.key,
      round,
      question: stallQuestion({
        key: row.key,
        title: row.title,
        days: Math.max(1, fact.measure?.value ?? 1),
      }),
      options: [
        ...plans.map((plan) => ({ label: factCardShown(plan).label, plan })),
        { label: "Stuck" },
      ],
      posted: input.posted,
    });
    if (card !== undefined) input.budget.spend(personId);
  }
});

/** The rest wait for later passes, so one pass never floods a chat or an agent's turn. */
const MILESTONE_CARDS_PER_PASS = 3;
const NOTICE_CARDS_PER_PASS = 3;
const MILESTONE_SENSES: ReadonlySet<string> = new Set(["milestone_late", "milestone_at_risk"]);
/** One card per milestone and due day, whether it is at risk or late by the time it is asked. */
const milestoneCardKey = (recordId: string, dueAt: number) =>
  `milestone_due:${recordId}:due=${dueAt}`;
/** What a card stands on: a fact's key, and a milestone's day for its card. */
const standKeys = (fact: {
  readonly key: string;
  readonly sense: string;
  readonly subject: { readonly recordId?: string | undefined };
}) => {
  const due = Number(fact.key.split(":due=")[1]);
  return MILESTONE_SENSES.has(fact.sense) && fact.subject.recordId !== undefined && due > 0
    ? [fact.key, milestoneCardKey(fact.subject.recordId, due)]
    : [fact.key];
};

/**
 * The day a milestone's open tasks give it: the latest one's due, when every open task has a due
 * still ahead and it is after the milestone's own; else undefined, and a person plans it.
 */
export const milestoneProposal = Effect.fn("KinFactCards.milestoneProposal")(function* (
  orgId: KinOrgId,
  milestone: { readonly key: string; readonly dueAt: number },
  at: number,
) {
  const sql = yield* SqlClient.SqlClient;
  const tasks = yield* sql<{
    recordId: string;
    key: string;
    title: string;
    dueAt: number | null;
  }>`SELECT record_id AS "recordId", key, title, due_at AS "dueAt" FROM kin_records
    WHERE org_id = ${orgId} AND register_id = 'work'
      AND json_extract(fields_json, '$.milestone') = ${milestone.key}
      AND state IN ('open', 'doing', 'waiting')
    ORDER BY due_at, key`;
  const last = tasks.at(-1);
  if (last?.dueAt == null || tasks.some((task) => task.dueAt === null || task.dueAt <= at))
    return undefined;
  return last.dueAt > milestone.dueAt ? { ...last, dueAt: last.dueAt } : undefined;
});

/**
 * A milestone late or at risk whose open tasks give it a day: one card proposing it, to the
 * project's holder when a person who may change the milestone, else the owner, in their chat with
 * the project's lead agent (else the Chief of staff). It is told to them by the card: the check-in
 * skips it.
 */
const milestoneCards = Effect.fn("KinFactCards.milestones")(function* (input: {
  readonly ctx: SenseContext;
  readonly open: ReadonlyArray<KinPulseFact>;
  readonly sees: (
    personId: KinPersonId,
    facts: ReadonlyArray<KinPulseFact>,
  ) => Effect.Effect<ReadonlyArray<{ readonly key: string }>, SqlError, SqlClient.SqlClient>;
  readonly level: ReadonlySet<string>;
  readonly posted: ReadonlyArray<CardRow>;
  readonly budget: NudgeBudget;
}) {
  const { ctx } = input;
  const { orgId, chief, at } = ctx;
  if (chief === undefined) return;
  const sql = yield* SqlClient.SqlClient;
  const [owner] = yield* sql<{ personId: string }>`SELECT owner_person_id AS "personId"
    FROM kin_agents WHERE org_id = ${orgId} AND agent_id = ${chief}`;
  if (owner === undefined) return;
  const sent = new Map<string, number>();
  for (const fact of input.open) {
    if (!MILESTONE_SENSES.has(fact.sense) || fact.subject.recordId === undefined) continue;
    const [, cardKey] = standKeys(fact);
    if (cardKey === undefined || asked(input.posted, cardKey)) continue;
    const [row] = yield* sql<{
      key: string;
      title: string;
      rev: number;
      dueAt: number;
      holderKind: string | null;
      holderId: string | null;
    }>`SELECT r.key, r.title, r.rev, r.due_at AS "dueAt", p.owner_kind AS "holderKind",
        p.owner_id AS "holderId"
      FROM kin_records r
      LEFT JOIN kin_records p ON p.org_id = r.org_id AND p.record_id = r.project_id
      WHERE r.org_id = ${orgId} AND r.record_id = ${fact.subject.recordId}
        AND r.register_id = 'milestones' AND r.state = 'open' AND r.due_at IS NOT NULL`;
    if (row === undefined || cardKey !== milestoneCardKey(fact.subject.recordId, row.dueAt))
      continue;
    const proposal = yield* milestoneProposal(orgId, row, at);
    if (proposal === undefined) continue;
    const lead =
      row.holderKind === "person" && row.holderId !== null
        ? KinPersonId.make(row.holderId)
        : undefined;
    const mayMove =
      lead !== undefined &&
      (input.level.has(lead) ||
        ((yield* input.sees(lead, [fact])).length > 0 &&
          (yield* mayChange(orgId, lead, { recordId: fact.subject.recordId, key: row.key }))));
    const personId = mayMove ? lead : KinPersonId.make(owner.personId);
    if ((sent.get(personId) ?? 0) >= MILESTONE_CARDS_PER_PASS) continue;
    if (!(yield* input.budget.free(personId))) continue;
    const agentId =
      row.holderKind === "agent" && row.holderId !== null && ctx.liveAgents.has(row.holderId)
        ? KinAgentId.make(row.holderId)
        : chief;
    const [person] = yield* sql<{ name: string; zone: string | null }>`SELECT
        display_name AS name, time_zone AS zone FROM kin_people
      WHERE org_id = ${orgId} AND person_id = ${personId} AND removed_at IS NULL`;
    if (person === undefined) continue;
    const zone = person.zone ?? ctx.zone;
    const base = {
      factKey: cardKey,
      round: 0,
      personId,
      personName: person.name,
      agentId,
      recordId: fact.subject.recordId,
      key: row.key,
      title: row.title,
      rev: row.rev,
      from: row.dueAt,
      to: proposal.dueAt,
      fromDay: dayWord(row.dueAt, zone),
      toDay: dayWord(proposal.dueAt, zone),
    };
    const plans = (["move_due", "keep_due"] as const).map(
      (kind) => ({ kind, ...base }) satisfies DuePlan,
    );
    // A teammate reads the task it names only when they may open it.
    const named =
      input.level.has(personId) ||
      (yield* sql`SELECT 1 FROM kin_records r WHERE r.org_id = ${orgId}
          AND r.record_id = ${proposal.recordId} AND ${viewSees(sql, [personId])}`).length > 0;
    const move = `Move ${row.key} to ${base.toDay}?`;
    const question =
      fact.sense === "milestone_late"
        ? `${row.key} ${row.title} was due ${base.fromDay}, ${daysText(Math.max(1, daysOverdue(row.dueAt, at, zone)))} ago; its open tasks are due by ${base.toDay}. ${move}`
        : named
          ? `${row.key} ${row.title} is due ${base.fromDay}, but its last open task, ${proposal.key} ${proposal.title}, is due ${base.toDay}. ${move}`
          : `${row.key} ${row.title} is due ${base.fromDay}, but its open tasks are due by ${base.toDay}. ${move}`;
    const card = yield* postFactCard({
      ctx,
      personId,
      agentId,
      factKey: cardKey,
      round: 0,
      question,
      options: plans.map((plan) => ({ label: factCardShown(plan).label, plan })),
      posted: input.posted,
    });
    if (card === undefined) continue;
    sent.set(personId, (sent.get(personId) ?? 0) + 1);
    input.budget.spend(personId);
    yield* markTold({
      orgId,
      personId,
      eventId: card.messageId,
      facts: [fact],
      at,
      zone: ctx.zone,
    });
  }
});

/** A `YYYY-MM-DD` day as a card names it, such as "Thu 31 Dec". */
const calendarDay = (day: string, zone: string) => dayWord(startOfDay(day, zone), zone);

/**
 * A notice-day card's question, its days `YYYY-MM-DD` in the company's `zone`; `ago` once the
 * notice day has passed. Kin's evals quote it.
 */
export const noticeQuestion = (input: {
  readonly client: string;
  readonly key: string;
  readonly renewsOn: string;
  readonly noticeDay: string;
  readonly zone: string;
  readonly ago?: string;
}) => {
  const by = calendarDay(input.noticeDay, input.zone);
  const contract = `${input.client}'s contract ${input.key} renews ${calendarDay(input.renewsOn, input.zone)}`;
  return input.ago === undefined
    ? `${contract}, and notice is due by ${by}. Let it renew, or give notice?`
    : `${contract}; notice was due by ${by}, ${input.ago}. Let it renew, or give notice anyway?`;
};

/**
 * A contract's notice day: one card per project and day, to whoever looks after the client when
 * they may see the project, else the owner, in their chat with the agent that would draft the
 * notice mail. Let it renew has it in hand; Give notice wakes that agent to draft it.
 */
const noticeCards = Effect.fn("KinFactCards.notices")(function* (input: {
  readonly ctx: SenseContext;
  readonly open: ReadonlyArray<KinPulseFact>;
  readonly sees: (
    personId: KinPersonId,
    facts: ReadonlyArray<KinPulseFact>,
  ) => Effect.Effect<ReadonlyArray<{ readonly key: string }>, SqlError, SqlClient.SqlClient>;
  readonly level: ReadonlySet<string>;
  readonly posted: ReadonlyArray<CardRow>;
  readonly budget: NudgeBudget;
}) {
  const { ctx } = input;
  const { orgId, chief, at, zone } = ctx;
  if (chief === undefined) return;
  const sql = yield* SqlClient.SqlClient;
  const [owner] = yield* sql<{ personId: string }>`SELECT owner_person_id AS "personId"
    FROM kin_agents WHERE org_id = ${orgId} AND agent_id = ${chief}`;
  if (owner === undefined) return;
  const sent = new Map<string, number>();
  for (const fact of input.open) {
    if (fact.sense !== "notice_due" || fact.scope.projectKey === undefined) continue;
    if (asked(input.posted, fact.key)) continue;
    const [row] = yield* sql<{
      recordId: string;
      key: string;
      title: string;
      rev: number;
      renewsOn: string;
      noticeDays: string | null;
    }>`SELECT record_id AS "recordId", key, title, rev,
        json_extract(fields_json, '$.renewsOn') AS "renewsOn",
        json_extract(fields_json, '$.noticeDays') AS "noticeDays"
      FROM kin_records WHERE org_id = ${orgId} AND key = ${fact.scope.projectKey}
        AND register_id = 'projects' AND state = 'open'`;
    const day = row === undefined ? undefined : noticeDay(row.renewsOn, row.noticeDays);
    if (row === undefined || day === undefined || fact.key !== `notice_due:${row.key}:on=${day}`)
      continue;
    const looks = fact.actor._tag === "person" ? fact.actor.personId : undefined;
    const theirs =
      looks !== undefined &&
      (input.level.has(looks) ||
        ((yield* input.sees(looks, [fact])).length > 0 &&
          (yield* sql`SELECT 1 FROM kin_records r WHERE r.org_id = ${orgId}
            AND r.record_id = ${row.recordId} AND ${viewSees(sql, [looks])}`).length > 0));
    const ownerId = KinPersonId.make(owner.personId);
    const first = theirs ? looks : ownerId;
    // A teammate's spent nudge waits a day; from the notice day on it goes to the owner instead.
    const personId = (yield* input.budget.free(first))
      ? first
      : dayIn(at, zone) >= day
        ? ownerId
        : undefined;
    if (personId === undefined || (sent.get(personId) ?? 0) >= NOTICE_CARDS_PER_PASS) continue;
    if (!(yield* input.budget.free(personId))) continue;
    const [drafter] = yield* draftersFor(orgId, row.recordId, "mail", chief);
    const agentId =
      drafter === undefined ? null : yield* Reach.carrierFor(orgId, personId, drafter);
    if (agentId === null) continue;
    const [names] = yield* sql<{ person: string; agent: string }>`SELECT
        p.display_name AS person, a.display_name AS agent
      FROM kin_people p JOIN kin_agents a ON a.org_id = p.org_id AND a.agent_id = ${agentId}
      WHERE p.org_id = ${orgId} AND p.person_id = ${personId} AND p.removed_at IS NULL`;
    if (names === undefined) continue;
    // The subject is the client the project bills, else the project itself.
    const client = fact.subject.recordId === row.recordId ? undefined : fact.subject;
    const [contact] =
      client?.recordId === undefined
        ? []
        : yield* sql<{ name: string }>`SELECT r.title AS name FROM kin_records r
            WHERE r.org_id = ${orgId} AND r.register_id = 'contacts' AND r.state = 'open'
              AND r.party_id = ${client.recordId}
              AND trim(COALESCE(json_extract(r.fields_json, '$.email'), '')) <> ''
              ${input.level.has(personId) ? sql`` : sql`AND ${crmSees(sql, personId)}`}
            ORDER BY lower(r.title), r.key LIMIT 1`;
    const by = endOfDay(day, zone);
    const plan = {
      kind: "notice_renew",
      factKey: fact.key,
      round: 0,
      personId,
      personName: names.person,
      agentId,
      recordId: row.recordId,
      key: row.key,
      title: row.title,
      rev: row.rev,
      noticeBy: calendarDay(day, zone),
      renewsOn: calendarDay(row.renewsOn, zone),
    } satisfies NoticePlan;
    const until = `Until you choose, nothing is sent and it renews as agreed. Give notice and ${names.agent} drafts the notice mail to ${contact?.name ?? "the client"} for your Confirm.`;
    const card = yield* postFactCard({
      ctx,
      personId,
      agentId,
      factKey: fact.key,
      round: 0,
      question: noticeQuestion({
        client: client?.title ?? row.title,
        key: row.key,
        renewsOn: row.renewsOn,
        noticeDay: day,
        zone,
        ...(by < at ? { ago: daysAgoText(ctx, by) } : {}),
      }),
      detail: until,
      whileOpen: until,
      options: [{ label: factCardShown(plan).label, plan }, { label: "Give notice" }],
      posted: input.posted,
    });
    if (card === undefined) continue;
    sent.set(personId, (sent.get(personId) ?? 0) + 1);
    input.budget.spend(personId);
    yield* markTold({ orgId, personId, eventId: card.messageId, facts: [fact], at, zone });
  }
});

/** Whether a teammate may make this change to a record, as their own screens would. */
const mayChange = (
  orgId: KinOrgId,
  personId: KinPersonId,
  row: { readonly recordId: string; readonly key: string },
) =>
  // A due day is no owner's field: whoever may change the record may change it.
  teamGuard(orgId, personId, { row, changes: true, input: {} }).pipe(
    Effect.as(true),
    Effect.catchTags({ KinChatError: () => Effect.succeed(false) }),
  );

const invoiceChoiceCards = Effect.fn("KinFactCards.invoiceChoices")(function* (input: {
  readonly ctx: SenseContext;
  readonly sensed: ReadonlyArray<SensedFact>;
  readonly open: ReadonlyArray<KinPulseFact>;
  readonly level: ReadonlySet<string>;
  readonly posted: ReadonlyArray<CardRow>;
}) {
  const { ctx, level, posted } = input;
  const agentId = ctx.finance;
  if (agentId === undefined || level.size === 0) return;
  const sensed = new Map(input.sensed.map((fact) => [fact.key, fact.paymentChoice]));
  const pending = input.open.flatMap((fact) => {
    const match = sensed.get(fact.key);
    return match === undefined || asked(posted, fact.key, undefined, match.choice.round)
      ? []
      : [{ fact, ...match }];
  });
  if (pending.length === 0) return;
  const sql = yield* SqlClient.SqlClient;
  const [recipient] = yield* sql<{
    personId: string;
    name: string;
  }>`SELECT p.person_id AS "personId",
      p.display_name AS name FROM kin_people p
    LEFT JOIN kin_agents a ON a.org_id = p.org_id AND a.agent_id = ${agentId}
    WHERE p.org_id = ${ctx.orgId} AND p.person_id IN ${sql.in([...level])} AND p.removed_at IS NULL
    ORDER BY p.person_id IS NOT a.owner_person_id,
      ${sql.literal(accessSql("p"))} <> 'owner', p.person_id LIMIT 1`;
  if (recipient === undefined) return;
  const personId = KinPersonId.make(recipient.personId);
  for (const { fact, credit, choice } of pending) {
    const base = {
      kind: "invoice_choice" as const,
      factKey: fact.key,
      round: choice.round,
      personId,
      personName: recipient.name,
      agentId,
      recordId: credit.recordId,
      key: credit.key,
      title: credit.title,
      rev: credit.rev,
    };
    const payments =
      choice.kind === "rate"
        ? choice.options.map(({ invoice, owed, received, rate }) => ({
            kind: "record_payment" as const,
            recordId: invoice.recordId,
            key: invoice.key,
            title: invoice.title,
            number: invoice.number ?? invoice.key,
            client: choice.client,
            seen: invoice.seen,
            invoiceRev: invoice.rev,
            bankRecordId: credit.recordId,
            bankKey: credit.key,
            rev: credit.rev,
            amountMinor: owed.minor,
            currency: owed.currency,
            received,
            rate,
            day: credit.date,
            withheldMinor: null,
            owedAfterMinor: 0,
          }))
        : (() => {
            const options = choice.options.slice(0, 4);
            const [first, ...more] = options;
            const singles = options.map((one) => sameChoicePayment(credit, choice, one));
            if (first === undefined || more.length === 0 || credit.amountMinor <= first.owed.minor)
              return singles;
            const split = sameChoicePayment(credit, choice, first, more);
            return sameChoiceLine(split).length <= ACTION_LINE_MAX ? [...singles, split] : singles;
          })();
    const plans: ReadonlyArray<InvoiceChoicePlan> = [
      ...payments.map((payment) => ({ ...base, payment })),
      { ...base, payment: null },
    ];
    const received = rateMoney({ minor: credit.amountMinor, currency: credit.currency });
    const card = yield* postFactCard({
      ctx,
      personId,
      agentId,
      factKey: fact.key,
      round: choice.round,
      question: `Which invoice does ${credit.key} pay?`,
      detail:
        choice.kind === "rate"
          ? `${credit.key}: ${received} received ${shortDay(credit.date)} from ${choice.client}. It names no invoice, and Avalon Flow has no recent rate close to the one it implies, so Avalon Flow won't guess.`
          : `${credit.key}: ${formatMoney({ minor: credit.amountMinor, currency: credit.currency })} received ${shortDay(credit.date)} from ${choice.client}. It names no invoice; each option says what Avalon Flow will record.`,
      options: plans.map((plan) => ({ label: factCardShown(plan).label, plan })),
      posted,
    });
    if (card !== undefined)
      yield* markTold({
        orgId: ctx.orgId,
        personId,
        eventId: card.messageId,
        facts: [fact],
        at: ctx.at,
        zone: ctx.zone,
      });
  }
});

/**
 * In the pulse's tick, after holders are told: Kin's cards about facts that stand open, and the
 * way out of each whose fact cleared. A card that can't be posted is logged and never fails it.
 */
export const factCards = Effect.fn("KinFactCards.pass")(function* (input: {
  readonly ctx: SenseContext;
  /** Every fact sensed now, handled or not: what a card stands on. */
  readonly sensed: ReadonlyArray<SensedFact>;
  /** Those open: not handled, not set aside, not quiet. */
  readonly open: ReadonlyArray<KinPulseFact>;
  readonly sees: (
    personId: KinPersonId,
    facts: ReadonlyArray<KinPulseFact>,
  ) => Effect.Effect<ReadonlyArray<{ readonly key: string }>, SqlError, SqlClient.SqlClient>;
}) {
  const { orgId, at } = input.ctx;
  const posted = yield* factCardRows(orgId);
  const level = yield* ownerLevelPeople(orgId);
  // An open notice card gives way once the owner's read has its fact in hand.
  const noticeKeys = posted
    .filter((row) => row.open === 1 && row.kind === "notice_renew")
    .map((row) => row.factKey);
  const stored = noticeKeys.length === 0 ? new Map() : yield* storedRows(orgId, noticeKeys);
  const inHand = new Set(
    input.sensed
      .filter(
        (fact) =>
          stored.has(fact.key) &&
          handledOf(stored.get(fact.key), at, fact, { viewer: { _tag: "owner" }, level }) !== null,
      )
      .map((fact) => fact.key),
  );
  yield* settleFactCards(
    orgId,
    posted,
    new Set(input.sensed.flatMap(standKeys)),
    new Map(
      input.sensed.map((fact) => [
        fact.key,
        fact.actor._tag === "person" ? fact.actor.personId : undefined,
      ]),
    ),
    inHand,
    new Set(
      input.sensed.filter((fact) => fact.paymentChoice !== undefined).map((fact) => fact.key),
    ),
    level,
  );
  const budget = nudgeBudget(input.ctx, level);
  yield* waitedCards({ ...input, level, posted, budget });
  yield* stallCards({ ...input, level, posted, budget });
  yield* milestoneCards({ ...input, level, posted, budget });
  yield* noticeCards({ ...input, level, posted, budget });
  yield* invoiceChoiceCards({ ...input, level, posted });
});
