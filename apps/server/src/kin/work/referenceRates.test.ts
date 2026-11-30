import { assert, describe, it } from "@effect/vitest";
import { KinCompanyProfile, KinOrgId, KinPersonId, KinRecordId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../../persistence/Sqlite.ts";
import { KinIdentity } from "../chat/KinIdentity.ts";
import { KinEventQueue } from "../lead/KinEventQueue.ts";
import * as EgressGuard from "../connections/EgressGuard.ts";
import * as KinPersistence from "../persistence/KinPersistence.ts";
import { budgetsAnswer, budgetsView } from "./budgets.ts";
import { readProfile, setProfile } from "./companyProfile.ts";
import { goalLine } from "./goals.ts";
import { KinWorkToolkit } from "./mcp/tools.ts";
import { moneySection, moneySummary } from "./moneyViews.ts";
import * as OwnerMoney from "./ownerMoney.ts";
import { aboutInHome } from "./recordedRate.ts";
import * as ReferenceRates from "./referenceRates.ts";
import { KIN_OWNER_LEVEL } from "./teamView.ts";

// Invented companies, people, amounts and rates only; no request leaves this test.
const orgId = KinOrgId.make("org");
const otherOrg = KinOrgId.make("other");
const owner = { _tag: "person" as const, orgId, personId: KinPersonId.make("owner") };
const layer = Layer.mergeAll(
  KinPersistence.layer.pipe(Layer.provideMerge(Sqlite.layerMemory)),
  Layer.mock(KinIdentity)({ owner, isAgentThread: () => false, isLeadThread: () => false }),
  // Saving a profile wakes agents only once a new company's country is chosen; none waits here.
  Layer.mock(KinEventQueue)({}),
);
const member = { _tag: "person" as const, orgId, personId: KinPersonId.make("member") };
const ADDRESS = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml";
/** A Thursday morning, the same day in India and UTC; that day's file is out after 15:00 UTC. */
const NOW = Date.parse("2026-11-26T09:00:00.000Z");
const YESTERDAY = "2026-11-25";
const AFTER_PUBLICATION = Date.parse("2026-11-26T15:30:00.000Z");

/** The daily file's shape: single-quoted attributes, one dated node, about 1.5 KB. */
const ratesFile = (day: string, pairs: ReadonlyArray<readonly [string, string]>) =>
  `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref">
\t<gesmes:subject>Reference rates</gesmes:subject>
\t<gesmes:Sender>
\t\t<gesmes:name>European Central Bank</gesmes:name>
\t</gesmes:Sender>
\t<Cube>
\t\t<Cube time='${day}'>
${pairs.map(([currency, rate]) => `\t\t\t<Cube currency='${currency}' rate='${rate}'/>`).join("\n")}
\t\t</Cube>
\t</Cube>
</gesmes:Envelope>`;
/** The 29 currencies the file quotes against the euro, at invented rates; AED is not among them. */
const PUBLISHED = [
  ["USD", "1.0400"],
  ["JPY", "161.20"],
  ["CZK", "25.110"],
  ["DKK", "7.4590"],
  ["GBP", "0.8500"],
  ["HUF", "389.40"],
  ["PLN", "4.2300"],
  ["RON", "4.9770"],
  ["SEK", "11.0200"],
  ["CHF", "0.9340"],
  ["ISK", "146.30"],
  ["NOK", "11.7400"],
  ["TRY", "44.1000"],
  ["AUD", "1.6000"],
  ["BRL", "6.1200"],
  ["CAD", "1.4600"],
  ["CNY", "7.4100"],
  ["HKD", "8.0900"],
  ["IDR", "17250.00"],
  ["ILS", "3.8400"],
  ["INR", "91.2000"],
  ["KRW", "1520.30"],
  ["MXN", "19.8000"],
  ["MYR", "4.5100"],
  ["NZD", "1.8200"],
  ["PHP", "60.900"],
  ["SGD", "1.3500"],
  ["THB", "35.400"],
  ["ZAR", "19.2000"],
] as const;
const TODAYS = ratesFile("2026-11-26", PUBLISHED);
const DATED_END = "\t\t</Cube>\n";

/** A fake server under the real egress guard: it answers each request and keeps it. */
const fakeServer = (answer: (index: number) => Response) => {
  const requests: Array<HttpClientRequest.HttpClientRequest> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push(request);
      return HttpClientResponse.fromWeb(request, answer(requests.length - 1));
    }),
  );
  return {
    requests,
    layer: EgressGuard.guarded.pipe(Layer.provide(Layer.succeed(HttpClient.HttpClient, client))),
  };
};

