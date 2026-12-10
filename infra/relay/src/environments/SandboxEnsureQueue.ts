import type * as Cloudflare from "@alchemy.run/cloudflare";
import { TrimmedNonEmptyString } from "@t3tools/contracts";
import { decodeRelayJwt } from "@t3tools/shared/relayJwt";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import { eq } from "drizzle-orm";

import * as RelayTokens from "../auth/RelayTokens.ts";
import * as RelayDb from "../db.ts";
import { relayAccountDeletions } from "../persistence/schema.ts";
import * as EnvironmentLinker from "./EnvironmentLinker.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";
import * as EnvironmentWakeClient from "./EnvironmentWakeClient.ts";
import * as RelayPolicyProxy from "./RelayPolicyProxy.ts";
import * as SandboxWake from "./SandboxWake.ts";

export const SandboxEnsureJob = Schema.Struct({
  userId: TrimmedNonEmptyString,
  orgId: TrimmedNonEmptyString,
});
export type SandboxEnsureJob = typeof SandboxEnsureJob.Type;
const decodeJob = Schema.decodeUnknownEffect(SandboxEnsureJob);

/**
 * Queues the creation of a new account's sandbox. A no-op on relays that bind no sandbox wake
 * Worker (`RELAY_SANDBOX_WAKE_STACK`).
 */
export class SandboxEnsureQueue extends Context.Service<
  SandboxEnsureQueue,
  {
    readonly send: (job: SandboxEnsureJob) => Effect.Effect<void, Cloudflare.Queues.SendError>;
  }
>()("t3code-relay/environments/SandboxEnsureQueue") {}

export const layerNoop = Layer.succeed(SandboxEnsureQueue, {
  send: Effect.fn("SandboxEnsureQueue.send")(() => Effect.void),
});

const decodeClerkCreatedUser = Schema.decodeUnknownEffect(
  Schema.Struct({
    id: Schema.String.check(Schema.isNonEmpty()),
    organization_memberships: Schema.optional(
      Schema.Array(
        Schema.Struct({
          organization: Schema.Struct({
            id: Schema.String.check(Schema.isNonEmpty()),
          }),
        }),
      ),
    ),
  }),
);

/** Creates a new account's sandbox before its first launch, where the relay runs sandboxes. */
export const handleUserCreated = Effect.fn("relay.sandbox_ensure.user_created")(function* (
  data: unknown,
) {
  const ensures = yield* SandboxEnsureQueue;
  const user = yield* decodeClerkCreatedUser(data).pipe(Effect.option);
  if (user._tag === "None") {
    return HttpServerResponse.empty({ status: 400 });
  }
  const orgId = user.value.organization_memberships?.[0]?.organization.id;
  if (orgId === undefined) {
    // Users created before accepting an organization invite have no org yet; skip proactive
    // pre-provisioning and let on-demand POST /v1/sandbox/ensure run once they join an org.
    yield* Effect.logDebug("Skipping sandbox pre-provisioning for user without an organization", {
      userId: user.value.id,
    });
    return HttpServerResponse.empty({ status: 200 });
  }
  // Clerk retries only if queueing fails; the app's own ensure stays the fallback.
  return yield* ensures.send({ userId: user.value.id, orgId }).pipe(
    Effect.as(HttpServerResponse.empty({ status: 200 })),
    Effect.catch((error) =>
      Effect.logError("Could not queue a new account's sandbox", { cause: error }).pipe(
        Effect.as(HttpServerResponse.empty({ status: 500 })),
      ),
    ),
  );
});

const hasPendingDeletion = Effect.fn("relay.sandbox_ensure.has_pending_deletion")(function* (
  userId: string,
) {
  const deletions = yield* (yield* RelayDb.RelayDb)
    .select({ userId: relayAccountDeletions.userId })
    .from(relayAccountDeletions)
    .where(eq(relayAccountDeletions.userId, userId))
    .limit(1)
    .pipe(
      Effect.mapError(
        (cause) =>
          new EnvironmentWakeClient.SandboxEnsureError({ reason: "deletion_lookup_failed", cause }),
      ),
    );
  return deletions.length > 0;
});

/** How long a sandbox has to redeem its grant: the ensure that issues it waits on the redemption. */
const SANDBOX_LINK_GRANT_TTL_SECONDS = 5 * 60;

/**
 * Ensures an unlinked account's sandbox and links it. Routed through the per-account
 * `SandboxWake` Durable Object so concurrent sign-ins, tabs and queue jobs share one in-flight
 * ensure and cannot mint overlapping grants that overwrite tunnel credentials mid-link.
 */
export const ensureUnlinkedSandbox = Effect.fn("relay.sandbox_ensure.ensure_unlinked")(function* (
  userId: string,
  orgId: string,
) {
  const relayTokens = yield* RelayTokens.RelayTokens;
  const random = yield* SecureRandom.SecureRandom;
  const now = Math.floor((yield* DateTime.now).epochMilliseconds / 1_000);
  const linkGrant = yield* relayTokens.issueLinkChallenge({
    userId,
    environmentId: sandboxEnvironmentIdForUser(userId),
    request: {
      notificationsEnabled: true,
      liveActivitiesEnabled: true,
      managedTunnelsEnabled: true,
    },
    jti: yield* random.uuidV4(),
    issuedAtEpochSeconds: now,
    expiresAtEpochSeconds: now + SANDBOX_LINK_GRANT_TTL_SECONDS,
  });
  const wake = yield* SandboxWake.SandboxWake;
  return yield* wake.ensureUnlinked({ userId, orgId, linkGrant });
});

