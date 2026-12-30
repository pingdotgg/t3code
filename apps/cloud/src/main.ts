import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as CloudConfig from "./config.ts";
import * as CloudDb from "./db.ts";
import { migrate } from "./persistence/migrate.ts";
import { reencryptSecrets } from "./reencryptSecrets.ts";
import * as Server from "./server.ts";

const layerDatabase = CloudDb.layer.pipe(Layer.provideMerge(CloudConfig.layer));

const runMigrations = Effect.gen(function* () {
  yield* migrate((yield* CloudDb.CloudDb).handle);
  yield* Effect.log("Database is up to date");
}).pipe(Effect.provide(layerDatabase));

const runServer = Effect.gen(function* () {
  const port = yield* Server.serve;
  yield* Effect.log(`Listening on port ${port}`);
  return yield* Effect.never;
}).pipe(
  Effect.scoped,
  Effect.provide([
    Server.layerServices.pipe(Layer.provideMerge(layerDatabase)),
    NodeHttpServer.layerHttpServices,
  ]),
);

const runReencryption = Effect.gen(function* () {
  const counts = yield* reencryptSecrets;
  const lines = Object.entries(counts).map(
    ([table, { total, reencrypted }]) => `${table}: re-encrypted ${reencrypted} of ${total}\n`,
  );
  yield* Effect.sync(() => process.stdout.write(lines.join("")));
}).pipe(Effect.provide(layerDatabase));

const command = process.argv[2];
if (command === "migrate") NodeRuntime.runMain(runMigrations);
else if (command === "serve") NodeRuntime.runMain(runServer);
else if (command === "reencrypt-secrets") NodeRuntime.runMain(runReencryption);
else {
  process.stderr.write("Usage: node src/main.ts <migrate|serve|reencrypt-secrets>\n");
  process.exitCode = 1;
}
