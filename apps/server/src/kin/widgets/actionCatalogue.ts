import * as KinShell from "../shell/KinShell.ts";
import { listSectionRefused, type SectionId, sectionOfList } from "../shell/sections.ts";
import {
  KIN_CHOICE_UNDO_ACTION,
  type KinAskBlock,
  KinDay,
  type KinMoney,
  KinRecordKey,
  KinChatError,
  type KinChoiceOutcome,
  type KinMemberId,
  type KinOrgId,
  KinPersonId,
  KinSendTry,
  KinTrimmedText,
  type KinWidget,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import type { KinChatService } from "../chat/KinChatService.ts";
import { teammatesIn } from "../chat/memberAccess.ts";
import {
  cardLines,
  confirmCorrection,
  correctionFigures,
  correctQuestion,
  correctionStale,
  dayText,
  proposeReceipt,
} from "../gendocs/receiptProposals.ts";
import { SHARED_REFUSAL, aborted, peopleBehind, turnChat } from "../lead/Audience.ts";
import { toolAdmitted } from "../lead/SharedTools.ts";
import { ownerLevel } from "../people/KinAccess.ts";
import { retell } from "../pulse/KinPulse.ts";
import { billPaidFactKey } from "../work/statements/debitBill.ts";
import * as BillSenders from "../work/billMail/billSenders.ts";
import { leaverShown, runLeaver } from "../people/leaver.ts";
import { factCardShown } from "../pulse/factCards.ts";
import { runFactCard } from "../pulse/factCardTaps.ts";
import { recommendShown, runRecommend } from "../recommend/card.ts";
import { onlyOwner, storedRows } from "../recommend/ledger.ts";
import { LEAVER_OWNERS_ONLY } from "../work/deals.ts";
import { KinRecords } from "../work/KinRecords.ts";
import { homeCurrency } from "../work/companyProfile.ts";
import { paymentChange } from "../work/leadMoney.ts";
import { type Lead, viewOf } from "../work/leadWork.ts";
import { isMoney, parseFields } from "../work/lists.ts";
import { dayIn, formatMoney, parseAmount } from "../work/money.ts";
import {
  byKey,
  issuedInvoice,
  isSuggestion,
  issuedNumber,
  ownerZone,
  stillSuggestion,
} from "../work/recordRows.ts";
import {
  defineProposed,
  isBankRegister,
  listDef,
  listPlace,
  proposalToCreate,
  proposedList,
  isInvoiceDraft,
  settledState,
} from "../work/registers.ts";
import { teamGuard, viewVisible } from "../work/teamView.ts";
import {
  applyCredit,
  applyLabel,
  applyLine,
  drawApply,
  drawPayment,
  invoicesHold,
  PAYMENT_TAP_REFUSAL,
  paymentChanged,
  paymentLabel,
  paymentLine,
  paymentUnbound,
  recordPayment,
} from "../work/statements/creditPayment.ts";
import {
  billNotRecorded,
  billPaidLabel,
  billPaidLine,
  drawBill,
  drawBillPaid,
  markBillPaid,
  recordBill,
  recordBillLabel,
  recordBillLine,
} from "../work/statements/billCard.ts";
import {
  drawRepaid,
  markRepaid,
  repaidFactKey,
  repaidLabel,
  repaidLine,
  undoRefused,
  undoRepaid,
  undoRepaidLine,
} from "../work/statements/repaidCard.ts";
import {
  ASK_ACTIONS,
  type ActionName,
  type ApplyPlan,
  type BillPaidPlan,
  type BillPlan,
  type BillSenderPlan,
  type CardDraw,
  CardPlan,
  type CorrectPlan,
  type DuePlan,
  type FactCardPlan,
  type LeaverPlan,
  type RecommendPlan,
  type InvoiceAmountPlan,
  type MailPlan,
  type PaymentPlan,
  type RepaidPlan,
  type WaitedPlan,
  RepaidUndoPlan,
  markStalePlan,
  sealPlans,
} from "./cardPlans.ts";

/*
 * The one catalogue of what a card's button can do, by name (`ASK_ACTIONS`). `prepare` seals a
 * plan from Kin's records, `check` refuses a stale one at the tap, `run` does it once in the tap's
 * transaction. Only a sealed plan a person's tap names ever reaches `run`.
 */

export const refuse = (message: string) => new KinChatError({ reason: "invalid_state", message });
const notFound = (what: string) =>
  new KinChatError({ reason: "not_found", message: `No ${what}. Name one from this turn.` });
export const notAllowed = (message: string) => new KinChatError({ reason: "not_allowed", message });
export const quoted = (text: string, max = 80) => {
  const flat = text.replace(/\s+/g, " ").trim();
  return `“${flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`}”`;
};

/**
 * A record the plan was drawn on changed since: the tap closes the card with what wasn't done, or
 * with the entry's own words for it (`outcome`) where its card has always said them.
 */
class CardStale extends Schema.TaggedError<CardStale>()("KinCardStale", {
  why: Schema.String,
  outcome: Schema.optionalKey(Schema.Struct({ title: Schema.String, text: Schema.String })),
  /** The Pulse fact the card came from, told again so the next pass offers a fresh card. */
  retell: Schema.optionalKey(Schema.String),
}) {}
const stale = (why: string, retell?: string) =>
  new CardStale(retell === undefined ? { why } : { why, retell });

export const NOTHING_DONE = "Nothing was done";
/** What a tap left undone, and why: the card closes with it. */
export const nothingDone = (why: string, retell?: string) =>
  markStalePlan(
    {
      title: NOTHING_DONE,
      text: `${why.charAt(0).toUpperCase()}${why.slice(1)}, so nothing was done.`,
    },
    retell,
  );

/** An agent's turn drawing a card: who it acts for, and the teammates of the chat it is in. */
type DrawnTurn = {
  readonly drawn: CardDraw;
  readonly teammates: ReadonlyArray<KinPersonId>;
};

type DrawLead = Pick<Lead, "orgId" | "agentId" | "wakeupId">;
/** Who seals a plan: an agent's turn, or Kin itself (the host) when it posts its own card. */
export type PrepareCtx =
  | {
      readonly by: "agent";
      readonly lead: DrawLead;
      readonly turn: DrawnTurn;
      /** The agent's live tool call, when there is one: absent when a raised card is drawn again. */
      readonly live?: Lead;
    }
  | { readonly by: "host"; readonly orgId: KinOrgId };

export type ActionTap = {
  readonly orgId: KinOrgId;
  readonly widget: KinWidget;
  readonly personId: KinPersonId;
  readonly memberId: KinMemberId | undefined;
  readonly now: number;
  /** The sent-mail tick the client sent with the tap, for an entry whose `tapInput` takes it. */
  readonly checkedSent?: KinSendTry;
};

/** A person's tap on a sealed plan, inside the tap's transaction. */
export type TapCtx = {
  readonly tap: ActionTap;
  readonly records: KinRecords["Service"];
  readonly chat: Pick<
    KinChatService["Service"],
    "closeReplaced" | "reopenClosed" | "notice" | "setDocCardChangesFirst" | "setDocCardChanged"
  >;
  /** The tapper's own owner level, read live. */
  readonly owner: boolean;
  /** Every draw the tap stands on: the plan's own, and any card it answers for. */
  readonly draws: ReadonlyArray<CardDraw>;
  /** The cards this tap answers, its own first. */
  readonly answering: ReadonlyArray<string>;
  /** What the client sent with the tap beyond the button, decoded by the entry's `tapInput`. */
  readonly values?: unknown;
};

type Shown = { readonly button: string; readonly line: string };
type Prepared<Plan> = Shown & {
  readonly plan: Plan;
  /** Facts drawn above the buttons, from Kin's records. */
  readonly show?: ReadonlyArray<KinAskBlock>;
};
type Seal = PrepareCtx["by"];
type SealOf<S extends Seal> = Extract<PrepareCtx, { readonly by: S }>;

/**
 * One action. `tapper` is who may tap it: the owner level only, or whoever the turn acted for as
 * their own screens would let them. `protected` marks money, mail out, people and connections.
 */
export interface CatalogueEntry<Input, Plan extends CardPlan, EP, RP, EC, RC, ER, RR> {
  readonly name: ActionName;
  readonly kind: Plan["kind"];
  readonly protected: boolean;
  readonly tapper: "owner_level" | "turn_people";
  /** Who seals its plan; `prepare` refuses any other. */
  readonly sealedBy: Seal;
  readonly input: Schema.Codec<Input, unknown>;
  /** Values the tap itself carries from the client, checked by the server; most taps carry none. */
  readonly tapInput?: Schema.Codec<unknown, unknown>;
  prepare(input: Input, ctx: PrepareCtx): Effect.Effect<Prepared<Plan>, EP, RP>;
  /** The button and facts line for a sealed plan, from the plan alone. */
  shown(plan: Plan): Shown;
  check(plan: Plan, ctx: TapCtx): Effect.Effect<void, EC, RC>;
  run(plan: Plan, ctx: TapCtx): Effect.Effect<KinChoiceOutcome, ER, RR>;
}

const FUNCTIONS = ["prepare", "shown", "check", "run"] as const;

/** The only way to make an entry: the type needs every function, and so does the server at start. */
export const define = <Input, Plan extends CardPlan, EP, RP, EC, RC, ER, RR>(
  entry: CatalogueEntry<Input, Plan, EP, RP, EC, RC, ER, RR>,
) => {
  const missing = FUNCTIONS.filter((one) => typeof Reflect.get(entry, one) !== "function");
  if (missing.length > 0)
    throw new Error(`Catalogue entry ${String(entry.name)} needs ${missing.join(", ")}.`);
  if (!Object.hasOwn(ASK_ACTIONS, entry.name) || ASK_ACTIONS[entry.name] !== entry.kind)
    throw new Error(
      `Catalogue entry ${String(entry.name)} isn't in the name index as ${entry.kind}.`,
    );
  return entry;
};

