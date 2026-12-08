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
 * The app's own ensure for an account with no link yet, run ahead of its first launch. Both build
 * the same request, so whichever runs second finds the sandbox and its pending link request.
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
  const sandboxes = yield* EnvironmentWakeClient.SandboxEnsureClient;
  return (yield* sandboxes.ensureSandbox({ userId, linked: false, email })).status;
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
