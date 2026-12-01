// @effect-diagnostics nodeBuiltinImport:off globalDate:off globalTimers:off - adds the look book's messages to an invented company.
/**
 * The `lookbook` seed: the lifecycle company plus one of each thing a person reads every day, so
 * every main screen has something on it. Written through real scripted turns and people's RPCs.
 */
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { passiveAsk } from "../../apps/server/src/kin/lead/passiveAsk.ts";

import {
  agentOf,
  database,
  describeResult,
  directChat,
  personIdOf,
  rpcAs,
  runTurn,
  sqlite,
} from "./actors.ts";
import { type Instance, ORG, OWNER_PERSON, readSeed, serverCli, sleep } from "./instance.ts";
import { type RpcConnection, VerifyError } from "./rpc.ts";

/** The check-in's answer, as Chief of staff writes the owner's morning brief. */
export const LOOKBOOK_BRIEF = `Good morning Rhea. One thing needs you before lunch.

## Needs you
- Orbit Dental Care's retainer invoice INV-1 (₹47,200) is 12 days late. A reminder to Anita is drafted for your Confirm in Finance's chat.

## Money
- ₹47,200 is owed to us, all of it overdue.
- The Orbit Dental recall dashboard quote (₹3,54,000) is still waiting on them.

## Clients
- Lumen Grove Clinics: no logged contact for 16 days during an open project.

## Work
- Zoya holds three booking-app tasks; the booking flow screens are due first.

## Coming up
- The Orbit Dental retainer renews in 9 days.
`;

const LONG = `Here is where the Lumen Grove booking app stands.

## Done
- The booking flow is sketched and Zoya is drawing the screens.
- The appointments API has a first schema.

## Next
- Patient onboarding copy and walkthrough
- SMS reminder integration, once the clinic picks a provider

## Risks
- The pilot clinics want reminders in two languages; that may move the beta by a week.`;

/**
 * A chat shows a message's time once per clock minute, so each step starts at the top of a new
 * minute: which messages share one is then the same every run, however fast it goes.
 */
const nextMinute = () => sleep(60_000 - (Date.now() % 60_000) + 1000);

type TurnResult = Awaited<ReturnType<typeof runTurn>>[number];
type Calls = Parameters<typeof runTurn>[1]["calls"];

function checkResults(results: ReadonlyArray<TurnResult>) {
  for (const result of results) {
    const line = describeResult(result);
    if (!/^[^:]+: ok/.test(line)) throw new VerifyError(`lookbook seed: ${line}`);
  }
}

/** One scripted turn, waited out: a turn's card posts before its reply, which must land first. */
async function turn(instance: Instance, input: Parameters<typeof runTurn>[1]) {
  await nextMinute();
  const results = await runTurn(instance, input);
  checkResults(results);
  await lookbookSettle(instance);
  return results;
}

async function checkInTurn(
  instance: Instance,
  owner: RpcConnection,
  scheduleId: string,
  calls: Calls,
) {
  await nextMinute();
  const turns = NodePath.join(instance.meta, "turns");
  NodeFS.mkdirSync(turns, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(turns, `${scheduleId}.json`), JSON.stringify({ calls }));
  await owner.call("kin.checkIns.act", { orgId: ORG, scheduleId, action: "run_now" });
  const resultPath = NodePath.join(turns, `${scheduleId}.result.json`);
  const deadline = performance.now() + 120_000;
  while (!NodeFS.existsSync(resultPath)) {
    if (performance.now() >= deadline)
      throw new VerifyError(`lookbook seed: check-in ${scheduleId} did not run`);
    await sleep(250);
  }
  const { results } = JSON.parse(NodeFS.readFileSync(resultPath, "utf8")) as {
    results: Array<TurnResult>;
  };
  checkResults(results);
  await lookbookSettle(instance);
  return results;
}

/**
 * Waits out running turns and queued fixture work due within five minutes, then two pulse scans.
 * Automatic check-ins never run a fixture script. They can wait for the owner's chat to go quiet
 * even with no `not_before`; only count them once a turn actually starts.
 */
