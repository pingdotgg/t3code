import type * as Workers from "@cloudflare/workers-types";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export const Service = Schema.Literals(["connect", "other"]);
export const Level = Schema.Literals(["problems", "down"]);

export interface Incident {
  readonly id: number;
  readonly service: typeof Service.Type;
  readonly level: typeof Level.Type;
  readonly title: string;
  readonly startedAt: number;
  readonly resolvedAt: number | null;
  /** Newest first. */
  readonly updates: ReadonlyArray<{ readonly at: number; readonly body: string }>;
}

const PAST_INCIDENTS = 5;

const connectTitle = (level: typeof Level.Type, resolved: boolean) =>
  level === "down"
    ? `T3 Connect ${resolved ? "was" : "is"} down`
    : `T3 Connect ${resolved ? "had" : "is having"} problems`;

export class IncidentsStorageError extends Schema.TaggedError<IncidentsStorageError>()(
  "IncidentsStorageError",
  { operation: Schema.Literals(["read", "report", "post", "resolve"]), cause: Schema.Defect() },
) {
  override get message(): string {
    return `Incident storage failed to ${this.operation}.`;
  }
}

export class IncidentAlreadyOpen extends Schema.TaggedError<IncidentAlreadyOpen>()(
  "IncidentAlreadyOpen",
  {},
) {
  override get message(): string {
    return "T3 Connect already has an open incident. Post an update to it instead.";
  }
}

export class IncidentNotOpen extends Schema.TaggedError<IncidentNotOpen>()("IncidentNotOpen", {
  incidentId: Schema.Int,
}) {
  override get message(): string {
    return "That incident is already resolved. Report a new problem instead.";
  }
}

export class Database extends Context.Service<Database, Workers.D1Database>()(
  "@t3tools/status/Incidents/Database",
) {}

export class Incidents extends Context.Service<
  Incidents,
  {
    /** Every open incident and the latest resolved ones, newest first. */
    readonly list: Effect.Effect<ReadonlyArray<Incident>, IncidentsStorageError>;
    readonly report: (input: {
      readonly service: typeof Service.Type;
      readonly level: typeof Level.Type;
      /** Null, which only T3 Connect allows, keeps the title in step with the level. */
      readonly title: string | null;
      readonly body: string;
      readonly author: string;
    }) => Effect.Effect<void, IncidentAlreadyOpen | IncidentsStorageError>;
    readonly post: (input: {
      readonly incidentId: number;
      readonly level: typeof Level.Type;
      readonly body: string;
      readonly author: string;
    }) => Effect.Effect<void, IncidentNotOpen | IncidentsStorageError>;
    readonly resolve: (input: {
      readonly incidentId: number;
      readonly body: string;
      readonly author: string;
    }) => Effect.Effect<void, IncidentNotOpen | IncidentsStorageError>;
  }
>()("@t3tools/status/Incidents") {}

interface IncidentRow {
  readonly id: number;
  readonly service: typeof Service.Type;
  readonly level: typeof Level.Type;
  readonly title: string | null;
  readonly started_at: number;
  readonly resolved_at: number | null;
}

interface UpdateRow {
  readonly incident_id: number;
  readonly at: number;
  readonly body: string;
}

const LISTED = `SELECT id FROM incidents WHERE resolved_at IS NULL
  UNION SELECT id FROM (
    SELECT id FROM incidents WHERE resolved_at IS NOT NULL ORDER BY resolved_at DESC LIMIT ${PAST_INCIDENTS}
  )`;

const make = Effect.gen(function* () {
  const database = yield* Database;

  // D1 runs a batch in one transaction. Each write is a guarded change to `incidents` followed by
  // an update row that `changes()` adds only when the guard let the change through.
  const write = Effect.fnUntraced(function* (
    operation: IncidentsStorageError["operation"],
    statements: ReadonlyArray<Workers.D1PreparedStatement>,
  ) {
    const [change] = yield* Effect.tryPromise({
      try: () => database.batch([...statements]),
      catch: (cause) => new IncidentsStorageError({ operation, cause }),
    });
    return change?.meta.changes === 1;
  });

  const list = Effect.tryPromise({
    try: () =>
      database.batch([
        database.prepare(
          `SELECT id, service, level, title, started_at, resolved_at FROM incidents
           WHERE id IN (${LISTED}) ORDER BY started_at DESC, id DESC`,
        ),
        database.prepare(
          `SELECT incident_id, at, body FROM updates WHERE incident_id IN (${LISTED}) ORDER BY id DESC`,
        ),
      ]),
    catch: (cause) => new IncidentsStorageError({ operation: "read", cause }),
  }).pipe(
    Effect.map(([incidents, updates]) => {
      const updateRows = (updates?.results ?? []) as ReadonlyArray<UpdateRow>;
      return ((incidents?.results ?? []) as ReadonlyArray<IncidentRow>).map((row): Incident => ({
        id: row.id,
        service: row.service,
        level: row.level,
        title: row.title ?? connectTitle(row.level, row.resolved_at !== null),
        startedAt: row.started_at,
        resolvedAt: row.resolved_at,
        updates: updateRows
          .filter((update) => update.incident_id === row.id)
          .map(({ at, body }) => ({ at, body })),
      }));
    }),
    Effect.withSpan("Incidents.list"),
  );

  const report = Effect.fn("Incidents.report")(function* (
    input: Parameters<Incidents["Service"]["report"]>[0],
  ) {
    const now = yield* Clock.currentTimeMillis;
    const opened = yield* write("report", [
      database
        .prepare(
          "INSERT INTO incidents (service, level, title, started_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING",
        )
        .bind(input.service, input.level, input.title, now),
      database
        .prepare(
          "INSERT INTO updates (incident_id, at, body, author) SELECT last_insert_rowid(), ?, ?, ? WHERE changes() = 1",
        )
        .bind(now, input.body, input.author),
    ]);
    if (!opened) return yield* new IncidentAlreadyOpen();
  });

  const post = Effect.fn("Incidents.post")(function* (
    input: Parameters<Incidents["Service"]["post"]>[0],
  ) {
    const now = yield* Clock.currentTimeMillis;
    const posted = yield* write("post", [
      database
        .prepare("UPDATE incidents SET level = ? WHERE id = ? AND resolved_at IS NULL")
        .bind(input.level, input.incidentId),
      database
        .prepare(
          "INSERT INTO updates (incident_id, at, body, author) SELECT ?, ?, ?, ? WHERE changes() = 1",
        )
        .bind(input.incidentId, now, input.body, input.author),
    ]);
    if (!posted) return yield* new IncidentNotOpen({ incidentId: input.incidentId });
  });

  const resolve = Effect.fn("Incidents.resolve")(function* (
    input: Parameters<Incidents["Service"]["resolve"]>[0],
  ) {
    const now = yield* Clock.currentTimeMillis;
    const resolved = yield* write("resolve", [
      database
        .prepare("UPDATE incidents SET resolved_at = ? WHERE id = ? AND resolved_at IS NULL")
        .bind(now, input.incidentId),
      database
        .prepare(
          "INSERT INTO updates (incident_id, at, body, author) SELECT ?, ?, ?, ? WHERE changes() = 1",
        )
        .bind(input.incidentId, now, input.body, input.author),
    ]);
    if (!resolved) return yield* new IncidentNotOpen({ incidentId: input.incidentId });
  });

  return Incidents.of({ list, report, post, resolve });
});

export const layer = Layer.effect(Incidents, make);
