import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Option from "effect/Option";

import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { migrate } from "../persistence/migrate.ts";

export const TEST_CONFIG = CloudConfig.CloudConfig.of({
  databaseUrl: Redacted.make("postgres://unused"),
  host: "127.0.0.1",
  port: 0,
  publicOrigin: "http://cloud.test",
  webOrigins: ["http://app.test"],
  tunnelBaseDomain: "tunnels.test",
  authSecret: Redacted.make("test-secret-test-secret-test-secret"),
  previousAuthSecrets: [],
  bootstrapSecret: Option.some(Redacted.make("bootstrap-secret-1")),
  allowPublicSignup: false,
  auditRetentionDays: 365,
  trustProxy: false,
});

// Migrating takes about a second, so each test file does it once and then loads the snapshot.
let snapshot: Promise<File | Blob> | undefined;
const migratedSnapshot = async () => {
  const pg = await PGlite.create();
  await Effect.runPromise(migrate(drizzle({ client: pg })));
  const dump = await pg.dumpDataDir("none");
  await pg.close();
  return dump;
};

/** A migrated in-memory Postgres behind the production `CloudDb` implementation. */
export const layerDb = Layer.effect(
  CloudDb.CloudDb,
  Effect.gen(function* () {
    const loadDataDir = yield* Effect.promise(() => (snapshot ??= migratedSnapshot()));
    const pg = yield* Effect.acquireRelease(
      Effect.promise(() => PGlite.create({ loadDataDir })),
      (client) => Effect.promise(() => client.close()),
    );
    return CloudDb.make(drizzle({ client: pg }));
  }),
);

export const layerConfig = Layer.succeed(CloudConfig.CloudConfig, TEST_CONFIG);