/** Runs the host's timer over `server` while `body` runs; `logged` waits for its next such line. */
const withTimer = <A, E, R>(
  server: ReturnType<typeof fakeServer>,
  body: (logged: (text: string) => Effect.Effect<string>) => Effect.Effect<A, E, R>,
  hostFetches = true,
) =>
  Effect.gen(function* () {
    const logs = yield* Queue.unbounded<string>();
    const logger = Logger.make(({ message }) => {
      Queue.offerUnsafe(logs, String(message));
    });
    // Each run that fetches ends in one of the two lines; the other one fails the test.
    const logged = (text: string) =>
      Queue.take(logs).pipe(
        Effect.repeat({ until: (line) => line.includes(STORED) || line.includes(FAILED) }),
        Effect.filterOrElse(
          (line) => line.includes(text),
          (line) => Effect.die(new Error(`Logged "${line}"`)),
        ),
      );
    return yield* Effect.gen(function* () {
      yield* Layer.build(
        ReferenceRates.layer.pipe(
          Layer.provide(server.layer),
          Layer.provide(Layer.succeed(ReferenceRates.HostFetches, hostFetches)),
        ),
      );
      return yield* body(logged);
    }).pipe(Effect.scoped, Effect.provide(Logger.layer([logger], { mergeWithExisting: false })));
  });
const STORED = "Kin stored the day's reference rates";
const FAILED = "Kin couldn't fetch the reference rates";

const company = (id: KinOrgId) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO kin_orgs VALUES (${id}, 'Invented Co', '2026-11-01')`;
    yield* sql`INSERT INTO kin_trigger_settings VALUES (${id}, 'Asia/Kolkata', '08:30', '18:30',
      '03:00', 0, 1, '09:00', '{"from":"12:00","to":"13:00"}')`;
  });
const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* company(orgId);
  yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at, access,
      sees_money)
    VALUES ('owner', ${orgId}, 'owner', 'Owner', '2026-11-01', 'owner', 1),
      ('member', ${orgId}, 'member', 'Member', '2026-11-01', 'member', 1)`;
  yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, built_in, created_at)
    VALUES (${orgId}, 'invoices', 'Invoices', 'INV', 1, 0)`;
});
const invoice = (key: string, minor: number, currency: string, state = "waiting") =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, state,
        owner_kind, owner_id, amount_minor, currency, confirmed, created_by_kind, created_by_id,
        origin_key, created_at, updated_at)
      VALUES (${orgId}, ${`r-${key}`}, 'invoices', ${key}, ${`Invented ${key}`}, ${state},
        'person', 'owner', ${minor}, ${currency}, 1, 'person', 'owner', ${key}, 0, 0)`;
  });
/** Rows as a fetch stores them: one per currency, the base at one. */
const stored = (day: string, fetchedAt: number, pairs: ReadonlyArray<readonly [string, string]>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    for (const [currency, perEur] of [["EUR", "1"] as const, ...pairs])
      yield* sql`INSERT INTO kin_reference_rates (source, day, currency, per_eur, fetched_at)
        VALUES ('ECB', ${day}, ${currency}, ${perEur}, ${fetchedAt})
        ON CONFLICT (source, day, currency) DO NOTHING`;
    yield* sql`INSERT INTO kin_reference_rate_status (source, last_attempt_at, last_success_at,
        last_day)
      VALUES ('ECB', ${fetchedAt}, ${fetchedAt}, ${day})
      ON CONFLICT (source) DO UPDATE SET last_attempt_at = excluded.last_attempt_at,
        last_success_at = excluded.last_success_at, last_day = excluded.last_day`;
  });
const YESTERDAYS = [
  ["USD", "1.0500"],
  ["INR", "90.5000"],
] as const;
const FETCHED_YESTERDAY = Date.parse("2026-11-25T15:10:00.000Z");
const count = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ n: number }>`SELECT COUNT(*) AS n FROM kin_reference_rates`;
  return row?.n ?? 0;
});
const status = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const [row] = yield* sql<{ lastError: string | null; failingSince: number | null }>`
    SELECT last_error AS "lastError", failing_since AS "failingSince"
    FROM kin_reference_rate_status WHERE source = 'ECB'`;
  return row;
});
const byOwner = { _tag: "person", personId: "owner" } as const;

