import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { TrimmedNonEmptyString } from "@t3tools/contracts";
import { sandboxEnvironmentIdForUser } from "@t3tools/shared/sandboxEnvironmentId";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

import { RelaySandboxEnsureDeadLetterQueue, RelaySandboxEnsureQueue } from "../queues.ts";
import * as EnvironmentLinks from "./EnvironmentLinks.ts";
import * as RelaySandboxes from "./RelaySandboxes.ts";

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

/**
 * The app's own ensure for an account with no link yet, run ahead of its first launch. Unlike the
 * app's ensure it waits on the wake Worker, so a failure goes back to the queue. A second ensure
 * that runs meanwhile links the same sandbox again with its own grant, which changes nothing.
 */
const ensure = Effect.fn("relay.sandbox_ensure_queue.ensure")(function* (body: unknown) {
  const { userId, orgId } = yield* decodeJob(body);
  const environmentId = sandboxEnvironmentIdForUser(userId);
  yield* Effect.annotateCurrentSpan({ "relay.user_id": userId, "relay.org_id": orgId });
  const links = yield* EnvironmentLinks.EnvironmentLinks;
  if ((yield* links.getForUser({ userId, environmentId })) !== null) return "linked";
  // A job can wait in the queue for days; an account with a deletion record is no new account.
  if (yield* RelaySandboxes.hasPendingDeletion(userId)) return "deleted";
  const sandboxes = yield* RelaySandboxes.SandboxClient;
  const linkGrant = yield* RelaySandboxes.issueSandboxLinkGrant(userId, orgId);
  return (yield* sandboxes.ensureSandbox({ userId, orgId, linked: false, linkGrant })).status;
});

export const processMessage = Effect.fn("relay.sandbox_ensure_queue.process_message")(function* (
  message: Cloudflare.Queues.Message<unknown>,
) {
  yield* ensure(message.body).pipe(
    Effect.matchEffect({
      onFailure: Effect.fnUntraced(function* (error) {
        // Cloudflare keeps the first ack/retry decision; decide before Alchemy acknowledges the batch.
        // A body that fails to decode never will; acknowledge it to discard it.
        if (error._tag === "SchemaError") message.ack();
        else message.retry();
        yield* Effect.logWarning("Sandbox ensure failed", {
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

type ConsumerServices = Effect.Services<ReturnType<typeof processMessage>>;

/**
 * The queue sender and its consumer. Without `RELAY_SANDBOX_WAKE_STACK` it gives `layerNoop` and
 * declares no queue.
 */
export const make = Effect.fnUntraced(function* (runtimeContext: Alchemy.BaseRuntimeContext) {
  const stack = yield* Config.option(Config.NonEmptyString("RELAY_SANDBOX_WAKE_STACK"));
  if (Option.isNone(stack)) {
    return {
      layer: layerNoop,
      consume: <E, R>(_services: Layer.Layer<ConsumerServices, E, R>) => Effect.void,
    };
  }
  const queue = yield* RelaySandboxEnsureQueue;
  const deadLetterQueue = yield* RelaySandboxEnsureDeadLetterQueue;
  const sender = yield* Cloudflare.Queues.WriteQueue(queue);
  const layer = Layer.succeed(SandboxEnsureQueue, {
    send: Effect.fn("SandboxEnsureQueue.send")(
      function* (job) {
        return yield* sender.send(job);
      },
      Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
    ),
  });
  const consume = <E, R>(services: Layer.Layer<ConsumerServices, E, R>) =>
    Cloudflare.Queues.consumeQueueMessages<unknown>(
      queue,
      {
        batchSize: 10,
        maxRetries: 5,
        maxWaitTime: "1 second",
        retryDelay: "30 seconds",
        deadLetterQueue,
      },
      (stream) =>
        stream.pipe(
          Stream.withSpan("relay.sandbox_ensure_queue.process_batch"),
          // Each ensure can wait up to a minute, so one slow sandbox must not hold the batch.
          Stream.mapEffect(processMessage, { concurrency: "unbounded" }),
          Stream.runDrain,
          Effect.provide(services),
        ),
    );
  return { layer, consume };
});
