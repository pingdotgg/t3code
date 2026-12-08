import type { PgClient } from "@effect/sql-pg/PgClient";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle";
import * as Planetscale from "@alchemy.run/planetscale";
import * as Alchemy from "alchemy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type { SqlError } from "effect/sql/SqlError";

import { relayDatabaseMode } from "./dbConfig.ts";

export class RelayDb extends Context.Service<
  RelayDb,
  EffectPgDatabase & {
    readonly $client: PgClient;
  }
>()("t3code-relay/db/RelayDb") {}

export class RelayTransactions extends Context.Service<
  RelayTransactions,
  {
    readonly withTransaction: RelayDb["Service"]["$client"]["withTransaction"];
    readonly withEnvironmentLinkLock: <A, E, R>(
      key: { readonly userId: string; readonly environmentId: string },
      effect: Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | SqlError, R>;
  }
>()("t3code-relay/db/RelayTransactions") {
  static readonly layer = (lockDb: RelayDb["Service"]) =>
    Layer.effect(
      RelayTransactions,
      Effect.gen(function* () {
        const db = yield* RelayDb;
        return RelayTransactions.of({
          withTransaction: db.$client.withTransaction,
          withEnvironmentLinkLock: Effect.fn("relay.db.with_environment_link_lock")(
            function* (key, effect) {
              const lockKey = `environment-link:${key.userId.length}:${key.userId}:${key.environmentId}`;
              // A separate client keeps provisioning checkpoints outside the lock transaction.
              return yield* lockDb.$client.withTransaction(
                lockDb.$client`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.pipe(
                  Effect.andThen(effect),
                ),
              );
            },
          ),
        });
      }),
    );
}

export const PlanetscaleDatabase = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const schema = yield* Drizzle.Schema("RelaySchema", {
    schema: "./src/persistence/schema.ts",
    out: "./migrations/postgres",
    dialect: "postgres",
  });

  const mode = relayDatabaseMode(stage);
  const database =
    mode === "shared-database"
      ? yield* Planetscale.PostgresDatabase("RelayPostgresDatabase", {
          name: "t3coderelay",
          region: { slug: "us-west" },
          clusterSize: "PS_320",
          migrations: { dir: schema.out, table: "relay_migrations" },
          replicas: 2,
        }).pipe(RemovalPolicy.retain())
      : yield* Planetscale.PostgresDatabase.ref("RelayPostgresDatabase", {
          stage: "prod",
        });
  const branch =
    mode === "stage-branch"
      ? yield* Planetscale.PostgresBranch("RelayPostgresBranch", {
          database,
          migrations: { dir: schema.out, table: "relay_migrations" },
        })
      : undefined;

  const runtimeRole = yield* Planetscale.PostgresRole("RelayPostgresRuntimeRole", {
    database,
    ...(branch ? { branch } : {}),
    inheritedRoles: ["pg_read_all_data", "pg_write_all_data"],
  });

  return { branch, database, runtimeRole };
});

export const RelayHyperdrive = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const { runtimeRole } = yield* PlanetscaleDatabase;
  return yield* Cloudflare.Hyperdrive.Connection("RelayHyperdrive", {
    // Hyperdrive pools connections itself, so a PgBouncer in front of Postgres only adds work.
    // Hyperdrive opens every connection the limit allows, and Postgres burns more CPU per query
    // as backends grow: 150 cost ~10 points of CPU, while about 54 were busy at peak.
    origin: runtimeRole.origin,
    caching: {
      disabled: true,
    },
    originConnectionLimit: relayDatabaseMode(stage) === "shared-database" ? 80 : 40,
  });
});
