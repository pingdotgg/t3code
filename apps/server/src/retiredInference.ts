import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as ServerSecretStore from "./auth/ServerSecretStore.ts";
import * as ServerConfig from "./config.ts";
import { adoptSessions } from "./retiredInferenceSessions.ts";

// Secret-store entries the built-in proxy wrote. Nothing reads them any more.
const retiredInferenceSecretNames = [
  "inference-proxy-state",
  "inference-proxy-local",
  "traex-consumer-route",
] as const;

const removeDirectory = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const retiredInferenceDir = path.join(stateDir, "inference-proxy");
  if (!(yield* fs.exists(retiredInferenceDir))) return;
  yield* fs.remove(retiredInferenceDir, { recursive: true, force: true });
  yield* Effect.logInfo("Removed the retired inference proxy directory.", {
    path: retiredInferenceDir,
  });
}).pipe(
  Effect.catch((cause) =>
    Effect.logWarning("Could not remove the retired inference proxy directory.", { cause }),
  ),
);

const removeSecrets = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  for (const name of retiredInferenceSecretNames) {
    if (Option.isNone(yield* secrets.get(name))) continue;
    yield* secrets.remove(name);
    yield* Effect.logInfo("Removed a retired inference proxy secret.", { name });
  }
}).pipe(
  Effect.catch((cause) =>
    Effect.logWarning("Could not remove a retired inference proxy secret.", { cause }),
  ),
);

// Each part is best effort on its own, so a stuck directory cannot leave keys stored.
export const retire = Effect.andThen(Effect.andThen(removeDirectory, removeSecrets), adoptSessions);
