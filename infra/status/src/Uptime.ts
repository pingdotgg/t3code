import * as D1Client from "@effect/sql-d1/D1Client";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

const SERVICES = [
  { service: "connect", name: "T3 Connect" },
  { service: "web", name: "Web app" },
  { service: "site", name: "Website" },
] as const;

export const Service = Schema.Literals(SERVICES.map(({ service }) => service));
export type Service = typeof Service.Type;
export const State = Schema.Literals(["working", "problems", "down"]);
export type State = typeof State.Type;

const DAY = 24 * 60 * 60_000;
export const HISTORY_DAYS = 90;
/** Older than this, the last check says nothing about now. */
const STALE_AFTER = 3 * 60_000;

/** Minutes checked on one UTC day, and how many of them were in each bad state. */
export interface Day {
  readonly at: number;
  readonly checks: number;
  readonly problems: number;
  readonly down: number;
}

export interface ServiceUptime {
  readonly service: Service;
  readonly name: string;
  readonly state: State | "unknown";
  readonly checkedAt: number | null;
  /** The last `HISTORY_DAYS` UTC days, oldest first, including days without checks. */
  readonly days: ReadonlyArray<Day>;
}

export class UptimeStorageError extends Schema.TaggedError<UptimeStorageError>()(
  "UptimeStorageError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read the uptime history.";
  }
}

export class Uptime extends Context.Service<
  Uptime,
  { readonly list: Effect.Effect<ReadonlyArray<ServiceUptime>, UptimeStorageError> }
>()("@t3tools/status/Uptime") {}

export const dayKey = (at: number) => DateTime.formatIsoDateUtc(DateTime.makeUnsafe(at));

const decodeHistory = Schema.decodeUnknownEffect(
  Schema.Tuple([
    Schema.Array(Schema.Struct({ service: Service, checkedAt: Schema.Int, state: State })),
    Schema.Array(
      Schema.Struct({
        service: Service,
        day: Schema.String,
        checks: Schema.Int,
        problems: Schema.Int,
        down: Schema.Int,
      }),
    ),
  ]),
);

const make = Effect.gen(function* () {
  const sql = yield* D1Client.D1Client;

  const list = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const slots = Array.from(
      { length: HISTORY_DAYS },
      (_, index) => now - (HISTORY_DAYS - 1 - index) * DAY,
    );
    const [latest, counted] = yield* sql
      .batch([
        sql`SELECT service, checked_at AS checkedAt, state FROM services`,
        sql`SELECT service, day, checks, problems, down FROM days
            WHERE day >= ${dayKey(now - (HISTORY_DAYS - 1) * DAY)}`,
      ])
      .pipe(
        Effect.flatMap(decodeHistory),
        Effect.mapError((cause) => new UptimeStorageError({ cause })),
      );
    return SERVICES.map(({ service, name }): ServiceUptime => {
      const last = latest.find((row) => row.service === service);
      const byDay = new Map(
        counted.filter((row) => row.service === service).map((row) => [row.day, row]),
      );
      return {
        service,
        name,
        state: last && now - last.checkedAt < STALE_AFTER ? last.state : "unknown",
        checkedAt: last?.checkedAt ?? null,
        days: slots.map((at) => {
          const { checks = 0, problems = 0, down = 0 } = byDay.get(dayKey(at)) ?? {};
          return { at, checks, problems, down };
        }),
      };
    });
  }).pipe(Effect.withSpan("Uptime.list"));

  return Uptime.of({ list });
});

export const layer = Layer.effect(Uptime, make);
