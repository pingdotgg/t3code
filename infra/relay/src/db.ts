import type { PgClient } from "@effect/sql-pg/PgClient";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle";
import * as Planetscale from "@alchemy.run/planetscale";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import type { EffectPgDatabase } from "drizzle-orm/effect-postgres";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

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
  }
>()("t3code-relay/db/RelayTransactions") {
  static readonly layer = Layer.effect(
    RelayTransactions,
    Effect.gen(function* () {
      const db = yield* RelayDb;
      return RelayTransactions.of({
        withTransaction: db.$client.withTransaction,
      });
    }),
  );
}

// A fork's relay can adopt its own, smaller database; T3 Code's values are the defaults.
const relayDatabase = {
  name: process.env.RELAY_DATABASE_NAME ?? "t3coderelay",
  clusterSize: process.env.RELAY_DATABASE_CLUSTER_SIZE ?? "PS_320",
  replicas: Number(process.env.RELAY_DATABASE_REPLICAS ?? "2"),
};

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
          name: relayDatabase.name,
          region: { slug: "us-west" },
          clusterSize: relayDatabase.clusterSize,
          migrations: { dir: schema.out, table: "relay_migrations" },
          replicas: relayDatabase.replicas,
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

// Created in the PlanetScale dashboard on prod's main branch; Alchemy has no resource for it.
// A dedicated bouncer runs off the primary node, so pooling no longer competes with Postgres for CPU.
const RELAY_DEDICATED_PGBOUNCER = "relay";

export const RelayHyperdrive = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const { runtimeRole } = yield* PlanetscaleDatabase;
  return yield* Cloudflare.Hyperdrive.Connection("RelayHyperdrive", {
    // Through PgBouncer: direct connections cap Hyperdrive at Postgres's max_connections (100).
    // PlanetScale routes `user|bouncer` on port 6432 to that dedicated bouncer.
    origin:
      relayDatabaseMode(stage) === "shared-database"
        ? Output.map(runtimeRole.pooledOrigin, (origin) => ({
            ...origin,
            user: `${origin.user}|${RELAY_DEDICATED_PGBOUNCER}`,
          }))
        : runtimeRole.pooledOrigin,
    caching: {
      disabled: true,
    },
    originConnectionLimit: 200,
  });
});