export async function lookbookSettle(instance: Instance, quietMs = 12_000, timeoutMs = 360_000) {
  const db = database(instance);
  try {
    const deadline = performance.now() + timeoutMs;
    let last = "";
    let since = performance.now();
    while (performance.now() < deadline) {
      const row = db
        .prepare(
          `SELECT (SELECT COUNT(*) FROM kin_wakeups WHERE status = 'running')
              + (SELECT COUNT(*) FROM kin_events e WHERE state = 'queued'
                  AND NOT ${passiveAsk("e")}
                  AND NOT (e.tag = 'pulse' AND json_type(e.json, '$.checkIn.day') IS 'text')
                  AND COALESCE(not_before, 0) <= ?) AS working,
            (SELECT COUNT(*) FROM kin_messages) AS messages`,
        )
        .get(Date.now() + 5 * 60_000) as { working: number; messages: number };
      const now = `${row.working}:${row.messages}`;
      if (now !== last) {
        last = now;
        since = performance.now();
      } else if (row.working === 0 && performance.now() - since >= quietMs) return;
      await sleep(250);
    }
  } finally {
    db.close();
  }
  throw new VerifyError(`lookbook seed: agents still working after ${timeoutMs / 1000} s`);
}

export async function lookbookTurns(instance: Instance) {
  await lookbookSettle(instance);
  // Chief of staff: a short reply (the seed's "Wrote the brief."), the brief, a long reply, a short one.
  const chief = agentOf(instance, "chief");
  const chiefChat = readSeed(instance)!.agents.chief!.ownerChatId;
  const owner = await rpcAs(instance, "owner");
  try {
    const saved = (await owner.call("kin.checkIns.save", {
      orgId: ORG,
      agentId: chief.agentId,
      title: "Morning brief",
      what: "Tell me what needs me today, by section.",
      at: "11:00",
      days: [1, 2, 3, 4, 5],
    })) as { checkIns: ReadonlyArray<{ scheduleId: string; title: string }> };
    const scheduleId = saved.checkIns.find((one) => one.title === "Morning brief")?.scheduleId;
    if (scheduleId === undefined) throw new VerifyError("lookbook seed: the check-in wasn't saved");
    const [sent] = await checkInTurn(instance, owner, scheduleId, [
      { name: "kin_send", arguments: { level: "now", text: LOOKBOOK_BRIEF } },
    ]);
    const response = sent?.response as
      | { result?: { structuredContent?: { sent?: boolean; messageId?: string } } }
      | undefined;
    const posted = response?.result?.structuredContent;
    if (posted?.sent !== true || posted.messageId === undefined)
      throw new VerifyError("lookbook seed: the brief was not sent");
    const db = database(instance);
    try {
      const brief = db
        .prepare(
          `SELECT 1 FROM kin_messages WHERE chat_id = ? AND message_id = ?
            AND author_kind = 'agent' AND form = 'brief' AND status = 'posted'`,
        )
        .get(chiefChat, posted.messageId);
      if (brief === undefined)
        throw new VerifyError("lookbook seed: the send did not post a brief");
    } finally {
      db.close();
    }
    await turn(instance, {
      agent: "chief",
      person: "owner",
      say: "where is the Lumen Grove app?",
      calls: [{ name: "people_read", arguments: {} }],
      reply: LONG,
    });
    await turn(instance, {
      agent: "chief",
      person: "owner",
      say: "thanks",
      calls: [],
      reply: "Glad to help. I'll look again on Friday.",
    });

    // Finance: an open question, one the owner answers, one Finance withdraws, then a mail
    // ready for the owner's Confirm.
    await turn(instance, {
      agent: "finance",
      person: "owner",
      say: "anything stale on the board?",
      calls: [
        {
          name: "kin_ask",
          arguments: {
            question: "W-4 has had no update in two weeks. Shall I move it to next Friday?",
            answers: [{ label: "Move it" }, { label: "Keep the date" }],
            about: ["W-4"],
          },
        },
      ],
      reply: "One question for you.",
    });
    const [asked] = await turn(instance, {
      agent: "finance",
      person: "owner",
      say: "Orbit Dental wants to split INV-1",
      calls: [
        {
          name: "kin_ask",
          arguments: {
            question: "Orbit Dental asked to pay INV-1 in two parts this month. Shall I agree?",
            answers: [{ label: "Agree to two parts" }, { label: "Ask for it whole" }],
          },
        },
      ],
      reply: "Your call on this one.",
    });
    await answerAsk(owner, askIdOf(asked), "lookbook-answer-1");
    await lookbookSettle(instance);
    await turn(instance, {
      agent: "finance",
      person: "owner",
      say: "never mind the Harbourline credit note",
      calls: [
        {
          name: "kin_ask",
          arguments: {
            question: "Shall I raise a credit note for Harbourline's duplicate courier charge?",
            answers: [{ label: "Raise it" }, { label: "Leave it" }],
          },
        },
        { name: "kin_ask", arguments: { close: "$from:0:askId" } },
      ],
      reply: "Dropped that question.",
    });
    await turn(instance, {
      agent: "finance",
      person: "owner",
      say: "chase Orbit Dental for INV-1",
      calls: [
        {
          name: "kin_connection_call",
          arguments: {
            connection: "hello@ambermill.example",
            tool: "mail_send",
            arguments: {
              to: ["anita@orbitdental.example"],
              subject: "Invoice INV/26-27/004 from Ambermill",
              body: "Hi Anita,\n\nA reminder that the retainer invoice INV/26-27/004 (₹47,200) is now past due. Could you let me know when it will be paid?\n\nThanks,\nRhea",
            },
            reason: "remind Orbit Dental about INV-1",
          },
        },
      ],
      reply: "Here's the reminder, ready to send.",
    });

    // A group with both agents and Zoya, where people talk.
    const group = (await owner.call("kin.groups.create", {
      orgId: ORG,
      title: "Orbit launch",
      agentIds: [chief.agentId, agentOf(instance, "finance").agentId],
      personIds: [personIdOf(instance, "zoya")],
    })) as { chatId: string };
    await nextMinute();
    await owner.call("kin.messages.send", {
      chatId: group.chatId,
      clientMessageId: "lookbook-group-1",
      body: "Kickoff for the Orbit launch is Monday. Zoya, can you bring the brand guide?",
    });
    await lookbookSettle(instance);
    const zoya = await rpcAs(instance, "zoya");
    try {
      await nextMinute();
      await zoya.call("kin.messages.send", {
        chatId: group.chatId,
        clientMessageId: "lookbook-group-2",
        body: "Yes, the second draft is ready. I'll share it before Monday.",
      });
    } finally {
      zoya.close();
    }
    await lookbookSettle(instance);

    await draftReview(instance, chief.agentId, chiefChat);

    // A Finance check-in with no person behind it proposes a bill: an ask for either owner.
    await ownerLevelAsk(instance, owner);
  } finally {
    owner.close();
  }
}

