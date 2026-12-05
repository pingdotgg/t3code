import { createClerkClient } from "@clerk/backend";
import {
  type RelayEnvironmentLinkResponse,
  type RelayHostRequest,
  RelayHostRequestActionProofPayload,
  RelayHostRequestCreateProofPayload,
  type RelayHostRequestHostView,
  RelayHostRequestInvalidReason,
  type RelayHostRequestObserved,
  type RelayHostRequestReported,
  RelayHostRequestStatus,
  RelayEnvironmentLinkProofPayload,
} from "@t3tools/contracts/relay";
import { hostKeyThumbprint, hostRequestAddressDigest } from "@t3tools/shared/hostRequest";
import {
  decodeRelayJwt,
  normalizeRelayIssuer,
  RELAY_HOST_REQUEST_TYP,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import { and, eq, inArray, lt, lte, notInArray, sql } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import * as Context from "effect/Context";
import * as Signature from "effect/crypto/Signature";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import * as DpopProofs from "../auth/DpopProofs.ts";
import * as RelayTokens from "../auth/RelayTokens.ts";
import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import { relayHostRequests } from "../persistence/schema.ts";
import * as EnvironmentLinker from "./EnvironmentLinker.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";

/** Pending requests and unclaimed approvals expire after this; proofs stay at five minutes. */
const REQUEST_LIFETIME = { days: 7 } as const;
/** Rows stay readable as "expired" this long after expiry, then the cron deletes them. */
const RETENTION_AFTER_EXPIRY = { days: 7 } as const;
const MAX_PENDING_PER_ADDRESS = 10;
/** Per client IP before proof verification or DB writes, bounding public request creation. */
export const HOST_REQUEST_CREATE_RATE_LIMIT = { limit: 20, periodSeconds: 60 } as const;
const ACTIVE: ReadonlyArray<RelayHostRequestStatus> = ["pending", "approved"];

export { hostRequestAddressDigest };

const ADDRESS_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;
const INVITE_DIGEST_PATTERN = /^[A-Za-z0-9_-]{43}$/u;

export type HostRequestRow = typeof relayHostRequests.$inferSelect;

export class HostRequestInvalid extends Schema.TaggedError<HostRequestInvalid>()(
  "HostRequestInvalid",
  { reason: RelayHostRequestInvalidReason, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Host request is invalid: ${this.reason}`;
  }
}

export class HostRequestNotFound extends Schema.TaggedError<HostRequestNotFound>()(
  "HostRequestNotFound",
  {},
) {
  override get message(): string {
    return "Host request not found";
  }
}

export class HostRequestConflict extends Schema.TaggedError<HostRequestConflict>()(
  "HostRequestConflict",
  { status: RelayHostRequestStatus },
) {
  override get message(): string {
    return `Host request is already ${this.status}`;
  }
}

export class HostRequestRateLimited extends Schema.TaggedError<HostRequestRateLimited>()(
  "HostRequestRateLimited",
  {},
) {
  override get message(): string {
    return "Too many pending host requests for this address";
  }
}

export class HostRequestPersistenceError extends Schema.TaggedError<HostRequestPersistenceError>()(
  "HostRequestPersistenceError",
  { operation: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `Host request persistence failed during '${this.operation}'`;
  }
}

export class HostRequestDirectoryError extends Schema.TaggedError<HostRequestDirectoryError>()(
  "HostRequestDirectoryError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Account email directory lookup failed";
  }
}

export class HostRequestRateLimiter extends Context.Service<
  HostRequestRateLimiter,
  { readonly allowCreate: (key: string) => Effect.Effect<boolean> }
>()("t3code-relay/environments/HostRequests/HostRequestRateLimiter") {}

export const layerAllowAllRateLimiter = Layer.succeed(HostRequestRateLimiter, {
  allowCreate: Effect.fn("HostRequestRateLimiter.allowCreate")(() => Effect.succeed(true)),
});

export type HostRequestCreateOrReplaceResult =
  | { readonly _tag: "created"; readonly row: HostRequestRow }
  | { readonly _tag: "reused"; readonly row: HostRequestRow }
  | { readonly _tag: "invite_conflict"; readonly row: HostRequestRow }
  | { readonly _tag: "rate_limited" };

function sameHostRequest(a: HostRequestRow, b: HostRequestRow): boolean {
  return (
    a.environmentId === b.environmentId &&
    a.hostKeyThumbprint === b.hostKeyThumbprint &&
    a.addressDigest === b.addressDigest &&
    a.inviteDigest === b.inviteDigest &&
    a.managedTunnelsEnabled === b.managedTunnelsEnabled
  );
}

/** Storage. State changes are conditional on the current status so concurrent decisions cannot both win. */
export class HostRequestStore extends Context.Service<
  HostRequestStore,
  {
    /** Atomically reuses an identical active request or supersedes old active ones and inserts `row`. */
    readonly createOrReplace: (input: {
      readonly row: HostRequestRow;
      readonly now: string;
      readonly maxPendingPerAddress: number;
    }) => Effect.Effect<HostRequestCreateOrReplaceResult, HostRequestPersistenceError>;
    readonly get: (
      requestId: string,
    ) => Effect.Effect<HostRequestRow | null, HostRequestPersistenceError>;
    readonly listForAddresses: (
      addressDigests: ReadonlyArray<string>,
      now: string,
    ) => Effect.Effect<ReadonlyArray<HostRequestRow>, HostRequestPersistenceError>;
    /** Moves a row out of one of `from`. `null` when it was not in any of them. */
    readonly transition: (input: {
      readonly requestId: string;
      readonly from: ReadonlyArray<RelayHostRequestStatus>;
      readonly to: RelayHostRequestStatus;
      readonly expiresAtLte?: string;
      readonly set?: Partial<Pick<HostRequestRow, "approverUserId" | "decidedAt" | "expiresAt">>;
    }) => Effect.Effect<HostRequestRow | null, HostRequestPersistenceError>;
    readonly touch: (input: {
      readonly requestId: string;
      readonly lastSeenAt: string;
      readonly observed: RelayHostRequestObserved | null;
    }) => Effect.Effect<void, HostRequestPersistenceError>;
    readonly deleteExpiredBefore: (
      cutoff: string,
    ) => Effect.Effect<number, HostRequestPersistenceError>;
  }
>()("t3code-relay/environments/HostRequests/HostRequestStore") {}

class InviteInsertConflict extends Schema.TaggedError<InviteInsertConflict>()(
  "InviteInsertConflict",
  {},
) {}

const persistence =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError((cause) => new HostRequestPersistenceError({ operation, cause })));

export const layerStore = Layer.effect(
  HostRequestStore,
  Effect.gen(function* () {
    const db = yield* RelayDb.RelayDb;
    const t = relayHostRequests;
    const findByInvite = (inviteDigest: string) =>
      db
        .select()
        .from(t)
        .where(eq(t.inviteDigest, inviteDigest))
        .limit(1)
        .pipe(Effect.map((rows) => rows[0] ?? null));
    return HostRequestStore.of({
      createOrReplace: Effect.fn("HostRequestStore.createOrReplace")(function* (input) {
        const { row, now, maxPendingPerAddress } = input;
        const result = yield* db.$client
          .withTransaction(
            Effect.gen(function* () {
              // Lock recipient before host key (strict namespace 1 -> 2 ordering) so per-recipient
              // pending quotas and per-host retries/replacements serialize without deadlocks.
              yield* db.execute(
                sql`select pg_advisory_xact_lock(1, hashtext(${row.addressDigest}))`,
              );
              yield* db.execute(
                sql`select pg_advisory_xact_lock(2, hashtext(${`${row.environmentId}:${row.hostKeyThumbprint}`}))`,
              );
              if (row.inviteDigest !== null) {
                const existingInvite = yield* findByInvite(row.inviteDigest);
                if (existingInvite !== null) {
                  return {
                    _tag: "invite_conflict",
                    row: existingInvite,
                  } satisfies HostRequestCreateOrReplaceResult;
                }
              }
              const activeForKey = yield* db
                .select()
                .from(t)
                .where(
                  and(
                    eq(t.environmentId, row.environmentId),
                    eq(t.hostKeyThumbprint, row.hostKeyThumbprint),
                    inArray(t.status, [...ACTIVE]),
                  ),
                );
              const expiredIds: Array<string> = [];
              const stillActive: Array<HostRequestRow> = [];
              for (const current of activeForKey) {
                if (current.expiresAt <= now) {
                  expiredIds.push(current.requestId);
                } else {
                  stillActive.push(current);
                }
              }
              if (expiredIds.length > 0) {
                yield* db
                  .update(t)
                  .set({ status: "expired" })
                  .where(
                    and(
                      inArray(t.requestId, expiredIds),
                      inArray(t.status, [...ACTIVE]),
                      lte(t.expiresAt, now),
                    ),
                  );
              }
              const matched = stillActive.find((current) => sameHostRequest(current, row));
              if (matched !== undefined) {
                const updated = yield* db
                  .update(t)
                  .set({
                    lastSeenAt: now,
                    ...(row.observedJson ? { observedJson: row.observedJson } : {}),
                  })
                  .where(eq(t.requestId, matched.requestId))
                  .returning();
                return {
                  _tag: "reused",
                  row: updated[0] ?? matched,
                } satisfies HostRequestCreateOrReplaceResult;
              }
              // Invites are unverified client correlation digests and grant no relay authority, so
              // all unverified requests share one recipient pending quota (excluding rows this host replaces).
              const stillActiveIds = stillActive.map((current) => current.requestId);
              const pendingRows = yield* db
                .select({ count: sql<number>`count(*)::int` })
                .from(t)
                .where(
                  and(
                    eq(t.addressDigest, row.addressDigest),
                    eq(t.status, "pending"),
                    sql`${t.expiresAt} > ${now}`,
                    ...(stillActiveIds.length > 0 ? [notInArray(t.requestId, stillActiveIds)] : []),
                  ),
                );
              if ((pendingRows[0]?.count ?? 0) >= maxPendingPerAddress) {
                return { _tag: "rate_limited" } satisfies HostRequestCreateOrReplaceResult;
              }
              if (stillActiveIds.length > 0) {
                yield* db
                  .update(t)
                  .set({ status: "superseded" })
                  .where(and(inArray(t.requestId, stillActiveIds), inArray(t.status, [...ACTIVE])));
              }
              const inserted = yield* db.insert(t).values(row).onConflictDoNothing().returning();
              if (inserted.length === 0) {
                // Roll back any supersession above when another host won the unique invite race.
                return yield* new InviteInsertConflict({});
              }
              return {
                _tag: "created",
                row: inserted[0]!,
              } satisfies HostRequestCreateOrReplaceResult;
            }),
          )
          .pipe(
            Effect.catchTags({
              InviteInsertConflict: Effect.fnUntraced(function* () {
                const winner =
                  row.inviteDigest === null ? null : yield* findByInvite(row.inviteDigest);
                if (winner === null) {
                  return yield* new HostRequestPersistenceError({
                    operation: "create-or-replace",
                    cause: "conflict",
                  });
                }
                return {
                  _tag: "invite_conflict",
                  row: winner,
                } satisfies HostRequestCreateOrReplaceResult;
              }),
            }),
            Effect.mapError((cause) =>
              cause._tag === "HostRequestPersistenceError"
                ? cause
                : new HostRequestPersistenceError({ operation: "create-or-replace", cause }),
            ),
          );
        return result;
      }),
      get: Effect.fn("HostRequestStore.get")(function* (requestId) {
        return yield* db
          .select()
          .from(t)
          .where(eq(t.requestId, requestId))
          .limit(1)
          .pipe(
            Effect.map((rows) => rows[0] ?? null),
            persistence("get"),
          );
      }),
      listForAddresses: Effect.fn("HostRequestStore.listForAddresses")(
        function* (addressDigests, now) {
          if (addressDigests.length === 0) return [];
          const addressesFilter = inArray(t.addressDigest, [...addressDigests]);
          const liveActive = and(
            addressesFilter,
            inArray(t.status, [...ACTIVE]),
            sql`${t.expiresAt} > ${now}`,
          );
          const recentHistory = and(
            addressesFilter,
            sql`not (${t.status} in ('pending', 'approved') and ${t.expiresAt} > ${now})`,
          );
          // Fetch live active requests independently of the 100-row terminal history cap in one snapshot.
          const rows = yield* unionAll(
            db.select().from(t).where(liveActive),
            db
              .select()
              .from(t)
              .where(recentHistory)
              .orderBy(sql`${t.createdAt} desc`)
              .limit(100),
          ).pipe(persistence("list-for-addresses"));
          return rows.toSorted((a, b) => b.createdAt.localeCompare(a.createdAt));
        },
      ),
      transition: Effect.fn("HostRequestStore.transition")(function* (input) {
        return yield* db
          .update(t)
          .set({ ...input.set, status: input.to })
          .where(
            and(
              eq(t.requestId, input.requestId),
              inArray(t.status, [...input.from]),
              ...(input.expiresAtLte !== undefined ? [lte(t.expiresAt, input.expiresAtLte)] : []),
            ),
          )
          .returning()
          .pipe(
            Effect.map((rows) => rows[0] ?? null),
            persistence("transition"),
          );
      }),
      touch: Effect.fn("HostRequestStore.touch")(function* (input) {
        return yield* db
          .update(t)
          .set({
            lastSeenAt: input.lastSeenAt,
            ...(input.observed ? { observedJson: input.observed } : {}),
          })
          .where(eq(t.requestId, input.requestId))
          .pipe(Effect.asVoid, persistence("touch"));
      }),
      deleteExpiredBefore: Effect.fn("HostRequestStore.deleteExpiredBefore")(function* (cutoff) {
        return yield* db
          .delete(t)
          .where(lt(t.expiresAt, cutoff))
          .returning({ requestId: t.requestId })
          .pipe(
            Effect.map((rows) => rows.length),
            persistence("delete-expired"),
          );
      }),
    });
  }),
);

/** The caller's Clerk-verified addresses, as digests. */
export class AccountAddresses extends Context.Service<
  AccountAddresses,
  {
    readonly verifiedDigests: (
      userId: string,
    ) => Effect.Effect<ReadonlyArray<string>, HostRequestDirectoryError>;
  }
>()("t3code-relay/environments/HostRequests/AccountAddresses") {}

export const layerClerkAccountAddresses = Layer.effect(
  AccountAddresses,
  Effect.gen(function* () {
    const config = yield* RelayConfiguration.RelayConfiguration;
    return AccountAddresses.of({
      verifiedDigests: Effect.fn("AccountAddresses.verifiedDigests")(function* (userId) {
        return yield* Effect.tryPromise({
          try: async () => {
            const client = createClerkClient({
              secretKey: Redacted.value(config.clerkSecretKey),
              publishableKey: config.clerkPublishableKey,
            });
            const user = await client.users.getUser(userId);
            return user.emailAddresses
              .filter((address) => address.verification?.status === "verified")
              .map((address) => hostRequestAddressDigest(address.emailAddress));
          },
          catch: (cause) => new HostRequestDirectoryError({ cause }),
        });
      }),
    });
  }),
);

export function toClientRecord(row: HostRequestRow, now: string): RelayHostRequest {
  return {
    requestId: row.requestId,
    status: effectiveStatus(row, now),
    environmentId: row.environmentId as RelayHostRequest["environmentId"],
    environmentPublicKey: row.environmentPublicKey,
    hostKeyThumbprint: row.hostKeyThumbprint,
    managedTunnelsEnabled: row.managedTunnelsEnabled,
    reported: row.reportedJson,
    observed: row.observedJson ?? null,
    inviteDigest: row.inviteDigest ?? null,
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
    expiresAt: row.expiresAt,
    decidedAt: row.decidedAt ?? null,
  };
}

/** Expiry is applied on read, so no request can be acted on after its time even before the cron runs. */
function effectiveStatus(row: HostRequestRow, now: string): RelayHostRequestStatus {
  return ACTIVE.includes(row.status) && row.expiresAt <= now ? "expired" : row.status;
}

export type HostRequestError =
  | HostRequestInvalid
  | HostRequestNotFound
  | HostRequestConflict
  | HostRequestRateLimited
  | HostRequestPersistenceError
  | DpopProofs.DpopProofReplayPersistenceError;

export class HostRequests extends Context.Service<
  HostRequests,
  {
    readonly create: (input: {
      readonly proof: string;
      readonly observed: RelayHostRequestObserved | null;
    }) => Effect.Effect<RelayHostRequestHostView, HostRequestError>;
    readonly poll: (input: {
      readonly requestId: string;
      readonly proof: string;
      readonly observed: RelayHostRequestObserved | null;
    }) => Effect.Effect<RelayHostRequestHostView, HostRequestError>;
    readonly cancel: (input: {
      readonly requestId: string;
      readonly proof: string;
    }) => Effect.Effect<RelayHostRequestHostView, HostRequestError>;
    /** Links through the ordinary linker, as the approving account, with the stored capabilities. */
    readonly link: (input: {
      readonly requestId: string;
      readonly proof: string;
    }) => Effect.Effect<
      Omit<RelayEnvironmentLinkResponse, "relayIssuer" | "cloudMintPublicKey" | "ok">,
      | HostRequestError
      | Exclude<
          EnvironmentLinker.EnvironmentLinkError,
          EnvironmentLinker.EnvironmentLinkCommitAborted
        >
      | EnvironmentLinks.EnvironmentLinkLookupPersistenceError
    >;
    readonly list: (
      userId: string,
    ) => Effect.Effect<
      ReadonlyArray<RelayHostRequest>,
      HostRequestError | HostRequestDirectoryError
    >;
    readonly get: (input: {
      readonly userId: string;
      readonly requestId: string;
    }) => Effect.Effect<RelayHostRequest, HostRequestError | HostRequestDirectoryError>;
    readonly approve: (input: {
      readonly userId: string;
      readonly requestId: string;
      readonly hostKeyThumbprint: string;
    }) => Effect.Effect<RelayHostRequest, HostRequestError | HostRequestDirectoryError>;
    readonly reject: (input: {
      readonly userId: string;
      readonly requestId: string;
    }) => Effect.Effect<RelayHostRequest, HostRequestError | HostRequestDirectoryError>;
    readonly pruneExpired: Effect.Effect<number, HostRequestPersistenceError>;
  }
>()("t3code-relay/environments/HostRequests") {}

const decodeCreatePayload = Schema.decodeUnknownEffect(RelayHostRequestCreateProofPayload);
const decodeLinkPayload = Schema.decodeUnknownEffect(RelayEnvironmentLinkProofPayload);

const make = Effect.gen(function* () {
  const store = yield* HostRequestStore;
  const addresses = yield* AccountAddresses;
  const proofReplay = yield* DpopProofs.DpopProofReplay;
  const relayTokens = yield* RelayTokens.RelayTokens;
  const linker = yield* EnvironmentLinker.EnvironmentLinker;
  const links = yield* EnvironmentLinks.EnvironmentLinks;
  const config = yield* RelayConfiguration.RelayConfiguration;
  const signature = yield* Signature.Signature;
  const random = yield* SecureRandom.SecureRandom;
  const audience = normalizeRelayIssuer(config.relayIssuer);

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  // Helpers below run inside traced `relay.host_requests.*` operations; untraced avoids duplicate spans.
  /** Verifies a host proof against `publicKey` and spends its `jti` once. */
  const verifyHostProof = Effect.fnUntraced(function* <
    A extends { jti: string; iat: number; exp: number; sub: string; environmentId: string },
  >(schema: Schema.ConstraintDecoder<A>, token: string, publicKey: string, environmentId: string) {
    const thumbprint = hostKeyThumbprint(publicKey);
    if (thumbprint === null) {
      return yield* new HostRequestInvalid({ reason: "invalid_proof" });
    }
    const verified = yield* verifyRelayJwt(schema, {
      publicKey,
      token,
      typ: RELAY_HOST_REQUEST_TYP,
      issuer: `t3-env:${environmentId}`,
      audience,
    }).pipe(
      Effect.provideService(Signature.Signature, signature),
      Effect.mapError((cause) => new HostRequestInvalid({ reason: "invalid_proof", cause })),
    );
    if (verified.sub !== environmentId || verified.environmentId !== environmentId) {
      return yield* new HostRequestInvalid({ reason: "invalid_proof" });
    }
    // Use the 43-char SPKI thumbprint, not the raw PEM, so the key always fits relay_dpop_proofs.thumbprint (varchar(128)).
    const consumed = yield* proofReplay.consume({
      thumbprint: `host-request:${thumbprint}`,
      jti: verified.jti,
      iat: verified.iat,
      expiresAt: DateTime.makeUnsafe(verified.exp * 1_000),
    });
    if (!consumed) return yield* new HostRequestInvalid({ reason: "invalid_proof" });
    return verified;
  });

  const hostView = (row: HostRequestRow, now: string, challenge: string | null = null) =>
    ({
      requestId: row.requestId,
      status: effectiveStatus(row, now),
      expiresAt: row.expiresAt,
      challenge,
    }) satisfies RelayHostRequestHostView;

  const expireIfDue = Effect.fnUntraced(function* (row: HostRequestRow, now: string) {
    if (effectiveStatus(row, now) !== "expired" || row.status === "expired") return row;
    const expired = yield* store.transition({
      requestId: row.requestId,
      from: ACTIVE,
      to: "expired",
      expiresAtLte: now,
    });
    // Re-read if a concurrent approval extended `expiresAt` or another transition won.
    return expired ?? (yield* store.get(row.requestId)) ?? row;
  });

  /** A linked request may hand out another challenge only while its link is still active. */
  const canRelink = Effect.fnUntraced(function* (row: HostRequestRow, now: string) {
    if (row.status !== "linked" || row.approverUserId === null || row.expiresAt <= now) {
      return false;
    }
    const link = yield* links
      .getForUser({ userId: row.approverUserId, environmentId: row.environmentId })
      .pipe(
        Effect.mapError(
          (cause) => new HostRequestPersistenceError({ operation: "check-active-link", cause }),
        ),
      );
    return link !== null && hostKeyThumbprint(link.environmentPublicKey) === row.hostKeyThumbprint;
  });

  const issueChallenge = Effect.fnUntraced(function* (row: HostRequestRow) {
    const now = yield* DateTime.now;
    const issuedAtEpochSeconds = Math.floor(now.epochMilliseconds / 1_000);
    return yield* relayTokens
      .issueLinkChallenge({
        userId: row.approverUserId!,
        request: {
          notificationsEnabled: true,
          liveActivitiesEnabled: true,
          managedTunnelsEnabled: row.managedTunnelsEnabled,
        },
        jti: yield* random.uuidV4(),
        issuedAtEpochSeconds,
        expiresAtEpochSeconds: issuedAtEpochSeconds + 5 * 60,
      })
      .pipe(Effect.orDie);
  });

  /** Rows addressed to one of the caller's verified addresses. Everything else is not found. */
  const getOwned = Effect.fnUntraced(function* (userId: string, requestId: string) {
    const row = yield* store.get(requestId);
    if (row === null) return yield* new HostRequestNotFound({});
    const owned = yield* addresses.verifiedDigests(userId);
    if (!owned.includes(row.addressDigest)) return yield* new HostRequestNotFound({});
    return row;
  });

  const create: HostRequests["Service"]["create"] = Effect.fn("relay.host_requests.create")(
    function* (input) {
      const unverified = yield* decodeRelayJwt(input.proof).pipe(
        Effect.flatMap(decodeCreatePayload),
        Effect.mapError((cause) => new HostRequestInvalid({ reason: "invalid_proof", cause })),
      );
      const payload = yield* verifyHostProof(
        RelayHostRequestCreateProofPayload,
        input.proof,
        unverified.environmentPublicKey,
        unverified.environmentId,
      );
      if (!ADDRESS_PATTERN.test(payload.address)) {
        return yield* new HostRequestInvalid({ reason: "invalid_address" });
      }
      if (payload.inviteDigest !== null && !INVITE_DIGEST_PATTERN.test(payload.inviteDigest)) {
        return yield* new HostRequestInvalid({ reason: "invalid_proof" });
      }
      const thumbprint = hostKeyThumbprint(payload.environmentPublicKey);
      if (thumbprint === null) return yield* new HostRequestInvalid({ reason: "invalid_proof" });
      const addressDigest = hostRequestAddressDigest(payload.address);
      const now = yield* nowIso;
      yield* Effect.annotateCurrentSpan({ "relay.environment_id": payload.environmentId });

      const createdAt = yield* DateTime.now;
      const candidate: HostRequestRow = {
        requestId: `hr_${Base64Url.encode(yield* random.randomBytes(16))}`,
        environmentId: payload.environmentId,
        environmentPublicKey: payload.environmentPublicKey,
        hostKeyThumbprint: thumbprint,
        addressDigest,
        inviteDigest: payload.inviteDigest,
        managedTunnelsEnabled: payload.managedTunnelsEnabled,
        reportedJson: payload.reported satisfies RelayHostRequestReported,
        observedJson: input.observed,
        status: "pending",
        approverUserId: null,
        createdAt: now,
        lastSeenAt: now,
        expiresAt: DateTime.formatIso(DateTime.add(createdAt, REQUEST_LIFETIME)),
        decidedAt: null,
      };
      const outcome = yield* store.createOrReplace({
        row: candidate,
        now,
        maxPendingPerAddress: MAX_PENDING_PER_ADDRESS,
      });
      switch (outcome._tag) {
        case "created":
        case "reused":
          return hostView(outcome.row, now);
        case "rate_limited":
          return yield* new HostRequestRateLimited({});
        case "invite_conflict": {
          // An invite belongs to the first key that used it. Its own retries are idempotent.
          const existing = outcome.row;
          if (
            existing.hostKeyThumbprint !== thumbprint ||
            existing.environmentId !== payload.environmentId
          ) {
            return yield* new HostRequestInvalid({ reason: "invite_used" });
          }
          const current = yield* expireIfDue(existing, now);
          if (!sameHostRequest(current, candidate) || !ACTIVE.includes(current.status)) {
            return yield* new HostRequestConflict({ status: effectiveStatus(current, now) });
          }
          yield* store.touch({
            requestId: existing.requestId,
            lastSeenAt: now,
            observed: input.observed,
          });
          return hostView(current, now);
        }
      }
    },
  );

  /** Loads a request and checks a poll or cancel proof against the key it was created with. */
  const authorizeHostAction = Effect.fnUntraced(function* (
    requestId: string,
    proof: string,
    action: "poll" | "cancel",
  ) {
    const row = yield* store.get(requestId);
    if (row === null) return yield* new HostRequestNotFound({});
    const payload = yield* verifyHostProof(
      RelayHostRequestActionProofPayload,
      proof,
      row.environmentPublicKey,
      row.environmentId,
    );
    if (payload.action !== action || payload.requestId !== requestId) {
      return yield* new HostRequestInvalid({ reason: "invalid_proof" });
    }
    return row;
  });

  const poll: HostRequests["Service"]["poll"] = Effect.fn("relay.host_requests.poll")(
    function* (input) {
      const found = yield* authorizeHostAction(input.requestId, input.proof, "poll");
      const now = yield* nowIso;
      yield* store.touch({ requestId: found.requestId, lastSeenAt: now, observed: input.observed });
      const row = yield* expireIfDue(found, now);
      const challenge =
        row.status === "approved" || (yield* canRelink(row, now))
          ? yield* issueChallenge(row)
          : null;
      return hostView(row, now, challenge);
    },
  );

  const cancel: HostRequests["Service"]["cancel"] = Effect.fn("relay.host_requests.cancel")(
    function* (input) {
      const found = yield* authorizeHostAction(input.requestId, input.proof, "cancel");
      const now = yield* nowIso;
      const cancelled = yield* store.transition({
        requestId: found.requestId,
        from: ACTIVE,
        to: "cancelled",
        set: { decidedAt: now },
      });
      return hostView(cancelled ?? found, now);
    },
  );

  const link: HostRequests["Service"]["link"] = Effect.fn("relay.host_requests.link")(
    function* (input) {
      const found = yield* store.get(input.requestId);
      if (found === null) return yield* new HostRequestNotFound({});
      const now = yield* nowIso;
      const row = yield* expireIfDue(found, now);
      if (row.status !== "approved" && !(yield* canRelink(row, now))) {
        return yield* new HostRequestConflict({ status: effectiveStatus(row, now) });
      }
      // The linker verifies the signature and the approver-bound challenge. This pins the key.
      const claimed = yield* decodeRelayJwt(input.proof).pipe(
        Effect.flatMap(decodeLinkPayload),
        Effect.mapError((cause) => new HostRequestInvalid({ reason: "invalid_proof", cause })),
      );
      if (
        claimed.environmentId !== row.environmentId ||
        hostKeyThumbprint(claimed.environmentPublicKey) !== row.hostKeyThumbprint
      ) {
        return yield* new HostRequestInvalid({ reason: "key_mismatch" });
      }
      const userId = row.approverUserId!;
      const isRelink = row.status === "linked";
      const result = yield* linker
        .link({
          userId,
          request: {
            proof: input.proof,
            notificationsEnabled: true,
            liveActivitiesEnabled: true,
            managedTunnelsEnabled: row.managedTunnelsEnabled,
          },
          ...(isRelink
            ? { requireActiveKey: true }
            : {
                // Commit approved -> linked inside the link/credential transaction so a racing undo or expiry aborts before persisting anything.
                beforeCommit: Effect.gen(function* () {
                  if (row.expiresAt <= (yield* nowIso)) return false;
                  const transitioned = yield* store.transition({
                    requestId: row.requestId,
                    from: ["approved"],
                    to: "linked",
                  });
                  return transitioned !== null;
                }),
              }),
        })
        .pipe(
          Effect.catchTags({
            EnvironmentLinkCommitAborted: Effect.fnUntraced(function* () {
              const currentNow = yield* nowIso;
              const after = yield* store.get(row.requestId);
              return yield* new HostRequestConflict({
                status: after === null ? "cancelled" : effectiveStatus(after, currentNow),
              });
            }),
          }),
        );
      return {
        cloudUserId: userId,
        environmentId: result.environmentId,
        endpoint: result.endpoint,
        endpointRuntime: result.endpointRuntime,
        environmentCredential: result.environmentCredential,
      };
    },
  );

  const list: HostRequests["Service"]["list"] = Effect.fn("relay.host_requests.list")(
    function* (userId) {
      const now = yield* nowIso;
      const rows = yield* store.listForAddresses(yield* addresses.verifiedDigests(userId), now);
      return rows.map((row) => toClientRecord(row, now));
    },
  );

  const get: HostRequests["Service"]["get"] = Effect.fn("relay.host_requests.get")(
    function* (input) {
      const now = yield* nowIso;
      return toClientRecord(yield* getOwned(input.userId, input.requestId), now);
    },
  );

  const approve: HostRequests["Service"]["approve"] = Effect.fn("relay.host_requests.approve")(
    function* (input) {
      const owned = yield* getOwned(input.userId, input.requestId);
      const now = yield* DateTime.now;
      const nowText = DateTime.formatIso(now);
      const row = yield* expireIfDue(owned, nowText);
      if (row.hostKeyThumbprint !== input.hostKeyThumbprint) {
        return yield* new HostRequestInvalid({ reason: "key_mismatch" });
      }
      // An approval gets a full lifetime of its own, so a host that is offline for a while still links.
      const extended = DateTime.formatIso(DateTime.add(now, REQUEST_LIFETIME));
      const approved = yield* store.transition({
        requestId: row.requestId,
        from: ["pending"],
        to: "approved",
        set: {
          approverUserId: input.userId,
          decidedAt: nowText,
          expiresAt: extended > row.expiresAt ? extended : row.expiresAt,
        },
      });
      if (approved === null) {
        const current = (yield* store.get(row.requestId)) ?? row;
        return yield* new HostRequestConflict({ status: effectiveStatus(current, nowText) });
      }
      return toClientRecord(approved, nowText);
    },
  );

  const reject: HostRequests["Service"]["reject"] = Effect.fn("relay.host_requests.reject")(
    function* (input) {
      const owned = yield* getOwned(input.userId, input.requestId);
      const now = yield* nowIso;
      const row = yield* expireIfDue(owned, now);
      // Rejecting an approval that has not linked yet takes it back.
      const rejected = yield* store.transition({
        requestId: row.requestId,
        from: ACTIVE,
        to: "rejected",
        set: { decidedAt: now },
      });
      if (rejected === null) {
        const current = (yield* store.get(row.requestId)) ?? row;
        return yield* new HostRequestConflict({ status: effectiveStatus(current, now) });
      }
      return toClientRecord(rejected, now);
    },
  );

  const pruneExpired = DateTime.now.pipe(
    Effect.flatMap((now) =>
      store.deleteExpiredBefore(DateTime.formatIso(DateTime.subtract(now, RETENTION_AFTER_EXPIRY))),
    ),
    Effect.withSpan("relay.host_requests.prune_expired"),
  );

  return HostRequests.of({ create, poll, cancel, link, list, get, approve, reject, pruneExpired });
});

export const layer = Layer.effect(HostRequests, make);
