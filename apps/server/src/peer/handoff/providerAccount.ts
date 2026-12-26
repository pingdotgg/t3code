import type { ServerProvider } from "@t3tools/contracts/server";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";

// Instance IDs are local to a server. Compare the sign-in without putting a raw
// email or a stable cross-thread identifier in the import request.
export const handoffAccount = (
  crypto: Digest.Digest["Service"],
  handoffId: string,
  provider: ServerProvider,
): Effect.Effect<string | undefined> => {
  const { driver, auth } = provider;
  if (auth.status !== "authenticated" || !auth.email || auth.endpointUnknown)
    return Effect.undefined;
  const identity = JSON.stringify([
    handoffId,
    driver,
    auth.email.trim().toLowerCase(),
    auth.workspaceId,
    auth.profileId,
    auth.endpoint,
  ]);
  return crypto
    .digest(Digest.sha256, new TextEncoder().encode(identity))
    .pipe(Effect.map(Hex.encode), Effect.orDie);
};