const Target = Schema.Struct({ target: KinTrimmedText.check(Schema.isMaxLength(200)) });
type Target = typeof Target.Type;
type PlanOf<K extends CardPlan["kind"]> = Extract<CardPlan, { readonly kind: K }>;
type AgentCtx = SealOf<"agent">;
type HostCtx = SealOf<"host">;

/** The people the turn acts for now, and its ceiling: owner-level, or those teammates'. */
export const drawOf = Effect.fn("KinActionCatalogue.drawOf")(function* (lead: Lead) {
  if (yield* aborted(lead)) return yield* notAllowed(SHARED_REFUSAL);
  const team = yield* viewOf(lead);
  if (team !== undefined)
    return {
      agentId: lead.agentId,
      wakeupId: lead.wakeupId,
      ceiling: "team",
      people: [...team.people],
      askers: [...team.askers],
    } satisfies CardDraw;
  const behind = yield* peopleBehind(lead);
  return {
    agentId: lead.agentId,
    wakeupId: lead.wakeupId,
    ceiling: "owner",
    people: [...new Set([...(behind?.readers ?? []), ...(behind?.askers ?? [])])].toSorted(),
    askers: [...(behind?.askers ?? [])].toSorted(),
  } satisfies CardDraw;
});

export const recordRow = Effect.fn("KinActionCatalogue.recordRow")(function* (
  orgId: KinOrgId,
  where: { readonly key: string } | { readonly recordId: string },
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    recordId: string;
    registerId: string;
    key: string;
    title: string;
    state: string;
    rev: number;
    category: string | null;
    dateAt: number | null;
  }>`SELECT record_id AS "recordId", register_id AS "registerId", key, title, state, rev,
      category, date_at AS "dateAt"
    FROM kin_records WHERE org_id = ${orgId} AND ${
      "key" in where ? sql`key = ${where.key.toUpperCase()}` : sql`record_id = ${where.recordId}`
    }`;
  return row;
});

/** Whether the turn's own people could make this change themselves, as their screens would. */
export const teamMay = Effect.fn("KinActionCatalogue.teamMay")(function* (
  orgId: KinOrgId,
  draw: CardDraw,
  row: { readonly recordId: string; readonly key: string },
  state: "done" | "dropped",
) {
  if (draw.ceiling === "owner") return true;
  if (draw.people.length === 0) return false;
  for (const person of draw.people) {
    const refused = yield* teamGuard(orgId, KinPersonId.make(person), {
      row,
      changes: draw.askers.includes(person),
      input: { state },
    }).pipe(Effect.as(false), Effect.catchTags({ KinChatError: () => Effect.succeed(true) }));
    if (refused) return false;
  }
  return true;
});

/** Whether whoever drew the plan could still do it: the lead is live, its people still may. */
export const drawHolds = Effect.fn("KinActionCatalogue.drawHolds")(function* (
  orgId: KinOrgId,
  d: CardDraw,
) {
  const sql = yield* SqlClient.SqlClient;
  const [lead] = yield* sql<{ name: string }>`SELECT COALESCE(l.name, a.display_name) AS name
    FROM kin_agents a JOIN kin_leads l ON l.org_id = a.org_id AND l.agent_id = a.agent_id
    WHERE a.org_id = ${orgId} AND a.agent_id = ${d.agentId} AND a.retired_at IS NULL`;
  if (lead === undefined) return "the agent that offered it is retired";
  if (d.ceiling === "owner")
    for (const person of d.people)
      if (!(yield* ownerLevel(orgId, KinPersonId.make(person))))
        return "someone it was offered for is no longer an owner";
  return undefined;
});

/** The first of these draws that no longer holds, and why. */
export const drawsHold = Effect.fn("KinActionCatalogue.drawsHold")(function* (
  orgId: KinOrgId,
  draws: ReadonlyArray<CardDraw>,
) {
  for (const one of draws) {
    const why = yield* drawHolds(orgId, one);
    if (why !== undefined) return why;
  }
  return undefined;
});

const refuseOff = Effect.fnUntraced(function* (orgId: KinOrgId, list: string) {
  const section = sectionOfList(list);
  if (section !== null) yield* refuseSectionOff(orgId, section);
});

const refuseSectionOff = Effect.fnUntraced(function* (orgId: KinOrgId, section: SectionId) {
  const shell = yield* KinShell.get(orgId);
  if (!KinShell.sectionOn(shell, section))
    return yield* refuse(
      `${KinShell.sectionName(shell, section)} is turned off for this company, so nothing changed. Turn it on in Settings › Sections and confirm again.`,
    );
});

/** Refused unless the drawing turn may act at owner level here, as the tool it stands for. */
const ownerTier = Effect.fn("KinActionCatalogue.ownerTier")(function* (
  ctx: AgentCtx,
  tool: string,
  input: unknown,
) {
  if (
    ctx.turn.drawn.ceiling !== "owner" ||
    ctx.turn.teammates.length > 0 ||
    !(yield* toolAdmitted(ctx.lead, tool, input))
  )
    return yield* notAllowed(SHARED_REFUSAL);
});

/**
 * A drawer that no longer could, or a record at another revision than drawn: stale. A changed
 * record's fact (`fact`) is told again on the next pass if it still holds, as its run would.
 */
const holds = Effect.fn("KinActionCatalogue.holds")(function* (
  ctx: TapCtx,
  revs: ReadonlyArray<{
    readonly at: { readonly key: string } | { readonly recordId: string };
    readonly rev: number | undefined;
  }>,
  changed: string,
  fact?: string,
) {
  const why = yield* drawsHold(ctx.tap.orgId, ctx.draws);
  if (why !== undefined) return yield* stale(why);
  for (const one of revs) {
    if (one.rev === undefined) continue;
    const row = yield* recordRow(ctx.tap.orgId, one.at);
    if (row?.rev !== one.rev) return yield* stale(changed, fact);
  }
});

/** The writer of a tap: the person who tapped, through their own owner surface. */
const tapWriter = (ctx: TapCtx) => ({
  actor: { _tag: "person" as const, personId: ctx.tap.personId },
  via: "owner" as const,
  askedBy: ctx.tap.personId,
  chatId: ctx.tap.widget.chatId,
  answering: [...ctx.answering],
});

const taskShown = (plan: PlanOf<"done" | "drop">) => ({
  button:
    plan.kind === "done"
      ? plan.heldMeeting === true
        ? "Nothing to follow up"
        : `Mark ${plan.key} done`
      : plan.heldMeeting === true
        ? "It didn't happen"
        : `Drop ${plan.key}`,
  line:
    plan.kind === "done"
      ? `Mark ${plan.key} ${quoted(plan.title)} done`
      : `Drop ${plan.key} ${quoted(plan.title)}`,
});

