/**
 * This app's own key for encrypted tunnels. Hosts bind its sessions to it, so a stolen token is
 * useless without it, even if its DPoP key is broken. Only the seed it is made from is kept,
 * encrypted like the connection catalog.
 */
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import { E2EE_DEVICE_SEED_BYTES } from "@t3tools/shared/e2eeTunnel";
import { type TunnelDeviceIdentity, tunnelDeviceIdentity } from "@t3tools/shared/e2eeTunnelNode";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as ElectronSafeStorage from "../electron/ElectronSafeStorage.ts";

/**
 * Reads the key, making one on first use. None where the system can't protect it, or it can't be
 * saved: a key that changed on every launch would ask for T3 Connect approval each time.
 */
export const load = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const safeStorage = yield* ElectronSafeStorage.ElectronSafeStorage;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  if (!(yield* safeStorage.isEncryptionAvailable)) return Option.none();

  const keyPath = path.join(environment.stateDir, "tunnel-device-key");
  if (yield* fileSystem.exists(keyPath)) {
    // A key that no longer decrypts lost its keyring entry, as the saved pairings did too.
    const saved = yield* fileSystem.readFileString(keyPath);
    const seed = yield* Effect.fromResult(Base64.decode(saved)).pipe(
      Effect.flatMap(safeStorage.decryptString),
      Effect.flatMap((encoded) => Effect.fromResult(Base64.decode(encoded))),
      Effect.option,
    );
    if (Option.isSome(seed) && seed.value.length === E2EE_DEVICE_SEED_BYTES) {
      return Option.some(tunnelDeviceIdentity(seed.value));
    }
  }
  const seed = yield* random.randomBytes(E2EE_DEVICE_SEED_BYTES);
  yield* writeFileStringAtomically({
    filePath: keyPath,
    contents: Base64.encode(yield* safeStorage.encryptString(Base64.encode(seed))),
  });
  return Option.some(tunnelDeviceIdentity(seed));
}).pipe(
  Effect.catch((cause) =>
    Effect.as(
      Effect.logWarning("This app has no key for encrypted tunnels.", { cause }),
      Option.none<TunnelDeviceIdentity>(),
    ),
  ),
  Effect.withSpan("desktop.e2ee.loadDeviceKey"),
);
