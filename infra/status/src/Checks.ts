import * as D1Client from "@effect/sql-d1/D1Client";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";

import { dayKey, Service, State } from "./Uptime.ts";

/**
 * `/health` runs one database query and connecting runs two, inside the relay's 9 second deadline.
 * From 4 seconds a query, connecting runs out of time while `/health` still answers 200.
 */
const TARGETS = [
  {
    service: "connect",
    url: "https://relay.t3.codes/health",
    slowMs: 2_000,
    failingMs: 4_000,
  },
  { service: "web", url: "https://app.t3.codes/" },
  { service: "site", url: "https://t3.codes/download" },
] as const satisfies ReadonlyArray<{
  readonly service: Service;
  readonly url: string;
  readonly slowMs?: number;
  readonly failingMs?: number;
}>;

type Target = (typeof TARGETS)[number];

const TIMEOUT = Duration.seconds(8);
const MINUTE = 60_000;

export class ChecksStorageError extends Schema.TaggedError<ChecksStorageError>()(
  "ChecksStorageError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not store the results of a check.";
  }
}

export class Checks extends Context.Service<
  Checks,
  {
    /** Checks every service once for the minute `at` falls in. A repeated minute changes nothing. */
    readonly run: (at: number) => Effect.Effect<void, ChecksStorageError>;
  }
>()("@t3tools/status/Checks") {}

const decodeServices = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      service: Service,
      checkedAt: Schema.Int,
      recent: Schema.String,
      state: State,
    }),
  ),
);

/** One bad minute is a blip. Getting worse takes two or three in a row, and getting better five. */
const settle = (held: State, recent: string): State => {
  if (recent.endsWith("222")) return "down";
  if (recent === "00000") return "working";
  if (held === "down") return /^[01]{5}$/.test(recent) ? "problems" : "down";
  return held === "problems" || /[12]{2}$/.test(recent) ? "problems" : "working";
};

const make = Effect.gen(function* () {
  const sql = yield* D1Client.D1Client;
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk);

  const measure = Effect.fn("Checks.measure")(function* (target: Target) {
    const [took, answered] = yield* client.get(target.url).pipe(
      Effect.flatMap((response) => response.text),
      Effect.timeout(TIMEOUT),
      Effect.as(true),
      Effect.catch((error) =>
        Effect.logWarning("Check failed", { service: target.service, error: error._tag }).pipe(
          Effect.as(false),
        ),
      ),
      Effect.timed,
    );
    const ms = Duration.toMillis(took);
    if (!answered || ("failingMs" in target && ms >= target.failingMs)) return "2";
    return "slowMs" in target && ms >= target.slowMs ? "1" : "0";
  });

  const run = Effect.fn("Checks.run")(
    function* (at: number) {
      const minute = at - (at % MINUTE);
      const readings = yield* Effect.forEach(
        TARGETS,
        (target) =>
          Effect.map(measure(target), (reading) => ({ service: target.service, reading })),
        { concurrency: "unbounded" },
      );
      const services =
        yield* sql`SELECT service, checked_at AS checkedAt, recent, state FROM services`.pipe(
          Effect.flatMap(decodeServices),
        );
      const statements = readings.flatMap(({ service, reading }) => {
        const before = services.find((row) => row.service === service);
        const unbroken = before?.checkedAt === minute - MINUTE;
        const recent = `${unbroken ? before.recent : ""}${reading}`.slice(-5);
        const state = settle(before?.state ?? "working", recent);
        return [
          sql`INSERT INTO services (service, checked_at, recent, state)
              VALUES (${service}, ${minute}, ${recent}, ${state})
              ON CONFLICT DO UPDATE SET checked_at = excluded.checked_at, recent = excluded.recent, state = excluded.state
              WHERE excluded.checked_at > services.checked_at AND services.checked_at = ${before?.checkedAt ?? null}`,
          // Counts the minute only when the row above accepted it. It refuses a repeated minute, and
          // one that was worked out from a row another run has replaced since.
          sql`INSERT INTO days (service, day, checks, problems, down)
              SELECT ${service}, ${dayKey(minute)}, 1, ${Number(state === "problems")}, ${Number(state === "down")}
              WHERE changes() = 1
              ON CONFLICT DO UPDATE SET checks = checks + 1, problems = problems + excluded.problems, down = down + excluded.down`,
        ];
      });
      yield* sql.batch(statements);
    },
    Effect.mapError((cause) => new ChecksStorageError({ cause })),
  );

  return Checks.of({ run });
});

export const layer = Layer.effect(Checks, make);