const taskEntry = (name: "task.done" | "task.drop", kind: "done" | "drop") =>
  define({
    name,
    kind,
    protected: false,
    tapper: "turn_people",
    sealedBy: "agent",
    input: Target,
    shown: taskShown,
    prepare: Effect.fn("KinActionCatalogue.prepareTask")(function* (input: Target, ctx: AgentCtx) {
      const { lead, turn } = ctx;
      const orgId = lead.orgId;
      const asked = { kind, target: input.target };
      if (!(yield* toolAdmitted(lead, "record_update", asked)))
        return yield* notAllowed(SHARED_REFUSAL);
      const row = yield* recordRow(orgId, { key: input.target });
      if (
        row === undefined ||
        (turn.teammates.length > 0 && !(yield* viewVisible(orgId, turn.teammates, row.recordId)))
      )
        return yield* notFound(`entry ${input.target.slice(0, 40)}`);
      const state = kind === "done" ? "done" : "dropped";
      // A task, or an entry of one of the company's own lists, as record_update closes it.
      if (row.registerId !== "work") {
        const def = yield* listDef(orgId, row.registerId);
        if (
          def === undefined ||
          def.builtIn !== null ||
          listSectionRefused({
            id: def.id,
            payments: def.payments === true ? 1 : null,
            bankRegister: (yield* isBankRegister(orgId, def.id)) ? 1 : 0,
          })
        )
          return yield* refuse(`${row.key} is not a task or an entry of the company's own lists.`);
        if (!def.states.includes(state))
          return yield* refuse(`${def.name} has no ${state} state for ${row.key}.`);
      }
      if (row.state === "done" || row.state === "dropped")
        return yield* refuse(`${row.key} is ${row.state} already.`);
      if (!(yield* teamMay(orgId, turn.drawn, row, state)))
        return yield* notAllowed(`The people you are acting for can't change ${row.key}.`);
      const plan: PlanOf<"done" | "drop"> = {
        kind,
        recordId: row.recordId,
        key: row.key,
        title: row.title,
        rev: row.rev,
        ...(row.category === "meeting" &&
        row.dateAt !== null &&
        row.dateAt <= (yield* Clock.currentTimeMillis)
          ? { heldMeeting: true as const }
          : {}),
        draw: turn.drawn,
      };
      return { plan, ...taskShown(plan) };
    }),
    check: Effect.fn("KinActionCatalogue.checkTask")(function* (
      plan: PlanOf<"done" | "drop">,
      ctx: TapCtx,
    ) {
      const { orgId, personId } = ctx.tap;
      const state = plan.kind === "done" ? "done" : "dropped";
      const row = yield* recordRow(orgId, { recordId: plan.recordId });
      if (row === undefined) return yield* stale(`${plan.key} is gone`);
      if (!ctx.owner) yield* teamGuard(orgId, personId, { row, changes: true, input: { state } });
      yield* refuseOff(orgId, row.registerId);
      if (row.rev !== plan.rev) return yield* stale(`${plan.key} changed since this was offered`);
      const why = yield* drawsHold(orgId, ctx.draws);
      if (why !== undefined) return yield* stale(why);
      for (const one of ctx.draws)
        if (!(yield* teamMay(orgId, one, row, state)))
          return yield* stale(`whoever it was offered for can no longer change ${plan.key}`);
    }),
    run: Effect.fn("KinActionCatalogue.runTask")(function* (
      plan: PlanOf<"done" | "drop">,
      ctx: TapCtx,
    ) {
      const state = plan.kind === "done" ? "done" : "dropped";
      const row = yield* recordRow(ctx.tap.orgId, { recordId: plan.recordId });
      if (row === undefined) return nothingDone(`${plan.key} is gone`);
      yield* ctx.records.update(
        ctx.tap.orgId,
        { ...tapWriter(ctx), ...(ctx.owner ? {} : { teammate: true }) },
        row.key,
        { state },
        plan.rev,
      );
      return plan.kind === "done"
        ? { title: "Done", text: `Marked ${row.key} ${quoted(row.title)} done.` }
        : { title: "Dropped", text: `Dropped ${row.key} ${quoted(row.title)}.` };
    }),
  });
const TASKS = { done: taskEntry("task.done", "done"), drop: taskEntry("task.drop", "drop") };

const listShown = (plan: PlanOf<"create_list">) => ({
  button: "Create the list",
  line: `Create the list ${quoted(plan.name, 60)}`,
});

const listCreate = define({
  name: "list.create",
  kind: "create_list",
  protected: false,
  tapper: "owner_level",
  sealedBy: "agent",
  input: Target,
  shown: listShown,
  prepare: Effect.fn("KinActionCatalogue.prepareList")(function* (input: Target, ctx: AgentCtx) {
    yield* ownerTier(ctx, "list_define", { kind: "create_list", target: input.target });
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ json: string; definedAt: number | null }>`SELECT
        definition_json AS json, defined_at AS "definedAt" FROM kin_list_proposals
      WHERE org_id = ${ctx.lead.orgId} AND proposal_id = ${input.target}
        AND agent_id = ${ctx.lead.agentId}`;
    if (row === undefined) return yield* notFound(`proposal ${input.target.slice(0, 40)}`);
    if (row.definedAt !== null) return yield* refuse("That list was made already.");
    const proposal = yield* proposalToCreate(ctx.lead.orgId, row.json);
    if (typeof proposal === "string")
      return yield* refuse(`Not offered: ${proposal}. A card only creates a new list.`);
    const plan = {
      kind: "create_list" as const,
      proposalId: input.target,
      definition: row.json,
      name: proposal.name,
      draw: ctx.turn.drawn,
    };
    return { plan, ...listShown(plan) };
  }),
  check: Effect.fn("KinActionCatalogue.checkList")(function* (
    plan: PlanOf<"create_list">,
    ctx: TapCtx,
  ) {
    if (!ctx.owner) return yield* notAllowed("Only an owner can create a list.");
    const made = proposedList(plan.definition);
    if (made !== undefined) yield* refuseOff(ctx.tap.orgId, made);
    const why = yield* drawsHold(ctx.tap.orgId, ctx.draws);
    if (why !== undefined) return yield* stale(why);
    const sql = yield* SqlClient.SqlClient;
    const [row] = yield* sql<{ json: string; definedAt: number | null }>`SELECT
        definition_json AS json, defined_at AS "definedAt" FROM kin_list_proposals
      WHERE org_id = ${ctx.tap.orgId} AND proposal_id = ${plan.proposalId}
        AND agent_id = ${plan.draw.agentId}`;
    // As `defineProposed` says them: a changed proposal, or a list made already.
    if (row === undefined || row.json !== plan.definition)
      return yield* stale("the proposal changed");
    if (row.definedAt !== null) return yield* stale("the list was already made");
  }),
  run: Effect.fn("KinActionCatalogue.runList")(function* (
    plan: PlanOf<"create_list">,
    ctx: TapCtx,
  ) {
    const { orgId, personId } = ctx.tap;
    const made = proposedList(plan.definition);
    const why = yield* defineProposed({
      orgId,
      agentId: plan.draw.agentId,
      proposalId: plan.proposalId,
      definition: plan.definition,
      now: ctx.tap.now,
      by: personId,
    });
    if (why !== undefined) return nothingDone(why);
    if (made === undefined) return { title: "List created", text: "Created." };
    const { words, ...open } = yield* listPlace(orgId, made);
    return { title: "List created", text: `Created. It's in ${words}.`, open };
  }),
});

const paymentShown = (plan: PaymentPlan) => ({
  button: paymentLabel(plan),
  line: paymentLine(plan),
});

const recordPaymentEntry = define({
  name: "money.record_payment",
  kind: "record_payment",
  protected: true,
  tapper: "owner_level",
  sealedBy: "agent",
  input: Target,
  shown: paymentShown,
  prepare: Effect.fn("KinActionCatalogue.preparePayment")(function* (input: Target, ctx: AgentCtx) {
    yield* ownerTier(ctx, "payment_record", { kind: "record_payment", target: input.target });
    const plan = yield* drawPayment(ctx.lead.orgId, input.target, ctx.turn.drawn);
    return { plan, ...paymentShown(plan) };
  }),
  check: Effect.fn("KinActionCatalogue.checkPayment")(function* (plan: PaymentPlan, ctx: TapCtx) {
    if (!ctx.owner) return yield* notAllowed(PAYMENT_TAP_REFUSAL);
    yield* refuseOff(ctx.tap.orgId, "invoices");
    yield* refuseOff(ctx.tap.orgId, "bank_transactions");
    yield* holds(
      ctx,
      [
        { at: { recordId: plan.bankRecordId }, rev: plan.rev },
        { at: { recordId: plan.recordId }, rev: plan.invoiceRev },
        ...(plan.splits ?? []).map((part) => ({ at: { recordId: part.recordId }, rev: part.rev })),
      ],
      `${plan.bankKey} or ${plan.key} changed since this was offered`,
      `payment_seen:${plan.bankKey}`,
    );
    // Every invoice it shows, and whose, as drawn; a card that can't say is drawn afresh.
    if (!(yield* invoicesHold(ctx.tap.orgId, plan)))
      return yield* stale(
        paymentUnbound(plan)
          ? `this card for ${plan.bankKey} was made before Avalon Flow sealed which invoices it pays; ask for a fresh one`
          : `${plan.bankKey} or an invoice on this card changed since this was offered`,
        `payment_seen:${plan.bankKey}`,
      );
  }),
  run: Effect.fn("KinActionCatalogue.runPayment")(function* (plan: PaymentPlan, ctx: TapCtx) {
    const done = yield* recordPayment(
      ctx.tap.orgId,
      plan,
      tapWriter(ctx),
      ctx.tap.widget.widgetId,
      ctx.records,
    ).pipe(Effect.provideService(KinRecords, ctx.records));
    return done ?? markStalePlan(paymentChanged(plan.bankKey, plan.key));
  }),
});

const applyShown = (plan: ApplyPlan) => ({ button: applyLabel(plan), line: applyLine(plan) });

const applyCreditEntry = define({
  name: "money.apply_credit",
  kind: "apply_credit",
  protected: true,
  tapper: "owner_level",
  sealedBy: "agent",
  input: Target,
  shown: applyShown,
  prepare: Effect.fn("KinActionCatalogue.prepareApply")(function* (input: Target, ctx: AgentCtx) {
    yield* ownerTier(ctx, "payment_record", { kind: "apply_credit", target: input.target });
    const plan = yield* drawApply(ctx.lead.orgId, input.target, ctx.turn.drawn);
    return { plan, ...applyShown(plan) };
  }),
  check: Effect.fn("KinActionCatalogue.checkApply")(function* (plan: ApplyPlan, ctx: TapCtx) {
    if (!ctx.owner)
      return yield* notAllowed("Only the owner or a co-owner can apply a client's credit.");
    yield* refuseOff(ctx.tap.orgId, "invoices");
    yield* holds(
      ctx,
      [
        { at: { key: plan.key }, rev: plan.invoiceRev },
        { at: { key: plan.receipt }, rev: plan.receiptRev },
      ],
      `${plan.receipt} or ${plan.key} changed since this was offered`,
    );
  }),
  run: Effect.fn("KinActionCatalogue.runApply")(function* (plan: ApplyPlan, ctx: TapCtx) {
    const done = yield* applyCredit(ctx.tap.orgId, plan, tapWriter(ctx)).pipe(
      Effect.provideService(KinRecords, ctx.records),
    );
    return done ?? nothingDone(`${plan.receipt} or ${plan.key} changed since this was offered`);
  }),
});

