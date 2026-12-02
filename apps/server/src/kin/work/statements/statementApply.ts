import * as KinShell from "../../shell/KinShell.ts";
import {
  KinChatError,
  KinChatId,
  kinImpliedRate,
  type KinOrgId,
  type KinPersonId,
  type KinRecordState,
  type KinStatementApplyInput,
  type KinStatementReviewCard,
  type KinStatementRowsInput,
  type KinStatementSelectInput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { mayActForAgentOwner } from "../../people/KinAccess.ts";
import { KinRefreshObserver } from "../../chat/KinRefreshHub.ts";
import { KinRecords, type Writer } from "../KinRecords.ts";
import type { RecordRow } from "../recordRows.ts";
import { type FieldValue, fieldText, parseFields } from "../lists.ts";
import { fundingOf } from "../reimbursement.ts";
import { dayIn } from "../money.ts";
import { endOfDay, isSuggestion, ownerZone, stillSuggestion } from "../recordRows.ts";
import { homeCurrency } from "../companyProfile.ts";
import { defineList, listDef, PRESETS, presetDefinition } from "../registers.ts";
import {
  accountLabel,
  bankStates,
  ensureBankList,
  originKeyOf,
  rowFields,
  rowFingerprints,
  rowTitle,
} from "./bankList.ts";
import { changeSelection, decisionsOf, reviewCard, rowsOf } from "./statementCard.ts";
import { SALARIES } from "./statementMatch.ts";
import {
  buildReview,
  cardState,
  encodeSelection,
  expenseCategories,
  heldRows,
  invoiceSeen,
  reviewOf,
  selectionOf,
  statementRow,
  storeReview,
  updateCard,
  withCompanyWithheldTax,
} from "./statementReview.ts";
import type { Review } from "./statementCard.ts";
import type { StatementRow } from "./statementTable.ts";

/**
 * The owner's confirm on a review card, applied by Kin: exactly the set the card showed, once.
 * Payments go through the same path as Record payment, expenses through the entry writes every
 * change takes, each with its bank row linked. Undo takes back what one statement applied, row by
 * row; a row it can't take back keeps its entries, and no confirm records that row again.
 */

const isChatError = Schema.is(KinChatError);
// Builds from before selections were kept send no revision; they can't confirm what they show.
const outdated = new KinChatError({
  reason: "invalid_state",
  message: "Update the app to confirm this statement.",
});
const invalid = (message: string) => new KinChatError({ reason: "invalid_state", message });
const changed = new KinChatError({
  reason: "conflict",
  message:
    "Something changed since this card was made, so nothing was applied. Ask Avalon Flow to read the statement again.",
});
/** What moved on one entry since its card was made, in the words Confirm refuses with. */
const changedOn = (what: string) =>
  new KinChatError({
    reason: "conflict",
    message: `Nothing was applied: ${what} since this card was made. Ask Avalon Flow to read the statement again.`,
  });
const Prior = Schema.Struct({
  bank: Schema.Struct({ state: Schema.String, category: Schema.NullOr(Schema.String) }),
  expense: Schema.optional(
    Schema.Struct({
      state: Schema.String,
      dateAt: Schema.NullOr(Schema.Number),
      dateAllDay: Schema.Boolean,
      paidWith: Schema.NullOr(Schema.String),
    }),
  ),
  /** A payment recorded before this statement that its line was matched to (`paymentSourceColumns`). */
  matched: Schema.optional(Schema.String),
  /** A partner's expense this line paid back: its reimbursement and day before. */
  repaid: Schema.optional(
    Schema.Struct({
      reimbursement: Schema.NullOr(Schema.String),
      repaidOn: Schema.NullOr(Schema.String),
    }),
  ),
});
const PriorJson = Schema.fromJsonString(Prior);
const encodePrior = Schema.encodeEffect(PriorJson);
const decodePrior = Schema.decodeUnknownOption(PriorJson);
/** What a person may change on an entry after Kin applied it; undo leaves an entry so changed. */
const Snapshot = Schema.Struct({
  state: Schema.String,
  dateAt: Schema.NullOr(Schema.Number),
  amountMinor: Schema.NullOr(Schema.Number),
  paidWith: Schema.NullOr(Schema.String),
  notes: Schema.String,
  category: Schema.NullOr(Schema.String),
  // Optional: entries kept before these were snapshotted compare on the rest.
  reimbursement: Schema.optional(Schema.NullOr(Schema.String)),
  repaidOn: Schema.optional(Schema.NullOr(Schema.String)),
  fundedBy: Schema.optional(Schema.NullOr(Schema.String)),
  currency: Schema.optional(Schema.NullOr(Schema.String)),
});
const After = Schema.Struct({ bank: Snapshot, target: Schema.optional(Snapshot) });
const AfterJson = Schema.fromJsonString(After);
const encodeAfter = Schema.encodeEffect(AfterJson);
const decodeAfter = Schema.decodeUnknownOption(AfterJson);
const snapshot = (row: RecordRow): typeof Snapshot.Type => {
  const fields = parseFields(row.fieldsJson);
  return {
    state: row.state,
    dateAt: row.dateAt,
    amountMinor: row.amountMinor,
    paidWith: fieldText(fields, "paidWith"),
    notes: row.notes,
    category: row.category,
    reimbursement: fieldText(fields, "reimbursement"),
    repaidOn: fieldText(fields, "repaidOn"),
    fundedBy: fieldText(fields, "fundedBy"),
    currency: row.currency,
  };
};
/** Whether an entry is as Kin left it, on what was snapshotted; none kept counts as unchanged. */
const asLeft = (row: RecordRow, kept: typeof Snapshot.Type | undefined) => {
  if (kept === undefined) return true;
  const now: Record<string, unknown> = snapshot(row);
  return Object.entries(kept).every(([key, value]) => now[key] === value);
};

/** The stored review, read for the owner on the card they act on. */
const ownersReview = Effect.fn("KinStatements.ownersReview")(function* (
  input: { readonly orgId: KinOrgId; readonly statementId: string; readonly hash: string },
  personId: KinPersonId,
  what: string,
) {
  const stored = yield* statementRow(input.orgId, input.statementId);
  if (stored === undefined)
    return yield* new KinChatError({ reason: "not_found", message: "No such statement." });
  const agentOwner = yield* ownerOf(input.orgId, stored.agentId);
  if (!(yield* mayActForAgentOwner(input.orgId, personId, agentOwner)))
    return yield* new KinChatError({
      reason: "not_allowed",
      message: `Only this agent's owner can ${what}.`,
    });
  const review = stored.reviewJson === null ? undefined : reviewOf(stored.reviewJson);
  if (stored.status !== "read" || review === undefined || stored.reviewHash !== input.hash)
    return yield* changed;
  return { stored, review: yield* withCompanyWithheldTax(input.orgId, review) };
});

type Action =
  | "payment"
  | "tds"
  | "expense_paid"
  | "expense_linked"
  | "expense_new"
  | "transfer"
  | "ignore";

/** A read's rows as the file gave them: two cards of the same file read the same. */
const contentOf = (statement: Review["statement"]) =>
  JSON.stringify([
    statement.currency,
    statement.rows.map((row) => [
      row.date,
      row.amountMinor,
      row.direction,
      row.description,
      row.reference,
      row.balanceMinor,
    ]),
  ]);

/**
 * Bank rows another statement of the very same rows already recorded, by row: the same file sent
 * twice, whose account Kin couldn't identify, is still one file. Different files never match.
 */
const twinRows = Effect.fn("KinStatements.twinRows")(function* (
  orgId: KinOrgId,
  statementId: string,
  statement: Review["statement"],
) {
  const sql = yield* SqlClient.SqlClient;
  const content = contentOf(statement);
  const others = yield* sql<{ statementId: string; json: string }>`SELECT
      s.statement_id AS "statementId", s.review_json AS json FROM kin_bank_statements s
    WHERE s.org_id = ${orgId} AND s.statement_id <> ${statementId} AND s.review_json IS NOT NULL
      AND EXISTS (SELECT 1 FROM kin_bank_statement_entries e
        WHERE e.org_id = s.org_id AND e.statement_id = s.statement_id)
    ORDER BY s.read_at DESC, s.statement_id LIMIT 200`;
  const twin = others.find((one) => {
    const read = reviewOf(one.json);
    return read !== undefined && contentOf(read.statement) === content;
  });
  if (twin === undefined) return new Map<number, { recordId: string; key: string }>();
  const rows = yield* sql<{ row: number; recordId: string; key: string }>`SELECT DISTINCT
      e.row_index AS row, r.record_id AS "recordId", r.key FROM kin_bank_statement_entries e
    JOIN kin_records r ON r.org_id = e.org_id AND r.record_id = e.bank_record_id
    WHERE e.org_id = ${orgId} AND e.statement_id = ${twin.statementId} ORDER BY e.row_index`;
  return new Map(rows.map((one) => [one.row, { recordId: one.recordId, key: one.key }]));
});

const ownerOf = Effect.fn("KinStatements.applyOwner")(function* (orgId: KinOrgId, agentId: string) {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{
    personId: KinPersonId;
  }>`SELECT owner_person_id AS "personId" FROM kin_agents
    WHERE org_id = ${orgId} AND agent_id = ${agentId}`;
  return row?.personId;
});

/** How a debit was paid, in the Expenses list's own choice. */
const paidWith = (choices: ReadonlyArray<string> | undefined, kind: "account" | "card") =>
  choices?.find((one) => one.toLowerCase() === (kind === "card" ? "card" : "bank"));

export const applyStatement = Effect.fn("KinStatements.apply")(function* (
  input: KinStatementApplyInput & { readonly personId: KinPersonId; readonly now: number },
) {
  const sql = yield* SqlClient.SqlClient;
  const records = yield* KinRecords;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const { stored, review } = yield* ownersReview(
        input,
        input.personId,
        "confirm this statement",
      );
      if (stored.appliedAt !== null)
        return yield* new KinChatError({
          reason: "widget_changed",
          message: "This statement was already applied.",
        });
      if (!(yield* KinShell.sectionOnFor(input.orgId, "money")))
        return yield* invalid(
          "Money is turned off for this company, so nothing was applied. Turn it on in Settings › Sections and confirm again.",
        );
      if (input.revision === undefined) return yield* outdated;
      const selection = selectionOf(stored, review);
      if (selection.revision !== input.revision)
        return yield* new KinChatError({
          reason: "conflict",
          message:
            "The card changed since you looked at it, so nothing was applied. Check it and confirm again.",
        });
      const { statement, withheldTax } = review;
      if (statement.currencyChoice !== undefined)
        return yield* invalid(
          "Pick this statement's currency on its card first; nothing was applied.",
        );
      const currency = statement.currency;
      const zone = yield* ownerZone(input.orgId);
      const categories = yield* expenseCategories(input.orgId);
      const held = yield* heldRows(input.orgId, input.statementId);
      const decisions = decisionsOf(review, selection, held);
      // One entry answers one row: two rows naming one entry is refused before anything is written.
      const claimed = new Map<string, number>();
      for (const decision of decisions) {
        if (decision.option === undefined) continue;
        const candidate = review.matches.get(decision.row)?.candidates[decision.option];
        if (candidate === undefined) return yield* changed;
        const first = claimed.get(candidate.recordId);
        if (first !== undefined)
          return yield* invalid(
            `${candidate.key} is matched to two rows (${statement.rows[first]!.date} and ${statement.rows[decision.row]!.date}); one entry answers one row. Pick another for one of them. Nothing was applied.`,
          );
        claimed.set(candidate.recordId, decision.row);
      }

      const writer: Writer = {
        actor: { _tag: "person", personId: input.personId },
        via: "owner",
        chatId: KinChatId.make(stored.chatId),
        askedBy: input.personId,
      };
      const def = yield* ensureBankList(input.orgId, input.now);
      const states = bankStates(def);
      if (
        decisions.some((one) => one.action?.action === "expense") &&
        (yield* listDef(input.orgId, "expenses")) === undefined
      )
        yield* defineList(
          input.orgId,
          {
            _tag: "new",
            id: "expenses",
            ...PRESETS.expenses,
            definition: presetDefinition("expenses", yield* homeCurrency(input.orgId)),
          },
          input.now,
        );
      const before = yield* listDef(input.orgId, "expenses");
      // A list made before salaries had a category gains it the first time one is confirmed.
      if (
        before !== undefined &&
        !before.categories.includes(SALARIES) &&
        decisions.some(
          (one) => one.action?.action === "expense" && one.action.category === SALARIES,
        )
      )
        yield* defineList(
          input.orgId,
          {
            _tag: "extend",
            id: "expenses",
            fields: [],
            categories: [SALARIES],
            choices: {},
            stateLabels: {},
          },
          input.now,
        );
      const expenses = yield* listDef(input.orgId, "expenses");
      const paidWithChoice = paidWith(
        expenses?.fields.find((one) => one.key === "paidWith")?.choices,
        statement.kind,
      );
      const label = accountLabel(statement);
      const fingerprints = rowFingerprints(statement, input.statementId);
      // An undone confirm's payments stay as void lines, so each undo starts a generation of keys.
      const retryKey = (index: number, what: string) =>
        `statement:${input.statementId}:g${stored.generation}:${index}:${what}`;
      // A retry key's payment or entry taken back since means this isn't the confirm it was.
      const live = <A, E, R>(write: Effect.Effect<A, E, R>) =>
        write.pipe(
          Effect.catchIf(
            (error) => isChatError(error) && error.reason === "conflict",
            () => Effect.fail(changed),
          ),
        );
      const livePayment = Effect.fn("KinStatements.livePayment")(function* (paymentId: string) {
        const [payment] = yield* sql<{ voidedAt: number | null }>`SELECT voided_at AS "voidedAt"
          FROM kin_record_payments WHERE org_id = ${input.orgId} AND payment_id = ${paymentId}`;
        if (payment === undefined || payment.voidedAt !== null) return yield* changed;
        return paymentId;
      });
      // Recheck before filing rows so existing debits still have first claim on the marks.
      const currentRepayments = decisions.some(
        ({ row, option }) =>
          option !== undefined && review.matches.get(row)?.candidates[option]?.alreadyRepaid,
      )
        ? yield* buildReview(
            input.orgId,
            statement,
            review.format,
            review.source,
            input.statementId,
          )
        : undefined;

      // Every row is saved, so what is left for later is there to see in Bank transactions.
      const bankRows = new Map<number, { readonly recordId: string; readonly key: string }>();
      // A row saved since this card was read (another card of the same rows, confirmed first) is
      // that row, whatever state its confirm left it in.
      const origins = statement.rows.map((row) => originKeyOf(fingerprints[row.index]!));
      const saved = new Map<string, { readonly recordId: string; readonly key: string }>();
      const twins = yield* twinRows(input.orgId, input.statementId, statement);
      for (let at = 0; at < origins.length; at += 500)
        for (const one of yield* sql<{ recordId: string; key: string; originKey: string }>`
          SELECT record_id AS "recordId", key, origin_key AS "originKey" FROM kin_records
          WHERE org_id = ${input.orgId} AND register_id = ${def.id}
            AND origin_key IN ${sql.in(origins.slice(at, at + 500))}`)
          saved.set(one.originKey, one);
      for (const row of statement.rows) {
        const known = review.known.get(row.index);
        if (known !== undefined) {
          const still = yield* records.getById(input.orgId, known.recordId);
          if (still === undefined) return yield* changed;
          bankRows.set(row.index, { recordId: still.recordId, key: still.key });
          continue;
        }
        const already = saved.get(origins[row.index]!) ?? twins.get(row.index);
        if (already !== undefined) {
          bankRows.set(row.index, already);
          continue;
        }
        const title = rowTitle(row);
        const { row: made } = yield* live(
          records.create(input.orgId, writer, {
            list: def.id,
            originKey: origins[row.index]!,
            title,
            owner: { _tag: "person", personId: input.personId },
            state: states.open,
            amount: { minor: row.amountMinor, currency },
            dateAt: endOfDay(row.date, zone),
            dateAllDay: true,
            fields: rowFields(def, statement, row),
            ...(title === row.description ? {} : { notes: row.description }),
            sensitive: true,
            confirmed: true,
          }),
        );
        bankRows.set(row.index, { recordId: made.recordId, key: made.key });
      }
      // A row another statement's confirm already applied (two cards of one account, both open)
      // is shown as recorded and left as it is: one bank row is answered once.
      const elsewhere = new Set<number>();
      const recordIds = [...new Set([...bankRows.values()].map((one) => one.recordId))];
      for (let at = 0; at < recordIds.length; at += 500) {
        const taken = new Set(
          (yield* sql<{ id: string }>`SELECT DISTINCT bank_record_id AS id
            FROM kin_bank_statement_entries WHERE org_id = ${input.orgId}
              AND statement_id <> ${input.statementId}
              AND bank_record_id IN ${sql.in(recordIds.slice(at, at + 500))}`).map((one) => one.id),
        );
        for (const [index, bank] of bankRows) if (taken.has(bank.recordId)) elsewhere.add(index);
      }
      const applying = decisions.filter((one) => !elsewhere.has(one.row));

      let seq =
        (yield* sql<{ seq: number | null }>`SELECT MAX(seq) AS seq FROM kin_bank_statement_entries
        WHERE org_id = ${input.orgId} AND statement_id = ${input.statementId}`)[0]?.seq ?? 0;
      const entry = Effect.fn("KinStatements.entry")(function* (
        row: StatementRow,
        action: Action,
        target: string | null,
        paymentId: string | null,
        prior: typeof Prior.Type,
      ) {
        seq += 1;
        const bank = yield* records.getById(input.orgId, bankRows.get(row.index)!.recordId);
        const made = target === null ? undefined : yield* records.getById(input.orgId, target);
        const after =
          bank === undefined
            ? null
            : yield* encodeAfter({
                bank: snapshot(bank),
                ...(made === undefined ? {} : { target: snapshot(made) }),
              });
        yield* sql`INSERT INTO kin_bank_statement_entries (org_id, statement_id, seq, row_index,
            bank_record_id, action, target_record_id, payment_id, prior_json, after_json)
          VALUES (${input.orgId}, ${input.statementId}, ${seq}, ${row.index},
            ${bankRows.get(row.index)!.recordId}, ${action}, ${target}, ${paymentId},
            ${yield* encodePrior(prior)}, ${after})`;
      });
      const settleBank = Effect.fn("KinStatements.settleBank")(function* (
        row: StatementRow,
        state: KinRecordState,
        category: string,
      ) {
        const bank = (yield* records.getById(input.orgId, bankRows.get(row.index)!.recordId))!;
        const prior = { state: bank.state, category: bank.category };
        yield* records.update(input.orgId, writer, bank.key, {
          state,
          ...(def.categories.includes(category) ? { category } : {}),
        });
        return prior;
      });
      const linkBoth = Effect.fn("KinStatements.linkBoth")(function* (
        row: StatementRow,
        targetId: string,
        targetKey: string,
      ) {
        const bank = bankRows.get(row.index)!;
        yield* records.link(input.orgId, writer, targetId, {
          kind: "record",
          target: bank.recordId,
          relation: "evidence",
          label: `${label} · ${row.date} · ${bank.key}`,
        });
        yield* records.link(input.orgId, writer, bank.recordId, {
          kind: "record",
          target: targetId,
          relation: "relates",
          label: targetKey,
        });
      });
      const tally = {
        payments: 0,
        recorded: 0,
        tds: 0,
        paid: 0,
        linked: 0,
        repaid: 0,
        created: 0,
        transfers: 0,
        ignored: 0,
      };
      const note = (row: StatementRow) =>
        `${label}, ${row.date}${row.reference === null ? "" : `, ref ${row.reference}`}`.slice(
          0,
          500,
        );

      for (const decision of applying) {
        const index = decision.row;
        const row = statement.rows[index]!;
        const match = review.matches.get(index)!;
        if (decision.option !== undefined) {
          const candidate = match.candidates[decision.option]!;
          const targetRow = yield* records.getById(input.orgId, candidate.recordId);
          if (targetRow === undefined) return yield* changed;
          // A suggestion's line applies nothing: not its payment, not its bill, until it is kept.
          if (isSuggestion(targetRow)) return yield* invalid(stillSuggestion(targetRow.key));
          if (candidate.repays !== undefined) {
            const alreadyRepaid = candidate.alreadyRepaid === true;
            const repayments: Array<RecordRow> = [];
            for (const one of candidate.repays) {
              const expense = yield* records.getById(input.orgId, one.recordId);
              if (expense === undefined) return yield* changed;
              if (isSuggestion(expense)) return yield* invalid(stillSuggestion(expense.key));
              const funding = fundingOf(parseFields(expense.fieldsJson));
              if (
                expense.state !== "done" ||
                funding.by !== "partner" ||
                funding.state !== (alreadyRepaid ? "repaid" : "owed")
              )
                return yield* changed;
              const day = dayIn(expense.dateAt ?? expense.createdAt, zone);
              if (day > row.date)
                return yield* changedOn(`${expense.key} is dated after this bank line`);
              if (
                one.by !== undefined &&
                (funding.personId ?? `address:${funding.unmatched}`) !== one.by
              )
                return yield* changedOn(`someone else paid ${expense.key}`);
              if (expense.currency !== currency || expense.amountMinor !== one.amountMinor)
                return yield* changedOn(`the amount of ${expense.key} changed`);
              if (one.day !== undefined && day !== one.day)
                return yield* changedOn(`the date of ${expense.key} changed`);
              if (one.rev === undefined || expense.rev !== one.rev)
                return yield* changedOn(`${expense.key} was edited`);
              repayments.push(expense);
            }
            const signed = BigInt(row.direction === "debit" ? row.amountMinor : -row.amountMinor);
            if (repayments.reduce((sum, one) => sum + BigInt(one.amountMinor!), 0n) !== signed)
              return yield* changed;
            if (alreadyRepaid) {
              const current = currentRepayments?.matches.get(index)?.candidates[0];
              const filed =
                review.known.get(index) ?? saved.get(origins[index]!) ?? twins.get(index);
              if (
                current?.alreadyRepaid !== true ||
                currentRepayments?.known.get(index)?.recordId !== filed?.recordId ||
                current.repays?.length !== repayments.length ||
                !current.repays.every((one, at) => one.recordId === repayments[at]!.recordId)
              )
                return yield* changed;
            }
            const prior = yield* settleBank(row, states.explained, "expense");
            for (const expense of repayments) {
              const fields = parseFields(expense.fieldsJson);
              const reimbursement = fieldText(fields, "reimbursement");
              const repaidOn = fieldText(fields, "repaidOn");
              if (!alreadyRepaid || repaidOn !== row.date)
                yield* records.update(input.orgId, writer, expense.key, {
                  fields: alreadyRepaid
                    ? { repaidOn: row.date }
                    : { reimbursement: "repaid", repaidOn: row.date },
                });
              yield* entry(row, "expense_linked", expense.recordId, null, {
                bank: prior,
                repaid: { reimbursement, repaidOn },
              });
              yield* linkBoth(row, expense.recordId, expense.key);
              if (alreadyRepaid) tally.linked += 1;
              else tally.repaid += 1;
            }
            continue;
          }
          if (candidate.kind === "invoice" && candidate.paymentId !== undefined) {
            yield* livePayment(candidate.paymentId);
            const prior = yield* settleBank(row, states.explained, "payment received");
            // The payment was there before this statement, so Undo leaves it be.
            yield* entry(row, "payment", candidate.recordId, null, {
              bank: prior,
              matched: candidate.paymentId,
            });
            tally.recorded += 1;
          } else if (candidate.kind === "invoice") {
            // Paid, taken back or re-priced since the read: the match may be the same money twice.
            if (
              candidate.seen !== undefined &&
              candidate.seen !== (yield* invoiceSeen(input.orgId, input.statementId, targetRow))
            )
              return yield* changed;
            const foreign =
              targetRow.currency !== null &&
              targetRow.currency !== currency &&
              row.foreign?.currency === targetRow.currency
                ? row.foreign
                : undefined;
            const bank = { minor: row.amountMinor, currency };
            const amount =
              foreign === undefined
                ? bank
                : { minor: foreign.amountMinor, currency: foreign.currency };
            const received = yield* live(
              records.pay(input.orgId, writer, targetRow.key, {
                amount,
                ...(foreign === undefined
                  ? {}
                  : { received: bank, rate: kinImpliedRate(amount, bank) }),
                paidOn: row.date,
                note: note(row),
                originKey: retryKey(index, "received"),
              }),
            );
            const prior = yield* settleBank(row, states.explained, "payment received");
            const paymentId = yield* livePayment(received.paymentId);
            yield* entry(row, "payment", candidate.recordId, paymentId, { bank: prior });
            tally.payments += 1;
            if (candidate.fit === "tds" && candidate.tdsMinor !== undefined) {
              const tds = yield* live(
                records.pay(input.orgId, writer, targetRow.key, {
                  amount: { minor: candidate.tdsMinor, currency },
                  paidOn: row.date,
                  note:
                    withheldTax === undefined
                      ? `Tax withheld by the client on ${row.date}`
                      : `${withheldTax} deducted by the client on ${row.date}`,
                  withheld: true,
                  originKey: retryKey(index, "tds"),
                }),
              );
              const tdsId = yield* livePayment(tds.paymentId);
              yield* entry(row, "tds", candidate.recordId, tdsId, { bank: prior });
              tally.tds += 1;
            }
          } else {
            const fields = parseFields(targetRow.fieldsJson);
            // A partner's own money never left this account, and an edited one may not be this line.
            if (fundingOf(fields).by !== "company")
              return yield* changedOn(`${targetRow.key} is now a partner's to be paid back`);
            if (candidate.rev !== undefined && targetRow.rev !== candidate.rev)
              return yield* changedOn(`${targetRow.key} was edited`);
            const priorExpense = {
              state: targetRow.state,
              dateAt: targetRow.dateAt,
              dateAllDay: targetRow.dateAllDay === 1,
              paidWith: typeof fields.paidWith === "string" ? fields.paidWith : null,
            };
            const open = targetRow.state === "open";
            if (open || (paidWithChoice !== undefined && priorExpense.paidWith === null))
              yield* records.update(input.orgId, writer, targetRow.key, {
                ...(open ? { state: "done" as const } : {}),
                ...(open && targetRow.dateAt === null
                  ? { dateAt: endOfDay(row.date, zone), dateAllDay: true }
                  : {}),
                ...(paidWithChoice === undefined || priorExpense.paidWith !== null
                  ? {}
                  : { fields: { paidWith: paidWithChoice } }),
              });
            const prior = yield* settleBank(row, states.explained, "expense");
            yield* entry(row, open ? "expense_paid" : "expense_linked", candidate.recordId, null, {
              bank: prior,
              expense: priorExpense,
            });
            if (open) tally.paid += 1;
            else tally.linked += 1;
          }
          yield* linkBoth(row, candidate.recordId, targetRow.key);
          continue;
        }
        const action = decision.action;
        if (action === undefined) return yield* changed;
        if (action.action === "expense") {
          if (row.direction !== "debit")
            return yield* invalid("Only money out can be recorded as an expense.");
          const vendor = action.vendor;
          const category =
            action.category !== undefined && categories.includes(action.category)
              ? action.category
              : undefined;
          const fields: Record<string, FieldValue> = {
            ...(vendor === undefined ? {} : { vendor }),
            ...(paidWithChoice === undefined ? {} : { paidWith: paidWithChoice }),
          };
          const { row: made } = yield* live(
            records.create(input.orgId, writer, {
              list: "expenses",
              originKey: retryKey(index, "expense"),
              title: rowTitle({ ...row, description: vendor ?? row.description }),
              owner: { _tag: "person", personId: input.personId },
              state: "done",
              amount: { minor: row.amountMinor, currency },
              dateAt: endOfDay(row.date, zone),
              dateAllDay: true,
              ...(category === undefined ? {} : { category }),
              fields,
              notes: `From ${label}: ${row.description}`.slice(0, 4_000),
              sensitive: true,
              confirmed: true,
            }),
          );
          if (made.state === "dropped") return yield* changed;
          const prior = yield* settleBank(row, states.explained, "expense");
          yield* entry(row, "expense_new", made.recordId, null, { bank: prior });
          yield* linkBoth(row, made.recordId, made.key);
          tally.created += 1;
        } else if (action.action === "transfer") {
          const prior = yield* settleBank(row, states.explained, "transfer");
          yield* entry(row, "transfer", null, null, { bank: prior });
          tally.transfers += 1;
        } else {
          const prior = yield* settleBank(row, states.ignored, "other");
          yield* entry(row, "ignore", null, null, { bank: prior });
          tally.ignored += 1;
        }
      }

      yield* sql`UPDATE kin_bank_statements SET applied_at = ${input.now}, applied_by = ${input.personId},
          undone_at = NULL
        WHERE org_id = ${input.orgId} AND statement_id = ${input.statementId}`;
      yield* (yield* KinRefreshObserver).touch(input.orgId, "moneyStatements");
      const kept = [...held.keys()].filter((row) => review.matches.has(row)).length;
      const unexplained = yield* unexplainedCount(
        input.orgId,
        [...bankRows.values()].map((one) => one.recordId),
        states.open,
      );
      const result = [
        ...(tally.payments === 0
          ? []
          : [
              `Recorded ${tally.payments} payment${tally.payments === 1 ? "" : "s"} on invoices${tally.tds === 0 ? "" : `, ${tally.tds} with ${withheldTax === undefined ? "tax withheld" : `${withheldTax} deducted`}`}.`,
            ]),
        ...(tally.recorded === 0
          ? []
          : [
              `Matched ${tally.recorded} row${tally.recorded === 1 ? "" : "s"} to payments already recorded.`,
            ]),
        ...(tally.paid === 0
          ? []
          : [
              `Marked ${tally.paid} expense${tally.paid === 1 ? "" : "s"} paid from this ${statement.kind === "card" ? "card" : "account"}.`,
            ]),
        ...(tally.linked === 0
          ? []
          : [
              `Linked ${tally.linked} paid expense${tally.linked === 1 ? "" : "s"} to their bank rows.`,
            ]),
        ...(tally.repaid === 0
          ? []
          : [
              `Marked ${tally.repaid} partner-paid expense${tally.repaid === 1 ? "" : "s"} repaid.`,
            ]),
        ...(tally.created === 0
          ? []
          : [`Added ${tally.created} new expense${tally.created === 1 ? "" : "s"}.`]),
        ...(tally.transfers + tally.ignored === 0
          ? []
          : [
              [
                ...(tally.transfers === 0
                  ? []
                  : [
                      `${tally.transfers} marked as ${tally.transfers === 1 ? "a transfer" : "transfers"}`,
                    ]),
                ...(tally.ignored === 0 ? [] : [`${tally.ignored} ignored`]),
              ].join(", ") + ".",
            ]),
        ...(elsewhere.size === 0
          ? []
          : [
              `${elsewhere.size} row${elsewhere.size === 1 ? " was" : "s were"} already recorded from another statement and left as ${elsewhere.size === 1 ? "it was" : "they were"}.`,
            ]),
        ...(kept === 0
          ? []
          : [
              `${kept} row${kept === 1 ? " was" : "s were"} already recorded from this statement and left as ${kept === 1 ? "it was" : "they were"}.`,
            ]),
        unexplained === 0
          ? "Every row of this statement is explained."
          : `${unexplained} row${unexplained === 1 ? "" : "s"} left for later in Bank transactions, as Unexplained.`,
        ...(held.size === 0
          ? []
          : [
              `Undo takes back all ${held.size + applying.length} rows this statement recorded: ${held.size} from the earlier confirm and ${applying.length} from this one.`,
            ]),
      ];
      const card =
        elsewhere.size === 0
          ? ((yield* cardState(input.orgId, stored.reviewWidgetId)) ??
            reviewCard(input.statementId, review, categories, selection, held))
          : reviewCard(
              input.statementId,
              review,
              categories,
              selection,
              held,
              new Map(
                [...elsewhere].map((row) => [row, "Already recorded from another statement"]),
              ),
            );
      const next = {
        ...card,
        status: "applied" as const,
        result,
        unexplained,
      } satisfies KinStatementReviewCard;
      if (stored.reviewWidgetId !== null)
        yield* updateCard(input.orgId, stored.reviewWidgetId, next, true);
      return { card: next };
    }),
  );
});

