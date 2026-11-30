import { assert, it } from "@effect/vitest";
import { decodeKinAskBlocks, KinChoiceCardState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { DAY_MS } from "../durations.ts";
import { markOutside } from "../lead/OutsideContent.ts";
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
      (yield* refuse("correct_payment")).message,
      "Nothing was put to anyone: that kind isn't built yet. Say in one line that this change can't be made from here yet, and leave the entry as it is.",
    );
    yield* markOutside(lead, "mail:test");
    assert.strictEqual(
      (yield* refuse("record_payment", "Meera")).message,
      "This turn read outside text, so it can only ask Rhea here.",
    );
  }).pipe(Effect.provide(layer)),
);
