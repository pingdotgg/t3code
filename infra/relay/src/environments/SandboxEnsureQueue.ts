import type * as Cloudflare from "@alchemy.run/cloudflare";
import { TrimmedNonEmptyString } from "@t3tools/contracts";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import * as EnvironmentLinks from "./EnvironmentLinks.ts";
import * as EnvironmentWakeClient from "./EnvironmentWakeClient.ts";
import * as HostRequests from "./HostRequests.ts";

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

/**
 * Ensures an unlinked account's sandbox and approves the request it files to join the account.
 * The sandbox is the account's own, so nobody is asked to approve it; the sandbox's server then
 * links by itself. A request that can't be approved here is answered as is, for the account to
 * approve.
 */
export const ensureUnlinkedSandbox = Effect.fn("relay.sandbox_ensure.ensure_unlinked")(function* (
  userId: string,
  email: string,
) {
  const sandboxes = yield* EnvironmentWakeClient.SandboxEnsureClient;
  const result = yield* sandboxes.ensureSandbox({ userId, linked: false, email });
  if (result.status !== "needs_approval") return result;
  const hostRequests = yield* HostRequests.HostRequests;
  return yield* Effect.gen(function* () {
    // The request id comes from the sandbox itself; the environment check keeps any other host's
    // request for this address waiting for the account.
    const own = (yield* hostRequests.list(userId)).find(
      (request) =>
        request.requestId === result.requestId &&
        request.environmentId === sandboxEnvironmentIdForUser(userId),
    );
    if (own === undefined) return result;
    // The sandbox reports its request pending until its server's next poll picks up an approval.
    if (own.status === "pending") {
      yield* hostRequests.approve({
        userId,
        requestId: own.requestId,
        hostKeyThumbprint: own.hostKeyThumbprint,
      });
    }
    return { status: "starting" as const, environmentId: result.environmentId };
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("Could not approve the sandbox's own link request", {
        errorTag: error._tag,
      }).pipe(Effect.as(result)),
    ),
  );
});

/**
 * The app's own ensure for an account with no link yet, run ahead of its first launch. Both run
 * `ensureUnlinkedSandbox`, so whichever runs second finds the sandbox and its approved request.
 */
const ensure = Effect.fn("relay.sandbox_ensure_queue.ensure")(function* (body: unknown) {
  const { userId } = yield* decodeJob(body);
  const environmentId = sandboxEnvironmentIdForUser(userId);
  yield* Effect.annotateCurrentSpan({ "relay.user_id": userId });
  const links = yield* EnvironmentLinks.EnvironmentLinks;
  if ((yield* links.getForUser({ userId, environmentId })) !== null) return "linked";
  const addresses = yield* HostRequests.AccountAddresses;
  const email = yield* addresses.verifiedAddress(userId);
  if (email === null) return "no_verified_address";
  return (yield* ensureUnlinkedSandbox(userId, email)).status;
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