const repaidShown = (plan: RepaidPlan) => ({ button: repaidLabel(plan), line: repaidLine(plan) });

const markRepaidEntry = define({
  name: "money.mark_repaid",
  kind: "mark_repaid",
  protected: true,
  tapper: "owner_level",
  sealedBy: "agent",
  input: Target,
  shown: repaidShown,
  prepare: Effect.fn("KinActionCatalogue.prepareRepaid")(function* (input: Target, ctx: AgentCtx) {
    yield* ownerTier(ctx, "record_update", { kind: "mark_repaid", target: input.target });
    const plan = yield* drawRepaid(ctx.lead.orgId, input.target, ctx.turn.drawn);
    return { plan, ...repaidShown(plan) };
  }),
  check: Effect.fn("KinActionCatalogue.checkRepaid")(function* (plan: RepaidPlan, ctx: TapCtx) {
    if (!ctx.owner)
      return yield* notAllowed(
        "Only the owner or a co-owner marks what a partner is owed as repaid.",
      );
    yield* refuseOff(ctx.tap.orgId, "expenses");
    yield* refuseOff(ctx.tap.orgId, "bank_transactions");
    yield* holds(
      ctx,
      [
        { at: { recordId: plan.recordId }, rev: plan.rev },
        ...plan.repays.map((one) => ({ at: { recordId: one.recordId }, rev: one.rev })),
        ...(plan.expense === undefined
          ? []
          : [{ at: { recordId: plan.expense.recordId }, rev: plan.expense.rev }]),
      ],
      `${plan.key} or ${plan.expense === undefined ? "an expense it repays" : "an expense on this card"} changed since this was offered`,
      repaidFactKey(plan.key),
    );
  }),
  run: Effect.fn("KinActionCatalogue.runRepaid")(function* (plan: RepaidPlan, ctx: TapCtx) {
    const done = yield* markRepaid(ctx.tap.orgId, plan, tapWriter(ctx), ctx.records);
    if (done === undefined) {
      const expenses =
        plan.expense === undefined ? "an expense it repays" : "an expense on this card";
      return nothingDone(`${plan.key} or ${expenses} changed since this was offered`);
    }
    // Its Undo is a host-sealed `money.undo_repaid` on the same card.
    if (done.undo !== undefined)
      yield* sealPlans({
        orgId: ctx.tap.orgId,
        widgetId: ctx.tap.widget.widgetId,
        chatId: ctx.tap.widget.chatId,
        plans: [{ optionId: KIN_CHOICE_UNDO_ACTION, plan: done.undo }],
        now: ctx.tap.now,
      });
    return done.outcome;
  }),
});

const UndoInput = Schema.Struct({ undo: RepaidUndoPlan });
const undoShown = (plan: RepaidUndoPlan) => ({ button: "Undo", line: undoRepaidLine(plan) });

const undoRepaidEntry = define({
  name: "money.undo_repaid",
  kind: "undo_repaid",
  protected: true,
  tapper: "owner_level",
  sealedBy: "host",
  input: UndoInput,
  shown: undoShown,
  // Sealed by the repayment's own tap from what it wrote; drawn again here only while it stands.
  prepare: Effect.fn("KinActionCatalogue.prepareUndo")(function* (
    input: typeof UndoInput.Type,
    ctx: HostCtx,
  ) {
    const undo = input.undo;
    for (const one of [undo.bank, ...undo.expenses]) {
      const row = yield* recordRow(ctx.orgId, { recordId: one.recordId });
      if (row?.rev !== one.rev)
        return yield* refuse(
          `Nothing was undone. ${one.key} changed since the repayment was marked.`,
        );
    }
    return { plan: undo, ...undoShown(undo) };
  }),
  check: Effect.fn("KinActionCatalogue.checkUndo")(function* (plan: RepaidUndoPlan, ctx: TapCtx) {
    const { orgId, personId } = ctx.tap;
    // The tapper's live access, as for the repayment itself: whoever marked it may since be demoted.
    if (!(yield* ownerLevel(orgId, personId)))
      return yield* notAllowed("Only the owner or a co-owner can undo a repayment.");
    yield* refuseOff(orgId, "expenses");
    yield* refuseOff(orgId, "bank_transactions");
    // An Undo that can't apply is refused, and its card stays as it is.
    yield* undoRefused(orgId, plan, ctx.records);
  }),
  run: Effect.fn("KinActionCatalogue.runUndo")(function* (plan: RepaidUndoPlan, ctx: TapCtx) {
    return yield* undoRepaid(
      ctx.tap.orgId,
      plan,
      {
        actor: { _tag: "person", personId: ctx.tap.personId },
        via: "owner",
        chatId: ctx.tap.widget.chatId,
      },
      ctx.records,
    );
  }),
});

const BILL_REFUSAL = "Only the owner or a co-owner can record a bill or mark it paid.";

const billShown = (plan: BillPlan) => ({ button: recordBillLabel, line: recordBillLine(plan) });

const recordBillEntry = define({
  name: "money.record_bill",
  kind: "record_bill",
  protected: true,
  tapper: "owner_level",
  sealedBy: "agent",
  input: Target,
  shown: billShown,
  prepare: Effect.fn("KinActionCatalogue.prepareBill")(function* (input: Target, ctx: AgentCtx) {
    yield* ownerTier(ctx, "record_update", { kind: "record_bill", target: input.target });
    const plan = yield* drawBill(ctx.lead.orgId, input.target, ctx.turn.drawn);
    return { plan, ...billShown(plan) };
  }),
  check: Effect.fn("KinActionCatalogue.checkBill")(function* (plan: BillPlan, ctx: TapCtx) {
    if (!ctx.owner) return yield* notAllowed(BILL_REFUSAL);
    yield* refuseOff(ctx.tap.orgId, "expenses");
    const held = yield* drawsHold(ctx.tap.orgId, ctx.draws);
    if (held !== undefined) return yield* stale(held);
    const outcome = yield* billNotRecorded(ctx.tap.orgId, plan, ctx.records);
    if (outcome !== undefined) return yield* new CardStale({ why: outcome.text, outcome });
  }),
  run: Effect.fn("KinActionCatalogue.runBill")(function* (plan: BillPlan, ctx: TapCtx) {
    return yield* recordBill(ctx.tap.orgId, plan, tapWriter(ctx), ctx.records);
  }),
});

const billPaidShown = (plan: BillPaidPlan) => ({
  button: billPaidLabel(plan),
  line: billPaidLine(plan),
});

const markBillPaidEntry = define({
  name: "money.mark_bill_paid",
  kind: "mark_bill_paid",
  protected: true,
  tapper: "owner_level",
  sealedBy: "agent",
  input: Target,
  shown: billPaidShown,
  prepare: Effect.fn("KinActionCatalogue.prepareBillPaid")(function* (
    input: Target,
    ctx: AgentCtx,
  ) {
    yield* ownerTier(ctx, "record_update", { kind: "mark_bill_paid", target: input.target });
    const plan = yield* drawBillPaid(ctx.lead.orgId, input.target, ctx.turn.drawn);
    return { plan, ...billPaidShown(plan) };
  }),
  check: Effect.fn("KinActionCatalogue.checkBillPaid")(function* (plan: BillPaidPlan, ctx: TapCtx) {
    if (!ctx.owner) return yield* notAllowed(BILL_REFUSAL);
    yield* refuseOff(ctx.tap.orgId, "expenses");
    yield* refuseOff(ctx.tap.orgId, "bank_transactions");
    yield* holds(
      ctx,
      [
        { at: { recordId: plan.recordId }, rev: plan.rev },
        { at: { recordId: plan.bill.recordId }, rev: plan.bill.rev },
      ],
      `${plan.key} or ${plan.bill.key} changed since this was offered`,
      billPaidFactKey(plan.key),
    );
  }),
  run: Effect.fn("KinActionCatalogue.runBillPaid")(function* (plan: BillPaidPlan, ctx: TapCtx) {
    const done = yield* markBillPaid(ctx.tap.orgId, plan, tapWriter(ctx), ctx.records);
    return done ?? nothingDone(`${plan.key} or ${plan.bill.key} changed since this was offered`);
  }),
});

/*
 * Kin's own cards. The host hands in the plan it drew from its own record (`HostPlan`); `prepare`
 * refuses one that no longer holds. Each runs as that card's own tap always ran it.
 */
const HostPlan = Schema.Struct({ plan: CardPlan });
const notTheKind = () => refuse("That action's details don't fit it.");

const billSenderShown = (plan: BillSenderPlan) => ({
  button: BillSenders.decisionLabel(plan.state),
  line: `${BillSenders.decisionLabel(plan.state)} · ${plan.address}`,
});
const billSenderWaits = Effect.fn("KinActionCatalogue.billSenderWaits")(function* (
  orgId: KinOrgId,
  address: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ state: string; widgetId: string | null }>`SELECT state,
      widget_id AS "widgetId" FROM kin_bill_senders WHERE org_id = ${orgId} AND address = ${address}`;
  return row?.state === "candidate" ? row : undefined;
});

