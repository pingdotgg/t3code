import { assert, it } from "@effect/vitest";
import {
  KinChatError,
  KinChoiceCardState,
  type KinSendCard,
  type KinWidget,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import { KinChatService } from "../chat/KinChatService.ts";
import { askQuestion, inAskTurn } from "../questions/askTool.ts";
import {
  agentId,
  askTurn,
  groupId,
  layer,
  meera,
  orgId,
  rhea,
  seed,
  started,
  zoya,
} from "../questions/KinAsks.testkit.ts";
import { prepare } from "../widgets/actionCatalogue.ts";
import { run } from "../widgets/cardActions.ts";
import { KinRecords } from "../work/KinRecords.ts";
import { KinConnections } from "./ConnectionsService.ts";

const decode = Schema.decodeUnknownSync(KinChoiceCardState);
const CANT = "This action can't run from an ask.";
const send: KinSendCard = {
  service: "Gmail",
  action: "email",
  from: "accounts@tidewater.example",
  account: "accounts@tidewater.example",
  to: ["orders@junipercold.example"],
  cc: [],
  subject: "Invoice 42",
  body: "Hi Juniper Cold Chain, the invoice is attached.",
  attachments: [],
  outcome: null,
};

/** A proposal to send, as a connection's "Ask me" call stores it before its card is drawn. */
const proposal = Effect.fn("test.proposal")(function* (askId: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`INSERT INTO kin_connections (org_id, connection_id, preset, label, kind, url_host,
      auth, reach, state, created_at, updated_at)
    VALUES (${orgId}, 'mail', 'google', 'Gmail', 'builtin', '', 'oauth', 'closed', 'active',
      ${started}, ${started})
    ON CONFLICT DO NOTHING`;
  yield* sql`INSERT INTO kin_connection_asks (org_id, ask_id, connection_id, tool_name, pin_digest,
      payload_json, agent_id, wakeup_id, chat_id, proposed_at)
    VALUES (${orgId}, ${askId}, 'mail', 'mail_send', 'pin', '{}', ${agentId}, 'open-turn',
      ${groupId}, ${started})`;
});

/** Confirm and Cancel, sealed by the host on one proposal: what a connection's card carries. */
const sealed = Effect.fn("test.sealed")(function* (askId: string) {
  const host = { by: "host", orgId } as const;
  return yield* Effect.forEach(["mail.send", "mail.cancel"] as const, (name) =>
    prepare(name, { connectionAskId: askId }, host).pipe(
      Effect.map((one) => ({ plan: one.plan, label: one.button, line: one.line })),
    ),
  );
});

const card = (
  plans: Effect.Success<ReturnType<typeof sealed>> | [],
  extra: KinSendCard = send,
) => ({
  question: "Send this email from Gmail?",
  detail: "To: orders@junipercold.example\nSubject: Invoice 42",
  options: [{ label: "Confirm" }, { label: "Cancel" }],
  plans,
  extras: { send: extra },
});

/**
 * The connection's own Confirm, as far as a card's tap reaches it: the proposal moves once, as
 * the person who tapped. What it sends is `MailEndToEnd.test.ts`'s.
 */
const connections = Layer.unwrap(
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

/** The seeded company, with a card's tap running its sealed plan against `connections`. */
const seeded = Effect.fn("test.seedConfirm")(function* () {
  const env = yield* seed();
  const chat = yield* KinChatService;
  const records = yield* KinRecords;
  const stub = yield* Layer.build(connections);
  const services =
    yield* Effect.context<Exclude<Effect.Services<ReturnType<typeof run>>, KinConnections>>();
  yield* chat.attachChoiceAnswers((input) =>
    input.plan === undefined
      ? Effect.undefined
      : run(input, input.plan, { records, chat }).pipe(
          Effect.provideContext(stub),
          Effect.provide(services),
        ),
  );
  const openSend = (askId: string) =>
    Effect.gen(function* () {
      yield* proposal(askId);
      const plans = yield* sealed(askId);
      const opened = yield* env.asks.open({
        source: "host",
        orgId,
        agentId,
        askerChatId: groupId,
        to: { level: "owner" },
        about: [askId],
        clientId: `kin-connection-ask:${askId}`,
        render: () => card(plans),
      });
      // The proposal learns its card, as `KinConnections.openSendCard` binds it.
      yield* env.sql`UPDATE kin_connection_asks SET widget_id = (SELECT widget_id FROM kin_asks
          WHERE ask_id = ${opened.askId})
        WHERE ask_id = ${askId}`;
      return opened;
    });
  const proposed = (askId: string) =>
    env.sql<{ state: string; decidedBy: string | null }>`SELECT state,
        decided_by AS "decidedBy" FROM kin_connection_asks WHERE ask_id = ${askId}`.pipe(
      Effect.map(([row]) => row),
    );
  return { ...env, openSend, proposed };
});

const confirm = (widget: KinWidget, clientActionId = `tap:${widget.widgetId}`) => ({
  widgetId: widget.widgetId,
  revision: widget.revision,
  actionId: "choose",
  value: "option-1",
  clientActionId,
});

it.effect(
  "the ask record takes a send only from the host, on its own sealed mail_send plan, when it opens and when it revises",
  () =>
    Effect.gen(function* () {
      const { asks, open, openSend, sql } = yield* seeded();
      const opened = yield* openSend("ask_juniper");
      const [row] = yield* sql<{ recipient: string; protected: number }>`SELECT recipient,
          protected FROM kin_asks WHERE ask_id = ${opened.askId}`;
      assert.deepStrictEqual(row, { recipient: "owner_level", protected: 1 });
      const { widget } = yield* asks.read(opened.askId, [meera]);
      assert.deepInclude(decode(widget.state).send, { subject: "Invoice 42" });

      // Without the host's send plan, or with only its Cancel, the send is refused as before.
      yield* proposal("ask_bare");
      const [, cancelOnly] = yield* sealed("ask_bare");
      for (const plans of [[], [undefined, cancelOnly!]] as const)
        assert.propertyVal(
          yield* Effect.flip(
            asks.open({
              source: "host",
              orgId,
              agentId,
              askerChatId: groupId,
              to: { level: "owner" },
              about: ["ask_bare"],
              clientId: `bare-${plans.length}`,
              render: () => ({ ...card([]), plans }),
            }),
          ),
          "message",
          CANT,
        );
      // An agent's ask that carries a send stays refused, its plan the host's own or not.
      const plans = yield* sealed("ask_juniper");
      assert.propertyVal(
        yield* Effect.flip(open({ clientId: "agent-send", to: rhea.personId, ...card(plans) })),
        "message",
        CANT,
      );
      // Revised: the same plan carries the new words; without it, nothing changes.
      assert.propertyVal(
        yield* Effect.flip(
          asks.revise({
            orgId,
            askId: opened.askId,
            render: () => card([]),
          }),
        ),
        "message",
        CANT,
      );
      const revised = yield* asks.revise({
        orgId,
        askId: opened.askId,
        expectedRevision: widget.revision,
        render: () => card(plans, { ...send, body: "Hi Juniper, the corrected invoice." }),
      });
      assert.strictEqual(revised.revision, widget.revision + 1);
      const after = (yield* asks.read(opened.askId, [meera])).widget;
      assert.deepInclude(decode(after.state).send, { body: "Hi Juniper, the corrected invoice." });
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "no kin_ask input reaches the send door: the host's card is the only one that has it",
  () =>
    Effect.gen(function* () {
      const { openSend, sql, direct } = yield* seeded();
      yield* openSend("ask_juniper");
      const lead = yield* askTurn("Send Juniper the invoice", direct.chatId, rhea);
      const ask = (input: Parameters<typeof askQuestion>[2]) =>
        inAskTurn(lead, "kin_ask", input, (turn, chatId) => askQuestion(turn, chatId, input));
      const base = { to: "Rhea", question: "Send Juniper the invoice?" };
      const named = { name: "mail.send", input: { connectionAskId: "ask_juniper" } };
      for (const input of [
        { ...base, answers: [{ label: "Send", run: "mail.send" }, { label: "Not now" }] },
        { ...base, answers: [{ label: "Send", action: named }, { label: "Not now" }] },
        { ...base, answers: [{ label: "Send" }, { label: "Not now" }], action: named },
      ])
        yield* Effect.flip(ask(input));
      // A send among its fields is not one of kin_ask's: its card is a plain question.
      const withSend = { ...base, answers: [{ label: "Send" }, { label: "Not now" }], send };
      yield* ask(withSend);
      // Only the host's own card holds a send plan, and only one card shows a send.
      assert.deepStrictEqual(
        yield* sql<{ n: number }>`SELECT count(*) AS n FROM kin_card_plans
        WHERE json_extract(plan_json, '$.kind') IN ('mail_send', 'mail_cancel')`,
        [{ n: 2 }],
      );
      assert.deepStrictEqual(
        yield* sql<{ n: number }>`SELECT count(*) AS n FROM kin_widgets
        WHERE json_type(state_json, '$.send') IS NOT NULL`,
        [{ n: 1 }],
      );
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "the host seals only the proposal's row id, and the tap reads that row again: one gone stale sends nothing",
  () =>
    Effect.gen(function* () {
      const { asks, chat, openSend, proposed, sql } = yield* seeded();
      const opened = yield* openSend("ask_juniper");
      const { widget } = yield* asks.read(opened.askId, [meera]);
      assert.deepStrictEqual(
        (yield* sql<{ plan: string }>`SELECT plan_json AS plan FROM kin_card_plans
          WHERE widget_id = ${widget.widgetId} ORDER BY option_id`).map((one) =>
          JSON.parse(one.plan),
        ),
        [
          { kind: "mail_send", connectionAskId: "ask_juniper" },
          { kind: "mail_cancel", connectionAskId: "ask_juniper" },
        ],
      );
      // The mailbox went after the card was drawn: Meera's Confirm finds it so and sends nothing.
      const gone = "The mailbox it would go from was disconnected, so nothing was sent.";
      yield* sql`UPDATE kin_connection_asks SET state = 'stale', reason = ${gone}
        WHERE ask_id = 'ask_juniper'`;
      const refused = yield* Effect.flip(chat.act([meera], confirm(widget)));
      assert.include(refused.message, gone);
      assert.deepStrictEqual(yield* proposed("ask_juniper"), { state: "stale", decidedBy: null });
      const [ended] = yield* sql<{ ending: string }>`SELECT ending FROM kin_asks
        WHERE ask_id = ${opened.askId}`;
      assert.strictEqual(ended?.ending, "moot");

      // A proposal still waiting moves once, on the tap, as Meera.
      const second = yield* openSend("ask_juniper_again");
      const card2 = (yield* asks.read(second.askId, [meera])).widget;
      yield* chat.act([meera], confirm(card2));
      assert.deepStrictEqual(yield* proposed("ask_juniper_again"), {
        state: "sending",
        decidedBy: meera.personId,
      });
    }).pipe(Effect.provide(layer)),
);

it.effect(
  "Confirm stays with the owner or a co-owner, read live and recorded as who tapped: Zoya reads not_found",
  () =>
    Effect.gen(function* () {
      const { asks, chat, openSend, proposed, sql } = yield* seeded();
      const opened = yield* openSend("ask_juniper");
      const { widget } = yield* asks.read(opened.askId, [meera]);
      assert.propertyVal(
        yield* Effect.flip(chat.act([zoya], confirm(widget, "zoya"))),
        "reason",
        "not_found",
      );
      assert.propertyVal(
        yield* Effect.flip(asks.read(opened.askId, [zoya])),
        "reason",
        "not_found",
      );
      // Made a member, Meera can't Confirm; a co-owner again, she can, and it is hers.
      yield* sql`UPDATE kin_people SET access = 'member' WHERE person_id = ${meera.personId}`;
      assert.propertyVal(
        yield* Effect.flip(chat.act([meera], confirm(widget, "meera-member"))),
        "reason",
        "not_found",
      );
      assert.deepStrictEqual(yield* proposed("ask_juniper"), { state: "open", decidedBy: null });
      yield* sql`UPDATE kin_people SET access = 'co_owner' WHERE person_id = ${meera.personId}`;
      yield* chat.act([meera], confirm(widget, "meera"));
      assert.deepStrictEqual(yield* proposed("ask_juniper"), {
        state: "sending",
        decidedBy: meera.personId,
      });
      const [answer] = yield* sql<{ answer: string }>`SELECT answer_json AS answer FROM kin_asks
        WHERE ask_id = ${opened.askId}`;
      assert.include(JSON.parse(answer!.answer), { personId: meera.personId, button: "Confirm" });
    }).pipe(Effect.provide(layer)),
);
