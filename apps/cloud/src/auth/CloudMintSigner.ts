import {
  importRelayPrivateKey,
  importRelayPublicKey,
  readRelayJwtKeyId,
  RelayJwtError,
  signRelayJwt,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import { asc, gt, isNull, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import * as Signature from "effect/crypto/Signature";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import type * as Jwk from "effect/jose/Jwk";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";

import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { mintKeyManifests, mintKeys } from "../persistence/schema.ts";
import { ACTIVE_FIRST, decryptMintKey, generateMintKey, lockMintKeys } from "./mintKeys.ts";

/**
 * How long a key is published before it signs. Machines look for one they do not know, but at most
 * once a minute, and until then they would refuse what it signed.
 */
const DISCOVERY_SECONDS = 90;

/** Signs and verifies relay-issued tokens with the instance's own Ed25519 keys. */
export class CloudMintSigner extends Context.Service<
  CloudMintSigner,
  {
    /** The key environments pin when they link: the one that signs for them now. */
    readonly publicKey: Effect.Effect<string, CloudDb.CloudDbError>;
    /** Of a later generation than `after`, oldest first. */
    readonly manifests: (
      after: number,
    ) => Effect.Effect<ReadonlyArray<string>, CloudDb.CloudDbError>;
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

    // Used only by the first boot.
    const candidate = yield* generateMintKey(config.authSecret);
    yield* db.transaction("load-mint-key", async (tx) => {
      await lockMintKeys(tx);
      const [existing] = await tx.select({ keyId: mintKeys.keyId }).from(mintKeys).limit(1);
      if (!existing) await tx.insert(mintKeys).values(candidate);
    });

    // Read on each use, so that a rotation counts at once, in every process.
    const loadTrusted = db.run("load-mint-keys", (tx) =>
      tx
        .select({
          keyId: mintKeys.keyId,
          publicKey: mintKeys.publicKey,
          privateKeyEncrypted: mintKeys.privateKeyEncrypted,
          discoverable: sql<boolean>`${mintKeys.createdAt} < clock_timestamp() - make_interval(secs => ${DISCOVERY_SECONDS})`,
        })
        .from(mintKeys)
        .where(isNull(mintKeys.revokedAt))
        .orderBy(...ACTIVE_FIRST),
    );
    const loadSigning = loadTrusted.pipe(
      // Without a discoverable one, the oldest is the one that machines have.
      Effect.map((keys) => (keys.find(({ discoverable }) => discoverable) ?? keys.at(-1))!),
    );

    const imported = new Map<string, Jwk.PrivateKey>();
    const importPrivateKey = Effect.fnUntraced(function* (
      key: Pick<typeof mintKeys.$inferSelect, "keyId" | "privateKeyEncrypted">,
    ) {
      const known = imported.get(key.keyId);
      if (known !== undefined) return known;
      const privateKey = yield* decryptMintKey(config, key).pipe(
        Effect.flatMap(importRelayPrivateKey),
      );
      imported.set(key.keyId, privateKey);
      return privateKey;
    });
    // The usual cause of a failure is a changed BETTER_AUTH_SECRET, which must stop the start.
    yield* loadSigning.pipe(Effect.flatMap(importPrivateKey));

    return CloudMintSigner.of({
      publicKey: loadSigning.pipe(Effect.map(({ publicKey }) => publicKey)),
      manifests: Effect.fn("CloudMintSigner.manifests")((after) =>
        db
          .run("load-mint-key-manifests", (tx) =>
            tx
              .select({ manifest: mintKeyManifests.manifest })
              .from(mintKeyManifests)
              .where(gt(mintKeyManifests.generation, after))
              .orderBy(asc(mintKeyManifests.generation)),
          )
          .pipe(Effect.map((rows) => rows.map(({ manifest }) => manifest))),
      ),
      sign: Effect.fn("CloudMintSigner.sign")(function* (input) {
        const { kid, privateKey } = yield* loadSigning.pipe(
          Effect.flatMap((key) =>
            importPrivateKey(key).pipe(
              Effect.map((privateKey) => ({ kid: key.keyId, privateKey })),
            ),
          ),
          Effect.mapError(
            (cause) => new RelayJwtError({ operation: "sign", typ: input.typ, cause }),
          ),
        );
        return yield* signRelayJwt({ ...input, kid, privateKey }).pipe(
          Effect.provideService(Signature.Signature, signature),
        );
      }),
      verify: Effect.fn("CloudMintSigner.verify")(function* (schema, input) {
        const { typ, issuer, audience } = input;
        const publicKey = yield* Effect.gen(function* () {
          const keyId = yield* readRelayJwtKeyId(input.token);
          const key = (yield* loadTrusted).find((trusted) => trusted.keyId === keyId);
          if (key === undefined) return yield* Effect.fail("not signed by a trusted key");
          return yield* importRelayPublicKey(key.publicKey);
        }).pipe(
          Effect.mapError(
            (cause) => new RelayJwtError({ operation: "verify", typ, issuer, audience, cause }),
          ),
        );
        return yield* verifyRelayJwt(schema, { ...input, publicKey }).pipe(
          Effect.provideService(Signature.Signature, signature),
        );
      }),
    });
  }),
);
