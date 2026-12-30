import { hmac } from "@noble/hashes/hmac";
import { sha256 } from "@noble/hashes/sha2";
import {
  type RelayEnvironmentLinkResponse,
  RelayEnvironmentLinkProofPayload,
  type RelayHostRequest,
  RelayHostRequestActionProofPayload,
  RelayHostRequestCreateProofPayload,
  type RelayHostRequestHostView,
  RelayHostRequestInvalidReason,
  RelayHostRequestStatus,
} from "@t3tools/contracts/relay";
import type { CabriCodeSignInFacts } from "@t3tools/contracts/cabricodeCloud";
import { hostKeyThumbprint, hostRequestAddressDigest } from "@t3tools/shared/hostRequest";
import {
  decodeRelayJwt,
  RELAY_HOST_REQUEST_TYP,
  RELAY_LINK_PROOF_TYP,
  verifyRelayJwt,
} from "@t3tools/shared/relayJwt";
import {
  and,
  asc,
  desc,
  eq,
  gt,
  inArray,
  lt,
  lte,
  notInArray,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import * as Arr from "effect/Array";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import { type AuditHeaders, recordAudit } from "../auth/audit.ts";
import * as DpopProofs from "../auth/DpopProofs.ts";
import * as IdentityProvider from "../auth/IdentityProvider.ts";
import { findRefusingOrgs, keptSignInOf, OrgPolicyRefused } from "../auth/orgAccessPolicy.ts";
import * as RelayTokens from "../auth/RelayTokens.ts";
import { clientNetwork } from "../clientNetwork.ts";
import * as CloudConfig from "../config.ts";
import * as CloudDb from "../db.ts";
import { organization } from "../persistence/auth-schema.ts";
import { hostRequests } from "../persistence/schema.ts";
import { enforceRateLimit, networkSubject } from "../rateLimits.ts";
import * as EnvironmentLinker from "./EnvironmentLinker.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";

/** Pending requests and unclaimed approvals expire after this; proofs stay at five minutes. */
const REQUEST_LIFETIME = { days: 7 } as const;
const RETENTION_AFTER_EXPIRY = { days: 7 } as const;
const MAX_PENDING_PER_ADDRESS = 10;
const MAX_PER_NETWORK_DAY = 5;
const PROOF_MAX_AGE_SECONDS = 5 * 60;
/** `verifyRelayJwt` accepts proofs this long after they expire. */
const PROOF_CLOCK_TOLERANCE_SECONDS = 60;
/** Per client address, each minute. */
const CREATE_LIMIT = 20;
const ACTIVE = ["pending", "approved"] as const satisfies ReadonlyArray<RelayHostRequestStatus>;
const ADDRESS_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u;

type HostRequestRow = typeof hostRequests.$inferSelect;

function sanitizeReported(reported: HostRequestRow["reported"]) {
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
  { retryAfterSeconds: Schema.Int },
) {
  override get message(): string {
    return "Too many host requests. Try again later.";
  }
}

export type HostRequestError =
  | HostRequestInvalid
  | HostRequestNotFound
  | HostRequestConflict
  | HostRequestRateLimited
  | CloudDb.CloudDbError;

/** Requests from machines nobody signed in on, which the owner of an address approves. */
export class HostRequests extends Context.Service<
  HostRequests,
  {
    readonly create: (input: {
      readonly clientIp: string;
      readonly proof: string;
    }) => Effect.Effect<RelayHostRequestHostView, HostRequestError>;
    readonly poll: (input: {
      readonly requestId: string;
      readonly proof: string;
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
      readonly headers: AuditHeaders;
    }) => Effect.Effect<
      Omit<RelayEnvironmentLinkResponse, "relayIssuer" | "cloudMintPublicKey" | "ok">,
      HostRequestError | EnvironmentLinker.EnvironmentLinkError
    >;
    readonly list: (
      userId: string,
    ) => Effect.Effect<ReadonlyArray<RelayHostRequest>, HostRequestError>;
    readonly approve: (input: {
      readonly userId: string;
      readonly signIn: CabriCodeSignInFacts;
      readonly requestId: string;
      readonly hostKeyThumbprint: string;
      readonly headers: AuditHeaders;
    }) => Effect.Effect<RelayHostRequest, HostRequestError | OrgPolicyRefused>;
    readonly reject: (input: {
      readonly userId: string;
      readonly requestId: string;
      readonly headers: AuditHeaders;
    }) => Effect.Effect<RelayHostRequest, HostRequestError>;
    readonly pruneExpired: Effect.Effect<void, CloudDb.CloudDbError>;
  }
>()("@cabricode/cloud/environments/HostRequests") {}

/** Applied on read, so nothing acts on a request after its time even before the prune runs. */
const effectiveStatus = (row: HostRequestRow, now: Date): RelayHostRequestStatus =>
  (row.status === "pending" || row.status === "approved") && row.expiresAt <= now
    ? "expired"
    : row.status;

const toClientRecord = (row: HostRequestRow, now: Date): RelayHostRequest => ({
  requestId: row.requestId,
  status: effectiveStatus(row, now),
  environmentId: row.environmentId as RelayHostRequest["environmentId"],
  environmentPublicKey: row.environmentPublicKey,
  hostKeyThumbprint: row.hostKeyThumbprint,
  managedTunnelsEnabled: row.managedTunnelsEnabled,
  reported: sanitizeReported(row.reported),
  observed: null,
  createdAt: row.createdAt.toISOString(),
  lastSeenAt: row.lastSeenAt.toISOString(),
  expiresAt: row.expiresAt.toISOString(),
  decidedAt: row.decidedAt?.toISOString() ?? null,
});

const hostView = (
  row: HostRequestRow,
  now: Date,
  challenge: string | null = null,
): RelayHostRequestHostView => ({
  requestId: row.requestId,
  status: effectiveStatus(row, now),
  expiresAt: row.expiresAt.toISOString(),
  challenge,
});

const challengeRequest = (row: HostRequestRow) => ({
  notificationsEnabled: true,
  liveActivitiesEnabled: true,
  managedTunnelsEnabled: row.managedTunnelsEnabled,
});

const invalidProof = (cause?: unknown) =>
  new HostRequestInvalid({ reason: "invalid_proof", cause });
const decodeCreatePayload = Schema.decodeUnknownEffect(RelayHostRequestCreateProofPayload);
const decodeLinkPayload = Schema.decodeUnknownEffect(RelayEnvironmentLinkProofPayload);

const t = hostRequests;

/**
 * Reuses the key's identical live request. Otherwise it cancels the key's other active requests
 * and inserts `row`, or returns null when the network has no budget left.
 */
const storeRequest = async (tx: CloudDb.CloudDatabase, row: HostRequestRow, windowStart: Date) => {
  const now = row.createdAt;
  const forKey = and(
    eq(t.environmentId, row.environmentId),
    eq(t.hostKeyThumbprint, row.hostKeyThumbprint),
    inArray(t.status, [...ACTIVE]),
  );
  // Serialize the recipient's quota and the key's retries, in that order.
  await tx.execute(sql`select pg_advisory_xact_lock(1, hashtext(${row.addressDigest}))`);
  await tx.execute(
    sql`select pg_advisory_xact_lock(2, hashtext(${`${row.environmentId}:${row.hostKeyThumbprint}`}))`,
  );
  const pendingForAddress = and(
    eq(t.addressDigest, row.addressDigest),
    eq(t.status, "pending"),
    gt(t.expiresAt, now),
  );
  // Two keys can swap recipients. Lock both sets in the same order before changing either one,
  // including expired rows still covered by the active-key index.
  await tx
    .select({ requestId: t.requestId })
    .from(t)
    .where(or(forKey, pendingForAddress))
    .orderBy(asc(t.requestId))
    .for("update");
  await tx
    .update(t)
    .set({ status: "expired" })
    .where(and(forKey, lte(t.expiresAt, now)));
  const [current] = await tx.select().from(t).where(forKey).limit(1);
  if (
    current &&
    current.addressDigest === row.addressDigest &&
    current.managedTunnelsEnabled === row.managedTunnelsEnabled
  ) {
    const [reused] = await tx
      .update(t)
      .set({ lastSeenAt: now })
      .where(eq(t.requestId, current.requestId))
      .returning();
    return reused!;
  }
  const recent = await tx
    .select({ requestId: t.requestId })
    .from(t)
    .where(
      and(
        eq(t.addressDigest, row.addressDigest),
        eq(t.networkDigest, row.networkDigest),
        gt(t.createdAt, windowStart),
        notInArray(t.status, ["approved", "linked"]),
      ),
    )
    .limit(MAX_PER_NETWORK_DAY);
  if (recent.length >= MAX_PER_NETWORK_DAY) return null;
  // The key owner could cancel these anyway; a new address or capability replaces them.
  await tx.update(t).set({ status: "cancelled", decidedAt: now }).where(forKey);
  const pending = await tx
    .select({ requestId: t.requestId, networkDigest: t.networkDigest })
    .from(t)
    .where(pendingForAddress)
    .orderBy(asc(t.createdAt), asc(t.requestId));
  if (pending.length >= MAX_PENDING_PER_ADDRESS) {
    // The busiest network loses its oldest request, so a flood cannot push out someone else's.
    const groups = Arr.groupBy(pending, (request) => request.networkDigest);
    const largest = Object.values(groups).reduce((best, group) =>
      group.length > best.length ? group : best,
    );
    const own = groups[row.networkDigest];
    // Count the arrival and break ties against the sender.
    const victim = own && own.length + 1 >= largest.length ? own[0] : largest[0];
    await tx
      .update(t)
      .set({ status: "expired", expiresAt: now, decidedAt: now })
      .where(eq(t.requestId, victim.requestId));
  }
  const [created] = await tx.insert(t).values(row).returning();
  return created!;
};

export const layer = Layer.effect(
  HostRequests,
  Effect.gen(function* () {
    const db = yield* CloudDb.CloudDb;
    const identity = yield* IdentityProvider.IdentityProvider;
    const proofs = yield* DpopProofs.DpopProofs;
    const relayTokens = yield* RelayTokens.RelayTokens;
    const linker = yield* EnvironmentLinker.EnvironmentLinker;
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    const config = yield* CloudConfig.CloudConfig;
    const signature = yield* Signature.Signature;
    const random = yield* SecureRandom.SecureRandom;
    const audience = config.publicOrigin;
    const dateNow = DateTime.now.pipe(Effect.map(DateTime.toDateUtc));

    const get = Effect.fn("HostRequests.get")(function* (requestId: string) {
      const [row] = yield* db.run("get-host-request", (tx) =>
        tx.select().from(t).where(eq(t.requestId, requestId)).limit(1),
      );
      return row ?? (yield* new HostRequestNotFound({}));
    });

    /**
     * Every state change is this one conditional update, so concurrent decisions cannot both win.
     * Fails with the status the row has now when it did not apply.
     */
    const transition = Effect.fn("HostRequests.transition")(function* (input: {
      readonly requestId: string;
      readonly from: ReadonlyArray<RelayHostRequestStatus>;
      readonly to: RelayHostRequestStatus;
      readonly now: Date;
      readonly match?: SQL | undefined;
      readonly set?: Partial<
        Pick<
          HostRequestRow,
          "approverUserId" | "approverSignedInAt" | "approverAuthMethod" | "decidedAt" | "expiresAt"
        >
      >;
      /** The person who decided, for the audit log. */
      readonly decidedBy?: { readonly userId: string; readonly headers: AuditHeaders };
    }) {
      const row = yield* db.transaction("move-host-request", async (tx) => {
        const [moved] = await tx
          .update(t)
          .set({ ...input.set, status: input.to })
          .where(
            and(
              eq(t.requestId, input.requestId),
              inArray(t.status, [...input.from]),
              gt(t.expiresAt, input.now),
              input.match,
            ),
          )
          .returning();
        if (moved && input.decidedBy) {
          await recordAudit(tx, {
            action: `host_request.${input.to}`,
            actorUserId: input.decidedBy.userId,
            targetType: "host_request",
            targetId: moved.requestId,
            metadata: {
              environmentId: moved.environmentId,
              hostKeyThumbprint: moved.hostKeyThumbprint,
            },
            headers: input.decidedBy.headers,
          });
        }
        return moved;
      });
      if (row) return row;
      return yield* new HostRequestConflict({
        status: effectiveStatus(yield* get(input.requestId), input.now),
      });
    });

    /** Verifies a proof `publicKey` signed for `environmentId` and spends its `jti` once. */
    const verifyHostProof = Effect.fn("HostRequests.verifyHostProof")(function* <
      A extends { jti: string; iat: number; exp: number; sub: string; environmentId: string },
    >(
      schema: Schema.ConstraintDecoder<A>,
      token: string,
      publicKey: string,
      environmentId: string,
    ) {
      const thumbprint = hostKeyThumbprint(publicKey);
      if (thumbprint === null) return yield* invalidProof();
      const verified = yield* verifyRelayJwt(schema, {
        publicKey,
        token,
        typ: RELAY_HOST_REQUEST_TYP,
        issuer: `t3-env:${environmentId}`,
        audience,
        maxTokenAge: `${PROOF_MAX_AGE_SECONDS} seconds`,
      }).pipe(Effect.provideService(Signature.Signature, signature), Effect.mapError(invalidProof));
      if (verified.sub !== environmentId || verified.environmentId !== environmentId) {
        return yield* invalidProof();
      }
      const unused = yield* proofs.consume({
        thumbprint: `host-request:${thumbprint}`,
        jti: verified.jti,
        iat: verified.iat,
        // The whole time the proof is accepted, and no longer, even with a far-future `exp`.
        expiresAtEpochSeconds:
          Math.min(verified.exp, verified.iat + PROOF_MAX_AGE_SECONDS) +
          PROOF_CLOCK_TOLERANCE_SECONDS +
          1,
      });
      if (!unused) return yield* invalidProof();
      return { ...verified, thumbprint };
    });

    /** Loads a request and checks a host's proof against the key that created it. */
    const authorizeHost = Effect.fn("HostRequests.authorizeHost")(function* (
      { requestId, proof }: { readonly requestId: string; readonly proof: string },
      action: "poll" | "cancel",
    ) {
      const row = yield* get(requestId);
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

    const digestsOf = (userId: string) =>
      identity
        .getVerifiedEmails(userId)
        .pipe(Effect.map((emails) => emails.map(hostRequestAddressDigest)));

    /** Requests sent to one of the user's verified addresses. Everything else is not found. */
    const getOwned = Effect.fn("HostRequests.getOwned")(function* (
      userId: string,
      requestId: string,
    ) {
      const row = yield* get(requestId);
      if (!(yield* digestsOf(userId)).includes(row.addressDigest)) {
        return yield* new HostRequestNotFound({});
      }
      return row;
    });

    return HostRequests.of({
      create: Effect.fn("HostRequests.create")(function* (input) {
        // Before any proof is verified or stored.
        yield* enforceRateLimit(
          db,
          {
            bucket: "host-request",
            subject: networkSubject(config, input.clientIp),
            max: CREATE_LIMIT,
            windowSeconds: 60,
          },
          "Too many host requests. Try again later.",
        ).pipe(
          Effect.catchTags({
            CabriCodeRateLimitError: ({ retryAfterSeconds }) =>
              Effect.fail(new HostRequestRateLimited({ retryAfterSeconds })),
          }),
        );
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
        const createdAt = yield* DateTime.now;
        const now = DateTime.toDateUtc(createdAt);
        const addressDigest = hostRequestAddressDigest(payload.address);
        const encoder = new TextEncoder();
        const row: HostRequestRow = {
          requestId: `hr_${Base64Url.encode(yield* random.randomBytes(16).pipe(Effect.orDie))}`,
          environmentId: payload.environmentId,
          environmentPublicKey: payload.environmentPublicKey,
          hostKeyThumbprint: payload.thumbprint,
          addressDigest,
          // Keyed, so the database alone does not reveal where a request came from.
          networkDigest: Base64Url.encode(
            hmac(
              sha256,
              encoder.encode(Redacted.value(config.authSecret)),
              encoder.encode(
                `cabricode-host-request-network-v1:${addressDigest}:${clientNetwork(input.clientIp)}`,
              ),
            ),
          ),
          managedTunnelsEnabled: payload.managedTunnelsEnabled,
          reported: sanitizeReported(payload.reported),
          status: "pending",
          approverUserId: null,
          approverSignedInAt: null,
          approverAuthMethod: null,
          createdAt: now,
          lastSeenAt: now,
          expiresAt: DateTime.toDateUtc(DateTime.add(createdAt, REQUEST_LIFETIME)),
          decidedAt: null,
        };
        const dayAgo = DateTime.toDateUtc(DateTime.subtract(createdAt, { hours: 24 }));
        const stored = yield* db.transaction("create-host-request", (tx) =>
          storeRequest(tx, row, dayAgo),
        );
        if (stored === null) return yield* new HostRequestRateLimited({ retryAfterSeconds: 60 });
        return hostView(stored, now);
      }),

      poll: Effect.fn("HostRequests.poll")(function* (input) {
        const row = yield* authorizeHost(input, "poll");
        const now = yield* dateNow;
        yield* db.run("touch-host-request", (tx) =>
          tx.update(t).set({ lastSeenAt: now }).where(eq(t.requestId, row.requestId)),
        );
        // Only a live, unclaimed approval yields a challenge. `linked` never does.
        if (effectiveStatus(row, now) !== "approved" || row.approverUserId === null) {
          return hostView(row, now);
        }
        const issuedAtEpochSeconds = Math.floor(now.getTime() / 1_000);
        const challenge = yield* relayTokens
          .issueLinkChallenge({
            userId: row.approverUserId,
            request: challengeRequest(row),
            jti: yield* random.uuidV4().pipe(Effect.orDie),
            issuedAtEpochSeconds,
            expiresAtEpochSeconds: issuedAtEpochSeconds + 5 * 60,
          })
          .pipe(Effect.orDie);
        return hostView(row, now, challenge);
      }),

      cancel: Effect.fn("HostRequests.cancel")(function* (input) {
        const found = yield* authorizeHost(input, "cancel");
        const now = yield* dateNow;
        // Canceling what is already decided only reports how it was.
        const row = yield* transition({
          requestId: found.requestId,
          from: ACTIVE,
          to: "cancelled",
          now,
          set: { decidedAt: now },
        }).pipe(Effect.catchTags({ HostRequestConflict: () => get(found.requestId) }));
        return hostView(row, now);
      }),

      link: Effect.fn("HostRequests.link")(function* (input) {
        const row = yield* get(input.requestId);
        const now = yield* dateNow;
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
        }).pipe(
          Effect.provideService(Signature.Signature, signature),
          Effect.mapError(invalidProof),
        );
        const challenge = yield* relayTokens.verifyLinkChallenge({
          token: verified.challenge,
          userId: approverUserId,
          request: challengeRequest(row),
        });
        if (challenge === null) return yield* invalidProof();
        yield* transition({
          requestId: row.requestId,
          from: ["approved"],
          to: "linked",
          now,
          match: eq(t.approverUserId, approverUserId),
        });
        const result = yield* linker.link({
          userId: approverUserId,
          // The machine finishes this without the approver's session.
          activeOrganizationId: null,
          signIn: keptSignInOf({
            createdAt: row.approverSignedInAt,
            authMethod: row.approverAuthMethod,
          }),
          headers: input.headers,
          request: { proof: input.proof, ...challengeRequest(row) },
        });
        return { cloudUserId: approverUserId, ...result };
      }),

      list: Effect.fn("HostRequests.list")(function* (userId) {
        const now = yield* dateNow;
        const digests = yield* digestsOf(userId);
        if (digests.length === 0) return [];
        const rows = yield* db.run("list-host-requests", (tx) =>
          tx
            .select()
            .from(t)
            .where(
              and(
                inArray(t.addressDigest, digests),
                inArray(t.status, [...ACTIVE]),
                gt(t.expiresAt, now),
              ),
            )
            .orderBy(desc(t.createdAt))
            .limit(100),
        );
        return rows.map((row) => toClientRecord(row, now));
      }),

      approve: Effect.fn("HostRequests.approve")(function* (input) {
        const row = yield* getOwned(input.userId, input.requestId);
        if (row.hostKeyThumbprint !== input.hostKeyThumbprint) {
          return yield* new HostRequestInvalid({ reason: "key_mismatch" });
        }
        const { userId, signIn } = input;
        // Where the machine will link. That asks again, as its owner may have moved by then.
        const linkingOrgId = yield* links.findLinkingOrg({ userId, activeOrganizationId: null });
        if (linkingOrgId === null) {
          return yield* new OrgPolicyRefused({ code: "LINKING_ORG_REQUIRED" });
        }
        const orgId =
          (yield* links.getForUser({ userId, environmentId: row.environmentId }))?.orgId ??
          linkingOrgId;
        const [refusing] = yield* db.run("find-refusing-orgs", (tx) =>
          findRefusingOrgs(tx, userId, signIn, eq(organization.id, orgId)),
        );
        if (refusing) return yield* new OrgPolicyRefused({ code: refusing.code });
        const now = yield* DateTime.now;
        const decidedAt = DateTime.toDateUtc(now);
        const approved = yield* transition({
          requestId: row.requestId,
          from: ["pending"],
          to: "approved",
          now: decidedAt,
          decidedBy: input,
          set: {
            approverUserId: userId,
            approverSignedInAt: signIn.at,
            approverAuthMethod: signIn.method,
            decidedAt,
            // A full lifetime of its own, so a host that is offline for a while still links.
            expiresAt: DateTime.toDateUtc(DateTime.add(now, REQUEST_LIFETIME)),
          },
        });
        return toClientRecord(approved, decidedAt);
      }),

      reject: Effect.fn("HostRequests.reject")(function* (input) {
        const row = yield* getOwned(input.userId, input.requestId);
        const now = yield* dateNow;
        // Rejecting an approval that has not been claimed yet takes it back.
        const rejected = yield* transition({
          requestId: row.requestId,
          from: ACTIVE,
          to: "rejected",
          now,
          decidedBy: input,
          set: { decidedAt: now },
        });
        return toClientRecord(rejected, now);
      }),

      pruneExpired: Effect.gen(function* () {
        const cutoff = DateTime.toDateUtc(
          DateTime.subtract(yield* DateTime.now, RETENTION_AFTER_EXPIRY),
        );
        yield* db.run("prune-host-requests", (tx) => tx.delete(t).where(lt(t.expiresAt, cutoff)));
      }).pipe(Effect.withSpan("HostRequests.pruneExpired")),
    });
  }),
);
