import { assert, it } from "@effect/vitest";
import { decodeKinAskBlocks, KinChoiceCardState, type KinWidget } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { DAY_MS } from "../durations.ts";
import * as CreditNotes from "../gendocs/creditNotes.ts";
import { KinEventQueue } from "../lead/KinEventQueue.ts";
import { markOutside } from "../lead/OutsideContent.ts";
import { closeSubject } from "../open/closeSubject.ts";
import { openAskLines } from "../questions/KinAsks.ts";
import {
  askTurn,
  layer,
  meera,
  orgId,
  rhea,
  seed,
  started,
  zoya,
} from "../questions/KinAsks.testkit.ts";
import { proposeMoney } from "./moneyPropose.ts";
import { defineList, proposalFor } from "./registers.ts";
import { turnSensitive } from "./sensitiveReads.ts";
import { ensureBankList } from "./statements/bankList.ts";

const decode = Schema.decodeUnknownSync(KinChoiceCardState);

it.effect("a bank payment proposal is protected, Kin-written, and only records once", () =>
  Effect.gen(function* () {
    const { direct, chat, records, sql } = yield* seed();
    const writer = {
      actor: { _tag: "person", personId: rhea.personId },
      askedBy: rhea.personId,
      via: "owner",
    } as const;
    const owner = { _tag: "person", personId: rhea.personId } as const;
    const { row: client } = yield* records.create(orgId, writer, {
      list: "clients",
      title: "Juniper Cold Chain",
      owner,
      originKey: "client",
    });
    yield* defineList(orgId, yield* proposalFor(orgId, { template: "invoices" }), started);
    const { row: invoice } = yield* records.create(orgId, writer, {
      list: "invoices",
      title: "Shipment audit",
      owner,
      partyId: client.recordId,
      amount: { minor: 400_00, currency: "INR" },
      originKey: "invoice",
    });
    yield* sql`UPDATE kin_records SET state = 'waiting', date_at = ${started - 10 * DAY_MS},
      fields_json = json_set(fields_json, '$.number', 'TID-1')
      WHERE org_id = ${orgId} AND record_id = ${invoice.recordId}`;
    const bankList = yield* ensureBankList(orgId, started);
    const { row: credit } = yield* records.create(
      orgId,
      { actor: { _tag: "system" }, via: "owner" },
      {
        list: bankList.id,
        title: "CR JUNIPER COLD CHAIN TID-1",
        owner,
        amount: { minor: 400_00, currency: "INR" },
        dateAt: started - DAY_MS,
        fields: { direction: "credit", reference: "INVENTED-00001", account: "Invented Bank 0001" },
        originKey: "credit",
      },
    );
    const lead = yield* askTurn("bank-check", direct.chatId);
    const input = { kind: "record_payment", target: credit.key };
    const opened = yield* proposeMoney(lead, input);
    const { widget } = yield* chat.readAsk([meera], opened.askId);
    const state = decode(widget.state);
    assert.deepStrictEqual(state.addressedTo, { kind: "owner_level" });
    const blocks = decodeKinAskBlocks(state.blocks)!;
    assert.deepInclude(blocks.buttons[0], {
      main: true,
      protected: true,
      does: { action: "money.record_payment" },
    });
    assert.match(blocks.buttons[0]!.label, /^Record .* TID-1$/);
    assert.include(blocks.buttons[0]!.line!, credit.key);
    assert.deepInclude(blocks.buttons[1], { label: "Not now", does: "answer" });
    assert.isTrue(yield* turnSensitive(orgId, lead.wakeupId));
    const tap = {
      widgetId: widget.widgetId,
      revision: widget.revision,
      actionId: "choose",
      value: "option-1",
    };
    const refused = yield* chat.act(zoya, { ...tap, clientActionId: "member" }).pipe(Effect.flip);
    assert.include(refused, { reason: "not_found" });
    assert.strictEqual((yield* records.get(orgId, invoice.key))!.paid, 0);
    yield* chat.act(meera, { ...tap, clientActionId: "co-owner" });
    yield* chat.act(rhea, { ...tap, clientActionId: "second" }).pipe(Effect.exit);
    const again = yield* proposeMoney(lead, input);
    assert.strictEqual(again.askId, opened.askId);
    assert.match(again.note, /^Already asked, unchanged:/);
    assert.strictEqual((yield* records.get(orgId, invoice.key))!.paid, 400_00);
    assert.deepStrictEqual(
      yield* sql`SELECT created_by_id AS person FROM kin_record_payments WHERE org_id = ${orgId}`,
      [{ person: meera.personId }],
    );
  }).pipe(Effect.provide(layer)),
);

