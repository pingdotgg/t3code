import type { CabriCodeMintKeyList } from "@t3tools/contracts/cabricodeAdmin";
import type {
  CabriCodeConflictError,
  CabriCodeForbiddenError,
  CabriCodeNotFoundError,
} from "@t3tools/contracts/cabricodeCloud";
import { MAX_RELAY_MINT_KEYS } from "@t3tools/shared/relayJwt";
import { eq, isNull, sql } from "drizzle-orm";
import * as Context from "effect/Context";
import type * as Digest from "effect/crypto/Digest";
import type * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { recordAudit } from "../auth/audit.ts";
import {
  ACTIVE_FIRST,
  generateMintKey,
  lockMintKeys,
  nextGeneration,
  signNextManifest,
} from "../auth/mintKeys.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { mintKeyManifests, mintKeys } from "../persistence/schema.ts";
import { keyFingerprint } from "../policy/policyKeys.ts";
import {
  type AdminCaller,
  conflict,
  isForbidden,
  lockSuperadmin,
  lockSuperadmins,
  makeTransaction,
  notFound,
  requireSuperadmin,
} from "./guards.ts";

type WriteError =
  | CabriCodeConflictError
  | CabriCodeForbiddenError
  | CabriCodeNotFoundError
  | CloudDb.CloudDbError;

/** The keys of the whole instance, for superadmins alone. */
export class InstanceKeysAdminService extends Context.Service<
  InstanceKeysAdminService,
  {
    readonly listMintKeys: (
      caller: AdminCaller,
    ) => Effect.Effect<CabriCodeMintKeyList, CabriCodeForbiddenError | CloudDb.CloudDbError>;
    /** Machines trust the key it replaces, beside the new one, until that one is revoked. */
    readonly rotateMintKey: (
      caller: AdminCaller,
    ) => Effect.Effect<CabriCodeMintKeyList, WriteError>;
    readonly revokeMintKey: (
      caller: AdminCaller,
      keyId: string,
    ) => Effect.Effect<CabriCodeMintKeyList, WriteError>;
  }
>()("@cabricode/cloud/admin/InstanceKeysAdminService") {}

const selectList = async (tx: CloudDb.CloudDatabase): Promise<CabriCodeMintKeyList> => {
  const rows = await tx
    .select({
      keyId: mintKeys.keyId,
      publicKey: mintKeys.publicKey,
      createdAt: mintKeys.createdAt,
      retiredAt: mintKeys.retiredAt,
      revokedAt: mintKeys.revokedAt,
    })
    .from(mintKeys)
    .orderBy(...ACTIVE_FIRST);
  return {
    keys: rows.map(({ keyId, publicKey, createdAt, retiredAt, revokedAt }) => ({
      keyId,
      status: revokedAt ? "revoked" : retiredAt ? "retiring" : "active",
      publicKeyPem: publicKey.trim(),
      keyFingerprint: keyFingerprint(publicKey),
      createdAt: createdAt.toISOString(),
      retiredAt: retiredAt?.toISOString() ?? null,
      revokedAt: revokedAt?.toISOString() ?? null,
    })),
  };
};

export const layer = Layer.effect(
  InstanceKeysAdminService,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const config = yield* CloudConfig.CloudConfig;
    const transaction = makeTransaction(db);
    // For signing inside a transaction, which runs outside Effect.
    const runPromise = Effect.runPromiseWith(
      yield* Effect.context<Signature.Signature | Digest.Digest>(),
    );

    type Trusted = ReadonlyArray<typeof mintKeys.$inferSelect>;
    /** Changes the keys, one at a time. `body` gets the trusted ones, and may refuse. */
    const change = <A>(
      caller: AdminCaller,
      operation: string,
      body: (tx: CloudDb.CloudDatabase, trusted: Trusted) => Promise<A>,
    ) =>
      requireSuperadmin(caller).pipe(
        Effect.andThen(
          transaction(operation, async (tx) => {
            await lockSuperadmins(tx);
            await lockMintKeys(tx);
            const current = await lockSuperadmin(tx, caller);
            if (isForbidden(current)) return current;
            const trusted = await tx
              .select()
              .from(mintKeys)
              .where(isNull(mintKeys.revokedAt))
              .orderBy(...ACTIVE_FIRST);
            return (await body(tx, trusted)) ?? (await selectList(tx));
          }),
        ),
      );

    /** Tells machines to trust `keys` alone. `signer` is one that they trust already. */
    const publish = async (
      tx: CloudDb.CloudDatabase,
      signer: Trusted[number],
      keys: ReadonlyArray<Pick<Trusted[number], "publicKey">>,
    ) => {
      const generation = await nextGeneration(tx);
      const manifest = await runPromise(
        signNextManifest({
          secrets: config,
          issuer: config.publicOrigin,
          generation,
          signer,
          keys,
        }),
      );
      await tx.insert(mintKeyManifests).values({ generation, manifest });
      return generation;
    };

    const audit = (
      tx: CloudDb.CloudDatabase,
      caller: AdminCaller,
      action: string,
      keyId: string,
      metadata: Readonly<Record<string, unknown>>,
    ) =>
      recordAudit(tx, {
        action,
        actorUserId: caller.principal.userId,
        targetType: "mint_key",
        targetId: keyId,
        metadata,
        headers: caller.headers,
      });

    return InstanceKeysAdminService.of({
      listMintKeys: Effect.fn("InstanceKeysAdminService.listMintKeys")(function* (caller) {
        yield* requireSuperadmin(caller);
        return yield* db.run("admin-list-mint-keys", selectList);
      }),

      rotateMintKey: Effect.fn("InstanceKeysAdminService.rotateMintKey")(function* (caller) {
        return yield* change(caller, "admin-rotate-mint-key", async (tx, trusted) => {
          if (trusted.length >= MAX_RELAY_MINT_KEYS) {
            return conflict("Too many keys are still trusted. Revoke a retiring one first.");
          }
          const active = trusted[0]!;
          const next = await runPromise(generateMintKey(config.authSecret));
          // Not `now()`, which is from before the wait for another rotation.
          await tx
            .update(mintKeys)
            .set({ retiredAt: sql`clock_timestamp()` })
            .where(eq(mintKeys.keyId, active.keyId));
          await tx.insert(mintKeys).values({ ...next, createdAt: sql`clock_timestamp()` });
          const generation = await publish(tx, active, [next, ...trusted]);
          await audit(tx, caller, "instance.mint_key_rotated", next.keyId, {
            retiredKeyId: active.keyId,
            generation,
          });
          return undefined;
        });
      }),

      revokeMintKey: Effect.fn("InstanceKeysAdminService.revokeMintKey")(function* (caller, keyId) {
        return yield* change(caller, "admin-revoke-mint-key", async (tx, trusted) => {
          const [key] = await tx.select().from(mintKeys).where(eq(mintKeys.keyId, keyId));
          if (!key) return notFound("Mint key");
          if (key.revokedAt !== null) return conflict("This key is already revoked.");
          if (key.retiredAt === null) {
            return conflict("This key signs for the cloud. Rotate it before you revoke it.");
          }
          await tx
            .update(mintKeys)
            .set({ revokedAt: sql`clock_timestamp()` })
            .where(eq(mintKeys.keyId, keyId));
          const generation = await publish(
            tx,
            trusted[0]!,
            trusted.filter((other) => other.keyId !== keyId),
          );
          await audit(tx, caller, "instance.mint_key_revoked", keyId, { generation });
          return undefined;
        });
      }),
    });
  }),
);
