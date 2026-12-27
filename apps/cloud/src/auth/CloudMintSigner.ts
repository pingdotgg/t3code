import {
  importRelayPrivateKey,
  importRelayPublicKey,
  type RelayJwtError,
  relayKeyId,
  signRelayJwt,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import { symmetricDecrypt, symmetricEncrypt } from "better-auth/crypto";
import { asc, isNull, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Signature from "effect/crypto/Signature";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Jwk from "effect/jose/Jwk";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import type * as Schema from "effect/Schema";

import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { mintKeys } from "../persistence/schema.ts";

/** Signs and verifies relay-issued tokens with the instance's own Ed25519 key. */
export class CloudMintSigner extends Context.Service<
  CloudMintSigner,
  {
    /** The key environments pin when they link. */
    readonly publicKey: string;
    readonly sign: (input: {
      readonly typ: string;
      readonly payload: Readonly<Record<string, unknown>>;
    }) => Effect.Effect<string, RelayJwtError>;
    readonly verify: <A>(
      schema: Schema.ConstraintDecoder<A>,
      input: {
        readonly token: string;
        readonly typ: string;
        readonly issuer: string;
        readonly audience: string;
        readonly maxTokenAge?: Duration.Input;
      },
    ) => Effect.Effect<A, RelayJwtError>;
  }
>()("@cabricode/cloud/auth/CloudMintSigner") {}

export const layer = Layer.effect(
  CloudMintSigner,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const config = yield* CloudConfig.CloudConfig;
    const signature = yield* Signature.Signature;
    const key = Redacted.value(config.authSecret);

    // Used only by the first boot; environments pin the stored key, so it must never change.
    const candidate = yield* Jwk.generateKeyPair({ algorithm: "EdDSA" });
    const candidatePublicKey = yield* Jwk.importPublic(candidate.publicKey, "EdDSA").pipe(
      Effect.flatMap((spki) => Jwk.exportSpki(spki, { format: "pem" })),
    );
    const candidatePrivateKey = yield* Jwk.importPrivate(candidate.privateKey, "EdDSA").pipe(
      Effect.flatMap((pkcs8) => Jwk.exportPkcs8(pkcs8, { format: "pem" })),
    );
    const candidateRow = {
      keyId: yield* relayKeyId(candidatePublicKey),
      publicKey: candidatePublicKey,
      privateKeyEncrypted: yield* Effect.promise(() =>
        symmetricEncrypt({ key, data: Redacted.value(candidatePrivateKey) }),
      ),
    };
    const stored = yield* db.transaction("load-mint-key", async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended('cabricode-mint-key', 0))`,
      );
      const [existing] = await tx
        .select()
        .from(mintKeys)
        .where(isNull(mintKeys.retiredAt))
        .orderBy(asc(mintKeys.createdAt))
        .limit(1);
      if (existing) return existing;
      await tx.insert(mintKeys).values(candidateRow);
      return candidateRow;
    });
    const privateKey = yield* Effect.tryPromise({
      try: () => symmetricDecrypt({ key, data: stored.privateKeyEncrypted }),
      // The usual cause is a changed BETTER_AUTH_SECRET.
      catch: (cause) => new CloudDb.CloudDbError({ operation: "decrypt-mint-key", cause }),
    }).pipe(Effect.flatMap(importRelayPrivateKey));
    const publicKey = yield* importRelayPublicKey(stored.publicKey);

    return CloudMintSigner.of({
      publicKey: stored.publicKey,
      sign: Effect.fn("CloudMintSigner.sign")((input) =>
        signRelayJwt({ ...input, kid: stored.keyId, privateKey }).pipe(
          Effect.provideService(Signature.Signature, signature),
        ),
      ),
      verify: Effect.fn("CloudMintSigner.verify")((schema, input) =>
        verifyRelayJwt(schema, { ...input, publicKey }).pipe(
          Effect.provideService(Signature.Signature, signature),
        ),
      ),
    });
  }),
);