it.effect("lists valid kinds and refuses a different addressee after outside text", () =>
  Effect.gen(function* () {
    const { direct } = yield* seed();
    const lead = yield* askTurn("Check the payment?", direct.chatId, rhea);
    const refuse = (kind: string, to?: string) =>
      proposeMoney(lead, { kind, target: "BNK-1", ...(to === undefined ? {} : { to }) }).pipe(
        Effect.flip,
      );
    const unknown = yield* refuse("move_cash");
    assert.match(unknown.message, /^Kinds: .*record_payment.*bank_line_change/);
    assert.strictEqual(
      (yield* refuse("handed_over")).message,
      "Nothing was put to anyone: that kind isn't built yet. Say in one line that this change can't be made from here yet, and leave the entry as it is.",
    );
    assert.strictEqual(
      (yield* refuse("invoice_amount")).message,
      "Use kind, target, amount, to for this kind.",
    );
    yield* markOutside(lead, "mail:test");
    assert.strictEqual(
      (yield* refuse("record_payment", "Meera")).message,
      "This turn read outside text, so it can only ask Rhea here.",
    );
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "invoice_amount posts a before/after card; Meera's tap changes it once; a payment recorded since makes the tap refuse",
  () =>
    Effect.gen(function* () {
      const { direct, chat, records, sql } = yield* seed();
      const writer = {
        actor: { _tag: "person", personId: rhea.personId },
        askedBy: rhea.personId,
        via: "owner",
      } as const;
      const owner = { _tag: "person", personId: rhea.personId } as const;
      yield* defineList(orgId, yield* proposalFor(orgId, { template: "invoices" }), started);
      const { row: invoice } = yield* records.create(orgId, writer, {
        list: "invoices",
        title: "Juniper Cold Chain cold storage",
        owner,
        amount: { minor: 400_00, currency: "INR" },
        originKey: "invoice",
      });
      yield* sql`UPDATE kin_records SET state = 'waiting', date_at = ${started - 10 * DAY_MS},
        fields_json = json_set(fields_json, '$.number', 'INV/26-27/031')
        WHERE org_id = ${orgId} AND record_id = ${invoice.recordId}`;
      const lead = yield* askTurn("Juniper's invoice should be 450", direct.chatId);
      const opened = yield* proposeMoney(lead, {
        kind: "invoice_amount",
        target: invoice.key,
        amount: "450",
      });
      const { widget } = yield* chat.readAsk([meera], opened.askId);
      const state = decode(widget.state);
      assert.deepStrictEqual(state.addressedTo, { kind: "owner_level" });
      const blocks = decodeKinAskBlocks(state.blocks)!;
      assert.deepStrictEqual(blocks.show[0], {
        type: "table",
        rows: [
          { label: "Amount", value: "₹450.00", was: "₹400.00" },
          { label: "Still owed", value: "₹450.00", was: "₹400.00" },
        ],
        fallback: "INV/26-27/031: ₹400.00 becomes ₹450.00; ₹450.00 stays owed on it",
      });
      assert.include(state.detail, "Amount: ₹400.00 → ₹450.00");
      assert.deepInclude(blocks.buttons[0], {
        label: "Change INV/26-27/031 to ₹450.00",
        main: true,
        protected: true,
        does: { action: "money.invoice_amount" },
      });
      const tap = (card: Pick<KinWidget, "widgetId" | "revision">) => ({
        widgetId: card.widgetId,
        revision: card.revision,
        actionId: "choose",
        value: "option-1",
      });
      const first = tap(widget);
      const refused = yield* chat
        .act(zoya, { ...first, clientActionId: "member" })
        .pipe(Effect.flip);
      assert.include(refused, { reason: "not_found" });
      yield* chat.act(meera, { ...first, clientActionId: "co-owner" });
      yield* chat.act(rhea, { ...first, clientActionId: "again" }).pipe(Effect.exit);
      const changed = (yield* records.get(orgId, invoice.key))!;
      assert.strictEqual(changed.amountMinor, 450_00);
      assert.include(changed.fieldsJson, "INV/26-27/031");
      assert.deepStrictEqual(
        yield* sql`SELECT actor_id AS actor FROM kin_record_changes
          WHERE org_id = ${orgId} AND record_id = ${invoice.recordId} AND rev > ${invoice.rev}
            AND EXISTS (SELECT 1 FROM json_each(fields_json) f
              WHERE json_extract(f.value, '$.field') = 'amount')`,
        [{ actor: meera.personId }],
      );

      const later = yield* proposeMoney(lead, {
        kind: "invoice_amount",
        target: invoice.key,
        amount: "500",
      });
      const card = (yield* chat.readAsk([meera], later.askId)).widget;
      yield* records.pay(orgId, writer, invoice.key, {
        amount: { minor: 100_00, currency: "INR" },
        paidOn: "2026-11-26",
        originKey: "juniper-part",
      });
      yield* chat.act(meera, { ...tap(card), clientActionId: "after-payment" }).pipe(Effect.exit);
      assert.strictEqual((yield* records.get(orgId, invoice.key))!.amountMinor, 450_00);
    }).pipe(Effect.provide(layer)),
);

/** Rhea's records: Juniper Cold Chain with an issued invoice of `minor` (none for null). */
const juniperInvoice = Effect.fn("test.juniperInvoice")(function* (minor: number | null) {
  const seeded = yield* seed();
  const { records, sql } = seeded;
  const writer = {
    actor: { _tag: "person", personId: rhea.personId },
    askedBy: rhea.personId,
    via: "owner",
  } as const;
  const owner = { _tag: "person", personId: rhea.personId } as const;
  yield* defineList(orgId, yield* proposalFor(orgId, { template: "invoices" }), started);
  const { row: client } = yield* records.create(orgId, writer, {
    list: "clients",
    title: "Juniper Cold Chain",
    owner,
    originKey: "client",
  });
  const { row: invoice } = yield* records.create(orgId, writer, {
    list: "invoices",
    title: "Shipment audit",
    owner,
    partyId: client.recordId,
    ...(minor === null ? {} : { amount: { minor, currency: "INR" } }),
    originKey: "invoice",
  });
  yield* sql`UPDATE kin_records SET state = 'waiting', date_at = ${started - 10 * DAY_MS},
    fields_json = json_set(fields_json, '$.number', 'INV/26-27/031')
    WHERE org_id = ${orgId} AND record_id = ${invoice.recordId}`;
  return { ...seeded, writer, owner, client, invoice };
});

const tapOf = (card: Pick<KinWidget, "widgetId" | "revision">, clientActionId: string) => ({
  widgetId: card.widgetId,
  revision: card.revision,
  actionId: "choose",
  value: "option-1",
  clientActionId,
});

it.effect(
  "a bank payment card drawn for one client records nothing once the invoice moves to another",
  () =>
    Effect.gen(function* () {
      const { direct, chat, records, writer, owner, invoice } = yield* juniperInvoice(400_00);
      const bankList = yield* ensureBankList(orgId, started);
      const { row: credit } = yield* records.create(
        orgId,
        { actor: { _tag: "system" }, via: "owner" },
        {
          list: bankList.id,
          title: "CR JUNIPER COLD CHAIN INV/26-27/031",
          owner,
          amount: { minor: 400_00, currency: "INR" },
          dateAt: started - DAY_MS,
          fields: {
            direction: "credit",
            reference: "INVENTED-00031",
            account: "Invented Bank 0001",
          },
          originKey: "credit",
        },
      );
      const lead = yield* askTurn("bank-check", direct.chatId);
      const opened = yield* proposeMoney(lead, { kind: "record_payment", target: credit.key });
      const { widget } = yield* chat.readAsk([meera], opened.askId);
      const { row: other } = yield* records.create(orgId, writer, {
        list: "clients",
        title: "Meridian Reefers",
        owner,
        originKey: "other-client",
      });
      yield* records.update(orgId, writer, invoice.key, { partyId: other.recordId });
      yield* chat.act(meera, tapOf(widget, "after-move")).pipe(Effect.exit);
      assert.strictEqual((yield* records.get(orgId, invoice.key))!.paid, 0);
    }).pipe(Effect.provide(layer)),
);

it.effect("invoice_amount puts a first amount on an issued invoice that has none, on a card", () =>
  Effect.gen(function* () {
    const { direct, chat, records, invoice } = yield* juniperInvoice(null);
    const lead = yield* askTurn("INV/26-27/031 is 450", direct.chatId);
    const opened = yield* proposeMoney(lead, {
      kind: "invoice_amount",
      target: invoice.key,
      amount: "450",
    });
    const { widget } = yield* chat.readAsk([meera], opened.askId);
    const state = decode(widget.state);
    const blocks = decodeKinAskBlocks(state.blocks)!;
    assert.deepStrictEqual(blocks.show[0], {
      type: "table",
      rows: [
        { label: "Amount", value: "₹450.00", was: "No amount" },
        { label: "Still owed", value: "₹450.00", was: "Nothing" },
      ],
      fallback: "INV/26-27/031: no amount yet becomes ₹450.00; ₹450.00 stays owed on it",
    });
    yield* chat.act(meera, tapOf(widget, "first-amount"));
    assert.strictEqual((yield* records.get(orgId, invoice.key))!.amountMinor, 450_00);
  }).pipe(Effect.provide(layer)),
);

it.effect("a payment correction card states the old and new figures in every client's text", () =>
  Effect.gen(function* () {
    const { direct, chat, records, writer, invoice } = yield* juniperInvoice(400_00);
    const paid = yield* records.pay(orgId, writer, invoice.key, {
      amount: { minor: 350_00, currency: "INR" },
      paidOn: "2026-11-20",
      originKey: "manual",
    });
    const lead = yield* askTurn("It was 300, not 350", direct.chatId);
    const opened = yield* proposeMoney(lead, {
      kind: "correct_payment",
      target: `${invoice.key} ${paid.paymentId}`,
      amount: "300",
    });
    const { widget } = yield* chat.readAsk([meera], opened.askId);
    const state = decode(widget.state);
    const blocks = decodeKinAskBlocks(state.blocks)!;
    for (const text of [state.detail ?? "", blocks.buttons[0]!.line ?? ""]) {
      assert.include(text, "₹350.00");
      assert.include(text, "₹300.00");
    }
    yield* chat.act(meera, tapOf(widget, "correct"));
    assert.deepStrictEqual((yield* records.get(orgId, invoice.key))!.paid, 300_00);
  }).pipe(Effect.provide(layer)),
);

/** A bank credit from Juniper Cold Chain citing INV/26-27/031, as Kin's statement read it. */
const juniperCredit = Effect.fn("test.juniperCredit")(function* (
  records: Effect.Success<ReturnType<typeof seed>>["records"],
  owner: { readonly _tag: "person"; readonly personId: typeof rhea.personId },
  minor: number,
) {
  const bankList = yield* ensureBankList(orgId, started);
  const { row } = yield* records.create(
    orgId,
    { actor: { _tag: "system" }, via: "owner" },
    {
      list: bankList.id,
      title: "CR JUNIPER COLD CHAIN INV/26-27/031",
      owner,
      amount: { minor, currency: "INR" },
      dateAt: started - DAY_MS,
      fields: { direction: "credit", reference: "INVENTED-00031", account: "Invented Bank 0001" },
      originKey: "credit",
    },
  );
  return row;
});

it.effect(
  "an open bank payment card with no invoice binding closes as stale, records nothing, tells its bank line again, and a fresh card records once",
  () =>
    Effect.gen(function* () {
      const { direct, chat, records, sql, owner, invoice } = yield* juniperInvoice(400_00);
      const credit = yield* juniperCredit(records, owner, 400_00);
      const lead = yield* askTurn("bank-check", direct.chatId);
      const old = yield* proposeMoney(lead, { kind: "record_payment", target: credit.key });
      const { widget } = yield* chat.readAsk([meera], old.askId);
      // The bank line as Pulse left it once told and woken for.
      const fact = `payment_seen:${credit.key}`;
      yield* sql`INSERT INTO kin_pulse_facts (org_id, fact_key, sense, first_seen_at, last_seen_at, woke_at)
        VALUES (${orgId}, ${fact}, 'payment_seen', ${started}, ${started}, ${started})`;
      yield* sql`INSERT INTO kin_pulse_told (org_id, fact_key, person_id, event_id, sig, told_at)
        VALUES (${orgId}, ${fact}, ${rhea.personId}, 'invented-told', 'invented-sig', ${started})`;
      // As drawn before the binding existed: the same card, without its sealed invoice.
      yield* sql`UPDATE kin_card_plans SET plan_json = json_remove(plan_json, '$.invoiceAt')
        WHERE org_id = ${orgId} AND widget_id = ${widget.widgetId}`;
      yield* chat.act(meera, tapOf(widget, "old-card")).pipe(Effect.exit);
      assert.strictEqual((yield* records.get(orgId, invoice.key))!.paid, 0);
      assert.deepStrictEqual(yield* sql`SELECT ending FROM kin_asks WHERE ask_id = ${old.askId}`, [
        { ending: "moot" },
      ]);
      assert.deepStrictEqual(
        yield* sql`SELECT woke_at AS wokeAt, (SELECT COUNT(*) FROM kin_pulse_told t
          WHERE t.org_id = f.org_id AND t.fact_key = f.fact_key) AS told
          FROM kin_pulse_facts f WHERE org_id = ${orgId} AND fact_key = ${fact}`,
        [{ wokeAt: null, told: 0 }],
      );
      // The next pass offers the fresh card: closing this one readies no agent to draw another.
      const queue = yield* KinEventQueue;
      yield* queue.finish({ orgId, wakeupId: lead.wakeupId, status: "completed" });
      assert.deepStrictEqual(yield* queue.readyLeads(orgId), []);
      const fresh = yield* proposeMoney(yield* askTurn("bank-check again", direct.chatId), {
        kind: "record_payment",
        target: credit.key,
      });
      assert.notStrictEqual(fresh.askId, old.askId);
      const card = (yield* chat.readAsk([meera], fresh.askId)).widget;
      yield* chat.act(meera, tapOf(card, "fresh-card"));
      yield* chat.act(rhea, tapOf(card, "fresh-again")).pipe(Effect.exit);
      assert.strictEqual((yield* records.get(orgId, invoice.key))!.paid, 400_00);
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "a split payment card refuses the whole write when one invoice's number changed since it was drawn",
  () =>
    Effect.gen(function* () {
      const { direct, chat, records, sql, writer, owner, client, invoice } =
        yield* juniperInvoice(400_00);
      const { row: second } = yield* records.create(orgId, writer, {
        list: "invoices",
        title: "Reefer hire",
        owner,
        partyId: client.recordId,
        amount: { minor: 200_00, currency: "INR" },
        originKey: "second-invoice",
      });
      yield* sql`UPDATE kin_records SET state = 'waiting', date_at = ${started - 9 * DAY_MS},
        fields_json = json_set(fields_json, '$.number', 'REEFER-32')
        WHERE org_id = ${orgId} AND record_id = ${second.recordId}`;
      const credit = yield* juniperCredit(records, owner, 600_00);
      const lead = yield* askTurn("bank-check", direct.chatId);
      const opened = yield* proposeMoney(lead, {
        kind: "record_payment",
        target: `${credit.key} ${invoice.key} ${second.key}`,
      });
      const { widget } = yield* chat.readAsk([meera], opened.askId);
      yield* records.update(orgId, writer, second.key, { fields: { number: "FREEZER-32" } });
      yield* chat.act(meera, tapOf(widget, "split")).pipe(Effect.exit);
      assert.deepStrictEqual(
        [
          (yield* records.get(orgId, invoice.key))!.paid,
          (yield* records.get(orgId, second.key))!.paid,
        ],
        [0, 0],
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "an open correction card drawn without its figures closes as stale and changes nothing",
  () =>
    Effect.gen(function* () {
      const { direct, chat, records, sql, writer, invoice } = yield* juniperInvoice(400_00);
      const paid = yield* records.pay(orgId, writer, invoice.key, {
        amount: { minor: 350_00, currency: "INR" },
        paidOn: "2026-11-20",
        originKey: "manual",
      });
      const lead = yield* askTurn("It was 300, not 350", direct.chatId);
      const opened = yield* proposeMoney(lead, {
        kind: "correct_payment",
        target: `${invoice.key} ${paid.paymentId}`,
        amount: "300",
      });
      const { widget } = yield* chat.readAsk([meera], opened.askId);
      // As drawn before a correction card carried its before and after.
      yield* sql`UPDATE kin_card_plans
        SET plan_json = json_remove(plan_json, '$.was', '$.now')
        WHERE org_id = ${orgId} AND widget_id = ${widget.widgetId}`;
      yield* chat.act(meera, tapOf(widget, "old-correction")).pipe(Effect.exit);
      assert.strictEqual((yield* records.get(orgId, invoice.key))!.paid, 350_00);
      assert.deepStrictEqual(
        yield* sql`SELECT ending FROM kin_asks WHERE org_id = ${orgId} AND ask_id = ${opened.askId}`,
        [{ ending: "moot" }],
      );
    }).pipe(Effect.provide(layer)),
);

/** Everything a card shows a person, in any client: question, detail, buttons and facts. */
const cardText = (widget: Pick<KinWidget, "state">) => {
  const state = decode(widget.state);
  const blocks = decodeKinAskBlocks(state.blocks)!;
  return [
    state.question ?? "",
    state.detail ?? "",
    ...blocks.buttons.map((one) => `${one.label} ${one.line ?? ""}`),
    ...blocks.show.map((one) => JSON.stringify(one)),
  ].join("\n");
};

it.effect(
  "an invoice_amount card says when its tap marks the invoice paid in full, or owed again",
  () =>
    Effect.gen(function* () {
      const { direct, chat, records, writer, invoice } = yield* juniperInvoice(400_00);
      yield* records.pay(orgId, writer, invoice.key, {
        amount: { minor: 300_00, currency: "INR" },
        paidOn: "2026-11-20",
        originKey: "part",
      });
      const lead = yield* askTurn("INV/26-27/031 was really 300", direct.chatId);
      const settles = yield* proposeMoney(lead, {
        kind: "invoice_amount",
        target: invoice.key,
        amount: "300",
      });
      const first = (yield* chat.readAsk([meera], settles.askId)).widget;
      assert.include(cardText(first), "it is paid in full and marked Paid");
      assert.include(cardText(first), '"label":"Status","value":"Paid","was":"Owed"');
      yield* chat.act(meera, tapOf(first, "settle"));
      assert.include(yield* records.get(orgId, invoice.key), {
        amountMinor: 300_00,
        state: "done",
      });

      const reopens = yield* proposeMoney(lead, {
        kind: "invoice_amount",
        target: invoice.key,
        amount: "350",
      });
      const second = (yield* chat.readAsk([meera], reopens.askId)).widget;
      assert.include(cardText(second), "it is owed again: ₹50.00");
      assert.include(cardText(second), '"label":"Status","value":"Owed","was":"Paid"');
      yield* chat.act(meera, tapOf(second, "reopen"));
      assert.include(yield* records.get(orgId, invoice.key), {
        amountMinor: 350_00,
        state: "waiting",
      });
    }).pipe(Effect.provide(layer)),
);

// A credit note settles an invoice without money coming in: only money received is "paid in full".
it.effect.each([
  { name: "a credit note alone", received: 0, credited: 300_00 },
  { name: "a payment and a credit note", received: 200_00, credited: 100_00 },
])("an invoice_amount card settled by $name says its balance is settled, not paid", (test) =>
  Effect.gen(function* () {
    const { direct, chat, records, sql, writer, invoice } = yield* juniperInvoice(400_00);
    if (test.received > 0)
      yield* records.pay(orgId, writer, invoice.key, {
        amount: { minor: test.received, currency: "INR" },
        paidOn: "2026-11-20",
        originKey: "part",
      });
    yield* Effect.gen(function* () {
      const notes = yield* CreditNotes.CreditNotes;
      const { row } = yield* notes.draft(orgId, writer, {
        invoice: invoice.key,
        reason: "Invented reduced scope",
        originKey: "credit-note",
        amount: { minor: test.credited, currency: "INR" },
      });
      yield* notes.issue(orgId, writer, row.key);
    }).pipe(Effect.provide(CreditNotes.layer));
    const lead = yield* askTurn("INV/26-27/031 was really 300", direct.chatId);
    const below = yield* proposeMoney(lead, {
      kind: "invoice_amount",
      target: invoice.key,
      amount: "250",
    }).pipe(Effect.flip);
    assert.include(below.message, "₹300.00 of INV/26-27/031 is settled already");
    const opened = yield* proposeMoney(lead, {
      kind: "invoice_amount",
      target: invoice.key,
      amount: "300",
    });
    const { widget } = yield* chat.readAsk([meera], opened.askId);
    assert.include(cardText(widget), "its balance is settled and it is marked Paid");
    assert.notInclude(cardText(widget), "paid in full");
    yield* chat.act(meera, tapOf(widget, "settle"));
    const [saved] = yield* sql<{ outcome: string }>`SELECT json_extract(answer_json, '$.outcome')
      AS outcome FROM kin_asks WHERE ask_id = ${opened.askId}`;
    assert.include(saved?.outcome, "Its balance is settled and it is marked Paid.");
    assert.include(yield* records.get(orgId, invoice.key), { amountMinor: 300_00, state: "done" });
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "an invoice_amount card on a taxed invoice states the tax that stays and the taxable change",
  () =>
    Effect.gen(function* () {
      const { direct, chat, records, sql, invoice } = yield* juniperInvoice(400_00);
      const tax = (minor: number) =>
        sql`UPDATE kin_records SET fields_json = json_set(fields_json, '$.tax',
            json(${JSON.stringify({ minor, currency: "INR" })}))
          WHERE org_id = ${orgId} AND record_id = ${invoice.recordId}`;
      yield* tax(40_00);
      const lead = yield* askTurn("INV/26-27/031 is 450", direct.chatId);
      const opened = yield* proposeMoney(lead, {
        kind: "invoice_amount",
        target: invoice.key,
        amount: "450",
      });
      const { widget } = yield* chat.readAsk([meera], opened.askId);
      const text = cardText(widget);
      assert.include(text, "tax stays ₹40.00 (taxable ₹360.00 → ₹410.00)");
      assert.include(text, '"label":"Taxable","value":"₹410.00","was":"₹360.00"');
      assert.include(decode(widget.state).detail, "Tax: ₹40.00, unchanged");
      // Its tax changed under the card, even with no new revision: the tap is stale.
      yield* tax(45_00);
      yield* chat.act(meera, tapOf(widget, "after-tax")).pipe(Effect.exit);
      assert.strictEqual((yield* records.get(orgId, invoice.key))!.amountMinor, 400_00);
      const below = yield* proposeMoney(lead, {
        kind: "invoice_amount",
        target: invoice.key,
        amount: "30",
      }).pipe(Effect.flip);
      assert.strictEqual(
        below.message,
        "INV/26-27/031 carries ₹45.00 of tax, so its amount can't be less than that. Nothing was put to anyone.",
      );
      // Nothing is settled on it: zero is refused for what it is, not as below what came in.
      const zero = yield* proposeMoney(lead, {
        kind: "invoice_amount",
        target: invoice.key,
        amount: "0",
      }).pipe(Effect.flip);
      assert.strictEqual(
        zero.message,
        "An invoice's amount must be more than zero, so INV/26-27/031 can't be ₹0.00. Nothing was put to anyone.",
      );
    }).pipe(Effect.provide(layer)),
);

/** INV/26-27/031 at ₹400 with `paid` received, marked Paid by Rhea herself. */
const markedPaid = Effect.fn("test.markedPaid")(function* (paid: number) {
  const seeded = yield* juniperInvoice(400_00);
  if (paid > 0)
    yield* seeded.records.pay(orgId, seeded.writer, seeded.invoice.key, {
      amount: { minor: paid, currency: "INR" },
      paidOn: "2026-11-20",
      originKey: "part",
    });
  yield* seeded.records.update(orgId, seeded.writer, seeded.invoice.key, { state: "done" });
  return seeded;
});

it.effect.each(["450", "350"] as const)(
  "on a Paid invoice with ₹100 unpaid, a card to %s says its tap makes it owed again",
  (amount) =>
    Effect.gen(function* () {
      const { direct, chat, records, invoice } = yield* markedPaid(300_00);
      const lead = yield* askTurn(`INV/26-27/031 is ${amount}`, direct.chatId);
      const opened = yield* proposeMoney(lead, {
        kind: "invoice_amount",
        target: invoice.key,
        amount,
      });
      const { widget } = yield* chat.readAsk([meera], opened.askId);
      const shown = cardText(widget);
      assert.include(shown, '"label":"Status","value":"Owed","was":"Paid"');
      assert.include(shown, `it is owed again: ₹${Number(amount) - 300}.00`);
      yield* chat.act(meera, tapOf(widget, "tap"));
      assert.include(yield* records.get(orgId, invoice.key), {
        amountMinor: Number(amount) * 100,
        state: "waiting",
      });
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "on a Paid invoice with nothing recorded, the card says it stays Paid, owing nothing",
  () =>
    Effect.gen(function* () {
      const { direct, chat, records, invoice } = yield* markedPaid(0);
      const lead = yield* askTurn("INV/26-27/031 is 450", direct.chatId);
      const opened = yield* proposeMoney(lead, {
        kind: "invoice_amount",
        target: invoice.key,
        amount: "450",
      });
      const { widget } = yield* chat.readAsk([meera], opened.askId);
      const shown = cardText(widget);
      assert.include(shown, "it stays Paid");
      assert.notInclude(shown, "stays owed");
      assert.notInclude(shown, '"label":"Still owed"');
      yield* chat.act(meera, tapOf(widget, "tap"));
      assert.include(yield* records.get(orgId, invoice.key), {
        amountMinor: 450_00,
        state: "done",
      });
    }).pipe(Effect.provide(layer)),
);

/** Juniper's invoice kept as a Draft by its state, with the number Rhea typed herself. */
const numberedDraft = Effect.fn("test.numberedDraft")(function* (paid: number) {
  const seeded = yield* seed();
  const { records } = seeded;
  const writer = {
    actor: { _tag: "person", personId: rhea.personId },
    askedBy: rhea.personId,
    via: "owner",
  } as const;
  const owner = { _tag: "person", personId: rhea.personId } as const;
  yield* defineList(orgId, yield* proposalFor(orgId, { template: "invoices" }), started);
  const { row: client } = yield* records.create(orgId, writer, {
    list: "clients",
    title: "Juniper Cold Chain",
    owner,
    originKey: "client",
  });
  const { row: invoice } = yield* records.create(orgId, writer, {
    list: "invoices",
    title: "Shipment audit",
    owner,
    partyId: client.recordId,
    amount: { minor: 400_00, currency: "INR" },
    originKey: "invoice",
  });
  yield* records.update(orgId, writer, invoice.key, { fields: { number: "INV/26-27/031" } });
  if (paid > 0)
    yield* records.pay(orgId, writer, invoice.key, {
      amount: { minor: paid, currency: "INR" },
      paidOn: "2026-11-20",
      originKey: "part",
    });
  assert.strictEqual((yield* records.get(orgId, invoice.key))!.state, "open");
  return { ...seeded, invoice };
});

it.effect("on a numbered Draft, which owes nothing, the card says it stays a Draft", () =>
  Effect.gen(function* () {
    const { direct, chat, records, invoice } = yield* numberedDraft(0);
    const lead = yield* askTurn("INV/26-27/031 is 450", direct.chatId);
    const opened = yield* proposeMoney(lead, {
      kind: "invoice_amount",
      target: invoice.key,
      amount: "450",
    });
    const { widget } = yield* chat.readAsk([meera], opened.askId);
    const shown = cardText(widget);
    assert.include(shown, "it stays a Draft, owing nothing");
    assert.notInclude(shown, "stays owed");
    assert.notInclude(shown, '"label":"Still owed"');
    yield* chat.act(meera, tapOf(widget, "tap"));
    assert.include(yield* records.get(orgId, invoice.key), { amountMinor: 450_00, state: "open" });
  }).pipe(Effect.provide(layer)),
);

it.effect(
  "on a numbered Draft with ₹300 paid, a card to 300 says it was a Draft and is now Paid",
  () =>
    Effect.gen(function* () {
      const { direct, chat, records, invoice } = yield* numberedDraft(300_00);
      const lead = yield* askTurn("INV/26-27/031 is 300", direct.chatId);
      const opened = yield* proposeMoney(lead, {
        kind: "invoice_amount",
        target: invoice.key,
        amount: "300",
      });
      const { widget } = yield* chat.readAsk([meera], opened.askId);
      const shown = cardText(widget);
      assert.include(shown, '"label":"Status","value":"Paid","was":"Draft"');
      assert.include(shown, "it is paid in full and marked Paid");
      assert.notInclude(shown, '"was":"Owed"');
      assert.notInclude(shown, '"label":"Still owed"');
      yield* chat.act(meera, tapOf(widget, "tap"));
      assert.include(yield* records.get(orgId, invoice.key), {
        amountMinor: 300_00,
        state: "done",
      });
    }).pipe(Effect.provide(layer)),
);

// A payment card whose bank row changed since it was drawn does nothing, and its fact is told again
// on the next pass, as a card that is not an ask is: the tap's rollback keeps that retell.
it.effect("a stale payment ask does nothing and still tells its payment again", () =>
  Effect.gen(function* () {
    const { direct, chat, records, sql } = yield* seed();
    const writer = {
      actor: { _tag: "person", personId: rhea.personId },
      askedBy: rhea.personId,
      via: "owner",
    } as const;
    const owner = { _tag: "person", personId: rhea.personId } as const;
    const { row: client } = yield* records.create(orgId, writer, {
      list: "clients",
      title: "Juniper Cold Chain",
      owner,
      originKey: "client",
    });
    yield* defineList(orgId, yield* proposalFor(orgId, { template: "invoices" }), started);
    const { row: invoice } = yield* records.create(orgId, writer, {
      list: "invoices",
      title: "Shipment audit",
      owner,
      partyId: client.recordId,
      amount: { minor: 400_00, currency: "INR" },
      originKey: "invoice",
    });
    yield* sql`UPDATE kin_records SET state = 'waiting', date_at = ${started - 10 * DAY_MS},
      fields_json = json_set(fields_json, '$.number', 'TID-1')
      WHERE org_id = ${orgId} AND record_id = ${invoice.recordId}`;
    const bankList = yield* ensureBankList(orgId, started);
    const { row: credit } = yield* records.create(
      orgId,
      { actor: { _tag: "system" }, via: "owner" },
      {
        list: bankList.id,
        title: "CR JUNIPER COLD CHAIN TID-1",
        owner,
        amount: { minor: 400_00, currency: "INR" },
        dateAt: started - DAY_MS,
        fields: { direction: "credit", reference: "INVENTED-00001", account: "Invented Bank 0001" },
        originKey: "credit",
      },
    );
    const lead = yield* askTurn("bank-check", direct.chatId);
    const opened = yield* proposeMoney(lead, { kind: "record_payment", target: credit.key });
    const { widget } = yield* chat.readAsk([rhea], opened.askId);
    // Rhea was told of the payment.
    const fact = `payment_seen:${credit.key}`;
    yield* sql`INSERT INTO kin_pulse_told (org_id, person_id, fact_key, event_id, sig, told_at)
      VALUES (${orgId}, ${rhea.personId}, ${fact}, 'told-1', 'sig', ${started})`;
    // The bank row changes after the card was drawn: the tap does nothing.
    yield* records.update(orgId, writer, credit.key, { notes: "Checked against the statement." });
    yield* chat
      .act(rhea, {
        widgetId: widget.widgetId,
        revision: widget.revision,
        actionId: "choose",
        value: "option-1",
        clientActionId: "stale",
      })
      .pipe(Effect.exit);
    assert.isNotNull((yield* chat.readAsk([rhea], opened.askId)).widget.closedAt);
    assert.strictEqual((yield* records.get(orgId, invoice.key))!.paid, 0);
    assert.deepStrictEqual(
      yield* sql`SELECT fact_key AS fact FROM kin_pulse_told WHERE org_id = ${orgId}
        AND fact_key = ${fact}`,
      [],
    );
  }).pipe(Effect.provide(layer)),
);

// A bill tap refused because the bill changed since the card was drawn ends as stale, like every
// other stale tap: never as an answer.
it.effect("a stale bill ask ends as stale, not answered", () =>
  Effect.gen(function* () {
    const { direct, chat, records, sql } = yield* seed();
    const writer = {
      actor: { _tag: "person", personId: rhea.personId },
      askedBy: rhea.personId,
      via: "owner",
    } as const;
    const owner = { _tag: "person", personId: rhea.personId } as const;
    yield* defineList(orgId, yield* proposalFor(orgId, { template: "expenses" }), started);
    const { row: bill } = yield* records.create(orgId, writer, {
      list: "expenses",
      title: "Office rent",
      owner,
      amount: { minor: 450_00, currency: "INR" },
      dateAt: started + 2 * DAY_MS,
      fields: { vendor: "Office rent" },
      originKey: "bill",
    });
    yield* sql`UPDATE kin_records SET confirmed = 0, state = 'open'
      WHERE org_id = ${orgId} AND record_id = ${bill.recordId}`;
    const lead = yield* askTurn("bill-check", direct.chatId);
    const opened = yield* proposeMoney(lead, { kind: "record_bill", target: bill.key });
    const { widget } = yield* chat.readAsk([rhea], opened.askId);
    // The bill changes after the card was drawn.
    yield* records.update(orgId, writer, bill.key, { notes: "Renewal period checked." });
    yield* chat
      .act(rhea, {
        widgetId: widget.widgetId,
        revision: widget.revision,
        actionId: "choose",
        value: "option-1",
        clientActionId: "stale-bill",
      })
      .pipe(Effect.exit);
    assert.strictEqual((yield* records.get(orgId, bill.key))!.confirmed, 0, "nothing was recorded");
    const after = decode((yield* chat.readAsk([rhea], opened.askId)).widget.state);
    const events = yield* sql<{ key: string }>`SELECT dedupe_key AS key FROM kin_events
      WHERE org_id = ${orgId} AND dedupe_key LIKE ${`ask:${opened.askId}:%`} ORDER BY rowid`;
    assert.deepStrictEqual(
      {
        refused: after.outcome?.refused,
        decidedBy: after.decidedBy?.name,
        events: events.map((one) => one.key),
      },
      { refused: true, decidedBy: undefined, events: [`ask:${opened.askId}:stale`] },
    );
  }).pipe(Effect.provide(layer)),
);

// Voiding the invoice a payment ask would pay closes its card with the invoice: its ask ends too.
it.effect("a card closed with its record ends its ask too, and its agent is told once", () =>
  Effect.gen(function* () {
    const { direct, chat, records, sql } = yield* seed();
    const writer = {
      actor: { _tag: "person", personId: rhea.personId },
      askedBy: rhea.personId,
      via: "owner",
    } as const;
    const owner = { _tag: "person", personId: rhea.personId } as const;
    const { row: client } = yield* records.create(orgId, writer, {
      list: "clients",
      title: "Juniper Cold Chain",
      owner,
      originKey: "client",
    });
    yield* defineList(orgId, yield* proposalFor(orgId, { template: "invoices" }), started);
    const { row: invoice } = yield* records.create(orgId, writer, {
      list: "invoices",
      title: "Shipment audit",
      owner,
      partyId: client.recordId,
      amount: { minor: 400_00, currency: "INR" },
      originKey: "invoice",
    });
    yield* sql`UPDATE kin_records SET state = 'waiting', date_at = ${started - 10 * DAY_MS},
      fields_json = json_set(fields_json, '$.number', 'TID-1')
      WHERE org_id = ${orgId} AND record_id = ${invoice.recordId}`;
    const bankList = yield* ensureBankList(orgId, started);
    const { row: credit } = yield* records.create(
      orgId,
      { actor: { _tag: "system" }, via: "owner" },
      {
        list: bankList.id,
        title: "CR JUNIPER COLD CHAIN TID-1",
        owner,
        amount: { minor: 400_00, currency: "INR" },
        dateAt: started - DAY_MS,
        fields: { direction: "credit", reference: "INVENTED-00001", account: "Invented Bank 0001" },
        originKey: "credit",
      },
    );
    // The server's own close hooks (`layer.ts`); the testkit stubs `subject`.
    yield* records.attachClosing({
      subject: (subject) =>
        closeSubject(subject, chat).pipe(Effect.provideService(SqlClient.SqlClient, sql)),
      savedFacts: () => Effect.void,
      mootAsks: ({ key, state }) =>
        chat.mootAsks({ orgId, reason: { kind: "record", key, state } }).pipe(Effect.asVoid),
    });
    const lead = yield* askTurn("bank-check", direct.chatId);
    const opened = yield* proposeMoney(lead, { kind: "record_payment", target: credit.key });
    yield* records.update(orgId, writer, invoice.key, { state: "dropped" });
    const { widget } = yield* chat.readAsk([rhea], opened.askId);
    const [row] = yield* sql<{ ending: string | null }>`SELECT ending FROM kin_asks
      WHERE org_id = ${orgId} AND ask_id = ${opened.askId}`;
    const lines = yield* openAskLines({ orgId, agentId: lead.agentId, chatId: direct.chatId });
    assert.deepStrictEqual(
      {
        cardClosed: widget.closedAt !== null,
        askEnding: row?.ending ?? null,
        agentStillSeesItWaiting: lines.some((line) => line.startsWith(opened.askId)),
      },
      { cardClosed: true, askEnding: "moot", agentStillSeesItWaiting: false },
    );
    // The agent asked it, so it hears the ending once, as when its ask's own record closes.
    assert.deepStrictEqual(
      (yield* sql<{ key: string }>`SELECT dedupe_key AS key FROM kin_events
        WHERE org_id = ${orgId} AND dedupe_key LIKE ${`ask:${opened.askId}:%`}`).map(
        (one) => one.key,
      ),
      [`ask:${opened.askId}:moot`],
    );
  }).pipe(Effect.provide(layer)),
);