async function draftReview(instance: Instance, agentId: string, ownerChatId: string) {
  const [filed] = await turn(instance, {
    agent: "chief",
    person: "zoya",
    say: "draft my note to Lumen Grove so I can send it up to Rhea",
    calls: [
      {
        name: "doc_create",
        arguments: {
          title: "Lumen Grove booking screens",
          client: "Lumen Grove Clinics",
          draft: { kind: "mail" },
          body: "Hi Priya,\n\nThe booking flow screens are drawn and ready for your clinic leads to try. Could two of them walk through it on Thursday?\n\nThanks,\nZoya",
        },
      },
    ],
    reply: "The draft is here to send to Rhea.",
  });
  const result = filed?.response as
    | { result?: { structuredContent?: { key?: string } } }
    | undefined;
  const key = result?.result?.structuredContent?.key;
  if (!key) throw new VerifyError("lookbook seed: no key for Zoya's draft");
  const zoya = await rpcAs(instance, "zoya");
  try {
    const chatId = await directChat(zoya, agentId);
    const db = database(instance);
    try {
      const card = db
        .prepare(
          `SELECT widget_id AS widgetId FROM kin_widgets
            WHERE org_id = ? AND chat_id = ? AND type = 'doc' AND json_extract(state_json, '$.key') = ?`,
        )
        .get(ORG, chatId, key) as { widgetId: string } | undefined;
      if (card === undefined) throw new VerifyError("lookbook seed: no card for Zoya's draft");
      await zoya.call("kin.docs.sendUp", { orgId: ORG, chatId, widgetId: card.widgetId });
      const review = db
        .prepare(
          `SELECT 1 FROM kin_questions WHERE org_id = ? AND agent_id = ? AND chat_id = ?
            AND for_chat_id = ? AND about = ? AND state = 'open' AND widget_id IS NOT NULL
            AND json_extract(draft_json, '$.kind') = 'mail'`,
        )
        .get(ORG, agentId, ownerChatId, chatId, key);
      if (review === undefined)
        throw new VerifyError("lookbook seed: Rhea's draft review did not post");
    } finally {
      db.close();
    }
  } finally {
    zoya.close();
  }
}

const day = (offset: number) => {
  const date = new Date();
  date.setDate(date.getDate() + offset);
  return date.toLocaleDateString("en-CA");
};

