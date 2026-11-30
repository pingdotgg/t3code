import { assert, describe, it } from "@effect/vitest";
import { KinOrgId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as Sqlite from "../../persistence/Sqlite.ts";
import * as EgressGuard from "../connections/EgressGuard.ts";
import * as KinPersistence from "../persistence/KinPersistence.ts";
import { readProfile } from "./companyProfile.ts";
import * as ReferenceRates from "./referenceRates.ts";

// Invented companies, people, amounts and rates only; no request leaves this test.
const orgId = KinOrgId.make("org");
const otherOrg = KinOrgId.make("other");
const layer = KinPersistence.layer.pipe(Layer.provideMerge(Sqlite.layerMemory));
const ADDRESS = "https://www.ecb.europa.eu/stats/eurofxref/eurofxref-daily.xml";
const YESTERDAY = "2026-11-25";
/** A Thursday afternoon, after that day's file is out at 15:00 UTC. */
const AFTER_PUBLICATION = Date.parse("2026-11-26T15:30:00.000Z");

const ratesFile = (day: string, pairs: ReadonlyArray<readonly [string, string]>) =>
  `<?xml version="1.0" encoding="UTF-8"?>
<gesmes:Envelope xmlns:gesmes="http://www.gesmes.org/xml/2002-08-01" xmlns="http://www.ecb.int/vocabulary/2002-08-01/eurofxref">
  <gesmes:subject>Reference rates</gesmes:subject>
  <Cube>
    <Cube time='${day}'>
${pairs.map(([currency, rate]) => `      <Cube currency='${currency}' rate='${rate}'/>`).join("\n")}
    </Cube>
  </Cube>
</gesmes:Envelope>`;
const TODAYS = ratesFile("2026-11-26", [
  ["USD", "1.0400"],
  ["INR", "91.2000"],
  ["GBP", "0.8500"],
]);

/** A fake server under the real egress guard: it answers each request and keeps it. */
const fakeServer = (answer: () => Response) => {
  const requests: Array<HttpClientRequest.HttpClientRequest> = [];
  const client = HttpClient.make((request) =>
    Effect.sync(() => {
      requests.push(request);
      return HttpClientResponse.fromWeb(request, answer());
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
    const logged = (text: string) =>
      Queue.take(logs).pipe(Effect.repeat({ until: (line) => line.includes(text) }));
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

describe("reference rates", () => {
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

  it.effect("the currency list is whatever the file publishes", () =>
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* seed;
      yield* TestClock.setTime(AFTER_PUBLICATION);
      const server = fakeServer(
        () =>
          new Response(
            ratesFile("2026-11-26", [
              ["INR", "91.2000"],
              ["ZZZ", "4.5600"],
              ["zz1", "2.0"],
              ["QQQ", "0"],
              ["YYY", "12,5"],
            ]),
          ),
      );
      yield* withTimer(server, (logged) => logged(STORED));
      assert.deepStrictEqual(
        yield* sql`SELECT currency, per_eur FROM kin_reference_rates ORDER BY currency`,
        [
          { currency: "EUR", per_eur: "1" },
          { currency: "INR", per_eur: "91.2000" },
          { currency: "ZZZ", per_eur: "4.5600" },
        ],
      );
      assert.deepStrictEqual((yield* readProfile(orgId)).referenceRates, [
        { currency: "EUR", rate: "91.2", day: "2026-11-26", source: "ECB" },
        { currency: "ZZZ", rate: "20", day: "2026-11-26", source: "ECB" },
      ]);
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
      assert.strictEqual(yield* count, 3);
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