const billSenderEntry = define({
  name: "bills.sender",
  kind: "bill_sender",
  protected: false,
  tapper: "owner_level",
  sealedBy: "host",
  input: HostPlan,
  shown: (plan: BillSenderPlan) => billSenderShown(plan),
  prepare: Effect.fn("KinActionCatalogue.prepareBillSender")(function* (
    input: typeof HostPlan.Type,
    ctx: HostCtx,
  ) {
    const plan = input.plan;
    if (plan.kind !== "bill_sender") return yield* notTheKind();
    if ((yield* billSenderWaits(ctx.orgId, plan.address)) === undefined)
      return yield* refuse(`${plan.address} isn't waiting for a decision.`);
    return { plan, ...billSenderShown(plan) };
  }),
  check: Effect.fn("KinActionCatalogue.checkBillSender")(function* (
    plan: BillSenderPlan,
    ctx: TapCtx,
  ) {
    if (!ctx.owner) return yield* notAllowed(BillSenders.BILL_SENDERS_OWNER_ONLY);
    const row = yield* billSenderWaits(ctx.tap.orgId, plan.address);
    if (row?.widgetId !== ctx.tap.widget.widgetId)
      return yield* stale(`${plan.address} was decided since this card was made`);
  }),
  run: Effect.fn("KinActionCatalogue.runBillSender")(function* (plan: BillSenderPlan, ctx: TapCtx) {
    yield* BillSenders.decide(
      ctx.tap.orgId,
      ctx.tap.personId,
      plan.address,
      plan.state,
      ctx.tap.widget.widgetId,
    );
    return BillSenders.decisionOutcome(plan.state, plan.address);
  }),
});

const leaverPlanShown = (plan: LeaverPlan) => {
  const shown = leaverShown(plan);
  return { button: shown.label, line: shown.line };
};
/** When the removal the plan was drawn for still stands: a leaver back since is someone else's. */
const stillGone = Effect.fn("KinActionCatalogue.stillGone")(function* (
  orgId: KinOrgId,
  plan: LeaverPlan,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ removedAt: number | null }>`SELECT removed_at AS "removedAt"
    FROM kin_people WHERE org_id = ${orgId} AND person_id = ${plan.personId}`;
  return row?.removedAt === plan.removedAt;
});

const leaverEntry = define({
  name: "people.leaver",
  kind: "leaver",
  protected: true,
  tapper: "owner_level",
  sealedBy: "host",
  input: HostPlan,
  shown: (plan: LeaverPlan) => leaverPlanShown(plan),
  prepare: Effect.fn("KinActionCatalogue.prepareLeaver")(function* (
    input: typeof HostPlan.Type,
    ctx: HostCtx,
  ) {
    const plan = input.plan;
    if (plan.kind !== "leaver") return yield* notTheKind();
    if (!(yield* stillGone(ctx.orgId, plan)))
      return yield* refuse(`${plan.personName} is back on the team.`);
    return { plan, ...leaverPlanShown(plan) };
  }),
  check: Effect.fn("KinActionCatalogue.checkLeaver")(function* (plan: LeaverPlan, ctx: TapCtx) {
    if (!ctx.owner) return yield* LEAVER_OWNERS_ONLY;
    if (!(yield* stillGone(ctx.tap.orgId, plan)))
      return yield* stale(`${plan.personName} is back on the team`);
  }),
  run: Effect.fn("KinActionCatalogue.runLeaver")(function* (plan: LeaverPlan, ctx: TapCtx) {
    return yield* runLeaver(ctx.tap, plan, ctx.chat);
  }),
});

const factShown = (plan: FactCardPlan) => {
  const shown = factCardShown(plan);
  return { button: shown.label, line: shown.line };
};
/** The record a fact card's plan stands on, as its tap reads it (`factCardTaps.ts`). */
const factRecord = Effect.fn("KinActionCatalogue.factRecord")(function* (
  orgId: KinOrgId,
  recordId: string,
) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    state: string;
    dueAt: number | null;
    waitingKind: string | null;
    waitingId: string | null;
  }>`SELECT state, due_at AS "dueAt", waiting_on_kind AS "waitingKind",
      waiting_on_id AS "waitingId"
    FROM kin_records WHERE org_id = ${orgId} AND record_id = ${recordId}`;
  return row;
});
const stillWaits = Effect.fn("KinActionCatalogue.stillWaits")(function* (
  orgId: KinOrgId,
  plan: WaitedPlan,
) {
  const row = yield* factRecord(orgId, plan.recordId);
  return (
    row?.state === "waiting" && row.waitingKind === "person" && row.waitingId === plan.personId
  );
});
const stillDue = Effect.fn("KinActionCatalogue.stillDue")(function* (
  orgId: KinOrgId,
  plan: DuePlan,
) {
  const row = yield* factRecord(orgId, plan.recordId);
  return row?.state === "open" && row.dueAt === plan.from;
});
/** Only the person Kin's card about a fact asks may answer it, as `runFactCard` holds. */
const notTheirs = (ctx: TapCtx, plan: FactCardPlan) =>
  ctx.tap.personId === plan.personId
    ? Effect.void
    : Effect.fail(notAllowed("Only the person this card asks can answer it."));
/** A fact card's tap, as it always ran: every plan here has its outcome. */
const runFact = (plan: FactCardPlan, ctx: TapCtx) =>
  runFactCard(ctx.tap, plan, ctx.records).pipe(
    Effect.map((outcome) => outcome ?? nothingDone(`${plan.key} changed since this was offered`)),
  );

const waitedEntry = define({
  name: "facts.waited",
  kind: "waited_answer",
  protected: false,
  tapper: "turn_people",
  sealedBy: "host",
  input: HostPlan,
  shown: (plan: WaitedPlan) => factShown(plan),
  prepare: Effect.fn("KinActionCatalogue.prepareWaited")(function* (
    input: typeof HostPlan.Type,
    ctx: HostCtx,
  ) {
    const plan = input.plan;
    if (plan.kind !== "waited_answer") return yield* notTheKind();
    if (!(yield* stillWaits(ctx.orgId, plan)))
      return yield* refuse(`${plan.key} no longer waits on ${plan.personName}.`);
    return { plan, ...factShown(plan) };
  }),
  check: Effect.fn("KinActionCatalogue.checkWaited")(function* (plan: WaitedPlan, ctx: TapCtx) {
    yield* notTheirs(ctx, plan);
    if (!(yield* stillWaits(ctx.tap.orgId, plan)))
      return yield* stale(`${plan.key} no longer waits on you`);
  }),
  run: Effect.fn("KinActionCatalogue.runWaited")(function* (plan: WaitedPlan, ctx: TapCtx) {
    return yield* runFact(plan, ctx);
  }),
});

const dueEntry = (name: "facts.move_due" | "facts.keep_due", kind: DuePlan["kind"]) =>
  define({
    name,
    kind,
    protected: false,
    tapper: "turn_people",
    sealedBy: "host",
    input: HostPlan,
    shown: (plan: DuePlan) => factShown(plan),
    prepare: Effect.fn("KinActionCatalogue.prepareDue")(function* (
      input: typeof HostPlan.Type,
      ctx: HostCtx,
    ) {
      const plan = input.plan;
      if (plan.kind !== kind) return yield* notTheKind();
      if (!(yield* stillDue(ctx.orgId, plan)))
        return yield* refuse(`${plan.key} no longer needs a new date.`);
      return { plan, ...factShown(plan) };
    }),
    check: Effect.fn("KinActionCatalogue.checkDue")(function* (plan: DuePlan, ctx: TapCtx) {
      yield* notTheirs(ctx, plan);
      if (!(yield* stillDue(ctx.tap.orgId, plan)))
        return yield* stale(`${plan.key} or its tasks changed since this was offered`);
    }),
    run: Effect.fn("KinActionCatalogue.runDue")(function* (plan: DuePlan, ctx: TapCtx) {
      return yield* runFact(plan, ctx);
    }),
  });

const suggestionShown = (plan: RecommendPlan) => {
  const shown = recommendShown(plan);
  return { button: shown.label, line: shown.line };
};
/** A suggestion's row while it still waits: none yet while its card is being drawn. */
const suggestionWaits = Effect.fn("KinActionCatalogue.suggestionWaits")(function* (
  orgId: KinOrgId,
  plan: RecommendPlan,
) {
  const [row] = yield* storedRows(orgId, { recId: plan.recId }, 1);
  return row === undefined || row.state === "open";
});