/** An open bill an agent suggested, for the owner-level ask to propose recording. */
export function lookbookImport(instance: Instance) {
  const file = NodePath.join(instance.meta, "lookbook-import.jsonl");
  const rows = [
    {
      format: "kin-import",
      version: 1,
      batch: "kin-verify-lookbook",
      source: "kin-verify lookbook seed",
      lists: [{ list: "expenses", template: "expenses" }],
    },
    {
      entry: {
        source: "lb-bill-1",
        list: "expenses",
        title: "Cloud hosting, this month",
        state: "open",
        category: "software",
        due: day(6),
        amount: "18400.00",
        fields: { vendor: "Nimbus Hosting" },
        suggested: true,
      },
    },
  ];
  NodeFS.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const imported = serverCli(instance, [
    "kin",
    "import",
    "--file",
    file,
    "--apply",
    "--person",
    OWNER_PERSON,
  ]);
  if (imported.status !== 0)
    throw new VerifyError(
      `lookbook import failed: ${(imported.stderr || imported.stdout).trim().split("\n").at(-1)}`,
    );
}

/**
 * Money's designed scene, invented: a bank alert balance from yesterday, the bank's newest lines
 * (two Unexplained), invoices owed with one overdue and one in euros, bills to pay, a payment
 * received today (after the alert), and two partners' balances. The alert row is written straight
 * into this instance's database: the real alert reader asks a model, which the seed never does.
 */
export async function lookbookMoney(
  instance: Instance,
  owner: RpcConnection,
  personId: (key: string) => string,
) {
  const file = NodePath.join(instance.meta, "lookbook-money.jsonl");
  const bank = (
    source: string,
    title: string,
    direction: "debit" | "credit",
    amount: string,
    offset: number,
    state: "open" | "done",
    category?: string,
  ) => ({
    entry: {
      source,
      list: "bank_transactions",
      title,
      state,
      date: day(offset),
      amount,
      ...(category === undefined ? {} : { category }),
      fields: { direction, account: "HDFC ••4821" },
    },
  });
  const invoice = (
    source: string,
    title: string,
    amount: string,
    due: number,
    more: Record<string, unknown> = {},
  ) => ({
    entry: {
      source,
      list: "invoices",
      title,
      state: "waiting",
      date: day(due - 30),
      due: day(due),
      amount,
      ...more,
    },
  });
  const rows = [
    {
      format: "kin-import",
      version: 1,
      batch: "kin-verify-lookbook-money",
      source: "kin-verify lookbook seed",
      lists: [
        { list: "invoices", template: "invoices" },
        { list: "expenses", template: "expenses" },
        {
          list: "bank_transactions",
          name: "Bank transactions",
          noun: "bank transaction",
          prefix: "BNK",
          states: ["open", "done", "dropped"],
          stateNames: { open: "Unexplained", done: "Explained", dropped: "Ignored" },
          categories: ["payment received", "expense", "transfer", "other"],
          fields: [
            { key: "direction", label: "Direction", type: "choice", choices: ["debit", "credit"] },
            { key: "account", label: "Account", type: "text" },
          ],
          amount: true,
          currency: "INR",
          sensitive: true,
        },
      ],
    },
    bank("lb-bank-1", "Brightwater Foods", "credit", "12000.00", 0, "done", "payment received"),
    bank("lb-bank-2", "AWS", "debit", "3200.00", 0, "done", "expense"),
    bank("lb-bank-3", "NEFT to M IYER", "debit", "18500.00", -1, "open"),
    bank("lb-bank-4", "Northwind GmbH", "credit", "446592.00", -4, "done", "payment received"),
    bank("lb-bank-5", "Swiggy", "debit", "1250.00", -4, "open"),
    bank("lb-bank-6", "Office rent, November", "debit", "85000.00", -6, "done", "expense"),
    invoice("lb-inv-paid", "Brightwater Foods: menu photography", "12000.00", 10, {
      payments: [{ source: "lb-pay-1", amount: "12000.00", paidOn: day(0) }],
    }),
    invoice("lb-inv-1", "Kestrel Labs: brand refresh, phase 2", "60000.00", -18),
    invoice("lb-inv-2", "Lumen Grove Clinics: booking app, milestone 2", "90000.00", 12),
    invoice("lb-inv-3", "Harbourline Studio: website retainer, December", "40000.00", 20),
    invoice("lb-inv-4", "Northwind GmbH: launch film edit", "4800.00", 25, { currency: "EUR" }),
    {
      entry: {
        source: "lb-bill-2",
        list: "expenses",
        title: "Studio electricity, November",
        state: "open",
        category: "office",
        due: day(4),
        amount: "6300.00",
        fields: { vendor: "City Power" },
      },
    },
    {
      entry: {
        source: "lb-bill-3",
        list: "expenses",
        title: "Camera insurance, quarterly",
        state: "open",
        category: "fees",
        due: day(21),
        amount: "17600.00",
        fields: { vendor: "Shield Assure" },
      },
    },
  ];
  NodeFS.writeFileSync(file, rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  const imported = serverCli(instance, [
    "kin",
    "import",
    "--file",
    file,
    "--apply",
    "--person",
    OWNER_PERSON,
  ]);
  if (imported.status !== 0)
    throw new VerifyError(
      `lookbook money import failed: ${(imported.stderr || imported.stdout).trim().split("\n").at(-1)}`,
    );
  // Partner balances, through the same request the phone's form sends.
  const expense = (id: string, title: string, minor: number, offset: number, partner: string) =>
    owner.call("kin.work.newExpense", {
      orgId: ORG,
      clientRequestId: `kin-verify-lookbook-${id}`,
      title,
      amount: { minor, currency: "INR" },
      paidOn: day(offset),
      fundedBy: personId(partner),
    });
  await expense("partner-1", "Client lunch, Kestrel Labs", 650_000, -20, "meera");
  await expense("partner-2", "Props for the Northwind shoot", 1_200_000, -9, "meera");
  await expense("partner-3", "Refund: returned studio lights", -600_000, -8, "dev");
  // Yesterday 18:05 in the company's zone: the bank's own figure, before today's payment.
  const sentAt = Date.parse(`${day(-1)}T18:05:00+05:30`);
  const db = new (sqlite().DatabaseSync)(NodePath.join(instance.userdata, "statev2.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.prepare(
      `INSERT OR REPLACE INTO kin_bank_alerts (org_id, alert_id, connection_id, thread_id, sent_at,
        outcome, bank, account, reference, currency, balance_minor, seen_at, sender_address)
        VALUES (?, 'lb-alert-1', 'kin-verify-lookbook', 'lb-alert-thread', ?, 'recorded', 'HDFC',
        '4821', 'LBREF0001', 'INR', ?, ?, 'alerts@hdfcbank.example')`,
    ).run(ORG, sentAt, 48_231_050, sentAt);
  } finally {
    db.close();
  }
}

function askIdOf(result: TurnResult | undefined): string {
  const response = result?.response as {
    result?: { structuredContent?: { askId?: string }; content?: ReadonlyArray<{ text?: string }> };
  };
  const text = response?.result?.content?.map((part) => part.text ?? "").join("") ?? "";
  const askId =
    response?.result?.structuredContent?.askId ?? /"askId":\s*"([^"]+)"/.exec(text)?.[1];
  if (askId === undefined)
    throw new VerifyError(`lookbook seed: no ask id in ${text.slice(0, 200)}`);
  return askId;
}

