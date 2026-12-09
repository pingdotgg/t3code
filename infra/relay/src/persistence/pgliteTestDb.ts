import * as NodeServices from "@effect/platform-node/NodeServices";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as RelayDb from "../db.ts";

class InPgliteTransaction extends Context.Service<InPgliteTransaction, true>()(
  "t3code-relay/persistence/pgliteTestDb/InPgliteTransaction",
) {}

// Production builders are Effects; PGlite's are promises, so each one becomes an Effect when yielded.
const asEffects = (value: object): unknown =>
  new Proxy(value, {
    get(target, key) {
      if (key === Symbol.iterator) {
        return () => Effect.promise(() => target as PromiseLike<unknown>)[Symbol.iterator]();
      }
      if (key === "pipe") {
        return (...fns: Parameters<Effect.Effect<unknown>["pipe"]>) =>
          Effect.promise(() => target as PromiseLike<unknown>).pipe(...fns);
      }
      const member: unknown = Reflect.get(target, key);
      if (typeof member !== "function") return member;
      return (...args: Array<unknown>) => {
        const result: unknown = member.apply(target, args);
        return typeof result === "object" && result !== null ? asEffects(result) : result;
      };
    },
  });

/** A migrated in-memory Postgres; `db` seeds and reads rows, `layer` provides it as RelayDb. */
export const makePgliteRelayDb = Effect.gen(function* () {
  const pg = yield* Effect.acquireRelease(
    Effect.promise(() => PGlite.create()),
    (client) => Effect.promise(() => client.close()),
  );
  yield* Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const migrationsDir = yield* path.fromFileUrl(
      new URL("../../migrations/postgres/", import.meta.url),
    );
    for (const name of (yield* fs.readDirectory(migrationsDir)).toSorted()) {
      const migration = yield* fs.readFileString(`${migrationsDir}${name}/migration.sql`);
      yield* Effect.promise(() => pg.exec(migration));
    }
  }).pipe(Effect.provide(NodeServices.layer), Effect.orDie);
  const db = drizzle({ client: pg });
  // PGlite is one connection: independent transactions take turns, and a nested one (same fiber
  // context) joins the outer. Statements outside a transaction are not serialized.
  const turn = yield* Semaphore.make(1);
  const withTransaction = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    Effect.serviceOption(InPgliteTransaction).pipe(
      Effect.flatMap((outer) =>
        Option.isSome(outer)
          ? effect
          : turn.withPermits(1)(
              Effect.acquireUseRelease(
                Effect.promise(() => pg.exec("BEGIN")),
                () => Effect.provideService(effect, InPgliteTransaction, true),
                (_, exit) =>
                  Effect.promise(() => pg.exec(Exit.isSuccess(exit) ? "COMMIT" : "ROLLBACK")),
              ),
            ),
      ),
    );
  const relayDb = new Proxy(asEffects(db) as object, {
    get: (target, key) => (key === "$client" ? { withTransaction } : Reflect.get(target, key)),
  });
  return {
    db,
    layer: Layer.succeed(RelayDb.RelayDb, relayDb as RelayDb.RelayDb["Service"]),
  };
});