/** The home screen asks again every few seconds while the answer is `starting`. */
const ENSURE_WAKE_WAIT = Duration.seconds(5);

/**
 * The app's ensure for the signed-in account: wakes its linked sandbox, or creates and links one.
 * Only the caller's own account id reaches the wake Worker, so no caller reaches another's sandbox.
 * Refuses accounts with a pending deletion so a still-valid JWT cannot recreate a deleted sandbox.
 */
export const ensureForAccount = Effect.fn("relay.sandbox_ensure.ensure_for_account")(
  function* (input: { readonly userId: string; readonly orgId?: string | undefined }) {
    const { userId, orgId } = input;
    if (yield* hasPendingDeletion(userId)) {
      return { status: "unavailable" as const };
    }
    const environmentId = sandboxEnvironmentIdForUser(userId);
    const links = yield* EnvironmentLinks.EnvironmentLinks;
    const link = yield* links.getForUser({ userId, environmentId });
    if (link === null) {
      if (orgId === undefined) {
        return yield* new EnvironmentWakeClient.SandboxEnsureError({ reason: "org_required" });
      }
      return yield* ensureUnlinkedSandbox(userId, orgId);
    }
    const wake = yield* SandboxWake.SandboxWake;
    if (orgId !== undefined) {
      if (wake.setSelectedOrgId !== undefined) {
        yield* wake.setSelectedOrgId(userId, orgId);
      }
      const policyProxy = yield* Effect.serviceOption(RelayPolicyProxy.RelayPolicyProxy);
      if (Option.isSome(policyProxy)) {
        yield* policyProxy.value.invalidate(userId);
      }
    }
    const readiness = yield* wake.awaitReady(
      { userId, environmentId, httpBaseUrl: link.endpoint.httpBaseUrl },
      ENSURE_WAKE_WAIT,
    );
    if (readiness.status === "failed") {
      return yield* new EnvironmentWakeClient.SandboxEnsureError({ reason: readiness.reason });
    }
    return { status: readiness.status, environmentId };
  },
);

/**
 * The account a link proof's grant names, read without verifying anything: `EnvironmentLinker.link`
 * verifies the proof and the grant for that account, binds the grant to its environment and spends
 * it. A challenge without an `environmentId` is no grant, so it never links without a bearer.
 */
export const linkGrantAccount = Effect.fn("relay.sandbox_link_grant.account")(function* (
  proof: string,
) {
  const challenge = Option.getOrUndefined(
    yield* decodeRelayJwt(proof).pipe(Effect.option),
  )?.challenge;
  const grant =
    typeof challenge === "string"
      ? Option.getOrUndefined(yield* decodeRelayJwt(challenge).pipe(Effect.option))
      : undefined;
  const userId = grant?.sub;
  if (typeof userId !== "string" || typeof grant?.environmentId !== "string") {
    return yield* new EnvironmentLinker.EnvironmentLinkProofInvalid({
      userId: "unknown",
      environmentId: "unknown",
      reason: "challenge_invalid",
      stage: "verify_challenge",
    });
  }
  return userId;
});

/**
 * The app's own ensure for an account with no link yet, run ahead of its first launch. A second
 * ensure that runs meanwhile links the same sandbox again with its own grant, which changes nothing.
 */
const ensure = Effect.fn("relay.sandbox_ensure_queue.ensure")(function* (body: unknown) {
  const { userId, orgId } = yield* decodeJob(body);
  const environmentId = sandboxEnvironmentIdForUser(userId);
  yield* Effect.annotateCurrentSpan({ "relay.user_id": userId, "relay.org_id": orgId });
  const links = yield* EnvironmentLinks.EnvironmentLinks;
  if ((yield* links.getForUser({ userId, environmentId })) !== null) return "linked";
  // A job can wait in the queue for days; an account with a deletion record is no new account.
  if (yield* hasPendingDeletion(userId)) return "deleted";
  return (yield* ensureUnlinkedSandbox(userId, orgId)).status;
});

export const processMessage = Effect.fn("relay.sandbox_ensure_queue.process_message")(function* (
  message: Cloudflare.Queues.Message<unknown>,
) {
  yield* ensure(message.body).pipe(
    Effect.matchCauseEffect({
      onFailure: Effect.fnUntraced(function* (cause) {
        // Cloudflare keeps the first ack/retry decision; decide before Alchemy acknowledges the batch.
        const failure = Cause.findErrorOption(cause);
        if (Option.isSome(failure)) {
          // A body that fails to decode never will; acknowledge it to discard it.
          if (failure.value._tag === "SchemaError") message.ack();
          else message.retry();
          yield* Effect.logWarning("Sandbox ensure failed", {
            messageId: message.id,
            errorTag: failure.value._tag,
          });
          return;
        }
        message.retry();
        const defect = Cause.squash(cause);
        yield* Effect.logError("Sandbox ensure crashed", {
          messageId: message.id,
          defectName: defect instanceof Error ? defect.name : typeof defect,
        });
      }),
      onSuccess: (outcome) =>
        Effect.sync(() => message.ack()).pipe(
          Effect.andThen(Effect.logInfo("Ensured a new account's sandbox", { outcome })),
        ),
    }),
  );
});
