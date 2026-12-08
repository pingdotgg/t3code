import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Drizzle from "@alchemy.run/drizzle";
import * as Planetscale from "@alchemy.run/planetscale";
import * as Alchemy from "alchemy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Effect from "effect/Effect";

export const PlanaDatabase = Effect.gen(function* () {
  const { stage } = yield* Alchemy.Stack;
  const schema = yield* Drizzle.Schema("PlanaPolicySchema", {
    schema: "./src/persistence/schema.ts",
    out: "./migrations/postgres",
    dialect: "postgres",
  });

  const database =
    stage === "prod"
      ? yield* Planetscale.PostgresDatabase("PlanaPolicyPostgresDatabase", {
          name: "planapolicy",
          region: { slug: "eu-central" },
          clusterSize: "PS_10",
          migrations: { dir: schema.out, table: "plana_policy_migrations" },
          // PlanetScale accepts zero or at least two replicas.
          replicas: 0,
        }).pipe(RemovalPolicy.retain())
      : yield* Planetscale.PostgresDatabase.ref("PlanaPolicyPostgresDatabase", {
          stage: "prod",
        });

  const branch =
    stage === "prod"
      ? undefined
      : yield* Planetscale.PostgresBranch("PlanaPolicyPostgresBranch", {
          database,
          migrations: { dir: schema.out, table: "plana_policy_migrations" },
        });

  const runtimeRole = yield* Planetscale.PostgresRole("PlanaPolicyRuntimeRole", {
    database,
    ...(branch ? { branch } : {}),
    inheritedRoles: ["pg_read_all_data", "pg_write_all_data"],
  });

  return { branch, database, runtimeRole };
});

export const PlanaHyperdrive = Effect.gen(function* () {
  const { runtimeRole } = yield* PlanaDatabase;
  return yield* Cloudflare.Hyperdrive.Connection("PlanaPolicyHyperdrive", {
    origin: runtimeRole.origin,
    caching: { disabled: true },
    originConnectionLimit: 20,
  });
});