const suggestionEntry = define({
  name: "recommend.suggestion",
  kind: "recommend",
  protected: true,
  tapper: "owner_level",
  sealedBy: "host",
  input: HostPlan,
  shown: (plan: RecommendPlan) => suggestionShown(plan),
  prepare: Effect.fn("KinActionCatalogue.prepareSuggestion")(function* (
    input: typeof HostPlan.Type,
    ctx: HostCtx,
  ) {
    const plan = input.plan;
    if (plan.kind !== "recommend") return yield* notTheKind();
    if (!(yield* suggestionWaits(ctx.orgId, plan)))
      return yield* refuse("This suggestion was already answered.");
    return { plan, ...suggestionShown(plan) };
  }),
  check: Effect.fn("KinActionCatalogue.checkSuggestion")(function* (
    plan: RecommendPlan,
    ctx: TapCtx,
  ) {
    yield* onlyOwner(ctx.tap.orgId, ctx.tap.personId);
    if (!(yield* suggestionWaits(ctx.tap.orgId, plan)))
      return yield* stale("this was already answered");
  }),
  run: Effect.fn("KinActionCatalogue.runSuggestion")(function* (plan: RecommendPlan, ctx: TapCtx) {
    return yield* runRecommend(ctx.tap, plan);
  }),
});

const KIN_CARD_ENTRIES = [
  billSenderEntry,
  leaverEntry,
  waitedEntry,
  dueEntry("facts.move_due", "move_due"),
  dueEntry("facts.keep_due", "keep_due"),
  suggestionEntry,
] as const;

/** What only an agent's live call can seal: its turn's own chat and writer go into the plan. */
const liveCall = (ctx: AgentCtx) =>
  ctx.live === undefined
    ? Effect.fail(refuse("This action can't be offered from here."))
    : Effect.succeed(ctx.live);

const CorrectInput = Schema.Struct({
  target: KinTrimmedText.check(Schema.isMaxLength(200)),
  amount: Schema.optionalKey(KinTrimmedText.check(Schema.isMaxLength(40))),
  day: Schema.optionalKey(KinDay),
  invoice: Schema.optionalKey(KinTrimmedText.check(Schema.isMaxLength(80))),
});
type Figure = NonNullable<CorrectPlan["was"]>;
const paidText = (one: Figure) => `${formatMoney(one)} paid ${dayText(one.paidOn)}`;
const correctShown = (plan: CorrectPlan) => ({
  button: "Correct this payment",
  line:
    plan.was === undefined || plan.now === undefined
      ? `Correct the payment on ${plan.key}`
      : `${plan.was.key}: ${paidText(plan.was)} becomes ${paidText(plan.now)}${
          plan.now.key === plan.was.key ? "" : ` on ${plan.now.key}`
        }`.slice(0, 200),
});

/**
 * Release one's payment correction (`receiptProposals.ts`), reached by name: its proposal and its
 * transaction as they are; only the card is the catalogue's.
 */
const correctPaymentEntry = define({
  name: "money.correct_payment",
  kind: "correct_payment",
  protected: true,
  tapper: "owner_level",
  sealedBy: "agent",
  input: CorrectInput,
  shown: correctShown,
  prepare: Effect.fn("KinActionCatalogue.prepareCorrect")(function* (
    input: typeof CorrectInput.Type,
    ctx: AgentCtx,
  ) {
    const live = yield* liveCall(ctx);
    yield* ownerTier(ctx, "payment_record", { kind: "correct_payment", target: input.target });
    const [invoice, paymentId, ...extra] = input.target.split(/\s+/);
    if (!invoice || !paymentId || extra.length > 0)
      return yield* refuse(
        "correct_payment needs the invoice and the paymentId from record_get, such as INV-4 and its paymentId.",
      );
    // Only a money tool's call has Kin's records to correct a payment with.
    const records = yield* Effect.serviceOption(KinRecords);
    if (records._tag === "None") return yield* refuse("This action can't be offered from here.");
    const { request, snapshot } = yield* paymentChange(
      live,
      {
        key: KinRecordKey.make((input.invoice ?? invoice).toUpperCase()),
        ...(input.amount === undefined ? {} : { amount: input.amount }),
        ...(input.day === undefined ? {} : { paidOn: input.day }),
      },
      paymentId,
    ).pipe(Effect.provideService(KinRecords, records.value));
    const correct = request.correct;
    if (correct === undefined)
      return yield* refuse(
        "Nothing was put to anyone: change the amount, day or invoice to correct a payment.",
      );
    if (correct.from.key !== invoice.toUpperCase())
      return yield* new KinChatError({
        reason: "not_found",
        message: `No payment ${paymentId.slice(0, 40)} on ${invoice.slice(0, 40)}.`,
      });
    const figures = correctionFigures(snapshot, correct);
    if (figures === undefined)
      return yield* refuse("This payment can no longer be corrected. Nothing was put to anyone.");
    const chat = yield* turnChat(live);
    if (chat === undefined) return yield* refuse("This turn has no chat to ask in.");
    const asked = { ...request, version: 2 as const };
    const now = yield* Clock.currentTimeMillis;
    const proposalId = yield* proposeReceipt({
      orgId: live.orgId,
      agentId: live.agentId,
      wakeupId: live.wakeupId,
      chatId: chat.chatId,
      request: asked,
      snapshot,
      now,
    });
    const plan = {
      kind: "correct_payment" as const,
      proposalId,
      key: correct.from.key,
      paymentId,
      ...figures,
      draw: ctx.turn.drawn,
    };
    const lines = [
      correctQuestion(snapshot),
      ...cardLines(snapshot, asked, dayIn(now, yield* ownerZone(live.orgId)).slice(0, 7)),
    ].join("\n");
    return {
      plan,
      ...correctShown(plan),
      show: [{ type: "text" as const, text: lines.slice(0, 2000), fallback: lines.slice(0, 600) }],
    };
  }),
  check: Effect.fn("KinActionCatalogue.checkCorrect")(function* (plan: CorrectPlan, ctx: TapCtx) {
    if (!ctx.owner) return yield* notAllowed(PAYMENT_TAP_REFUSAL);
    yield* refuseSectionOff(ctx.tap.orgId, "money");
    yield* refuseOff(ctx.tap.orgId, "invoices");
    const held = yield* drawsHold(ctx.tap.orgId, ctx.draws);
    if (held !== undefined) return yield* stale(held);
    // Never tapped on figures it didn't state: drawn afresh, it states them.
    if (plan.was === undefined || plan.now === undefined)
      return yield* stale(
        `this card for ${plan.key} was made before Avalon Flow stated its figures; ask for a fresh one`,
      );
    const why = yield* correctionStale(ctx.tap.orgId, plan.proposalId);
    if (why !== undefined) return yield* stale(why);
  }),
  run: Effect.fn("KinActionCatalogue.runCorrect")(function* (plan: CorrectPlan, ctx: TapCtx) {
    const done = yield* confirmCorrection(
      ctx.tap.orgId,
      tapWriter(ctx),
      plan.proposalId,
      ctx.tap.now,
    ).pipe(Effect.provideService(KinRecords, ctx.records));
    return done.outcome;
  }),
});

const AmountInput = Schema.Struct({
  target: KinTrimmedText.check(Schema.isMaxLength(200)),
  amount: KinTrimmedText.check(Schema.isMaxLength(40)),
});
const owedOn = (to: { readonly minor: number; readonly currency: string }, paidMinor: number) =>
  formatMoney({ minor: to.minor - paidMinor, currency: to.currency });
const wasAmount = (plan: Pick<InvoiceAmountPlan, "from">) =>
  plan.from === null ? "no amount yet" : formatMoney(plan.from);
const capitalised = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
/** An invoice's tax as Kin's records hold it: null for none. */
const taxOf = (fieldsJson: string) => {
  const tax = parseFields(fieldsJson).tax;
  return tax != null && isMoney(tax) ? { minor: tax.minor, currency: tax.currency } : null;
};
/**
 * What else the tap changes, from the state Kin's record holds and the state the write leaves it
 * in (`settledState`, the write's own rule): Paid, owed again, staying Paid, or neither.
 */
const amountStatus = (
  plan: Pick<InvoiceAmountPlan, "to" | "paidMinor" | "receivedMinor" | "state" | "after">,
) => {
  const was = statusOf(plan.state);
  const now = statusOf(plan.after);
  const owed = owedOn(plan.to, plan.paidMinor);
  // A credit note or TDS settles it without money coming in: "paid in full" is money received.
  const paid =
    (plan.receivedMinor ?? 0) >= plan.to.minor
      ? "it is paid in full and marked Paid"
      : "its balance is settled and it is marked Paid";
  if (was !== now)
    return {
      text:
        now === "Paid"
          ? paid
          : now === "Owed"
            ? `it is owed again: ${owed}`
            : `it becomes a ${now}`,
      row: { value: now, was },
    };
  return now === "Paid"
    ? { text: "it stays Paid", row: { value: "Paid, unchanged" } }
    : now === "Draft"
      ? { text: "it stays a Draft, owing nothing", row: { value: "Draft, unchanged" } }
      : { text: `${owed} stays owed on it`, row: undefined };
};
/**
 * An invoice's status as Kin's record holds it, by the rule `owesIn` applies: Paid owes nothing,
 * a Draft (`isInvoiceDraft`) owes nothing, any other live state owes its balance.
 */
const statusOf = (state: InvoiceAmountPlan["state"]) =>
  state === "done"
    ? ("Paid" as const)
    : state !== undefined && isInvoiceDraft("invoices", state)
      ? ("Draft" as const)
      : ("Owed" as const);
const taxable = (amount: { readonly minor: number; readonly currency: string }, tax: KinMoney) =>
  formatMoney({ minor: amount.minor - tax.minor, currency: amount.currency });
