import { sql } from "drizzle-orm";
import type { PgQueryResultHKT } from "drizzle-orm/pg-core";
import type { PgAsyncDatabase } from "drizzle-orm/pg-core/async";
import { drizzle } from "drizzle-orm/node-postgres";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Pg from "pg";

import * as CloudConfig from "./config.ts";

/** The one handle Better Auth and every service share, so a transaction can span both. */
export type CloudDatabase = PgAsyncDatabase<PgQueryResultHKT>;

/** For Better Auth's columns, which hold UTC without a time zone. */
export const utcNow = sql`timezone('utc', now())`;

export class CloudDbError extends Schema.TaggedError<CloudDbError>()("CloudDbError", {
  operation: Schema.String,
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Database operation '${this.operation}' failed`;
  }
}

/** PostgreSQL's `unique_violation`, however deep the driver's error is wrapped. */
export const isUniqueViolation = (cause: unknown, constraint?: string): boolean =>
  typeof cause === "object" &&
  cause !== null &&
  ((Reflect.get(cause, "code") === "23505" &&
    (constraint === undefined || Reflect.get(cause, "constraint") === constraint)) ||
    isUniqueViolation(Reflect.get(cause, "cause"), constraint));

const isCloudDbError = Schema.is(CloudDbError);

/** A database failure is a 500 without details; the cause goes to the log. */
export const dieOnDatabaseError = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.catch((error): Effect.Effect<never, Exclude<E, CloudDbError>> =>
      isCloudDbError(error)
        ? Effect.logError(error).pipe(Effect.andThen(Effect.die(error)))
        : Effect.fail(error as Exclude<E, CloudDbError>),
    ),
  );

export class CloudDb extends Context.Service<
  CloudDb,
  {
    readonly handle: CloudDatabase;
    readonly run: <A>(
      operation: string,
      query: (db: CloudDatabase) => PromiseLike<A>,
    ) => Effect.Effect<A, CloudDbError>;
    /** Rolls back when `body` rejects. Use only the handle it is given inside. */
    readonly transaction: <A>(
      operation: string,
      body: (tx: CloudDatabase) => Promise<A>,
    ) => Effect.Effect<A, CloudDbError>;
  }
>()("@cabricode/cloud/db/CloudDb") {}

export const make = (handle: CloudDatabase): CloudDb["Service"] => {
  const run: CloudDb["Service"]["run"] = (operation, query) =>
    Effect.tryPromise({
      // `async` also catches a query builder that throws before it returns a promise.
      try: async () => query(handle),
      catch: (cause) => new CloudDbError({ operation, cause }),
    });
  return CloudDb.of({
    handle,
    run,
    transaction: Effect.fn("CloudDb.transaction")((operation, body) =>
      run(operation, (db) => db.transaction(body)),
    ),
  });
};

export const layer = Layer.effect(
  CloudDb,
  Effect.gen(function* () {
    const config = yield* CloudConfig.CloudConfig;
    const pool = yield* Effect.acquireRelease(
      Effect.sync(
        () =>
          new Pg.default.Pool({ connectionString: Redacted.value(config.databaseUrl), max: 20 }),
      ),
      (pool) => Effect.promise(() => pool.end()),
    );
    const runFork = Effect.runForkWith(yield* Effect.context<never>());
    // An idle connection that drops emits `error`, which ends the process when unhandled.
    pool.on("error", (cause) => runFork(Effect.logWarning("Idle database connection lost", cause)));
    return make(drizzle({ client: pool }));
  }),
);