const unexplainedCount = Effect.fn("KinStatements.unexplained")(function* (
  orgId: KinOrgId,
  recordIds: ReadonlyArray<string>,
  open: KinRecordState,
) {
  if (recordIds.length === 0) return 0;
  const sql = yield* SqlClient.SqlClient;
  let count = 0;
  for (let at = 0; at < recordIds.length; at += 500) {
    const [row] = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM kin_records
      WHERE org_id = ${orgId} AND record_id IN ${sql.in(recordIds.slice(at, at + 500))} AND state = ${open}`;
    count += row?.n ?? 0;
  }
  return count;
});

/**
 * Takes back what this statement applied, newest first; its rows stay, Unexplained again. A row
 * whose entry a person changed since, or whose payment has a receipt, is kept whole, all its
 * entries with it, and the card says so; a later undo takes it back once nothing holds it.
 */
export const undoStatement = Effect.fn("KinStatements.undo")(function* (input: {
  readonly orgId: KinOrgId;
  readonly statementId: string;
  readonly personId: KinPersonId;
  readonly now: number;
}) {
  const sql = yield* SqlClient.SqlClient;
  const records = yield* KinRecords;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const stored = yield* statementRow(input.orgId, input.statementId);
      if (stored === undefined)
        return yield* new KinChatError({ reason: "not_found", message: "No such statement." });
      const agentOwner = yield* ownerOf(input.orgId, stored.agentId);
      if (
        agentOwner === undefined ||
        !(yield* mayActForAgentOwner(input.orgId, input.personId, agentOwner))
      )
        return yield* new KinChatError({
          reason: "not_allowed",
          message: "Only this agent's owner can undo this statement.",
        });
      const writer: Writer = {
        actor: { _tag: "person", personId: input.personId },
        via: "owner",
        chatId: KinChatId.make(stored.chatId),
        askedBy: input.personId,
      };
      const entries = yield* sql<{
        seq: number;
        row: number;
        bankRecordId: string;
        action: Action;
        target: string | null;
        paymentId: string | null;
        prior: string | null;
        after: string | null;
      }>`SELECT seq, row_index AS row, bank_record_id AS "bankRecordId", action,
          target_record_id AS target, payment_id AS "paymentId", prior_json AS prior,
          after_json AS after
        FROM kin_bank_statement_entries WHERE org_id = ${input.orgId} AND statement_id = ${input.statementId}
        ORDER BY seq DESC`;
      if (stored.appliedAt === null && entries.length === 0)
        return yield* invalid("Nothing from this statement is applied.");
      const paymentIds = entries.flatMap((one) => (one.paymentId === null ? [] : [one.paymentId]));
      const receipts: Array<{ payment: string; key: string; number: string | null }> = [];
      for (let at = 0; at < paymentIds.length; at += 500)
        receipts.push(
          ...(yield* sql<{ payment: string; key: string; number: string | null }>`
            SELECT json_extract(r.fields_json, '$.payment') AS payment, r.key, n.number
            FROM kin_records r
            LEFT JOIN kin_issued_numbers n ON n.org_id = r.org_id AND n.record_id = r.record_id
            WHERE r.org_id = ${input.orgId} AND r.register_id = 'receipts' AND r.state <> 'dropped'
              AND json_extract(r.fields_json, '$.payment') IN ${sql.in(paymentIds.slice(at, at + 500))}
            ORDER BY r.key`),
        );
      const receiptOf = (paymentId: string | null) =>
        receipts.find((one) => one.payment === paymentId);
      const targets = new Map<string, RecordRow | undefined>();
      for (const id of new Set(entries.flatMap((one) => (one.target === null ? [] : [one.target]))))
        targets.set(id, yield* records.getById(input.orgId, id));

      // Which rows stay whole, and why: a receipt on its payment, or an entry a person changed.
      const receipted = new Map<number, string>();
      const changed = new Map<number, string>();
      for (const entry of entries) {
        const target = entry.target === null ? undefined : targets.get(entry.target);
        if (target === undefined) continue;
        const receipt =
          entry.action === "payment" || entry.action === "tds"
            ? receiptOf(entry.paymentId)
            : undefined;
        if (receipt !== undefined)
          receipted.set(
            entry.row,
            `The payment on ${target.key} stays: receipt ${receipt.number ?? receipt.key} was issued for it. Void that receipt, then undo again to take it back.`,
          );
        else if (entry.action.startsWith("expense")) {
          const after =
            entry.after === null ? undefined : Option.getOrUndefined(decodeAfter(entry.after));
          if (!asLeft(target, after?.target)) changed.set(entry.row, target.key);
        }
      }
      const keptRows = new Set([...receipted.keys(), ...changed.keys()]);

      const tally = { payments: 0, expenses: 0, others: 0 };
      // Unbound first: a repaid expense its entry binds refuses the very edits undo makes.
      const reversed = entries.filter((one) => !keptRows.has(one.row)).map((one) => one.seq);
      for (let at = 0; at < reversed.length; at += 500)
        yield* sql`DELETE FROM kin_bank_statement_entries WHERE org_id = ${input.orgId}
          AND statement_id = ${input.statementId} AND seq IN ${sql.in(reversed.slice(at, at + 500))}`;
      for (const entry of entries) {
        if (keptRows.has(entry.row)) continue;
        const prior =
          entry.prior === null ? undefined : Option.getOrUndefined(decodePrior(entry.prior));
        const target = entry.target === null ? undefined : targets.get(entry.target);
        if ((entry.action === "payment" || entry.action === "tds") && entry.paymentId !== null) {
          if (target !== undefined)
            yield* records.voidPayment(input.orgId, writer, target.key, entry.paymentId);
          if (entry.action === "payment") tally.payments += 1;
        } else if (entry.action.startsWith("expense")) {
          if (target !== undefined) {
            // A row whose expense was changed since (`asLeft`) is kept whole, above.
            if (prior?.repaid !== undefined)
              yield* records.update(input.orgId, writer, target.key, {
                fields: {
                  reimbursement: prior.repaid.reimbursement,
                  repaidOn: prior.repaid.repaidOn,
                },
              });
            else if (entry.action === "expense_paid" && prior?.expense !== undefined)
              yield* records.update(input.orgId, writer, target.key, {
                state: prior.expense.state as KinRecordState,
                dateAt: prior.expense.dateAt,
                dateAllDay: prior.expense.dateAllDay,
                fields: { paidWith: prior.expense.paidWith },
              });
            else if (entry.action === "expense_linked" && prior?.expense?.paidWith === null)
              yield* records.update(input.orgId, writer, target.key, {
                fields: { paidWith: null },
              });
            else if (entry.action === "expense_new" && target.state !== "dropped")
              yield* records.update(input.orgId, writer, target.key, { state: "dropped" });
          }
          tally.expenses += 1;
        } else tally.others += 1;
        if (entry.target !== null)
          yield* sql`DELETE FROM kin_record_links WHERE org_id = ${input.orgId} AND kind = 'record'
            AND ((record_id = ${entry.target} AND target = ${entry.bankRecordId})
              OR (record_id = ${entry.bankRecordId} AND target = ${entry.target}))`;
      }
      // Each bank row back to its state before this statement, unless it was changed since.
      const left: Array<string> = [];
      const back = entries.filter((one) => !keptRows.has(one.row));
      for (const bankRecordId of new Set(back.map((one) => one.bankRecordId))) {
        const mine = back.filter((one) => one.bankRecordId === bankRecordId);
        const first = Option.getOrUndefined(decodePrior(mine.at(-1)?.prior ?? ""));
        const latest = Option.getOrUndefined(decodeAfter(mine[0]?.after ?? ""));
        const bank = yield* records.getById(input.orgId, bankRecordId);
        if (bank === undefined || first === undefined) continue;
        if (!asLeft(bank, latest?.bank)) {
          left.push(bank.key);
          continue;
        }
        yield* records.update(input.orgId, writer, bank.key, {
          state: first.bank.state as KinRecordState,
          category: first.bank.category,
        });
      }
      // Only what was taken back stopped being recorded: a kept row's entries stay for a later undo.
      yield* sql`UPDATE kin_bank_statements SET applied_at = NULL, applied_by = NULL,
          undone_at = ${input.now}, generation = generation + 1
        WHERE org_id = ${input.orgId} AND statement_id = ${input.statementId}`;
      yield* (yield* KinRefreshObserver).touch(input.orgId, "moneyStatements");
      const read = stored.reviewJson === null ? undefined : reviewOf(stored.reviewJson);
      // Expenses put back as the card saw them carry the revision this undo left, so the card
      // confirms again; Confirm still refuses one anybody else changed since.
      const restored = new Map<string, number>();
      for (const entry of back)
        if (entry.action.startsWith("expense") && entry.target !== null) {
          const now = yield* records.getById(input.orgId, entry.target);
          if (now !== undefined) restored.set(now.recordId, now.rev);
        }
      const review =
        read === undefined || restored.size === 0
          ? read
          : {
              ...read,
              matches: new Map(
                [...read.matches].map(([index, match]) => [
                  index,
                  {
                    ...match,
                    candidates: match.candidates.map((one) => ({
                      ...one,
                      ...(one.rev !== undefined && restored.has(one.recordId)
                        ? { rev: restored.get(one.recordId)! }
                        : {}),
                      ...(one.repays === undefined
                        ? {}
                        : {
                            repays: one.repays.map((each) =>
                              restored.has(each.recordId)
                                ? { ...each, rev: restored.get(each.recordId)! }
                                : each,
                            ),
                          }),
                    })),
                  },
                ]),
              ),
            };
      if (review !== read && review !== undefined)
        yield* sql`UPDATE kin_bank_statements SET review_json = ${yield* storeReview(review)}
          WHERE org_id = ${input.orgId} AND statement_id = ${input.statementId}`;
      const categories = yield* expenseCategories(input.orgId);
      const held = yield* heldRows(input.orgId, input.statementId);
      const card =
        review === undefined
          ? yield* cardState(input.orgId, stored.reviewWidgetId)
          : reviewCard(
              input.statementId,
              yield* withCompanyWithheldTax(input.orgId, review),
              categories,
              selectionOf(stored, review),
              held,
            );
      if (card === undefined) return yield* invalid("This statement can no longer be read.");
      const { result: _result, unexplained: _unexplained, ...rest } = card;
      const rows = new Set(back.map((one) => one.row)).size;
      const plural = (count: number, one: string, many = `${one}s`) =>
        `${count} ${count === 1 ? one : many}`;
      const what = [
        ...(tally.payments === 0 ? [] : [plural(tally.payments, "payment")]),
        ...(tally.expenses === 0 ? [] : [plural(tally.expenses, "expense")]),
        ...(tally.others === 0
          ? []
          : [plural(tally.others, "transfer or ignored row", "transfers or ignored rows")]),
      ];
      const shown = [...new Set([...changed.values(), ...left])];
      const next = {
        ...rest,
        status: "undone" as const,
        result: [
          rows === 0 && keptRows.size === 0
            ? "Undone: it had made no changes. Confirm again to apply it."
            : rows === 0
              ? "Nothing was taken back."
              : `Undone: ${plural(rows, "row")} taken back (${what.join(", ")}).`,
          ...(keptRows.size === 0
            ? []
            : [
                `${plural(keptRows.size, "row")} stay${keptRows.size === 1 ? "s" : ""} recorded and show${keptRows.size === 1 ? "s" : ""} as Already recorded; Confirm won't record ${keptRows.size === 1 ? "it" : "them"} again.`,
              ]),
          ...(shown.length === 0
            ? []
            : [
                `${shown.length} left as you changed ${shown.length === 1 ? "it" : "them"}: ${shown.slice(0, 8).join(", ")}${shown.length > 8 ? ", …" : ""}.`,
              ]),
          ...[...receipted.values()].slice(0, 5),
          ...(rows === 0 ? [] : ["Confirm again to apply the rows taken back."]),
        ].map((line) => line.slice(0, 300)),
      } satisfies KinStatementReviewCard;
      if (stored.reviewWidgetId !== null)
        yield* updateCard(input.orgId, stored.reviewWidgetId, next, false, [agentOwner]);
      return { card: next };
    }),
  );
});

