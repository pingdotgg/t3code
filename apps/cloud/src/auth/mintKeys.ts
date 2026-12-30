import { relayKeyId, relayMintKeyFromPem, signRelayKeyManifest } from "@t3tools/shared/relayJwt";
import { asc, desc, sql } from "drizzle-orm";
import * as Effect from "effect/Effect";
import * as Jwk from "effect/jose/Jwk";
import * as Redacted from "effect/Redacted";

import type { AuthSecrets } from "../config.ts";
import { type CloudDatabase, CloudDbError } from "../db.ts";
import { mintKeyManifests, mintKeys } from "../persistence/schema.ts";
import { decryptAuthDataWithFallback, encryptAuthData } from "./authDataCrypto.ts";

type MintKey = typeof mintKeys.$inferSelect;

/** For making, retiring and revoking mint keys, one at a time. TRD.md, "Lock order", has its place. */
export const lockMintKeys = (tx: CloudDatabase) =>
  tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('cabricode-mint-key', 0))`);

/** An Ed25519 key pair, as its row. */
export const generateMintKey = Effect.fn("mintKeys.generate")(function* (
  authSecret: Redacted.Redacted<string>,
) {
  const pair = yield* Jwk.generateKeyPair({ algorithm: "EdDSA" });
  const publicKey = yield* Jwk.importPublic(pair.publicKey, "EdDSA").pipe(
    Effect.flatMap((spki) => Jwk.exportSpki(spki, { format: "pem" })),
  );
  const privateKey = yield* Jwk.importPrivate(pair.privateKey, "EdDSA").pipe(
    Effect.flatMap((pkcs8) => Jwk.exportPkcs8(pkcs8, { format: "pem" })),
  );
  return {
    keyId: yield* relayKeyId(publicKey),
    publicKey,
    privateKeyEncrypted: yield* Effect.promise(() => encryptAuthData(authSecret, privateKey)),
  };
});

export const decryptMintKey = (
  { authSecret, previousAuthSecrets }: AuthSecrets,
  { privateKeyEncrypted }: Pick<MintKey, "privateKeyEncrypted">,
) =>
  Effect.tryPromise({
    try: () => decryptAuthDataWithFallback(authSecret, previousAuthSecrets, privateKeyEncrypted),
    catch: (cause) => new CloudDbError({ operation: "decrypt-mint-key", cause }),
  }).pipe(Effect.map(({ plaintext }) => plaintext));

/** The active key, then the others from the newest to the oldest. */
export const ACTIVE_FIRST = [
  asc(sql`${mintKeys.retiredAt} is not null`),
  desc(mintKeys.createdAt),
] as const;

/**
 * The next manifest: machines trust `keys` from now on, and no others. `signer` has to be a key
 * that the manifest before it named. Hold `lockMintKeys`.
 */
export const signNextManifest = Effect.fn("mintKeys.signNextManifest")(function* (input: {
  readonly secrets: AuthSecrets;
  readonly issuer: string;
  readonly generation: number;
  readonly signer: Pick<MintKey, "keyId" | "privateKeyEncrypted">;
  readonly keys: ReadonlyArray<Pick<MintKey, "publicKey">>;
}) {
  const { secrets, issuer, generation, signer } = input;
  return yield* signRelayKeyManifest({
    privateKey: yield* decryptMintKey(secrets, signer),
    signerKid: signer.keyId,
    issuer,
    generation,
    keys: yield* Effect.forEach(input.keys, ({ publicKey }) => relayMintKeyFromPem(publicKey)),
  });
});

export const nextGeneration = async (tx: CloudDatabase): Promise<number> => {
  const [last] = await tx
    .select({ generation: mintKeyManifests.generation })
    .from(mintKeyManifests)
    .orderBy(desc(mintKeyManifests.generation))
    .limit(1);
  return (last?.generation ?? 0) + 1;
};
