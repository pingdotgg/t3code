import type * as Cloudflare from "@alchemy.run/cloudflare";
import { TrimmedNonEmptyString } from "@t3tools/contracts";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as RelayTokens from "../auth/RelayTokens.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";
import * as EnvironmentWakeClient from "./EnvironmentWakeClient.ts";

export const SandboxEnsureJob = Schema.Struct({ userId: TrimmedNonEmptyString });
export type SandboxEnsureJob = typeof SandboxEnsureJob.Type;
const decodeJob = Schema.decodeUnknownEffect(SandboxEnsureJob);

/**
 * Queues the creation of a new account's sandbox. Present only on relays that bind a sandbox wake
 * Worker (`RELAY_SANDBOX_WAKE_STACK`).
 */
export class SandboxEnsureQueue extends Context.Service<
  SandboxEnsureQueue,
  {
    readonly send: (job: SandboxEnsureJob) => Effect.Effect<void, Cloudflare.Queues.SendError>;
  }
>()("t3code-relay/environments/SandboxEnsureQueue") {}

/** How long a sandbox has to redeem its grant: the ensure that issues it waits on the redemption. */
const SANDBOX_LINK_GRANT_TTL_SECONDS = 5 * 60;

/**
 * Ensures an unlinked account's sandbox and links it. The sandbox is the account's own, so the
 * relay hands it a single-use grant for its environment id and nobody is asked to approve it.
 */
export const ensureUnlinkedSandbox = Effect.fn("relay.sandbox_ensure.ensure_unlinked")(function* (
  userId: string,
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
  const sandboxes = yield* EnvironmentWakeClient.SandboxEnsureClient;
  return yield* sandboxes.ensureSandbox({ userId, linked: false, linkGrant });
});

/**
 * The app's own ensure for an account with no link yet, run ahead of its first launch. A second
 * ensure that runs meanwhile links the same sandbox again with its own grant, which changes nothing.
 */
const ensure = Effect.fn("relay.sandbox_ensure_queue.ensure")(function* (body: unknown) {
  const { userId } = yield* decodeJob(body);
  const environmentId = sandboxEnvironmentIdForUser(userId);
  yield* Effect.annotateCurrentSpan({ "relay.user_id": userId });
  const links = yield* EnvironmentLinks.EnvironmentLinks;
  if ((yield* links.getForUser({ userId, environmentId })) !== null) return "linked";
  return (yield* ensureUnlinkedSandbox(userId)).status;
});

export const processMessage = Effect.fn("relay.sandbox_ensure_queue.process_message")(function* (
  message: Cloudflare.Queues.Message<unknown>,
) {
  yield* ensure(message.body).pipe(
    Effect.matchEffect({
      onFailure: Effect.fnUntraced(function* (error) {
        // Cloudflare keeps the first ack/retry decision; decide before Alchemy acknowledges the batch.
        message.retry();
        yield* Effect.logWarning("Sandbox ensure failed; retrying message", {
          messageId: message.id,
          errorTag: error._tag,
        });
      }),
      onSuccess: (outcome) =>
        Effect.sync(() => message.ack()).pipe(
          Effect.andThen(Effect.logInfo("Ensured a new account's sandbox", { outcome })),
        ),
    }),
  );
});
