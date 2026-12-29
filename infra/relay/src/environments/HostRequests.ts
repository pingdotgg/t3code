import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha2";
import {
  type RelayEnvironmentLinkResponse,
  type RelayHostRequest,
  RelayHostRequestActionProofPayload,
  RelayHostRequestCreateProofPayload,
  type RelayHostRequestHostView,
  RelayHostRequestInvalidReason,
  type RelayHostRequestObserved,
  RelayHostRequestStatus,
  RelayEnvironmentLinkProofPayload,
} from "@t3tools/contracts/relay";
import { hostKeyThumbprint, hostRequestAddressDigest } from "@t3tools/shared/hostRequest";
import {
  decodeRelayJwt,
  normalizeRelayIssuer,
  RELAY_HOST_REQUEST_TYP,
  RELAY_LINK_PROOF_TYP,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import { and, eq, gt, inArray, lt, lte, notInArray, or, sql } from "drizzle-orm";
import * as Arr from "effect/Array";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Signature from "effect/crypto/Signature";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as IpNetwork from "effect/net/IpNetwork";
import * as NetAddress from "effect/net/NetAddress";
import * as Option from "effect/Option";
import * as Random from "effect/Random";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

import * as IdentityProvider from "../auth/IdentityProvider.ts";
import * as DpopProofs from "../auth/DpopProofs.ts";
import * as RelayTokens from "../auth/RelayTokens.ts";
import * as RelayConfiguration from "../Config.ts";
import * as RelayDb from "../db.ts";
import { relayHostRequestAddresses, relayHostRequests } from "../persistence/schema.ts";
import * as SharedCache from "../SharedCache.ts";
import * as EnvironmentLinker from "./EnvironmentLinker.ts";

/** Pending requests and unclaimed approvals expire after this; proofs stay at five minutes. */
const REQUEST_LIFETIME = { days: 7 } as const;
/** The cron deletes rows this long after they expire. */
const RETENTION_AFTER_EXPIRY = { days: 7 } as const;
const MAX_PENDING_PER_ADDRESS = 10;
const MAX_PER_NETWORK_DAY = 5;
const HOST_PROOF_MAX_AGE_SECONDS = 5 * 60;
// Matches `verifyRelayJwt` clock tolerance so replay rows survive the full acceptance window.
const HOST_PROOF_CLOCK_TOLERANCE_SECONDS = 60;
/** Per client IP before proof verification or DB writes, bounding public request creation. */
export const HOST_REQUEST_CREATE_RATE_LIMIT = { limit: 20, periodSeconds: 60 } as const;
const ACTIVE = ["pending", "approved"] as const satisfies ReadonlyArray<RelayHostRequestStatus>;

export { hostRequestAddressDigest };

const ADDRESS_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

export type HostRequestRow = typeof relayHostRequests.$inferSelect;

function requestNetwork(ip: string) {
  const parsed = NetAddress.ipFromString(ip);
  if (Result.isFailure(parsed)) return "unknown";
  const address = NetAddress.toCanonical(parsed.success);
  return NetAddress.isIpv4Address(address)
    ? NetAddress.formatIp(address)
    : IpNetwork.format(IpNetwork.fromAddressUnsafe(address, 64));
}

function sanitizeReported(reported: HostRequestRow["reportedJson"]) {
  const name = reported.hostName.replace(/[^\p{L}\p{N}._-]/gu, "");
  return { ...reported, hostName: Array.from(name).slice(0, 63).join("") || "unknown" };
}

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
    return "Too many host requests. Try again later.";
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

export type HostRequestCreateResult =
  | { readonly _tag: "created" | "reused"; readonly row: HostRequestRow }
  | { readonly _tag: "rate_limited" };

/** Columns an action may pin so only the exact host, key and account can move a row. */
interface HostRequestMatch {
  readonly approverUserId?: string;
  readonly environmentId?: string;
  readonly hostKeyThumbprint?: string;
}

/** Storage. Every state change is one conditional update, so concurrent decisions cannot both win. */
export class HostRequestStore extends Context.Service<
  HostRequestStore,
  {
    /**
     * Reuses this key's identical live request. Otherwise cancels the key's other active
     * requests and inserts `row`, if the network has budget left.
     */
    readonly create: (input: {
      readonly row: HostRequestRow & { networkDigest: string };
      readonly windowStart: string;
    }) => Effect.Effect<HostRequestCreateResult, HostRequestPersistenceError>;
    readonly get: (
      requestId: string,
    ) => Effect.Effect<HostRequestRow | null, HostRequestPersistenceError>;
    /** Live requests waiting at these addresses, and those this account approved, newest first. */
    readonly listActive: (input: {
      readonly userId: string;
      readonly addressDigests: ReadonlyArray<string>;
      readonly now: string;
    }) => Effect.Effect<ReadonlyArray<HostRequestRow>, HostRequestPersistenceError>;
    /** Moves a row in `from`, unexpired at `now` and matching `match`. `null` when nothing moved. */
    readonly transition: (input: {
      readonly requestId: string;
      readonly from: ReadonlyArray<RelayHostRequestStatus>;
      readonly to: RelayHostRequestStatus;
      readonly now: string;
      readonly match?: HostRequestMatch;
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

// Every open desktop window polls its list, and almost none has a request to show. Each isolate
// remembers which addresses and approvers do, so the other polls skip Postgres. A request made or
// approved through another isolate stays hidden for up to this long, or until the poll after that.
const ACTIVE_REQUESTS_TTL_MS = 15_000;
// Anyone can file requests, so the read is bounded. Above it, polls read their own rows instead.
const ACTIVE_REQUESTS_LIMIT = 2_000;
// Frees the next refresh if a Worker stops one before it can end. Longer than a poll can run, so a
// slow database doesn't get a second read on top of the first.
const ACTIVE_REQUESTS_REFRESH_LEASE_MS = 15_000;
interface ActiveRequests {
  /** `unknown` above the limit: each poll then reads its own rows. */
  readonly holders:
    | { readonly digests: ReadonlySet<string>; readonly approvers: ReadonlySet<string> }
    | "unknown";
  readonly expiresAt: number;
}
let isolateActiveRequests: ActiveRequests | undefined;
/** The shared read in flight. It is `stale` once it may have missed a new request or approval. */
let isolateRefresh: { readonly leaseUntil: number; stale: boolean } | undefined;

/** A refresh already in flight keeps its lease, so frequent changes cannot start a second one. */
function forgetActiveRequests(): void {
  isolateActiveRequests = undefined;
  if (isolateRefresh !== undefined) isolateRefresh.stale = true;
}

export function __resetActiveRequestsForTest(): void {
  isolateActiveRequests = undefined;
  isolateRefresh = undefined;
}

const persistence =
  (operation: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(Effect.mapError((cause) => new HostRequestPersistenceError({ operation, cause })));

export const layerStore = Layer.effect(
  HostRequestStore,
  Effect.gen(function* () {
    const db = yield* RelayDb.RelayDb;
    const t = relayHostRequests;
    const readActiveHolders = (now: string) =>
      db
        .select({ digest: t.addressDigest, approver: t.approverUserId })
        .from(t)
        .where(and(inArray(t.status, [...ACTIVE]), gt(t.expiresAt, now)))
        .limit(ACTIVE_REQUESTS_LIMIT + 1)
        .pipe(
          persistence("list-active-holders"),
          Effect.map((rows): ActiveRequests["holders"] =>
            rows.length > ACTIVE_REQUESTS_LIMIT
              ? "unknown"
              : {
                  digests: new Set(
                    rows.flatMap((row) => (row.approver === null ? [row.digest] : [])),
                  ),
                  approvers: new Set(rows.flatMap((row) => row.approver ?? [])),
                },
          ),
        );
    const activeHolders = Effect.fnUntraced(function* (now: string) {
      const nowMs = yield* Clock.currentTimeMillis;
      // Jitter keeps isolates started by one deploy from all refreshing together.
      const ttl = ACTIVE_REQUESTS_TTL_MS * (1 - (yield* Random.next) / 3);
      return yield* Effect.uninterruptibleMask((restore) => {
        if (isolateActiveRequests !== undefined && isolateActiveRequests.expiresAt > nowMs) {
          return Effect.succeed(isolateActiveRequests.holders);
        }
        // One poll refreshes. The others don't wait for it: a Worker request that ends early takes
        // its query with it, and would leave them hanging.
        if (isolateRefresh !== undefined && isolateRefresh.leaseUntil > nowMs) {
          return Effect.succeed("unknown" as const);
        }
        const refresh = { leaseUntil: nowMs + ACTIVE_REQUESTS_REFRESH_LEASE_MS, stale: false };
        isolateRefresh = refresh;
        return restore(readActiveHolders(now)).pipe(
          Effect.tap((holders) =>
            Effect.sync(() => {
              if (isolateRefresh === refresh && !refresh.stale) {
                isolateActiveRequests = { holders, expiresAt: nowMs + ttl };
              }
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              if (isolateRefresh === refresh) isolateRefresh = undefined;
            }),
          ),
        );
      });
    });
    return HostRequestStore.of({
      create: Effect.fn("HostRequestStore.create")(function* ({ row, windowStart }) {
        const now = row.createdAt;
        const forKey = and(
          eq(t.environmentId, row.environmentId),
          eq(t.hostKeyThumbprint, row.hostKeyThumbprint),
          inArray(t.status, [...ACTIVE]),
        );
        return yield* db.$client
          .withTransaction(
            Effect.gen(function* () {
              // Serialize the recipient's quota and the key's retries, in that order.
              yield* db.execute(
                sql`select pg_advisory_xact_lock(1, hashtext(${row.addressDigest}))`,
              );
              yield* db.execute(
                sql`select pg_advisory_xact_lock(2, hashtext(${`${row.environmentId}:${row.hostKeyThumbprint}`}))`,
              );
              const pendingForAddress = and(
                eq(t.addressDigest, row.addressDigest),
                eq(t.status, "pending"),
                gt(t.expiresAt, now),
              );
              // Two keys can swap recipients. Lock both sets in the same order before changing
              // either one, including expired rows still covered by the active-key index.
              yield* db
                .select({ requestId: t.requestId })
                .from(t)
                .where(or(forKey, pendingForAddress))
                .orderBy(t.requestId)
                .for("update");
              // Frees the active-key unique index from rows that expired before the cron ran.
              yield* db
                .update(t)
                .set({ status: "expired" })
                .where(and(forKey, lte(t.expiresAt, now)));
              const [current] = yield* db.select().from(t).where(forKey).limit(1);
              if (
                current !== undefined &&
                current.addressDigest === row.addressDigest &&
                current.managedTunnelsEnabled === row.managedTunnelsEnabled
              ) {
                const [reused] = yield* db
                  .update(t)
                  .set({
                    lastSeenAt: now,
                    ...(row.observedJson ? { observedJson: row.observedJson } : {}),
                  })
                  .where(eq(t.requestId, current.requestId))
                  .returning();
                return { _tag: "reused", row: reused! } satisfies HostRequestCreateResult;
              }
              const [recent] = yield* db
                .select({ count: sql<number>`count(*)::int` })
                .from(t)
                .where(
                  and(
                    eq(t.addressDigest, row.addressDigest),
                    eq(t.networkDigest, row.networkDigest),
                    gt(t.createdAt, windowStart),
                    notInArray(t.status, ["approved", "linked"]),
                  ),
                );
              if (recent && recent.count >= MAX_PER_NETWORK_DAY) {
                return { _tag: "rate_limited" } satisfies HostRequestCreateResult;
              }
              // The key owner could cancel these anyway; a new address or capability replaces them.
              yield* db.update(t).set({ status: "cancelled", decidedAt: now }).where(forKey);
              const pending = yield* db
                .select({ requestId: t.requestId, networkDigest: t.networkDigest })
                .from(t)
                .where(pendingForAddress)
                .orderBy(t.createdAt, t.requestId);
              if (pending.length >= MAX_PENDING_PER_ADDRESS) {
                // Pre-migration requests share one group. Each group is oldest first.
                const groups = Arr.groupBy(pending, (request) => request.networkDigest ?? "legacy");
                const largest = Object.values(groups).reduce((best, group) =>
                  group.length > best.length ? group : best,
                );
                const own = groups[row.networkDigest];
                // Count the arrival and break ties against the sender.
                const victim = own && own.length + 1 >= largest.length ? own[0] : largest[0];
                yield* db
                  .update(t)
                  .set({ status: "expired", expiresAt: now, decidedAt: now })
                  .where(eq(t.requestId, victim.requestId));
              }
              const [created] = yield* db.insert(t).values(row).returning();
              return { _tag: "created", row: created! } satisfies HostRequestCreateResult;
            }),
          )
          .pipe(
            Effect.tap(() => Effect.sync(forgetActiveRequests)),
            persistence("create"),
          );
      }),
      get: Effect.fn("HostRequestStore.get")(function* (requestId) {
        const [row] = yield* db
          .select()
          .from(t)
          .where(eq(t.requestId, requestId))
          .limit(1)
          .pipe(persistence("get"));
        return row ?? null;
      }),
      listActive: Effect.fn("HostRequestStore.listActive")(function* ({
        userId,
        addressDigests,
        now,
      }) {
        const holders = yield* activeHolders(now);
        const digests =
          holders === "unknown"
            ? addressDigests
            : addressDigests.filter((digest) => holders.digests.has(digest));
        // Two reads, because Postgres scans every live request when one query asks for either.
        const waiting =
          digests.length === 0
            ? []
            : yield* db
                .select()
                .from(t)
                .where(
                  and(
                    inArray(t.addressDigest, [...digests]),
                    eq(t.status, "pending"),
                    gt(t.expiresAt, now),
                  ),
                )
                .orderBy(sql`${t.createdAt} desc`)
                .limit(100)
                .pipe(persistence("list-active"));
        const approved =
          holders !== "unknown" && !holders.approvers.has(userId)
            ? []
            : yield* (
                db
                  .select()
                  .from(t)
                  // A literal status, so the partial index always applies.
                  .where(
                    and(
                      eq(t.approverUserId, userId),
                      sql`${t.status} = 'approved'`,
                      gt(t.expiresAt, now),
                    ),
                  )
                  .orderBy(sql`${t.createdAt} desc`)
                  .limit(100)
                  .pipe(persistence("list-approved"))
              );
        // A request approved between the two reads is in both.
        const approvedIds = new Set(approved.map((row) => row.requestId));
        return [...approved, ...waiting.filter((row) => !approvedIds.has(row.requestId))].toSorted(
          (a, b) => (a.createdAt < b.createdAt ? 1 : -1),
        );
      }),
      transition: Effect.fn("HostRequestStore.transition")(function* (input) {
        const match = input.match ?? {};
        const [row] = yield* db
          .update(t)
          .set({ ...input.set, status: input.to })
          .where(
            and(
              eq(t.requestId, input.requestId),
              inArray(t.status, [...input.from]),
              gt(t.expiresAt, input.now),
              match.approverUserId === undefined
                ? undefined
                : eq(t.approverUserId, match.approverUserId),
              match.environmentId === undefined
                ? undefined
                : eq(t.environmentId, match.environmentId),
              match.hostKeyThumbprint === undefined
                ? undefined
                : eq(t.hostKeyThumbprint, match.hostKeyThumbprint),
            ),
          )
          .returning()
          .pipe(persistence("transition"));
        if (input.to === "approved") forgetActiveRequests();
        return row ?? null;
      }),
      touch: Effect.fn("HostRequestStore.touch")(function* (input) {
        yield* db
          .update(t)
          .set({
            lastSeenAt: input.lastSeenAt,
            ...(input.observed ? { observedJson: input.observed } : {}),
          })
          .where(eq(t.requestId, input.requestId))
          .pipe(persistence("touch"));
      }),
      deleteExpiredBefore: Effect.fn("HostRequestStore.deleteExpiredBefore")(function* (cutoff) {
        yield* db
          .delete(relayHostRequestAddresses)
          .where(lte(relayHostRequestAddresses.expiresAt, DateTime.formatIso(yield* DateTime.now)))
          .pipe(persistence("delete-expired-addresses"));
        const rows = yield* db
          .delete(t)
          .where(lt(t.expiresAt, cutoff))
          .returning({ requestId: t.requestId })
          .pipe(persistence("delete-expired"));
        return rows.length;
      }),
    });
  }),
);

const DigestsJson = Schema.fromJsonString(Schema.Array(Schema.String));
const decodeDigests = Schema.decodeUnknownOption(DigestsJson);
const encodeDigests = Schema.encodeSync(DigestsJson);

/** The caller's Clerk-verified addresses, as digests. */
export class AccountAddresses extends Context.Service<
  AccountAddresses,
  {
    /** Possibly out of date, so only good for deciding whether to look further. */
    readonly listDigests: (
      userId: string,
    ) => Effect.Effect<
      ReadonlyArray<string>,
      HostRequestDirectoryError | HostRequestPersistenceError
    >;
    /** From Postgres, or Clerk once that is 10 minutes old. Account deletion clears it. */
    readonly storedDigests: (
      userId: string,
    ) => Effect.Effect<
      ReadonlyArray<string>,
      HostRequestDirectoryError | HostRequestPersistenceError
    >;
    readonly verifiedDigests: (
      userId: string,
    ) => Effect.Effect<ReadonlyArray<string>, HostRequestDirectoryError>;
  }
>()("t3code-relay/environments/HostRequests/AccountAddresses") {}

export const layerAccountAddresses = Layer.effect(
  AccountAddresses,
  Effect.gen(function* () {
    const identityProvider = yield* IdentityProvider.IdentityProvider;
    const db = yield* RelayDb.RelayDb;
    const sharedCache = yield* SharedCache.SharedCache;
    const cache = relayHostRequestAddresses;
    const verifiedDigests = Effect.fn("AccountAddresses.verifiedDigests")(function* (
      userId: string,
    ) {
      return yield* identityProvider.getUserEmails(userId).pipe(
        Effect.map(({ verifiedEmails }) =>
          verifiedEmails.map((email) => hostRequestAddressDigest(email)),
        ),
        Effect.mapError((error) => new HostRequestDirectoryError({ cause: error.cause })),
      );
    });
    const stored = Effect.fn("AccountAddresses.stored")(function* (userId: string) {
      const now = yield* DateTime.now;
      const [cached] = yield* db
        .select()
        .from(cache)
        .where(and(eq(cache.userId, userId), gt(cache.expiresAt, DateTime.formatIso(now))))
        .pipe(persistence("read-addresses"));
      if (cached) return cached;

      const digests = yield* verifiedDigests(userId);
      const expiresAt = DateTime.formatIso(DateTime.add(now, { minutes: 10 }));
      yield* db
        .insert(cache)
        .values({ userId, digests, expiresAt })
        .onConflictDoUpdate({ target: cache.userId, set: { digests, expiresAt } })
        .pipe(persistence("cache-addresses"));
      return { digests, expiresAt };
    });
    return AccountAddresses.of({
      verifiedDigests,
      storedDigests: Effect.fnUntraced(function* (userId) {
        return (yield* stored(userId)).digests;
      }),
      listDigests: Effect.fn("AccountAddresses.listDigests")(function* (userId) {
        const key = `host-request-addresses:${userId}`;
        const shared = decodeDigests(yield* sharedCache.get(key));
        yield* Effect.annotateCurrentSpan({
          "relay.host_requests.addresses_shared_cache_hit": Option.isSome(shared),
        });
        if (Option.isSome(shared)) return shared.value;

        const { digests, expiresAt } = yield* stored(userId);
        const ttlMs = Date.parse(expiresAt) - (yield* Clock.currentTimeMillis);
        if (ttlMs >= 1_000) {
          yield* sharedCache.put(key, encodeDigests(digests), Math.floor(ttlMs / 1_000));
        }
        return digests;
      }),
    });
  }),
);

/** Expiry is applied on read, so no request can be acted on after its time even before the cron runs. */
function effectiveStatus(row: HostRequestRow, now: string): RelayHostRequestStatus {
  const active = row.status === "pending" || row.status === "approved";
  return active && row.expiresAt <= now ? "expired" : row.status;
}

export function toClientRecord(row: HostRequestRow, now: string): RelayHostRequest {
  return {
    requestId: row.requestId,
    status: effectiveStatus(row, now),
    environmentId: row.environmentId as RelayHostRequest["environmentId"],
    environmentPublicKey: row.environmentPublicKey,
    hostKeyThumbprint: row.hostKeyThumbprint,
    managedTunnelsEnabled: row.managedTunnelsEnabled,
    reported: sanitizeReported(row.reportedJson),
    observed: row.observedJson ?? null,
    createdAt: row.createdAt,
    lastSeenAt: row.lastSeenAt,
    expiresAt: row.expiresAt,
    decidedAt: row.decidedAt ?? null,
  };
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
      readonly clientIp: string;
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
    /**
     * Spends the approval, then links once through the ordinary linker as the approving account.
     * A failure after the claim never reopens the request; the host asks for approval again.
     */
    readonly link: (input: {
      readonly requestId: string;
      readonly proof: string;
    }) => Effect.Effect<
      Omit<RelayEnvironmentLinkResponse, "relayIssuer" | "cloudMintPublicKey" | "ok">,
      HostRequestError | EnvironmentLinker.EnvironmentLinkError
    >;
    readonly list: (
      userId: string,
    ) => Effect.Effect<
      ReadonlyArray<RelayHostRequest>,
      HostRequestError | HostRequestDirectoryError
    >;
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
  const config = yield* RelayConfiguration.RelayConfiguration;
  const signature = yield* Signature.Signature;
  const random = yield* SecureRandom.SecureRandom;
  const audience = normalizeRelayIssuer(config.relayIssuer);

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const invalidProof = (cause?: unknown) =>
    new HostRequestInvalid({ reason: "invalid_proof", cause });

  /** Reports where a row is now after a conditional update did not apply. */
  const conflict = Effect.fnUntraced(function* (row: HostRequestRow | null) {
    if (row === null) return yield* new HostRequestNotFound({});
    return yield* new HostRequestConflict({ status: effectiveStatus(row, yield* nowIso) });
  });

  /** Verifies a host proof signed by `publicKey` for `environmentId` and spends its `jti` once. */
  const verifyHostProof = Effect.fnUntraced(function* <
    A extends { jti: string; iat: number; exp: number; sub: string; environmentId: string },
  >(schema: Schema.ConstraintDecoder<A>, token: string, publicKey: string, environmentId: string) {
    const thumbprint = hostKeyThumbprint(publicKey);
    if (thumbprint === null) return yield* invalidProof();
    const verified = yield* verifyRelayJwt(schema, {
      publicKey,
      token,
      typ: RELAY_HOST_REQUEST_TYP,
      issuer: `t3-env:${environmentId}`,
      audience,
      maxTokenAge: `${HOST_PROOF_MAX_AGE_SECONDS} seconds`,
    }).pipe(Effect.provideService(Signature.Signature, signature), Effect.mapError(invalidProof));
    if (verified.sub !== environmentId || verified.environmentId !== environmentId) {
      return yield* invalidProof();
    }
    // Keep the replay row for the whole acceptance window, and no longer, even with a far-future `exp`.
    const replayExpiresAt = DateTime.make(
      (Math.min(verified.exp, verified.iat + HOST_PROOF_MAX_AGE_SECONDS) +
        HOST_PROOF_CLOCK_TOLERANCE_SECONDS +
        1) *
        1_000,
    );
    if (Option.isNone(replayExpiresAt)) return yield* invalidProof();
    // The 43-char thumbprint, not the PEM, so the key fits relay_dpop_proofs.thumbprint.
    const consumed = yield* proofReplay.consume({
      thumbprint: `host-request:${thumbprint}`,
      jti: verified.jti,
      iat: verified.iat,
      expiresAt: replayExpiresAt.value,
    });
    if (!consumed) return yield* invalidProof();
    return verified;
  });

  const hostView = (row: HostRequestRow, now: string, challenge: string | null = null) =>
    ({
      requestId: row.requestId,
      status: effectiveStatus(row, now),
      expiresAt: row.expiresAt,
      challenge,
      ...(challenge === null ? {} : { directAccess: true }),
    }) satisfies RelayHostRequestHostView;

  const challengeRequest = (row: HostRequestRow) => ({
    notificationsEnabled: true,
    liveActivitiesEnabled: true,
    managedTunnelsEnabled: row.managedTunnelsEnabled,
  });

  const issueChallenge = Effect.fnUntraced(function* (row: HostRequestRow, approverUserId: string) {
    const issuedAtEpochSeconds = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
    return yield* relayTokens
      .issueLinkChallenge({
        userId: approverUserId,
        request: challengeRequest(row),
        jti: yield* random.uuidV4(),
        issuedAtEpochSeconds,
        expiresAtEpochSeconds: issuedAtEpochSeconds + 5 * 60,
      })
      .pipe(Effect.orDie);
  });

  /**
   * Once approved, a request belongs to the approving account, whoever holds its address now. Until
   * then it belongs to whoever holds the address. Everything else is not found.
   */
  const getOwned = Effect.fnUntraced(function* (userId: string, requestId: string) {
    const row = yield* store.get(requestId);
    if (row === null) return yield* new HostRequestNotFound({});
    if (row.approverUserId === userId) return row;
    if (row.approverUserId !== null) return yield* new HostRequestNotFound({});
    const owned = yield* addresses.verifiedDigests(userId);
    if (!owned.includes(row.addressDigest)) return yield* new HostRequestNotFound({});
    return row;
  });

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
      return yield* invalidProof();
    }
    return row;
  });

  const create: HostRequests["Service"]["create"] = Effect.fn("relay.host_requests.create")(
    function* (input) {
      const unverified = yield* decodeRelayJwt(input.proof).pipe(
        Effect.flatMap(decodeCreatePayload),
        Effect.mapError(invalidProof),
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
      const thumbprint = hostKeyThumbprint(payload.environmentPublicKey);
      if (thumbprint === null) return yield* invalidProof();
      yield* Effect.annotateCurrentSpan({ "relay.environment_id": payload.environmentId });
      const createdAt = yield* DateTime.now;
      const now = DateTime.formatIso(createdAt);
      const addressDigest = hostRequestAddressDigest(payload.address);
      const encoder = new TextEncoder();
      const networkDigest = Base64Url.encode(
        hmac(
          sha256,
          encoder.encode(Redacted.value(config.apnsDeliveryJobSigningSecret)),
          encoder.encode(
            `t3-host-request-network-v1:${addressDigest}:${requestNetwork(input.clientIp)}`,
          ),
        ),
      );
      const outcome = yield* store.create({
        row: {
          requestId: `hr_${Base64Url.encode(yield* random.randomBytes(16))}`,
          environmentId: payload.environmentId,
          environmentPublicKey: payload.environmentPublicKey,
          hostKeyThumbprint: thumbprint,
          addressDigest,
          networkDigest,
          managedTunnelsEnabled: payload.managedTunnelsEnabled,
          reportedJson: sanitizeReported(payload.reported),
          observedJson: input.observed,
          status: "pending",
          approverUserId: null,
          createdAt: now,
          lastSeenAt: now,
          expiresAt: DateTime.formatIso(DateTime.add(createdAt, REQUEST_LIFETIME)),
          decidedAt: null,
        },
        windowStart: DateTime.formatIso(DateTime.subtract(createdAt, { hours: 24 })),
      });
      if (outcome._tag === "rate_limited") return yield* new HostRequestRateLimited({});
      return hostView(outcome.row, now);
    },
  );

  const poll: HostRequests["Service"]["poll"] = Effect.fn("relay.host_requests.poll")(
    function* (input) {
      const row = yield* authorizeHostAction(input.requestId, input.proof, "poll");
      const now = yield* nowIso;
      yield* store.touch({ requestId: row.requestId, lastSeenAt: now, observed: input.observed });
      // Only a live, unclaimed approval yields a challenge. `linked` never does.
      const challenge =
        effectiveStatus(row, now) === "approved" && row.approverUserId !== null
          ? yield* issueChallenge(row, row.approverUserId)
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
        now,
        set: { decidedAt: now },
      });
      return hostView(cancelled ?? (yield* store.get(found.requestId)) ?? found, now);
    },
  );

  const link: HostRequests["Service"]["link"] = Effect.fn("relay.host_requests.link")(
    function* (input) {
      const row = yield* store.get(input.requestId);
      if (row === null) return yield* new HostRequestNotFound({});
      const now = yield* nowIso;
      const approverUserId = row.approverUserId;
      if (effectiveStatus(row, now) !== "approved" || approverUserId === null) {
        return yield* new HostRequestConflict({ status: effectiveStatus(row, now) });
      }
      // Check everything the claim depends on before spending it, so a stranger who knows the
      // request id, or a stale challenge, cannot burn the approval. The linker checks again.
      const claimed = yield* decodeRelayJwt(input.proof).pipe(
        Effect.flatMap(decodeLinkPayload),
        Effect.mapError(invalidProof),
      );
      if (
        claimed.environmentId !== row.environmentId ||
        hostKeyThumbprint(claimed.environmentPublicKey) !== row.hostKeyThumbprint
      ) {
        return yield* new HostRequestInvalid({ reason: "key_mismatch" });
      }
      const verified = yield* verifyRelayJwt(RelayEnvironmentLinkProofPayload, {
        publicKey: row.environmentPublicKey,
        token: input.proof,
        typ: RELAY_LINK_PROOF_TYP,
        issuer: `t3-env:${row.environmentId}`,
        audience,
      }).pipe(Effect.provideService(Signature.Signature, signature), Effect.mapError(invalidProof));
      const challenge = yield* relayTokens.verifyLinkChallenge({
        token: verified.challenge,
        userId: approverUserId,
        request: challengeRequest(row),
      });
      if (challenge === null) return yield* invalidProof();

      const spent = yield* store.transition({
        requestId: row.requestId,
        from: ["approved"],
        to: "linked",
        now: yield* nowIso,
        match: {
          approverUserId,
          environmentId: row.environmentId,
          hostKeyThumbprint: row.hostKeyThumbprint,
        },
      });
      if (spent === null) return yield* conflict(yield* store.get(row.requestId));

      const result = yield* linker.link({
        userId: approverUserId,
        request: {
          proof: input.proof,
          ...challengeRequest(row),
          // Approving remote access covers reaching the machine without a tunnel too.
          directAccessEnabled: row.managedTunnelsEnabled,
        },
      });
      return {
        cloudUserId: approverUserId,
        environmentId: result.environmentId,
        endpoint: result.endpoint,
        endpointRuntime: result.endpointRuntime,
        environmentCredential: result.environmentCredential,
        directAccess: result.directAccess,
        ...(result.tunnelLimitReached === undefined
          ? {}
          : { tunnelLimitReached: result.tunnelLimitReached }),
      };
    },
  );

  const list: HostRequests["Service"]["list"] = Effect.fn("relay.host_requests.list")(
    function* (userId) {
      const now = yield* nowIso;
      const rows = yield* store.listActive({
        userId,
        addressDigests: yield* addresses.listDigests(userId),
        now,
      });
      // The shared cache can outlive a deleted account, and a request shows someone's machine.
      const stored = rows.some((row) => row.approverUserId === null)
        ? yield* addresses.storedDigests(userId)
        : [];
      return rows
        .filter((row) => row.approverUserId === userId || stored.includes(row.addressDigest))
        .map((row) => toClientRecord(row, now));
    },
  );

  const approve: HostRequests["Service"]["approve"] = Effect.fn("relay.host_requests.approve")(
    function* (input) {
      const row = yield* getOwned(input.userId, input.requestId);
      if (row.hostKeyThumbprint !== input.hostKeyThumbprint) {
        return yield* new HostRequestInvalid({ reason: "key_mismatch" });
      }
      const now = yield* DateTime.now;
      const nowText = DateTime.formatIso(now);
      // An approval gets a full lifetime of its own, so a host that is offline for a while still links.
      const approved = yield* store.transition({
        requestId: row.requestId,
        from: ["pending"],
        to: "approved",
        now: nowText,
        match: { hostKeyThumbprint: input.hostKeyThumbprint },
        set: {
          approverUserId: input.userId,
          decidedAt: nowText,
          expiresAt: DateTime.formatIso(DateTime.add(now, REQUEST_LIFETIME)),
        },
      });
      if (approved === null) return yield* conflict(yield* getOwned(input.userId, row.requestId));
      return toClientRecord(approved, nowText);
    },
  );

  const reject: HostRequests["Service"]["reject"] = Effect.fn("relay.host_requests.reject")(
    function* (input) {
      const row = yield* getOwned(input.userId, input.requestId);
      const now = yield* nowIso;
      // Rejecting an approval that has not been claimed yet takes it back.
      const rejected = yield* store.transition({
        requestId: row.requestId,
        from: row.approverUserId === input.userId ? ACTIVE : ["pending"],
        to: "rejected",
        now,
        set: { decidedAt: now },
      });
      if (rejected === null) return yield* conflict(yield* getOwned(input.userId, row.requestId));
      return toClientRecord(rejected, now);
    },
  );

  const pruneExpired = DateTime.now.pipe(
    Effect.flatMap((now) =>
      store.deleteExpiredBefore(DateTime.formatIso(DateTime.subtract(now, RETENTION_AFTER_EXPIRY))),
    ),
    Effect.withSpan("relay.host_requests.prune_expired"),
  );

  return HostRequests.of({ create, poll, cancel, link, list, approve, reject, pruneExpired });
});

export const layer = Layer.effect(HostRequests, make);
