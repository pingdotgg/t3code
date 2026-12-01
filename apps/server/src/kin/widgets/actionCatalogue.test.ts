import { assert, it } from "@effect/vitest";
import {
  KIN_CHOICE_UNDO_ACTION,
  KinChatError,
  KinMessageId,
  type KinWidget,
  KinWidgetId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import { KinConnections } from "../connections/ConnectionsService.ts";
import { DAY_MS } from "../durations.ts";
import { recordReceipt } from "../gendocs/receipts.ts";
import {
  arjun,
  at,
  askTurn,
  layer,
  meera,
  orgId,
  rhea,
  seed,
  started,
  zoya,
} from "../questions/KinAsks.testkit.ts";
import { defineList, listDef, presetDefinition, proposalFor, propose } from "../work/registers.ts";
import { ensureBankList } from "../work/statements/bankList.ts";
import {
  CATALOGUE,
  type PrepareCtx,
  type TapCtx,
  define,
  drawOf,
  prepare,
  runTap,
} from "./actionCatalogue.ts";
import { askQuestion, inAskTurn } from "../questions/askTool.ts";
import {
  ASK_ACTIONS,
  type ActionName,
  type CardPlan,
  KIN_CARD_ACTIONS,
  planFor,
} from "./cardPlans.ts";

/** A suggestion's tap reaches Connections only to resume one, which no fixture does. */
const withConnections = Layer.merge(layer, Layer.mock(KinConnections)({}));

type Env = Effect.Success<ReturnType<typeof seed>> & {
  readonly lead: Effect.Success<ReturnType<typeof askTurn>>;
};
const fixtureOf = (name: ActionName) =>
  Object.hasOwn(FIXTURES, name) ? FIXTURES[name] : undefined;

const writer = {
  actor: { _tag: "person", personId: rhea.personId },
  askedBy: rhea.personId,
  via: "owner",
} as const;
const system = { actor: { _tag: "system" }, via: "import" } as const;
const owner = { _tag: "person", personId: rhea.personId } as const;
const INR = (rupees: number) => ({ minor: rupees * 100, currency: "INR" });

const widgetIn = (env: Env, id: string): KinWidget => ({
  orgId,
  chatId: env.direct.chatId,
  widgetId: KinWidgetId.make(id),
  messageId: KinMessageId.make(`${id}-message`),
  widgetClass: "native",
  type: "choice",
  revision: 1,
  state: {},
  source: null,
  feed: null,
  awaiting: [],
  pinnedAt: null,
  closedAt: null,
  updatedAt: at,
});

const agentCtx = (env: Env) =>
  drawOf(env.lead).pipe(
    Effect.map((drawn): PrepareCtx => ({
      by: "agent",
      lead: env.lead,
      turn: { drawn, teammates: [] },
      live: env.lead,
    })),
  );

const notes = (env: Env, key: string, text: string) =>
  env.records.update(orgId, writer, key, { notes: text }).pipe(Effect.asVoid);

const invoicesList = Effect.gen(function* () {
  if ((yield* listDef(orgId, "invoices")) === undefined)
    yield* defineList(orgId, yield* proposalFor(orgId, { template: "invoices" }), started);
});

const CLIENTS: Record<string, string> = {
  "INV/26-27/031": "Juniper Cold Chain",
  "INV/26-27/032": "Meridian Reefers",
  "INV/26-27/033": "Harbor Ice Works",
  "INV/26-27/034": "Saltmarsh Foods",
};

/** A client with an issued invoice of `rupees`, numbered as printed. */
const issuedInvoice = Effect.fn("test.issuedInvoice")(function* (
  env: Env,
  number: string,
  rupees: number,
) {
  const { row: client } = yield* env.records.create(orgId, writer, {
    list: "clients",
    title: CLIENTS[number] ?? `Client ${number}`,
    owner,
    originKey: `client-${number}`,
  });
  const { row } = yield* env.records.create(orgId, writer, {
    list: "invoices",
    title: `Cold storage ${number}`,
    owner,
    partyId: client.recordId,
    amount: INR(rupees),
    originKey: `invoice-${number}`,
  });
  yield* env.sql`UPDATE kin_records SET state = 'waiting', date_at = ${started - 10 * DAY_MS},
    fields_json = json_set(fields_json, '$.number', ${number})
    WHERE org_id = ${orgId} AND record_id = ${row.recordId}`;
  return { client, invoice: (yield* env.records.get(orgId, row.key))! };
});

const expensesList = (env: Env) =>
  env.sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, built_in,
      created_at, definition_json)
    VALUES (${orgId}, 'expenses', 'Expenses', 'EXP', 0, 0, ${JSON.stringify(presetDefinition("expenses", "INR"))})
    ON CONFLICT DO NOTHING`;

const debit = Effect.fn("test.debit")(function* (
  env: Env,
  title: string,
  rupees: number,
  reference: string,
) {
  const bank = yield* ensureBankList(orgId, started);
  const { row } = yield* env.records.create(orgId, system, {
    list: bank.id,
    title,
    owner,
    amount: INR(rupees),
    dateAt: started - DAY_MS,
    fields: { direction: "debit", reference, account: "Invented Bank 0001" },
    originKey: reference,
  });
  return row;
});

/** Zoya paid `rupees` from her own card; a debit of the same repays her. */
const repayment = Effect.fn("test.repayment")(function* (env: Env, rupees: number, tag: string) {
  yield* expensesList(env);
  const { row: expense } = yield* env.records.create(orgId, writer, {
    list: "expenses",
    title: `Pallet hire ${tag}`,
    owner,
    amount: INR(rupees),
    dateAt: started - 7 * DAY_MS,
    fields: { fundedBy: "person:zoya" },
    originKey: `expense-${tag}`,
  });
  yield* env.sql`UPDATE kin_records SET state = 'done'
    WHERE org_id = ${orgId} AND record_id = ${expense.recordId}`;
  const bank = yield* debit(env, "UPI/Zoya/reimb", rupees, `reimb-${tag}`);
  return { expense, bank };
});

const target = (input: string) => ({ target: input });
const stateOf = (env: Env, key: string) =>
  env.records.get(orgId, key).pipe(Effect.map((row) => [row?.state, row?.confirmed]));

const task = (kind: "done" | "drop") =>
  Effect.fn("test.task")(function* (env: Env) {
    const { row } = yield* env.records.create(orgId, writer, {
      list: "work",
      title: `Book the reefer truck (${kind})`,
      owner,
      originKey: `task-${kind}`,
    });
    const ctx = yield* agentCtx(env);
    return {
      ready: { input: target(row.key), ctx },
      change: notes(env, row.key, "Asked the depot."),
      again: notes(env, row.key, "").pipe(Effect.as({ input: target(row.key), ctx })),
      witness: stateOf(env, row.key),
    };
  });

/** The host seals Kin's own cards' plans: it hands each one in whole. */
const hostCtx: PrepareCtx = { by: "host", orgId };

/** A milestone due in two days whose one open task is due in five: Kin's card proposes its day. */
const milestoneDue = Effect.fn("test.milestoneDue")(function* (
  env: Env,
  kind: "move_due" | "keep_due",
) {
  const from = started + 2 * DAY_MS;
  const to = started + 5 * DAY_MS;
  const { row: project } = yield* env.records.create(orgId, writer, {
    list: "projects",
    title: `Pilot ${kind} project`,
    owner,
    originKey: `project-${kind}`,
  });
  const { row: milestone } = yield* env.records.create(orgId, writer, {
    list: "milestones",
    title: `Pilot ${kind}`,
    owner,
    projectId: project.recordId,
    dueAt: from,
    originKey: `milestone-${kind}`,
  });
  const { row: task } = yield* env.records.create(orgId, writer, {
    list: "work",
    title: `Load test ${kind}`,
    owner,
    projectId: project.recordId,
    dueAt: to,
    originKey: `task-${kind}`,
  });
  yield* env.sql`UPDATE kin_records
    SET fields_json = json_set(fields_json, '$.milestone', ${milestone.key})
    WHERE org_id = ${orgId} AND record_id = ${task.recordId}`;
  const input = Effect.map(env.records.get(orgId, milestone.key), (now) => ({
    plan: {
      kind,
      factKey: `milestone_at_risk:${milestone.key}:due=${from}`,
      round: 0,
      personId: meera.personId,
      personName: "Meera",
      agentId: env.lead.agentId,
      recordId: milestone.recordId,
      key: milestone.key,
      title: milestone.title,
      rev: now!.rev,
      from,
      to,
      fromDay: "Sun 29 Nov",
      toDay: "Wed 2 Dec",
    },
  }));
  const dueAt = (at: number) => env.records.update(orgId, writer, milestone.key, { dueAt: at });
  return {
    ready: { input: yield* input, ctx: hostCtx },
    change: dueAt(from + DAY_MS),
    again: Effect.andThen(dueAt(from), input).pipe(
      Effect.map((one) => ({ input: one, ctx: hostCtx })),
    ),
    witness:
      kind === "move_due"
        ? env.records.get(orgId, milestone.key).pipe(Effect.map((one) => one?.dueAt))
        : env.sql`SELECT handled_by_id, handled_note FROM kin_pulse_facts
            WHERE org_id = ${orgId} AND fact_key LIKE ${`milestone_%:${milestone.key}:%`}`,
  };
});

/** Kin's own cards' actions, each sealed by the host from its card's record. */
const KIN_CARD_FIXTURES = {
  "bills.sender": Effect.fn("test.billSender")(function* (env: Env) {
    const address = "bills@inkspot.example";
    const sender = (state: string, widgetId: string | null) =>
      env.sql`INSERT INTO kin_bill_senders (org_id, address, state, widget_id, seen_count,
          first_seen_at, last_seen_at, created_at)
        VALUES (${orgId}, ${address}, ${state}, ${widgetId}, 1, ${started}, ${started}, ${started})
        ON CONFLICT (org_id, address) DO UPDATE SET state = excluded.state,
          widget_id = excluded.widget_id`;
    yield* sender("candidate", null);
    const input = {
      plan: { kind: "bill_sender" as const, address, state: "approved" as const },
    };
    return {
      ready: { input, ctx: hostCtx },
      change: sender("declined", null),
      again: sender("candidate", "run-bills.sender").pipe(Effect.as({ input, ctx: hostCtx })),
      witness: env.sql`SELECT state FROM kin_bill_senders WHERE org_id = ${orgId}`,
    };
  }),
  "people.leaver": Effect.fn("test.leaver")(function* (env: Env) {
    const { row: client } = yield* env.records.create(orgId, writer, {
      list: "clients",
      title: "Bluefin Cold Stores",
      owner: { _tag: "person", personId: arjun.personId },
      originKey: "arjun-client",
    });
    yield* env.sql`UPDATE kin_records SET category = 'client', state = 'open'
      WHERE org_id = ${orgId} AND record_id = ${client.recordId}`;
    const removedAt = started - DAY_MS;
    const gone = (at: number | null) =>
      env.sql`UPDATE kin_people SET removed_at = ${at}
        WHERE org_id = ${orgId} AND person_id = ${arjun.personId}`;
    yield* gone(removedAt);
    const input = {
      plan: {
        kind: "leaver" as const,
        personId: arjun.personId,
        personName: "Arjun",
        removedAt,
        to: { personId: meera.personId, name: "Meera" },
      },
    };
    return {
      ready: { input, ctx: hostCtx },
      change: gone(null),
      again: gone(removedAt).pipe(Effect.as({ input, ctx: hostCtx })),
      witness: env.records.get(orgId, client.key).pipe(Effect.map((row) => row?.ownerId)),
    };
  }),
  "facts.waited": Effect.fn("test.waited")(function* (env: Env) {
    const { row } = yield* env.records.create(orgId, writer, {
      list: "work",
      title: "Revised pilot quote",
      owner: { _tag: "person", personId: zoya.personId },
      originKey: "waited-quote",
    });
    const waits = env.records.update(orgId, writer, row.key, {
      state: "waiting",
      waitingOn: { _tag: "person", personId: meera.personId },
    });
    yield* waits;
    const input = Effect.map(env.records.get(orgId, row.key), (now) => ({
      plan: {
        kind: "waited_answer" as const,
        answer: "done" as const,
        factKey: `waiting_long:${row.key}`,
        round: 0,
        personId: meera.personId,
        personName: "Meera",
        agentId: env.lead.agentId,
        recordId: row.recordId,
        key: row.key,
        title: row.title,
        rev: now!.rev,
        holder: { personId: zoya.personId, name: "Zoya" },
        until: null,
        day: null,
      },
    }));
    return {
      ready: { input: yield* input, ctx: hostCtx },
      change: env.records.update(orgId, writer, row.key, { state: "open" }),
      again: Effect.andThen(waits, input).pipe(Effect.map((one) => ({ input: one, ctx: hostCtx }))),
      witness: env.records.get(orgId, row.key).pipe(Effect.map((one) => one?.state)),
    };
  }),
  "facts.move_due": (env: Env) => milestoneDue(env, "move_due"),
  "facts.keep_due": (env: Env) => milestoneDue(env, "keep_due"),
  "recommend.suggestion": Effect.fn("test.suggestion")(function* (env: Env) {
    const limits = (leadUnits: number) =>
      env.sql`INSERT INTO kin_budget_limits (org_id, limits_json)
        VALUES (${orgId}, ${JSON.stringify({ leadUnits, workerUnits: 40 })})
        ON CONFLICT (org_id) DO UPDATE SET limits_json = excluded.limits_json`;
    yield* limits(100);
    const recId = "rec-limit";
    const plan = {
      kind: "recommend" as const,
      answer: "not_now" as const,
      recId,
      rule: "daily_limit",
      subject: "daily_limit",
      change: {
        kind: "daily_limit" as const,
        fromLeadUnits: 100,
        fromWorkerUnits: 40,
        fromName: "Usual",
        toLeadUnits: 200,
        toWorkerUnits: 80,
        toName: "Twice usual",
      },
    };
    const state = (to: string) =>
      env.sql`UPDATE kin_recommendations SET state = ${to}
        WHERE org_id = ${orgId} AND rec_id = ${recId}`;
    yield* env.sql`INSERT INTO kin_recommendations (org_id, rec_id, rule, subject, widget_id,
        change_json, noticed, state, posted_at)
      VALUES (${orgId}, ${recId}, ${plan.rule}, ${plan.subject}, 'run-recommend.suggestion',
        ${JSON.stringify(plan.change)}, 'The daily limit ran out on 4 of the last 7 days.',
        'open', ${started})`;
    return {
      ready: { input: { plan }, ctx: hostCtx },
      change: state("stale"),
      again: state("open").pipe(Effect.as({ input: { plan }, ctx: hostCtx })),
      witness: env.sql`SELECT state FROM kin_recommendations
        WHERE org_id = ${orgId} AND rec_id = ${recId}`,
    };
  }),
};

/**
 * One entry's records, by its name: drawn as offered (`ready`), changed under the card (`change`),
 * then restored and offered again (`again`); `witness` is what a run changes.
 */
/** A company mailbox's proposal waiting on its card, as `KinConnections.askFor` stores it. */
const mailFixture = Effect.fn("test.mailFixture")(function* (env: Env, name: ActionName) {
  const askId = `ask_${name.replace(".", "_")}`;
  yield* env.sql`INSERT INTO kin_connections (org_id, connection_id, preset, label, kind,
      url_host, auth, reach, state, created_at, updated_at)
    VALUES (${orgId}, 'juniper-mail', 'google', 'Gmail', 'builtin', '', 'oauth', 'closed',
      'active', ${started}, ${started})
    ON CONFLICT DO NOTHING`;
  yield* env.sql`INSERT INTO kin_connection_asks (org_id, ask_id, connection_id, tool_name,
      pin_digest, payload_json, agent_id, wakeup_id, chat_id, widget_id, proposed_at)
    VALUES (${orgId}, ${askId}, 'juniper-mail', 'mail_send', 'pin', '{}', ${env.lead.agentId},
      ${env.lead.wakeupId}, ${env.direct.chatId}, ${`guard-${name}`}, ${started})`;
  const ctx: PrepareCtx = { by: "host", orgId };
  return {
    ready: { input: { connectionAskId: askId }, ctx },
    change: env.sql`UPDATE kin_connection_asks SET state = 'stale',
        reason = 'The mailbox it would go from was disconnected, so nothing was sent.'
      WHERE org_id = ${orgId} AND ask_id = ${askId}`.pipe(Effect.asVoid),
    again: env.sql`UPDATE kin_connection_asks SET state = 'open', reason = NULL,
        widget_id = ${`run-${name}`}
      WHERE org_id = ${orgId} AND ask_id = ${askId}`.pipe(
      Effect.as({ input: { connectionAskId: askId }, ctx }),
    ),
    witness: env.sql`SELECT state, decided_by AS "decidedBy" FROM kin_connection_asks
      WHERE org_id = ${orgId} AND ask_id = ${askId}`,
  };
});
/**
 * The connection's own Confirm, as far as a mail entry reaches it: the proposal moves once, as the
 * person who tapped. Its checks are `MailEndToEnd.test.ts`'s.
 */
const connectionsStub = Layer.unwrap(
  Effect.map(SqlClient.SqlClient, (sql) =>
    Layer.mock(KinConnections)({
      answerAsk: (input) =>
        sql<{ askId: string }>`UPDATE kin_connection_asks
            SET state = ${input.confirmed ? "sending" : "declined"}, decided_by = ${input.personId}
          WHERE org_id = ${input.orgId} AND ask_id = ${input.askId ?? ""}
            AND widget_id = ${input.widgetId} AND state = 'open'
          RETURNING ask_id AS "askId"`.pipe(
          Effect.orDie,
          Effect.flatMap(([moved]) =>
            moved === undefined
              ? Effect.fail(new KinChatError({ reason: "widget_changed", message: "Answered." }))
              : Effect.succeed({
                  _tag: input.confirmed ? ("send" as const) : ("declined" as const),
                  askId: moved.askId,
                }),
          ),
        ),
    }),
  ),
);

const FIXTURES = {
  ...KIN_CARD_FIXTURES,
  "task.done": task("done"),
  "task.drop": task("drop"),
  "list.create": Effect.fn("test.list")(function* (env: Env) {
    const proposal = yield* proposalFor(orgId, {
      name: "Reefer checks",
      noun: "check",
      prefix: "RFC",
      fields: [{ label: "Truck", type: "text" }],
    });
    const proposalId = yield* propose({
      orgId,
      agentId: env.lead.agentId,
      wakeupId: env.lead.wakeupId,
      chatId: env.direct.chatId,
      proposal,
      now: started,
    });
    const ctx = yield* agentCtx(env);
    const defined = (at: number | null) =>
      env.sql`UPDATE kin_list_proposals SET defined_at = ${at}
        WHERE org_id = ${orgId} AND proposal_id = ${proposalId}`.pipe(Effect.asVoid);
    return {
      ready: { input: target(proposalId), ctx },
      change: defined(started),
      again: defined(null).pipe(Effect.as({ input: target(proposalId), ctx })),
      witness: env.sql`SELECT register_id FROM kin_registers
        WHERE org_id = ${orgId} AND name = 'Reefer checks'`,
    };
  }),
  "money.record_payment": Effect.fn("test.recordPayment")(function* (env: Env) {
    yield* invoicesList;
    const { invoice } = yield* issuedInvoice(env, "INV/26-27/031", 400);
    const bank = yield* ensureBankList(orgId, started);
    const { row: credit } = yield* env.records.create(orgId, system, {
      list: bank.id,
      title: "CR JUNIPER COLD CHAIN INV/26-27/031",
      owner,
      amount: INR(400),
      dateAt: started - DAY_MS,
      fields: { direction: "credit", reference: "INVENTED-00031", account: "Invented Bank 0001" },
      originKey: "credit-031",
    });
    const ctx = yield* agentCtx(env);
    return {
      ready: { input: target(credit.key), ctx },
      change: notes(env, credit.key, "Seen on the statement."),
      again: notes(env, credit.key, "").pipe(Effect.as({ input: target(credit.key), ctx })),
      witness: env.records.get(orgId, invoice.key).pipe(Effect.map((row) => row?.paid)),
    };
  }),
  "money.apply_credit": Effect.fn("test.applyCredit")(function* (env: Env) {
    yield* invoicesList;
    const { client, invoice } = yield* issuedInvoice(env, "INV/26-27/032", 400);
    const advance = yield* recordReceipt({
      orgId,
      writer,
      advance: {
        client: client.key,
        amount: INR(150),
        receivedOn: "2026-11-20",
        originKey: "advance-032",
      },
      extras: {},
    });
    const input = target(`${advance.key} ${invoice.key}`);
    const ctx = yield* agentCtx(env);
    return {
      ready: { input, ctx },
      change: notes(env, invoice.key, "Client asked for a copy."),
      again: notes(env, invoice.key, "").pipe(Effect.as({ input, ctx })),
      witness: env.records.get(orgId, advance.key).pipe(Effect.map((row) => row?.fieldsJson)),
    };
  }),
  "money.mark_repaid": Effect.fn("test.markRepaid")(function* (env: Env) {
    const { expense, bank } = yield* repayment(env, 4_200, "mark");
    const ctx = yield* agentCtx(env);
    return {
      ready: { input: target(bank.key), ctx },
      change: notes(env, expense.key, "Receipt filed."),
      again: notes(env, expense.key, "").pipe(Effect.as({ input: target(bank.key), ctx })),
      witness: env.records.get(orgId, expense.key).pipe(Effect.map((row) => row?.fieldsJson)),
    };
  }),
  "money.undo_repaid": Effect.fn("test.undoRepaid")(function* (env: Env) {
    const entry = CATALOGUE.get("money.mark_repaid")!;
    const ctx = yield* agentCtx(env);
    /** A repayment marked on its own card, and the Undo that tap sealed there. */
    const marked = Effect.fn("test.marked")(function* (rupees: number, tag: string) {
      const { expense, bank } = yield* repayment(env, rupees, tag);
      const { plan } = yield* prepare("money.mark_repaid", target(bank.key), ctx);
      const widget = widgetIn(env, `undo-${tag}`);
      yield* entry.run(plan, tapCtx(env, widget, plan));
      const sealed = yield* planFor({
        orgId,
        chatId: env.direct.chatId,
        widgetId: widget.widgetId,
        optionId: KIN_CHOICE_UNDO_ACTION,
      });
      const host: PrepareCtx = { by: "host", orgId };
      return { expense, ready: { input: { undo: sealed!.plan }, ctx: host } };
    });
    const first = yield* marked(3_100, "first");
    const second = yield* marked(2_700, "second");
    return {
      ready: first.ready,
      change: notes(env, first.expense.key, "Checked with Zoya."),
      again: Effect.succeed(second.ready),
      witness: env.records
        .get(orgId, second.expense.key)
        .pipe(Effect.map((row) => row?.fieldsJson)),
    };
  }),
  "money.record_bill": Effect.fn("test.recordBill")(function* (env: Env) {
    yield* expensesList(env);
    const { row: bill } = yield* env.records.create(orgId, writer, {
      list: "expenses",
      title: "Cold room rent",
      state: "open",
      owner,
      amount: INR(450),
      dueAt: started + 5 * DAY_MS,
      fields: { vendor: "Cold room rent" },
      originKey: "suggested-bill",
      confirmed: false,
    });
    const ctx = yield* agentCtx(env);
    return {
      ready: { input: target(bill.key), ctx },
      change: notes(env, bill.key, "Renewal checked."),
      again: notes(env, bill.key, "").pipe(Effect.as({ input: target(bill.key), ctx })),
      witness: stateOf(env, bill.key),
    };
  }),
  "money.mark_bill_paid": Effect.fn("test.markBillPaid")(function* (env: Env) {
    yield* expensesList(env);
    const { row: bill } = yield* env.records.create(orgId, writer, {
      list: "expenses",
      title: "Office rent",
      state: "open",
      owner,
      amount: INR(450),
      dueAt: started + DAY_MS,
      fields: { vendor: "Office rent" },
      originKey: "office-rent",
    });
    const bank = yield* debit(env, "Office rent", 450, "office-rent-debit");
    const ctx = yield* agentCtx(env);
    return {
      ready: { input: target(bank.key), ctx },
      change: notes(env, bank.key, "Checked against the bank."),
      again: notes(env, bank.key, "").pipe(Effect.as({ input: target(bank.key), ctx })),
      witness: stateOf(env, bill.key),
    };
  }),
  "money.correct_payment": Effect.fn("test.correctPayment")(function* (env: Env) {
    yield* invoicesList;
    const { invoice } = yield* issuedInvoice(env, "INV/26-27/033", 400);
    const paid = yield* env.records.pay(orgId, writer, invoice.key, {
      amount: INR(350),
      paidOn: "2026-11-20",
      originKey: "manual-033",
    });
    const extra = { paymentId: "" };
    const ctx = yield* agentCtx(env);
    const corrected = (amount: string) => ({
      input: { target: `${invoice.key} ${paid.paymentId}`, amount },
      ctx,
    });
    return {
      ready: corrected("300"),
      change: env.records
        .pay(orgId, writer, invoice.key, {
          amount: INR(20),
          paidOn: "2026-11-21",
          originKey: "manual-033-more",
        })
        .pipe(
          Effect.map((more) => {
            extra.paymentId = more.paymentId;
          }),
        ),
      again: Effect.suspend(() =>
        env.records.voidPayment(orgId, writer, invoice.key, extra.paymentId),
      ).pipe(Effect.as(corrected("250"))),
      witness: env.sql`SELECT amount_minor AS minor FROM kin_record_payments
        WHERE org_id = ${orgId} AND record_id = ${invoice.recordId} AND voided_at IS NULL
        ORDER BY amount_minor`,
    };
  }),
  "money.invoice_amount": Effect.fn("test.invoiceAmount")(function* (env: Env) {
    yield* invoicesList;
    const { invoice } = yield* issuedInvoice(env, "INV/26-27/034", 400);
    const ctx = yield* agentCtx(env);
    const input = { target: invoice.key, amount: "450" };
    const payment = { id: "" };
    return {
      ready: { input, ctx },
      change: env.records
        .pay(orgId, writer, invoice.key, {
          amount: INR(100),
          paidOn: "2026-11-22",
          originKey: "part-034",
        })
        .pipe(
          Effect.map((paid) => {
            payment.id = paid.paymentId;
          }),
        ),
      again: Effect.suspend(() =>
        env.records.voidPayment(orgId, writer, invoice.key, payment.id),
      ).pipe(Effect.as({ input, ctx })),
      witness: env.records.get(orgId, invoice.key).pipe(Effect.map((row) => row?.amountMinor)),
    };
  }),
  "mail.send": (env: Env) => mailFixture(env, "mail.send"),
  "mail.cancel": (env: Env) => mailFixture(env, "mail.cancel"),
} satisfies Record<ActionName, unknown>;

/** Meera's tap, as the co-owner, on a card in Rhea's chat. */
const tapCtx = (env: Env, widget: KinWidget, plan: CardPlan): TapCtx => ({
  tap: { orgId, widget, personId: meera.personId, memberId: undefined, now: started },
  records: env.records,
  chat: env.chat,
  owner: true,
  draws: "draw" in plan ? [plan.draw] : [],
  answering: [widget.widgetId],
});

it.effect("every catalogue entry prepares a card, refuses a stale record, and runs once", () =>
  Effect.gen(function* () {
    const seeded = yield* seed();
    const sql = yield* SqlClient.SqlClient;
    const lead = yield* askTurn("Sort out Juniper's money", seeded.direct.chatId);
    const env: Env = { ...seeded, lead };
    assert.sameMembers([...CATALOGUE.keys()], Object.keys(ASK_ACTIONS));
    for (const [name, entry] of CATALOGUE) {
      const fixture = fixtureOf(name);
      if (fixture === undefined) return assert.fail(`${name} needs a fixture`);
      const { ready, change, again, witness } = yield* fixture(env);
      const drawn = yield* prepare(name, ready.input, ready.ctx);
      assert.isNotEmpty(drawn.button, name);
      assert.isNotEmpty(drawn.line, name);
      assert.strictEqual(drawn.plan.kind, entry.kind, name);
      assert.deepStrictEqual(entry.shown(drawn.plan), { button: drawn.button, line: drawn.line });

      const widget = widgetIn(env, `guard-${name}`);
      if (entry.tapper === "owner_level") {
        const member = tapCtx(env, widget, drawn.plan);
        const notTheirs = yield* entry
          .check(drawn.plan, {
            ...member,
            owner: false,
            tap: { ...member.tap, personId: zoya.personId },
          })
          .pipe(Effect.flip);
        assert.include(notTheirs, { reason: "not_allowed" }, name);
      }

      yield* change;
      const refused = yield* entry
        .check(drawn.plan, tapCtx(env, widget, drawn.plan))
        .pipe(Effect.flip);
      assert.oneOf(
        (refused as { readonly _tag?: string })._tag,
        ["KinCardStale", "KinChatError"],
        name,
      );
      const staleTap = yield* runTap(entry, drawn.plan, tapCtx(env, widget, drawn.plan)).pipe(
        Effect.result,
      );
      if (staleTap._tag === "Success")
        assert.match(staleTap.success.title, /^(Nothing was done|Not recorded|Not sent)$/, name);

      const fresh = yield* again;
      const offered = yield* prepare(name, fresh.input, fresh.ctx);
      const ctx = tapCtx(env, widgetIn(env, `run-${name}`), offered.plan);
      yield* entry.check(offered.plan, ctx);
      const before = JSON.stringify(yield* witness);
      yield* sql.withTransaction(entry.run(offered.plan, ctx));
      const once = JSON.stringify(yield* witness);
      assert.notStrictEqual(once, before, `${name} applied`);
      yield* sql.withTransaction(entry.run(offered.plan, ctx)).pipe(Effect.exit);
      assert.strictEqual(JSON.stringify(yield* witness), once, `${name} applied once`);
    }
  }).pipe(Effect.provide(connectionsStub.pipe(Layer.provideMerge(layer)))),
);

// Kin's own cards' actions are the host's alone: no agent turn seals one, through the catalogue,
// through kin_ask's tool handler, or by carrying the host's own plan on an agent's ask.
it.effect("no agent turn or kin_ask input reaches an action of Kin's own cards", () =>
  Effect.gen(function* () {
    const seeded = yield* seed();
    const lead = yield* askTurn("Sort out the cards", seeded.direct.chatId, rhea);
    const env: Env = { ...seeded, lead };
    const asks = env.sql<{ n: number }>`SELECT COUNT(*) AS n FROM kin_asks`;
    for (const [name, kind] of Object.entries(KIN_CARD_ACTIONS)) {
      const { ready } = yield* fixtureOf(name as ActionName)!(env);
      const refused = yield* prepare(name as ActionName, ready.input, yield* agentCtx(env)).pipe(
        Effect.flip,
      );
      assert.strictEqual(refused.message, "This action can't be offered from here.", name);
      const before = yield* asks;
      const input = {
        question: "Go ahead?",
        answers: [{ label: "Yes", run: kind }, { label: "No" }],
        about: ["P-12"],
      };
      yield* inAskTurn(lead, "kin_ask", input, (turn, here) =>
        askQuestion(turn, here, input as never),
      ).pipe(Effect.flip);
      const sealed = yield* prepare(name as ActionName, ready.input, ready.ctx);
      const carried = yield* env.asks
        .open({
          source: "agent",
          wakeupId: lead.wakeupId,
          orgId,
          agentId: lead.agentId,
          askerChatId: env.direct.chatId,
          to: rhea.personId,
          about: [],
          clientId: `carry-${name}`,
          question: "Go ahead?",
          options: [{ label: "Yes" }, { label: "No" }],
          plans: [{ plan: sealed.plan, label: sealed.button, line: sealed.line }],
        })
        .pipe(Effect.flip);
      assert.strictEqual(carried.message, "This action can't run from an ask.", name);
      assert.deepStrictEqual(yield* asks, before, name);
    }
  }).pipe(Effect.provide(withConnections)),
);

it("an entry without check can't be defined", () => {
  const entry = CATALOGUE.get("task.done")!;
  assert.throws(
    () =>
      // @ts-expect-error: an entry needs its check, so the type refuses it too.
      define({
        name: entry.name,
        kind: entry.kind,
        protected: entry.protected,
        tapper: entry.tapper,
        sealedBy: entry.sealedBy,
        input: entry.input,
        prepare: entry.prepare,
        shown: entry.shown,
        run: entry.run,
      }),
    /needs check/,
  );
});

it("who may tap each action is the owner level, but for a task's own people", () => {
  assert.deepStrictEqual(
    Object.fromEntries(
      [...CATALOGUE].map(([name, entry]) => [name, [entry.tapper, entry.protected]]),
    ),
    {
      "bills.sender": ["owner_level", false],
      "people.leaver": ["owner_level", true],
      "facts.waited": ["turn_people", false],
      "facts.move_due": ["turn_people", false],
      "facts.keep_due": ["turn_people", false],
      "recommend.suggestion": ["owner_level", true],
      "task.done": ["turn_people", false],
      "task.drop": ["turn_people", false],
      "list.create": ["owner_level", false],
      "money.record_payment": ["owner_level", true],
      "money.apply_credit": ["owner_level", true],
      "money.mark_repaid": ["owner_level", true],
      "money.undo_repaid": ["owner_level", true],
      "money.record_bill": ["owner_level", true],
      "money.mark_bill_paid": ["owner_level", true],
      "money.correct_payment": ["owner_level", true],
      "money.invoice_amount": ["owner_level", true],
      "mail.send": ["owner_level", true],
      "mail.cancel": ["owner_level", true],
    },
  );
});

it.effect("a stale list card says whether the list was made or the proposal changed", () =>
  Effect.gen(function* () {
    const seeded = yield* seed();
    const lead = yield* askTurn("Track the reefer checks", seeded.direct.chatId);
    const env: Env = { ...seeded, lead };
    const ctx = yield* agentCtx(env);
    const entry = CATALOGUE.get("list.create")!;
    const proposed = Effect.fn("test.proposed")(function* (name: string, prefix: string) {
      const proposalId = yield* propose({
        orgId,
        agentId: lead.agentId,
        wakeupId: lead.wakeupId,
        chatId: seeded.direct.chatId,
        proposal: yield* proposalFor(orgId, {
          name,
          noun: "check",
          prefix,
          fields: [{ label: "Truck", type: "text" }],
        }),
        now: started,
      });
      const { plan } = yield* prepare("list.create", target(proposalId), ctx);
      return { proposalId, plan };
    });
    const made = yield* proposed("Reefer checks", "RFC");
    yield* seeded.sql`UPDATE kin_list_proposals SET defined_at = ${started}
      WHERE org_id = ${orgId} AND proposal_id = ${made.proposalId}`;
    const changed = yield* proposed("Dock checks", "DCK");
    yield* seeded.sql`UPDATE kin_list_proposals SET definition_json = '{}'
      WHERE org_id = ${orgId} AND proposal_id = ${changed.proposalId}`;
    const tap = (plan: CardPlan, id: string) =>
      runTap(entry, plan, tapCtx(env, widgetIn(env, id), plan));
    assert.strictEqual(
      (yield* tap(made.plan, "made")).text,
      "The list was already made, so nothing was done.",
    );
    assert.strictEqual(
      (yield* tap(changed.plan, "changed")).text,
      "The proposal changed, so nothing was done.",
    );
  }).pipe(Effect.provide(withConnections)),
);