/** The owner taps an ask's first answer, as her card does. */
async function answerAsk(owner: RpcConnection, askId: string, clientActionId: string) {
  const { widget } = (await owner.call("kin.asks.get", { askId })) as {
    widget: { widgetId: string; revision: number };
  };
  await owner.call("kin.widgets.act", {
    widgetId: widget.widgetId,
    revision: widget.revision,
    actionId: "choose",
    value: "option-1",
    clientActionId,
  });
}

/**
 * A money proposal is the one ask addressed to the owner level, and only in a turn no person
 * asked for: Finance's check-in, run now, calls `money_propose`.
 */
async function ownerLevelAsk(instance: Instance, owner: RpcConnection) {
  const finance = agentOf(instance, "finance");
  const db = database(instance);
  try {
    const bill = db
      .prepare(
        `SELECT key FROM kin_records WHERE org_id = ? AND register_id = 'expenses'
          AND title = 'Cloud hosting, this month'`,
      )
      .get(ORG) as { key: string } | undefined;
    if (bill === undefined)
      throw new VerifyError("lookbook seed: the suggested bill wasn't imported");
    const saved = (await owner.call("kin.checkIns.save", {
      orgId: ORG,
      agentId: finance.agentId,
      title: "Bills to record",
      what: "Look for suggested bills I should record.",
      at: "09:00",
      days: [1, 2, 3, 4, 5],
    })) as { checkIns: ReadonlyArray<{ scheduleId: string; title: string }> };
    const scheduleId = saved.checkIns.find((one) => one.title === "Bills to record")?.scheduleId;
    if (scheduleId === undefined) throw new VerifyError("lookbook seed: the check-in wasn't saved");
    await checkInTurn(instance, owner, scheduleId, [
      { name: "money_propose", arguments: { kind: "record_bill", target: bill.key } },
      { name: "kin_skip", arguments: {} },
    ]);
    const ask = db
      .prepare("SELECT 1 FROM kin_asks WHERE org_id = ? AND recipient = 'owner_level'")
      .get(ORG);
    if (ask === undefined) throw new VerifyError("lookbook seed: no owner-level ask");
  } finally {
    db.close();
  }
}