/** The tax the change leaves, and the taxable figure exports print (amount less tax), before and after. */
const taxText = (plan: Pick<InvoiceAmountPlan, "from" | "to" | "tax">) => {
  const tax = plan.tax ?? null;
  if (tax === null) return undefined;
  if (tax.currency !== plan.to.currency) return `tax stays ${formatMoney(tax)}`;
  const was = plan.from === null ? undefined : taxable(plan.from, tax);
  return `tax stays ${formatMoney(tax)} (taxable ${was === undefined ? "" : `${was} → `}${taxable(plan.to, tax)})`;
};
const amountShown = (plan: InvoiceAmountPlan) => {
  const button = `Change ${plan.number} to ${formatMoney(plan.to)}`;
  const tax = taxText(plan);
  return {
    button: button.length <= 80 ? button : `Change ${plan.key} to ${formatMoney(plan.to)}`,
    line: `${plan.number}: ${wasAmount(plan)} becomes ${formatMoney(plan.to)}; ${amountStatus(plan).text}${
      tax === undefined ? "" : `; ${tax}`
    }`.slice(0, 200),
  };
};

/** An issued invoice's amount, changed only by this tap; its number and history stay. */
const invoiceAmountEntry = define({
  name: "money.invoice_amount",
  kind: "invoice_amount",
  protected: true,
  tapper: "owner_level",
  sealedBy: "agent",
  input: AmountInput,
  shown: amountShown,
  prepare: Effect.fn("KinActionCatalogue.prepareAmount")(function* (
    input: typeof AmountInput.Type,
    ctx: AgentCtx,
  ) {
    yield* liveCall(ctx);
    yield* ownerTier(ctx, "record_update", { kind: "invoice_amount", target: input.target });
    const orgId = ctx.lead.orgId;
    const row = yield* byKey(orgId, input.target.toUpperCase());
    if (row === undefined || row.registerId !== "invoices")
      return yield* notFound(`invoice ${input.target.slice(0, 40)}`);
    if (isSuggestion(row)) return yield* refuse(stillSuggestion(row.key));
    if (!(yield* issuedInvoice(orgId, row)))
      return yield* refuse(
        `${row.key} is a draft, so its amount changes with record_update. Nothing was put to anyone.`,
      );
    const number = issuedNumber(parseFields(row.fieldsJson).number).number ?? row.key;
    if (row.state === "dropped")
      return yield* refuse(`${row.key} is void, so its amount stays. Nothing was put to anyone.`);
    const from =
      row.amountMinor === null || row.currency === null
        ? null
        : { minor: row.amountMinor, currency: row.currency };
    const currency = from?.currency ?? row.currency ?? (yield* homeCurrency(orgId));
    const parsed = parseAmount(input.amount, currency);
    if ("error" in parsed) return yield* parsed.error;
    const to = parsed.money;
    if (to.currency !== currency)
      return yield* refuse(
        `${number} is in ${currency}; give its new amount in ${currency}. Nothing was put to anyone.`,
      );
    if (from !== null && to.minor === from.minor)
      return yield* refuse(`${number} is ${formatMoney(from)} already. Nothing was put to anyone.`);
    if (to.minor <= 0 || to.minor < row.paid)
      return yield* refuse(
        to.minor < row.paid
          ? `${formatMoney({ minor: row.paid, currency })} of ${number} is settled already, so its amount can't go below that. Nothing was put to anyone.`
          : `An invoice's amount must be more than zero, so ${number} can't be ${formatMoney(to)}. Nothing was put to anyone.`,
      );
    // The tax stays: an amount below it would leave a taxable figure under nothing.
    const tax = taxOf(row.fieldsJson);
    if (tax !== null && tax.currency === to.currency && to.minor < tax.minor)
      return yield* refuse(
        `${number} carries ${formatMoney(tax)} of tax, so its amount can't be less than that. Nothing was put to anyone.`,
      );
    const def = yield* listDef(orgId, row.registerId);
    if (def === undefined) return yield* notFound(`invoice ${input.target.slice(0, 40)}`);
    const sql = yield* SqlClient.SqlClient;
    const [payments] = yield* sql<{ count: number }>`SELECT COUNT(*) AS count
      FROM kin_record_payments WHERE org_id = ${orgId} AND record_id = ${row.recordId}
        AND voided_at IS NULL`;
    const plan = {
      kind: "invoice_amount" as const,
      recordId: row.recordId,
      key: row.key,
      number,
      rev: row.rev,
      from,
      to,
      paidMinor: row.paid,
      receivedMinor: row.paid - row.withheld,
      payments: payments?.count ?? 0,
      tax,
      state: row.state,
      after: settledState(def, row, to.minor) ?? row.state,
      draw: ctx.turn.drawn,
    };
    const owedBefore = statusOf(plan.state) === "Owed";
    const owedAfter = statusOf(plan.after) === "Owed";
    const shown = amountShown(plan);
    const status = amountStatus(plan).row;
    return {
      plan,
      ...shown,
      show: [
        {
          type: "table" as const,
          rows: [
            {
              label: "Amount",
              value: formatMoney(to),
              was: from === null ? "No amount" : formatMoney(from),
            },
            // A Paid invoice or a Draft owes nothing by Kin's record, whatever its payments add up to.
            ...(!owedBefore && !owedAfter
              ? []
              : [
                  {
                    label: "Still owed",
                    value: owedAfter ? owedOn(to, row.paid) : "Nothing",
                    was: owedBefore
                      ? from === null
                        ? "Nothing"
                        : owedOn(from, row.paid)
                      : `Nothing, it is ${statusOf(plan.state) === "Paid" ? "Paid" : "a Draft"}`,
                  },
                ]),
            ...(status === undefined ? [] : [{ label: "Status", ...status }]),
            ...(tax === null
              ? []
              : [
                  { label: "Tax", value: `${formatMoney(tax)}, unchanged` },
                  ...(tax.currency === to.currency
                    ? [
                        {
                          label: "Taxable",
                          value: taxable(to, tax),
                          ...(from === null ? {} : { was: taxable(from, tax) }),
                        },
                      ]
                    : []),
                ]),
          ],
          fallback: shown.line,
        },
      ],
    };
  }),
  check: Effect.fn("KinActionCatalogue.checkAmount")(function* (
    plan: InvoiceAmountPlan,
    ctx: TapCtx,
  ) {
    if (!ctx.owner)
      return yield* notAllowed("Only the owner or a co-owner changes an issued invoice's amount.");
    yield* refuseOff(ctx.tap.orgId, "invoices");
    const held = yield* drawsHold(ctx.tap.orgId, ctx.draws);
    if (held !== undefined) return yield* stale(held);
    const row = yield* ctx.records.get(ctx.tap.orgId, plan.key);
    if (row === undefined || row.recordId !== plan.recordId)
      return yield* stale(`${plan.number} is gone`);
    const sql = yield* SqlClient.SqlClient;
    const [payments] = yield* sql<{ count: number }>`SELECT COUNT(*) AS count
      FROM kin_record_payments WHERE org_id = ${ctx.tap.orgId} AND record_id = ${plan.recordId}
        AND voided_at IS NULL`;
    if (row.paid !== plan.paidMinor || (payments?.count ?? 0) !== plan.payments)
      return yield* stale(`a payment on ${plan.number} changed since this card was made`);
    if (
      row.rev !== plan.rev ||
      row.amountMinor !== (plan.from?.minor ?? null) ||
      (plan.from !== null && row.currency !== plan.from.currency)
    )
      return yield* stale(`${plan.number} changed since this card was made`);
    // What the write leaves it in, by the write's own rule, as the card said; a card drawn
    // before it said so can't be tapped on it.
    const def = yield* listDef(ctx.tap.orgId, row.registerId);
    if (
      plan.state === undefined ||
      def === undefined ||
      (settledState(def, row, plan.to.minor) ?? row.state) !== plan.after
    )
      return yield* stale(`${plan.number}'s status changed since this card was made`);
    // The tax it stated, read again; a card drawn before it stated one held none.
    const tax = taxOf(row.fieldsJson);
    const drawnTax = plan.tax ?? null;
    if (tax?.minor !== drawnTax?.minor || tax?.currency !== drawnTax?.currency)
      return yield* stale(`${plan.number}'s tax changed since this card was made`);
  }),
  run: Effect.fn("KinActionCatalogue.runAmount")(function* (plan: InvoiceAmountPlan, ctx: TapCtx) {
    const tax = taxText(plan);
    yield* ctx.records.update(
      ctx.tap.orgId,
      tapWriter(ctx),
      plan.key,
      { amount: plan.to },
      plan.rev,
    );
    return {
      title: "Amount changed",
      text: `${plan.number} is ${formatMoney(plan.to)} now; it was ${wasAmount(plan)}. ${capitalised(amountStatus(plan).text)}.${tax === undefined ? "" : ` Its ${tax}.`}`,
    };
  }),
});

/** A connection's Confirm card: the tap sends or drops the one proposal its plan names. */
const MailInput = Schema.Struct({ connectionAskId: Schema.String });
/** The sent-mail tick a Confirm on a mail that may have gone needs (`send.mayHaveGone`). */
const MailTap = Schema.Struct({ checkedSent: Schema.optionalKey(KinSendTry) });
const isMailTap = Schema.is(MailTap);
const MAIL_REFUSAL =
  "Only the owner or a co-owner confirms what Avalon Flow sends, so nothing was sent.";
