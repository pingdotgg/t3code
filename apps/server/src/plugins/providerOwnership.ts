import { lock } from "proper-lockfile";
import {
  ProviderOwnership,
  planProviderOwnership,
  type ProviderPluginSelection,
} from "@t3tools/plugin-api/release";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import { BUILT_IN_DRIVERS } from "../provider/builtInDrivers.ts";
import { ProviderPluginError } from "./ProviderPluginError.ts";

const OwnersJson = Schema.fromJsonString(Schema.Array(ProviderOwnership));
const decodeOwners = Schema.decodeEffect(OwnersJson);
const encodeOwners = Schema.encodeEffect(OwnersJson);

const readOwnersFile = Effect.fn("ProviderPlugins.readOwnersFile")(function* (filePath: string) {
  const fs = yield* FileSystem.FileSystem;
  return yield* fs.readFileString(filePath).pipe(
    Effect.catchIf(
      (error) => error.reason._tag === "NotFound",
      () => Effect.succeed("[]"),
    ),
    Effect.mapError((cause) => new ProviderPluginError({ stage: "ownership", cause })),
  );
});

const decodeRetainedOwners = (contents: string) =>
  decodeOwners(contents).pipe(
    Effect.mapError((cause) => new ProviderPluginError({ stage: "ownership", cause })),
  );

const planOwnership = (
  selection: ProviderPluginSelection,
  owners: ReadonlyArray<ProviderOwnership>,
) =>
  Effect.try({
    try: () =>
      planProviderOwnership(
        selection,
        owners,
        BUILT_IN_DRIVERS.map((driver) => driver.driverKind),
      ),
    catch: (cause) => new ProviderPluginError({ stage: "ownership", cause }),
  });

export const validateProviderOwnership = Effect.fn("ProviderPlugins.validateOwnership")(function* (
  stateDir: string,
  selection: ProviderPluginSelection,
) {
  const path = yield* Path.Path;
  const retained = yield* readOwnersFile(path.join(stateDir, "provider-plugin-owners.json")).pipe(
    Effect.flatMap(decodeRetainedOwners),
  );
  yield* planOwnership(selection, retained);
});

export const reserveProviderOwnership = Effect.fn("ProviderPlugins.reserveOwnership")(function* (
  selection: ProviderPluginSelection,
  /** Owners a loaded artifact just described; they replace what the ledger retained. */
  declaredOwners?: ReadonlyArray<ProviderOwnership>,
) {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const filePath = path.join(stateDir, "provider-plugin-owners.json");
  yield* fs
    .makeDirectory(stateDir, { recursive: true })
    .pipe(Effect.mapError((cause) => new ProviderPluginError({ stage: "ownership", cause })));

  return yield* Effect.scoped(
    Effect.gen(function* () {
      let compromised = false;
      yield* Effect.acquireRelease(
        Effect.tryPromise({
          try: () =>
            lock(filePath, {
              realpath: false,
              stale: 30_000,
              update: 5_000,
              retries: { retries: 10, factor: 1, minTimeout: 100, maxTimeout: 100 },
              onCompromised: () => {
                compromised = true;
              },
            }),
          catch: (cause) => new ProviderPluginError({ stage: "ownership", cause }),
        }),
        (release) => Effect.promise(() => release()).pipe(Effect.ignore({ log: true })),
      );
      const previous = yield* readOwnersFile(filePath);
      const retainedOwners = yield* decodeRetainedOwners(previous);
      const owners = yield* planOwnership(selection, declaredOwners ?? retainedOwners);
      if (compromised)
        return yield* new ProviderPluginError({
          stage: "ownership",
          cause: new Error("Provider ownership lease was lost."),
        });
      const encoded = yield* encodeOwners(owners).pipe(
        Effect.mapError((cause) => new ProviderPluginError({ stage: "ownership", cause })),
      );
      const contents = `${encoded}\n`;
      if (contents !== previous) {
        yield* writeFileStringAtomically({ filePath, contents }).pipe(
          Effect.mapError((cause) => new ProviderPluginError({ stage: "ownership", cause })),
        );
      }
      if (compromised)
        return yield* new ProviderPluginError({
          stage: "ownership",
          cause: new Error("Provider ownership lease was lost."),
        });
      return owners;
    }),
  );
});