/** One change to the owner's selection on a review card, kept on the server for that review. */
export const selectRows = Effect.fn("KinStatements.select")(function* (
  input: KinStatementSelectInput & { readonly personId: KinPersonId },
) {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const { stored, review } = yield* ownersReview(input, input.personId, "change this card");
      if (stored.appliedAt !== null)
        return yield* new KinChatError({
          reason: "widget_changed",
          message: "This statement was already applied.",
        });
      const held = yield* heldRows(input.orgId, input.statementId);
      const next = changeSelection(review, selectionOf(stored, review), input.change, held);
      if (typeof next === "string") return yield* invalid(next);
      yield* sql`UPDATE kin_bank_statements SET selection_json = ${yield* encodeSelection(next)}
        WHERE org_id = ${input.orgId} AND statement_id = ${input.statementId}`;
      const fresh = reviewCard(
        input.statementId,
        review,
        yield* expenseCategories(input.orgId),
        next,
        held,
      );
      const shown = yield* cardState(input.orgId, stored.reviewWidgetId);
      // An undone card keeps what undo said until it is confirmed again.
      const card = {
        ...fresh,
        ...(shown?.status === "undone" ? { status: "undone" as const } : {}),
        ...(shown?.result === undefined || shown.status !== "undone"
          ? {}
          : { result: shown.result }),
      } satisfies KinStatementReviewCard;
      if (stored.reviewWidgetId !== null)
        yield* updateCard(input.orgId, stored.reviewWidgetId, card, false);
      return { card };
    }),
  );
});

/** More of one section's rows than its card carries, for the owner. */
export const statementRows = Effect.fn("KinStatements.rows")(function* (
  input: KinStatementRowsInput & { readonly personId: KinPersonId },
) {
  const { review } = yield* ownersReview(input, input.personId, "read this card");
  return rowsOf(
    review,
    input.section,
    input.offset,
    input.limit,
    yield* heldRows(input.orgId, input.statementId),
  );
});