/** The connection's Confirm imports much of Kin, so it is read at the call: at load, a cycle. */
const connectionsNow = Effect.promise(() => import("../connections/ConnectionsService.ts")).pipe(
  Effect.flatMap((module) => Effect.serviceOption(module.KinConnections)),
  Effect.flatMap(
    Option.match({
      onNone: () =>
        Effect.fail(
          new KinChatError({ reason: "unavailable", message: "Avalon Flow is unavailable." }),
        ),
      onSome: Effect.succeed,
    }),
  ),
);
const mailShown = (plan: MailPlan) =>
  plan.kind === "mail_send"
    ? { button: "Confirm", line: "Sends what this card shows, as it shows it." }
    : { button: "Cancel", line: "Drops it, and nothing is sent." };
const mailEntry = <K extends MailPlan["kind"]>(name: "mail.send" | "mail.cancel", kind: K) =>
  define({
    name,
    kind,
    protected: true,
    tapper: "owner_level",
    sealedBy: "host",
    input: MailInput,
    ...(kind === "mail_send" ? { tapInput: MailTap } : {}),
    shown: mailShown,
    // Kin seals it as it posts the connection's card, from a proposal still waiting on it.
    prepare: Effect.fn("KinActionCatalogue.prepareMail")(function* (
      input: typeof MailInput.Type,
      ctx: HostCtx,
    ) {
      const sql = yield* SqlClient.SqlClient;
      const [row] = yield* sql<{ state: string }>`SELECT state FROM kin_connection_asks
        WHERE org_id = ${ctx.orgId} AND ask_id = ${input.connectionAskId}`;
      if (row?.state !== "open") return yield* refuse("That proposal isn't waiting any more.");
      const plan: MailPlan = { kind, connectionAskId: input.connectionAskId };
      return { plan, ...mailShown(plan) };
    }),
    check: Effect.fn("KinActionCatalogue.checkMail")(function* (plan: MailPlan, ctx: TapCtx) {
      if (!ctx.owner) return yield* notAllowed(MAIL_REFUSAL);
      const sql = yield* SqlClient.SqlClient;
      const [row] = yield* sql<{ state: string; reason: string | null }>`SELECT state, reason
        FROM kin_connection_asks
        WHERE org_id = ${ctx.tap.orgId} AND ask_id = ${plan.connectionAskId}
          AND widget_id = ${ctx.tap.widget.widgetId}`;
      // A proposal that went stale under its card (a mailbox gone, a file void) sends nothing.
      if (row?.state !== "open") {
        const why = row?.reason ?? "It isn't waiting to be sent any more.";
        return yield* new CardStale({
          why,
          outcome: {
            title: "Not sent",
            text: /nothing was sent/i.test(why) ? why : `${why} Nothing was sent.`,
          },
        });
      }
    }),
    run: Effect.fn("KinActionCatalogue.runMail")(function* (plan: MailPlan, ctx: TapCtx) {
      const checked = isMailTap(ctx.values) ? ctx.values.checkedSent : undefined;
      const asked = yield* (yield* connectionsNow).answerAsk({
        orgId: ctx.tap.orgId,
        widgetId: ctx.tap.widget.widgetId,
        askId: plan.connectionAskId,
        personId: ctx.tap.personId,
        confirmed: plan.kind === "mail_send",
        via: "tap",
        now: ctx.tap.now,
        ...(checked === undefined ? {} : { checkedSent: checked }),
      });
      if (asked === undefined)
        return yield* refuse("Avalon Flow couldn't find what this card sends.");
      // A refusal that writes (a void file, an account moved) stands: the card says it went stale.
      if (asked._tag === "stale") return { title: "Not sent", text: asked.reason };
      if (asked._tag === "declined")
        return { title: "Not sent", text: "You cancelled it, so nothing was sent." };
      return { title: "Confirmed", text: "Avalon Flow is sending it now." };
    }),
  });
const mailSendEntry = mailEntry("mail.send", "mail_send");
const mailCancelEntry = mailEntry("mail.cancel", "mail_cancel");

const ENTRIES = [
  ...KIN_CARD_ENTRIES,
  TASKS.done,
  TASKS.drop,
  listCreate,
  recordPaymentEntry,
  applyCreditEntry,
  markRepaidEntry,
  undoRepaidEntry,
  recordBillEntry,
  markBillPaidEntry,
  correctPaymentEntry,
  invoiceAmountEntry,
  mailSendEntry,
  mailCancelEntry,
] as const;

type Entry = (typeof ENTRIES)[number];
type Parts<T> =
  T extends CatalogueEntry<
    infer _I,
    infer _P,
    infer EP,
    infer RP,
    infer EC,
    infer RC,
    infer ER,
    infer RR
  >
    ? {
        readonly EP: EP;
        readonly RP: RP;
        readonly EC: EC;
        readonly RC: RC;
        readonly ER: ER;
        readonly RR: RR;
      }
    : never;
type Of<K extends "EP" | "RP" | "EC" | "RC" | "ER" | "RR"> = Parts<Entry>[K];
type AnyEntry = CatalogueEntry<
  unknown,
  CardPlan,
  Of<"EP">,
  Of<"RP">,
  Of<"EC">,
  Of<"RC">,
  Of<"ER">,
  Of<"RR">
>;

/** Every action a button can do, by name: exactly the names of `ASK_ACTIONS`, each once. */
export const CATALOGUE: ReadonlyMap<ActionName, AnyEntry> = (() => {
  const byName = new Map<ActionName, AnyEntry>();
  for (const entry of ENTRIES) {
    if (byName.has(entry.name)) throw new Error(`Catalogue entry ${entry.name} is defined twice.`);
    byName.set(entry.name, entry);
  }
  const missing = Object.keys(ASK_ACTIONS).filter((name) => !byName.has(name as ActionName));
  if (missing.length > 0) throw new Error(`The catalogue has no entry for ${missing.join(", ")}.`);
  return byName;
})();

const DECODE_INPUT = new Map(
  ENTRIES.map((entry) => [entry.name, Schema.decodeUnknownOption(entry.input)] as const),
);
const DECODE_TAP = new Map(
  ENTRIES.flatMap((entry: AnyEntry) =>
    entry.tapInput === undefined
      ? []
      : [[entry.name, Schema.decodeUnknownOption(entry.tapInput)] as const],
  ),
);

const BY_KIND: ReadonlyMap<string, AnyEntry> = new Map(
  [...CATALOGUE.values()].map((entry) => [entry.kind, entry]),
);

/** The entry that runs a sealed plan, or undefined for a plan the catalogue doesn't hold. */
export const entryFor = (plan: Pick<CardPlan, "kind">) => BY_KIND.get(plan.kind);

/**
 * Prepares an action by its name, as the one who seals it: its input is checked by the entry's
 * own schema, and an entry sealed only by Kin is never prepared by an agent's turn.
 */
export const prepare = Effect.fn("KinActionCatalogue.prepare")(function* (
  name: ActionName,
  input: unknown,
  ctx: PrepareCtx,
) {
  const entry = CATALOGUE.get(name);
  if (entry === undefined || entry.sealedBy !== ctx.by)
    return yield* refuse("This action can't be offered from here.");
  const decoded = DECODE_INPUT.get(name)!(input);
  if (decoded._tag === "None") return yield* refuse("That action's details don't fit it.");
  return yield* entry.prepare(decoded.value, ctx);
});

/** Prepares an action for an agent's live tool call in `chatId`, as that turn may offer it. */
export const prepareForCall = Effect.fn("KinActionCatalogue.prepareForCall")(function* (
  lead: Lead,
  chatId: Parameters<typeof teammatesIn>[1],
  name: ActionName,
  input: unknown,
) {
  const turn = { drawn: yield* drawOf(lead), teammates: yield* teammatesIn(lead.orgId, chatId) };
  return yield* prepare(name, input, { by: "agent", lead, turn, live: lead });
});

/**
 * A person's tap on a sealed plan: its check, then its run, once, in the tap's transaction. A
 * record changed since closes the card with what was not done; a tapper who may not refuses.
 */
export const runTap = Effect.fn("KinActionCatalogue.runTap")(function* (
  entry: AnyEntry,
  plan: CardPlan,
  ctx: TapCtx,
) {
  const decodeTap = DECODE_TAP.get(entry.name);
  if (decodeTap !== undefined) {
    const values = decodeTap(ctx.values);
    if (values._tag === "None") return yield* refuse("Tap it again on the card.");
    ctx = { ...ctx, values: values.value };
  }
  const refused = yield* entry
    .check(plan, ctx)
    .pipe(
      Effect.as(undefined),
      Effect.catchTags({ KinCardStale: (one: CardStale) => Effect.succeed(one) }),
    );
  if (refused === undefined) return yield* entry.run(plan, ctx);
  if (refused.retell !== undefined) yield* retell(ctx.tap.orgId, refused.retell);
  // A stale refusal is stale in its entry's own words too: an ask ends as stale, never answered.
  return refused.outcome === undefined
    ? nothingDone(refused.why, refused.retell)
    : markStalePlan(refused.outcome, refused.retell);
});
