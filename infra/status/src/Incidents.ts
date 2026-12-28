import * as D1Client from "@effect/sql-d1/D1Client";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type * as Statement from "effect/sql/Statement";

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

/** One message a maintainer posted, as the feed announces it. */
export interface PostedUpdate {
  readonly id: number;
  readonly at: number;
  readonly title: string;
  readonly body: string;
}

const PAST_INCIDENTS = 5;
const FEED_UPDATES = 30;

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

export class Incidents extends Context.Service<
  Incidents,
  {
    /** Every open incident and the latest resolved ones, newest first. */
    readonly list: Effect.Effect<ReadonlyArray<Incident>, IncidentsStorageError>;
    /** The latest messages, newest first, without the history that migrations filled in. */
    readonly posted: Effect.Effect<ReadonlyArray<PostedUpdate>, IncidentsStorageError>;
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

const IncidentRow = Schema.Struct({
  id: Schema.Int,
  service: Service,
  level: Level,
  title: Schema.NullOr(Schema.String),
  startedAt: Schema.Int,
  resolvedAt: Schema.NullOr(Schema.Int),
});
const UpdateRow = Schema.Struct({
  incidentId: Schema.Int,
  at: Schema.Int,
  body: Schema.String,
});
const decodeListed = Schema.decodeUnknownEffect(
  Schema.Tuple([Schema.Array(IncidentRow), Schema.Array(UpdateRow)]),
);

const decodePosted = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      id: Schema.Int,
      at: Schema.Int,
      body: Schema.String,
      level: Level,
      title: Schema.NullOr(Schema.String),
      resolves: Schema.BooleanFromBit,
    }),
  ),
);

const make = Effect.gen(function* () {
  const sql = yield* D1Client.D1Client;
  const storageError = (operation: IncidentsStorageError["operation"]) =>
    Effect.mapError((cause: unknown) => new IncidentsStorageError({ operation, cause }));

  /**
   * Makes a guarded change to `incidents` and, only if the guard let it through, adds its update.
   * D1 has no interactive transactions, so `changes()` carries that decision inside one batch.
   */
  const publish = Effect.fnUntraced(function* (input: {
    readonly change: Statement.Statement<unknown>;
    readonly incidentId: number | Statement.Fragment;
    readonly at: number;
    readonly body: string;
    readonly author: string;
  }) {
    const [changed] = yield* sql.batch([
      sql`${input.change} RETURNING id`,
      sql`INSERT INTO updates (incident_id, at, body, author)
          SELECT ${input.incidentId}, ${input.at}, ${input.body}, ${input.author} WHERE changes() = 1`,
    ]);
    return changed.length === 1;
  });

  const listed = sql`SELECT id FROM incidents WHERE resolved_at IS NULL
    UNION SELECT id FROM (
      SELECT id FROM incidents WHERE resolved_at IS NOT NULL ORDER BY resolved_at DESC LIMIT ${PAST_INCIDENTS}
    )`;

  const list = sql
    .batch([
      sql`SELECT id, service, level, title, started_at AS startedAt, resolved_at AS resolvedAt
          FROM incidents WHERE id IN (${listed}) ORDER BY started_at DESC, id DESC`,
      sql`SELECT incident_id AS incidentId, at, body
          FROM updates WHERE incident_id IN (${listed}) ORDER BY id DESC`,
    ])
    .pipe(
      Effect.flatMap(decodeListed),
      Effect.map(([incidents, updates]) =>
        incidents.map((row): Incident => ({
          ...row,
          title: row.title ?? connectTitle(row.level, row.resolvedAt !== null),
          updates: updates
            .filter((update) => update.incidentId === row.id)
            .map(({ at, body }) => ({ at, body })),
        })),
      ),
      storageError("read"),
      Effect.withSpan("Incidents.list"),
    );

  // Nothing can be posted after an incident is resolved, so its last message is the one that did.
  const posted = sql`SELECT updates.id, at, body, level, title, resolved_at IS NOT NULL
        AND updates.id = (SELECT MAX(id) FROM updates WHERE incident_id = incidents.id) AS resolves
      FROM updates JOIN incidents ON incidents.id = incident_id
      WHERE author <> 'backfill' ORDER BY updates.id DESC LIMIT ${FEED_UPDATES}`.pipe(
    Effect.flatMap(decodePosted),
    Effect.map((rows) =>
      rows.map(({ id, at, body, level, title, resolves }): PostedUpdate => {
        const incident = title ?? connectTitle(level, resolves);
        return { id, at, body, title: resolves ? `Resolved: ${incident}` : incident };
      }),
    ),
    storageError("read"),
    Effect.withSpan("Incidents.posted"),
  );

  const report = Effect.fn("Incidents.report")(function* (
    input: Parameters<Incidents["Service"]["report"]>[0],
  ) {
    const at = yield* Clock.currentTimeMillis;
    const opened = yield* publish({
      change: sql`INSERT INTO incidents (service, level, title, started_at)
        VALUES (${input.service}, ${input.level}, ${input.title}, ${at}) ON CONFLICT DO NOTHING`,
      incidentId: sql`last_insert_rowid()`,
      at,
      body: input.body,
      author: input.author,
    }).pipe(storageError("report"));
    if (!opened) return yield* new IncidentAlreadyOpen();
  });

  const post = Effect.fn("Incidents.post")(function* (
    input: Parameters<Incidents["Service"]["post"]>[0],
  ) {
    const posted = yield* publish({
      change: sql`UPDATE incidents SET level = ${input.level}
        WHERE id = ${input.incidentId} AND resolved_at IS NULL`,
      incidentId: input.incidentId,
      at: yield* Clock.currentTimeMillis,
      body: input.body,
      author: input.author,
    }).pipe(storageError("post"));
    if (!posted) return yield* new IncidentNotOpen({ incidentId: input.incidentId });
  });

  const resolve = Effect.fn("Incidents.resolve")(function* (
    input: Parameters<Incidents["Service"]["resolve"]>[0],
  ) {
    const at = yield* Clock.currentTimeMillis;
    const resolved = yield* publish({
      change: sql`UPDATE incidents SET resolved_at = ${at}
        WHERE id = ${input.incidentId} AND resolved_at IS NULL`,
      incidentId: input.incidentId,
      at,
      body: input.body,
      author: input.author,
    }).pipe(storageError("resolve"));
    if (!resolved) return yield* new IncidentNotOpen({ incidentId: input.incidentId });
  });

  return Incidents.of({ list, posted, report, post, resolve });
});

export const layer = Layer.effect(Incidents, make);
