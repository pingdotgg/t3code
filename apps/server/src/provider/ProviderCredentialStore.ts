import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

export const make = Effect.fn("ProviderCredentialStore.make")(function* (
  driver: string,
  bindingId: string,
) {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const digest = yield* Digest.Digest;
  // Hash the tuple so arbitrary bindings cannot escape or exceed a filename.
  const bindingHash = yield* digest
    .digest(Digest.sha256, new TextEncoder().encode(`${driver.length}:${driver}${bindingId}`))
    .pipe(Effect.map(Hex.encode), Effect.orDie);
  const key = `provider-auth-${bindingHash}`;
  return {
    binding: { owner: "t3" as const, key },
    get: Effect.suspend(() => secrets.get(key)),
    set: (credentials: Uint8Array) => Effect.suspend(() => secrets.set(key, credentials)),
    remove: Effect.suspend(() => secrets.remove(key)),
  };
});