describe("reference rates", () => {
  it.effect("an about total uses the reference rate when no rate is typed", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* invoice("INV-1", 1_000_00, "INR");
      yield* invoice("INV-2", 100_00, "EUR");
      yield* stored(YESTERDAY, FETCHED_YESTERDAY, YESTERDAYS);
      const summary = yield* moneySummary(orgId, NOW, KIN_OWNER_LEVEL);
      // ₹1,000 and €100 at ₹90.50.
      assert.deepStrictEqual(summary.about?.owed, {
        home: "INR",
        total: { minor: 10_050_00, currency: "INR" },
        missing: [],
        basis: "reference",
        asOf: YESTERDAY,
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a typed rate wins over the reference and says so", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* invoice("INV-1", 1_000_00, "INR");
      yield* invoice("INV-2", 100_00, "EUR");
      yield* invoice("INV-3", 100_00, "USD");
      yield* stored(YESTERDAY, FETCHED_YESTERDAY, YESTERDAYS);
      const euros = { currency: "EUR", rate: "80", asOf: "2026-11-20" };
      yield* setProfile(orgId, byOwner, { rates: [euros] }, undefined);
      // ₹1,000, €100 at the typed ₹80 and $100 at the reference ₹86.190476.
      assert.deepStrictEqual((yield* moneySummary(orgId, NOW, KIN_OWNER_LEVEL)).about?.owed, {
        home: "INR",
        total: { minor: 17_619_00, currency: "INR" },
        missing: [],
        basis: "mixed",
        asOf: YESTERDAY,
      });
      const dollars = { currency: "USD", rate: "85", asOf: "2026-11-20" };
      yield* setProfile(orgId, byOwner, { rates: [euros, dollars] }, undefined);
      assert.deepStrictEqual((yield* moneySummary(orgId, NOW, KIN_OWNER_LEVEL)).about?.owed, {
        home: "INR",
        total: { minor: 17_500_00, currency: "INR" },
        missing: [],
        basis: "mine",
      });
      // A budget's or a goal's estimate: a settled rate, else a typed one, else a published one.
      const totals = [
        { minor: 1_000_00, currency: "INR" },
        { minor: 100_00, currency: "GBP" },
      ];
      assert.isUndefined(yield* aboutInHome(orgId, totals, "INR", NOW));
      yield* stored(YESTERDAY, FETCHED_YESTERDAY, [["GBP", "0.8000"]]);
      assert.deepStrictEqual(yield* aboutInHome(orgId, totals, "INR", NOW), {
        total: { minor: 12_313_00, currency: "INR" },
        rateDays: [],
        referenceDays: [YESTERDAY],
      });
      // The typed €80 replaces the euro's reference rate; it never takes the estimate away.
      const withEuros = [...totals, { minor: 100_00, currency: "EUR" }];
      assert.deepStrictEqual(yield* aboutInHome(orgId, withEuros, "INR", NOW), {
        total: { minor: 20_313_00, currency: "INR" },
        rateDays: [],
        typedDays: ["2026-11-20"],
        referenceDays: [YESTERDAY],
      });
      // With reference rates off, only settled rates count, as before they existed.
      yield* setProfile(orgId, byOwner, { autoRates: false }, undefined);
      assert.isUndefined(yield* aboutInHome(orgId, withEuros, "INR", NOW));
    }).pipe(Effect.provide(layer)),
  );

  it.effect(
    "money that arrived in the home currency counts as it arrived, never re-estimated",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* seed;
        yield* invoice("INV-1", 1_000_00, "INR", "done");
        yield* invoice("INV-2", 100_00, "EUR", "done");
        yield* invoice("INV-3", 50_00, "EUR", "done");
        yield* stored(YESTERDAY, FETCHED_YESTERDAY, [["INR", "89.0000"]]);
        const pay = (
          id: string,
          record: string,
          minor: number,
          currency: string,
          arrived?: number,
        ) =>
          sql`INSERT INTO kin_record_payments (org_id, payment_id, record_id, amount_minor,
            currency, paid_on, origin_key, created_at, created_by_kind, created_by_id,
            received_minor, received_currency, rate)
          VALUES (${orgId}, ${id}, ${record}, ${minor}, ${currency}, '2026-11-20', ${id}, 0,
            'person', 'owner', ${arrived ?? null}, ${arrived === undefined ? null : "INR"},
            ${arrived === undefined ? null : "88.000000"})`;
        yield* pay("p1", "r-INV-1", 1_000_00, "INR");
        yield* pay("p2", "r-INV-2", 100_00, "EUR", 8_800_00);
        // ₹1,000 and the ₹8,800 the €100 arrived as: no rate at all, so none is named.
        const first = yield* moneySummary(orgId, NOW, KIN_OWNER_LEVEL);
        assert.deepStrictEqual(first.received.thisMonth, [
          { minor: 1_000_00, currency: "INR" },
          { minor: 100_00, currency: "EUR" },
        ]);
        assert.deepStrictEqual(first.about?.receivedThisMonth, {
          home: "INR",
          total: { minor: 9_800_00, currency: "INR" },
          missing: [],
        });
        // A reference rate reaches only money with no conversion recorded: the €50 at ₹89.
        yield* pay("p3", "r-INV-3", 50_00, "EUR");
        assert.deepStrictEqual(
          (yield* moneySummary(orgId, NOW, KIN_OWNER_LEVEL)).about?.receivedThisMonth,
          {
            home: "INR",
            total: { minor: 14_250_00, currency: "INR" },
            missing: [],
            basis: "reference",
            asOf: YESTERDAY,
          },
        );
      }).pipe(Effect.provide(layer)),
  );

  it.effect("an estimate carries its source and its day wherever it is read", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* invoice("INV-1", 1_000_00, "INR");
      yield* invoice("INV-2", 100_00, "EUR");
      yield* invoice("INV-3", 100_00, "USD");
      yield* stored(YESTERDAY, FETCHED_YESTERDAY, YESTERDAYS);
      // The owner's prompt and the agent's money tool read this section.
      const owedToUs = Effect.map(
        moneySummary(orgId, NOW, KIN_OWNER_LEVEL),
        (summary) => moneySection(summary, summary.timeZone)?.about?.owedToUs,
      );
      // ₹1,000, €100 at ₹90.50 and $100 at ₹86.190476, all from yesterday's file.
      assert.deepStrictEqual(yield* owedToUs, {
        home: "INR",
        total: "₹18,669",
        rates: `a reference rate of ${YESTERDAY}`,
      });
      const euros = { currency: "EUR", rate: "80", asOf: "2026-11-20" };
      yield* setProfile(orgId, byOwner, { rates: [euros] }, undefined);
      assert.deepStrictEqual(yield* owedToUs, {
        home: "INR",
        total: "₹17,619",
        rates: `rates the owner typed, and a reference rate of ${YESTERDAY} for the rest`,
      });
      const dollars = { currency: "USD", rate: "85", asOf: "2026-11-20" };
      yield* setProfile(orgId, byOwner, { rates: [euros, dollars] }, undefined);
      assert.deepStrictEqual(yield* owedToUs, {
        home: "INR",
        total: "₹17,500",
        rates: "rates the owner typed",
      });
      const tool = KinWorkToolkit.tools.money_summary.description ?? "";
      assert.notInclude(tool, "the owner's rates");
      assert.include(tool, "its rates says whose rates and of what day");
      // A budget's and a goal's estimate name each source with its days; payment days stay apart.
      const about = {
        total: { minor: 12_313_00, currency: "INR" },
        rateDays: ["2026-11-12"],
        typedDays: ["2026-11-20"],
        referenceDays: [YESTERDAY],
      };
      const [budget] = budgetsAnswer({
        month: "2026-11",
        budgets: [
          {
            budgetId: "b",
            category: "travel",
            projectId: null,
            projectKey: null,
            projectTitle: null,
            currency: "INR",
            limitMinor: 20_000_00,
            spent: 1_000_00n,
            expenses: 1,
            status: "ok",
            notCounted: [],
            about,
          },
        ],
      }).budgets;
      const said =
        "rates the company was paid at on 2026-11-12, a rate the owner typed as of 2026-11-20, " +
        `and a reference rate of ${YESTERDAY}`;
      assert.strictEqual(budget?.about, `about ₹12,313 in all, approximate, at ${said}`);
      const goal = goalLine({
        recordId: KinRecordId.make("goal"),
        key: "G-1",
        title: "Invented revenue",
        rev: 1,
        state: "open",
        measure: "revenue_received",
        currency: "INR",
        current: 1_000_00,
        target: 40_000_00,
        expected: 1_000_00,
        startsOn: "2026-11-01",
        dueOn: null,
        behind: false,
        about: { ...about, rateDays: [] },
      });
      assert.include(
        goal,
        `about ₹12,313 in all (approximate, at a rate the owner typed as of 2026-11-20 and a reference rate of ${YESTERDAY})`,
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a closed month's budget keeps the rates it had while it ran", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seed;
      yield* sql`INSERT INTO kin_registers (org_id, register_id, name, key_prefix, built_in,
          created_at)
        VALUES (${orgId}, 'expenses', 'Expenses', 'EXP', 1, 0)`;
      yield* sql`INSERT INTO kin_money_budgets (org_id, budget_id, category, project_id, currency,
          limit_minor, set_by_kind, set_by_id, set_at)
        VALUES (${orgId}, 'travel', 'travel', NULL, 'INR', 2000000, 'person', 'owner', 0)`;
      const spend = (key: string, minor: number, currency: string, day: string) =>
        sql`INSERT INTO kin_records (org_id, record_id, register_id, key, title, state,
            owner_kind, owner_id, amount_minor, currency, category, date_at, confirmed,
            created_by_kind, created_by_id, origin_key, created_at, updated_at)
          VALUES (${orgId}, ${`r-${key}`}, 'expenses', ${key}, ${`Invented ${key}`}, 'done',
            'person', 'owner', ${minor}, ${currency}, 'travel', ${Date.parse(`${day}T06:00:00Z`)},
            1, 'person', 'owner', ${key}, 0, 0)`;
      yield* spend("EXP-1", 1_000_00, "INR", "2026-09-10");
      yield* spend("EXP-2", 100_00, "EUR", "2026-09-12");
      yield* spend("EXP-3", 1_000_00, "INR", "2026-10-10");
      yield* spend("EXP-4", 100_00, "EUR", "2026-10-12");
      yield* stored("2026-10-30", Date.parse("2026-10-30T15:10:00.000Z"), [["INR", "89.0000"]]);
      const about = (month: string) =>
        Effect.map(budgetsView(orgId, NOW, month), (view) => view.budgets[0]?.about);
      // ₹1,000 and €100 at October's last rate, ₹89.
      const october = {
        total: { minor: 9_900_00, currency: "INR" },
        rateDays: [],
        referenceDays: ["2026-10-30"],
      };
      assert.deepStrictEqual(yield* about("2026-10"), october);
      // November's file changes neither October's estimate nor September's lack of one.
      yield* stored(YESTERDAY, FETCHED_YESTERDAY, [["INR", "95.0000"]]);
      assert.deepStrictEqual(yield* about("2026-10"), october);
      assert.isUndefined(yield* about("2026-09"));
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a later fetch changes no closed month and no payment", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seed;
      yield* invoice("INV-1", 1_000_00, "INR", "done");
      yield* invoice("INV-2", 100_00, "EUR", "done");
      yield* invoice("INV-3", 50_00, "EUR", "done");
      yield* sql`INSERT INTO kin_record_payments (org_id, payment_id, record_id, amount_minor,
          currency, paid_on, origin_key, created_at, created_by_kind, created_by_id,
          received_minor, received_currency, rate)
        VALUES (${orgId}, 'p1', 'r-INV-1', 100000, 'INR', '2026-10-20', 'pay-1', 0, 'person',
            'owner', NULL, NULL, NULL),
          (${orgId}, 'p2', 'r-INV-2', 10000, 'EUR', '2026-10-28', 'pay-2', 0, 'person', 'owner',
            880000, 'INR', '88.000000'),
          (${orgId}, 'p3', 'r-INV-3', 5000, 'EUR', '2026-10-29', 'pay-3', 0, 'person', 'owner',
            NULL, NULL, NULL)`;
      yield* stored("2026-10-30", Date.parse("2026-10-30T15:10:00.000Z"), [["INR", "89.0000"]]);
      const payments = sql`SELECT payment_id, amount_minor, currency, received_minor,
        received_currency, rate FROM kin_record_payments ORDER BY payment_id`;
      const paidBefore = yield* payments;
      const before = (yield* moneySummary(orgId, NOW, KIN_OWNER_LEVEL)).about?.receivedLastMonth;
      // ₹1,000, the ₹8,800 the €100 arrived as, and only the €50 at the reference ₹89.
      assert.deepStrictEqual(before, {
        home: "INR",
        total: { minor: 14_250_00, currency: "INR" },
        missing: [],
        basis: "reference",
        asOf: "2026-10-30",
      });
      // October's last day, but fetched only in November: too late for October.
      yield* stored("2026-10-31", Date.parse("2026-11-02T15:10:00.000Z"), [["INR", "95.0000"]]);
      yield* TestClock.setTime(AFTER_PUBLICATION);
      const server = fakeServer(() => new Response(TODAYS));
      yield* withTimer(server, (logged) => logged(STORED));
      assert.strictEqual(server.requests.length, 1);
      const after = (yield* moneySummary(orgId, NOW, KIN_OWNER_LEVEL)).about?.receivedLastMonth;
      assert.strictEqual(JSON.stringify(after), JSON.stringify(before));
      assert.deepStrictEqual(yield* payments, paidBefore);
      // The fetch added its own day and changed none stored before it.
      assert.deepStrictEqual(
        yield* sql`SELECT day, per_eur FROM kin_reference_rates WHERE currency = 'INR'
          ORDER BY day`,
        [
          { day: "2026-10-30", per_eur: "89.0000" },
          { day: "2026-10-31", per_eur: "95.0000" },
          { day: "2026-11-26", per_eur: "91.2000" },
        ],
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a failed fetch keeps the last good rate with its day", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* stored(YESTERDAY, FETCHED_YESTERDAY, YESTERDAYS);
      yield* TestClock.setTime(AFTER_PUBLICATION);
      const server = fakeServer(() => new Response("unavailable", { status: 500 }));
      yield* withTimer(server, (logged) => logged(FAILED));
      assert.strictEqual(server.requests.length, 1);
      const profile = yield* readProfile(orgId);
      assert.deepStrictEqual(profile.referenceRates, [
        { currency: "EUR", rate: "90.5", day: YESTERDAY, source: "ECB" },
        { currency: "USD", rate: "86.190476", day: YESTERDAY, source: "ECB" },
      ]);
      assert.deepStrictEqual(profile.rateFetch, {
        lastDay: YESTERDAY,
        lastSuccessAt: "2026-11-25T15:10:00.000Z",
        failingSince: "2026-11-26T15:30:00.000Z",
      });
      assert.strictEqual((yield* status)?.lastError, "http");
      assert.deepStrictEqual(
        yield* ReferenceRates.effectiveRate(orgId, "USD", "INR", "2026-11-26"),
        { currency: "USD", rate: "86.190476", asOf: YESTERDAY, basis: "reference" },
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a redirect is refused and nothing is stored", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* TestClock.setTime(AFTER_PUBLICATION);
      const server = fakeServer(
        () =>
          new Response(TODAYS, {
            status: 302,
            headers: { location: "https://rates.example.com/today.xml" },
          }),
      );
      yield* withTimer(server, (logged) => logged(FAILED));
      assert.strictEqual(server.requests.length, 1);
      assert.strictEqual(yield* count, 0);
      assert.deepStrictEqual(yield* status, {
        lastError: "refused",
        failingSince: AFTER_PUBLICATION,
      });
      const profile = yield* readProfile(orgId);
      assert.notProperty(profile, "referenceRates");
      assert.deepStrictEqual(profile.rateFetch, {
        lastDay: null,
        lastSuccessAt: null,
        failingSince: "2026-11-26T15:30:00.000Z",
      });
    }).pipe(Effect.provide(layer)),
  );

  it.effect("the fetch sends nothing about a company", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* company(otherOrg);
      yield* TestClock.setTime(AFTER_PUBLICATION);
      const server = fakeServer(() => new Response(TODAYS));
      yield* withTimer(server, (logged) =>
        Effect.gen(function* () {
          yield* logged(STORED);
          assert.strictEqual(server.requests.length, 1);
          // Each hourly run finds today's file fetched already, until the next one is out.
          yield* TestClock.adjust("23 hours");
          assert.strictEqual(server.requests.length, 1);
          yield* TestClock.adjust("1 hour");
          yield* logged(STORED);
          assert.strictEqual(server.requests.length, 2);
        }),
      );
      for (const request of server.requests) {
        assert.strictEqual(request.method, "GET");
        assert.strictEqual(request.url, ADDRESS);
        assert.deepStrictEqual(Object.keys(request.headers), []);
        assert.deepStrictEqual(request.urlParams.params, []);
        assert.isTrue(Option.isNone(request.hash));
        assert.strictEqual(request.body._tag, "Empty");
      }
    }).pipe(Effect.provide(layer)),
  );

  it("only the timer can fetch", async () => {
    assert.deepStrictEqual(Object.keys(await import("./referenceRates.ts")).toSorted(), [
      "HostFetches",
      "crossRate",
      "effectiveRate",
      "effectiveRates",
      "layer",
      "referenceView",
    ]);
  });

  it.effect("only the running server's timer runs at all", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* TestClock.setTime(AFTER_PUBLICATION);
      // As every test that builds Kin's layers has it: due, wanted, and still never asked.
      const server = fakeServer(() => new Response(TODAYS));
      yield* withTimer(server, () => TestClock.adjust("2 days"), false);
      assert.strictEqual(server.requests.length, 0);
      assert.isUndefined(yield* status);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("turning rates off is an owner-level change and stops their use", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* company(otherOrg);
      yield* invoice("INV-1", 1_000_00, "INR");
      yield* invoice("INV-2", 100_00, "EUR");
      yield* stored(YESTERDAY, FETCHED_YESTERDAY, YESTERDAYS);
      const on = yield* readProfile(orgId);
      assert.strictEqual(on.autoRates, true);
      // On is the default: the wire and the stored profile carry only an owner's off.
      const encode = Schema.encodeEffect(KinCompanyProfile);
      assert.notProperty(yield* encode(on), "autoRates");
      const refused = yield* Effect.flip(
        OwnerMoney.setCompanyProfile([member], { orgId, rev: 0, autoRates: false }),
      );
      assert.strictEqual(refused.reason, "not_allowed");
      const off = yield* OwnerMoney.setCompanyProfile([owner], { orgId, rev: 0, autoRates: false });
      assert.strictEqual(off.autoRates, false);
      assert.propertyVal(yield* encode(off), "autoRates", false);
      assert.notProperty(off, "referenceRates");
      assert.notProperty(off, "rateFetch");
      // As before reference rates: the euros have no rate, so they are left out and named.
      assert.deepStrictEqual((yield* moneySummary(orgId, NOW, KIN_OWNER_LEVEL)).about?.owed, {
        home: "INR",
        total: { minor: 1_000_00, currency: "INR" },
        missing: ["EUR"],
      });
      assert.isUndefined(yield* ReferenceRates.effectiveRate(orgId, "EUR", "INR", "2026-11-26"));
      // The other company still has them on, so the host still fetches.
      yield* TestClock.setTime(AFTER_PUBLICATION);
      const server = fakeServer(() => new Response(TODAYS));
      yield* withTimer(server, (logged) => logged(STORED));
      assert.strictEqual(server.requests.length, 1);
      yield* setProfile(otherOrg, byOwner, { autoRates: false }, undefined);
      // With every company off, no run asks, however long it waits.
      yield* TestClock.adjust("1 day");
      const quiet = fakeServer(() => new Response(TODAYS));
      yield* withTimer(quiet, () => TestClock.adjust("2 days"));
      assert.strictEqual(quiet.requests.length, 0);
      // Back on, the estimate uses the reference again.
      yield* OwnerMoney.setCompanyProfile([owner], { orgId, rev: off.rev, autoRates: true });
      assert.strictEqual(
        (yield* moneySummary(orgId, NOW, KIN_OWNER_LEVEL)).about?.owed?.basis,
        "reference",
      );
    }).pipe(Effect.provide(layer)),
  );

  it.effect("the currency list is whatever the file publishes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seed;
      yield* TestClock.setTime(AFTER_PUBLICATION);
      const server = fakeServer(
        () =>
          new Response(
            ratesFile("2026-11-26", [
              ...PUBLISHED,
              ["ZZZ", "4.5600"],
              ["zz1", "2.0"],
              ["QQQ", "0"],
              ["YYY", "12,5"],
            ]),
          ),
      );
      yield* withTimer(server, (logged) => logged(STORED));
      const currencies = (yield* sql<{ currency: string }>`SELECT currency
        FROM kin_reference_rates ORDER BY currency`).map((row) => row.currency);
      assert.deepStrictEqual(
        currencies,
        ["EUR", ...PUBLISHED.map(([currency]) => currency), "ZZZ"].toSorted(),
      );
      const offered = (yield* readProfile(orgId)).referenceRates ?? [];
      assert.lengthOf(offered, 30);
      assert.deepStrictEqual(
        offered.find((one) => one.currency === "ZZZ"),
        { currency: "ZZZ", rate: "20", day: "2026-11-26", source: "ECB" },
      );
      assert.deepStrictEqual(
        yield* ReferenceRates.effectiveRate(orgId, "ZZZ", "INR", "2026-11-26"),
        { currency: "ZZZ", rate: "20", asOf: "2026-11-26", basis: "reference" },
      );
      // A file with no usable rate is unreadable, and one past 64 KiB is refused; neither stores.
      yield* TestClock.setTime(Date.parse("2026-11-27T15:30:00.000Z"));
      const empty = fakeServer(() => new Response(ratesFile("2026-11-27", [["ZZZ", "0"]])));
      yield* withTimer(empty, (logged) => logged(FAILED));
      assert.strictEqual((yield* status)?.lastError, "unreadable");
      const big = fakeServer(() => new Response(`${" ".repeat(64 * 1024)}${TODAYS}`));
      yield* withTimer(big, (logged) => logged(FAILED));
      assert.strictEqual((yield* status)?.lastError, "too_big");
      assert.strictEqual(yield* count, 31);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("a download that stalls times out and the next hour's run still fetches", () =>
    Effect.gen(function* () {
      yield* seed;
      yield* TestClock.setTime(AFTER_PUBLICATION);
      let cancelled = false;
      // Headers and the first bytes arrive, then nothing more, ever.
      const stalled = () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start: (controller) => {
              controller.enqueue(new TextEncoder().encode(TODAYS.slice(0, 200)));
            },
            cancel: () => {
              cancelled = true;
            },
          }),
        );
      const server = fakeServer((index) => (index === 0 ? stalled() : new Response(TODAYS)));
      yield* withTimer(server, (logged) =>
        Effect.gen(function* () {
          yield* TestClock.adjust("30 seconds");
          yield* logged(FAILED);
          assert.isTrue(cancelled);
          assert.strictEqual(yield* count, 0);
          assert.deepStrictEqual(yield* status, {
            lastError: "timeout",
            failingSince: AFTER_PUBLICATION,
          });
          yield* TestClock.adjust("1 hour");
          yield* logged(STORED);
        }),
      );
      assert.strictEqual(server.requests.length, 2);
      assert.strictEqual(yield* count, 30);
    }).pipe(Effect.provide(layer)),
  );

  it.effect("only a whole file is stored, so a good one later that day still lands", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seed;
      yield* TestClock.setTime(AFTER_PUBLICATION);
      const day = "2026-11-26";
      const broken = [
        // Cut off after its first rate, as a dropped connection leaves it.
        "<gesmes:Envelope><Cube><Cube time='2026-11-26'><Cube currency='USD' rate='1.2000'/>",
        TODAYS.slice(0, Math.floor(TODAYS.length / 2)),
        "<!DOCTYPE html><html><body>time='2026-11-26' currency='USD' rate='1.2000'</body></html>",
        "time='2026-11-26' currency='USD' rate='1.2000' currency='INR' rate='99.0000'",
        // Well formed, but a rate outside the dated node, or two dated nodes.
        TODAYS.replace(DATED_END, `${DATED_END}\t\t<Cube currency='USD' rate='1.2000'/>\n`),
        TODAYS.replace(
          DATED_END,
          `${DATED_END}\t\t<Cube time='2026-11-25'><Cube currency='USD' rate='1.2000'/></Cube>\n`,
        ),
        TODAYS.replace("<Cube currency='INR' rate='91.2000'/>", "<Cube currency='INR'/>"),
        `${TODAYS}<Cube currency='USD' rate='1.2000'/>`,
        // Too few currencies to be the day's whole list.
        ratesFile(day, PUBLISHED.slice(0, 19)),
      ];
      const server = fakeServer((index) => new Response(broken[index] ?? TODAYS));
      yield* withTimer(server, (logged) =>
        Effect.gen(function* () {
          for (const _ of broken) {
            yield* logged(FAILED);
            assert.strictEqual(yield* count, 0);
            assert.strictEqual((yield* status)?.lastError, "unreadable");
            yield* TestClock.adjust("1 hour");
          }
          yield* logged(STORED);
        }),
      );
      assert.strictEqual(server.requests.length, broken.length + 1);
      assert.strictEqual(yield* count, 30);
      assert.deepStrictEqual(
        yield* sql`SELECT day, per_eur FROM kin_reference_rates WHERE currency = 'USD'`,
        [{ day, per_eur: "1.0400" }],
      );
      assert.deepStrictEqual(yield* status, { lastError: null, failingSince: null });
    }).pipe(Effect.provide(layer)),
  );

  it("works out cross rates to six places without floats", () => {
    for (const [home, other, expected] of [
      // Rupees for a dollar, from each one's rate to the euro.
      ["91.2000", "1.0400", "87.692308"],
      // A euro company's rate for dollars: the euro is one.
      ["1", "1.0400", "0.961538"],
      ["1", "1.0812", "0.924898"],
      ["2", "3", "0.666667"],
      ["90.5", "90.5", "1"],
      // Half a millionth rounds up; a quarter rounds to zero, which is no rate.
      ["1", "2000000", "0.000001"],
      ["1", "4000000", undefined],
      // Past a typed rate's seven whole digits: no rate either.
      ["1", "0.0000001", undefined],
    ] as const)
      assert.strictEqual(ReferenceRates.crossRate(home, other), expected, `${home} / ${other}`);
  });
});
