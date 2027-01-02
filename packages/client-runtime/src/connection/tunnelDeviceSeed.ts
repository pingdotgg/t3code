import { E2EE_DEVICE_SEED_BYTES } from "@t3tools/shared/e2eeTunnel";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";

/** Where the mobile apps keep the seed in secure storage. */
export const TUNNEL_DEVICE_SEED_STORAGE_KEY = "t3code.e2ee.device-seed";

const isSeed = (value: string) =>
  Result.match(Base64Url.decode(value), {
    onFailure: () => false,
    onSuccess: (bytes) => bytes.length === E2EE_DEVICE_SEED_BYTES,
  });

/**
 * The seed (base64url) of this app's own key for encrypted tunnels, which hosts bind its sessions
 * to. Made on first use and kept for later launches. A failed read or write fails the connection
 * attempt and is tried again: another seed would sign this device out of every host that knows
 * the first.
 */
export function makeTunnelDeviceSeed<E>(storage: {
  readonly read: Effect.Effect<string | null | undefined, E>;
  readonly write: (seed: string) => Effect.Effect<void, E>;
  readonly randomBytes: (length: number) => Uint8Array;
}): Effect.Effect<string, E> {
  let known: string | undefined;
  return Effect.gen(function* () {
    if (known !== undefined) return known;
    const stored = yield* storage.read;
    if (stored && isSeed(stored)) return (known = stored);
    const seed = Base64Url.encode(storage.randomBytes(E2EE_DEVICE_SEED_BYTES));
    // A cancelled connect must not leave a write running that the next one doesn't know about.
    return yield* Effect.uninterruptible(Effect.map(storage.write(seed), () => (known = seed)));
    // Every host connects at launch, and they must all get the same new seed.
  }).pipe(Semaphore.makeUnsafe(1).withPermits(1));
}
