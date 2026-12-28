import type * as Cloudflare from "@alchemy.run/cloudflare";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as RelayConfiguration from "../Config.ts";
import * as CloudflareApiPause from "./CloudflareApiPause.ts";
import * as ManagedEndpointProvider from "./ManagedEndpointProvider.ts";

/** One expired tunnel the reaper found; the consumer re-checks it with Cloudflare before deleting. */
export const ReleaseJob = Schema.Struct({
  userId: Schema.String,
  environmentId: Schema.String,
  tunnelId: Schema.String,
  status: Schema.Literals(["down", "inactive"]),
  inactiveBefore: Schema.String,
  legacy: Schema.Boolean,
});
export type ReleaseJob = typeof ReleaseJob.Type;

export class ManagedEndpointReleaseQueueSender extends Context.Service<
  ManagedEndpointReleaseQueueSender,
  {
    readonly sendBatch: (
      jobs: ReadonlyArray<ReleaseJob>,
    ) => Effect.Effect<void, Cloudflare.Queues.SendError>;
  }
>()("t3code-relay/environments/ManagedEndpointReleaseQueue/ManagedEndpointReleaseQueueSender") {}

// A Worker invocation holds at most six connections, shared by Cloudflare API calls and Hyperdrive.
const RELEASE_CONCURRENCY = 4;
// Hosts share the Cloudflare limit and retry at most 5 minutes apart. Deletions wait out this long
// after a rate limit pause ends, so hosts get their tunnels back first.
const RATE_LIMIT_QUIET_PERIOD = Duration.minutes(10);
// A 429 pauses every Cloudflare call for up to two minutes; a retry inside the pause is refused
// and spends one of the message's retries.
const RATE_LIMITED_RETRY_DELAY_SECONDS = 120;
export const RELEASE_MAX_RETRIES = 5;

const decodeJob = Schema.decodeUnknownOption(ReleaseJob);

export const processBatch = Effect.fn("relay.managed_endpoint_reaper.release_batch")(function* (
  stream: Stream.Stream<Cloudflare.Queues.Message<unknown>>,
) {
  const provider = yield* ManagedEndpointProvider.ManagedEndpointProvider;
  const config = yield* RelayConfiguration.RelayConfiguration;
  const pause = yield* CloudflareApiPause.CloudflareApiPause;
  const messages = yield* Stream.runCollect(stream);
  let deleted = 0;
  let deletedLegacy = 0;
  let skipped = 0;
  let disabled = 0;
  let deferred = 0;
  let failed = 0;
  let quiet = false;
  let rateLimited = false;

  // Cloudflare keeps the first ack/retry decision; decide before Alchemy acknowledges the batch.
  yield* Effect.forEach(
    messages,
    Effect.fnUntraced(function* (message) {
      const job = decodeJob(message.body);
      if (Option.isNone(job)) {
        message.retry();
        yield* Effect.logWarning("Tunnel release message is not a release job; retrying message", {
          messageId: message.id,
        });
        return;
      }
      const { userId, environmentId, tunnelId, status, inactiveBefore, legacy } = job.value;
      // Turning cleanup off must also stop deletions already queued; the next sweep requeues them.
      const mode = legacy
        ? (config.legacyManagedEndpointCleanupMode ?? "off")
        : (config.managedEndpointCleanupMode ?? "enabled");
      if (mode !== "enabled") {
        message.ack();
        disabled += 1;
        return;
      }
      // Dropped, not retried: the next sweep queues the tunnel again, and retries would pile up as
      // duplicates. Legacy jobs and retries never wait here: a legacy tunnel can be deleted without
      // being marked released, and then only its queued jobs can repair that.
      if (!legacy && message.attempts === 1) {
        // Reread for every deletion: a batch can outlast a pause that another isolate recorded.
        if (!quiet) {
          const quietUntil =
            (yield* pause.pausedUntilMillis) + Duration.toMillis(RATE_LIMIT_QUIET_PERIOD);
          if ((yield* Clock.currentTimeMillis) < quietUntil) quiet = true;
        }
        if (quiet) {
          message.ack();
          deferred += 1;
          return;
        }
      }
      // One 429 pauses every Cloudflare call, so the rest of the batch would only fail too.
      if (rateLimited) {
        message.retry({ delaySeconds: RATE_LIMITED_RETRY_DELAY_SECONDS });
        return;
      }
      const result = yield* provider
        .releaseWithOutcome({
          userId,
          environmentId,
          expectedTunnelId: tunnelId,
          expectedInactiveBefore: inactiveBefore,
          expectedStatus: status,
          ...(legacy ? { markReleased: true } : {}),
        })
        .pipe(Effect.result);
      if (result._tag === "Failure") {
        failed += 1;
        const limited = ManagedEndpointProvider.isCloudflareRateLimited(result.failure);
        if (limited) rateLimited = true;
        message.retry(limited ? { delaySeconds: RATE_LIMITED_RETRY_DELAY_SECONDS } : undefined);
        yield* Effect.logWarning("Failed to delete an inactive managed tunnel", {
          tunnelId,
          legacy,
          cause: result.failure,
        });
        return;
      }
      message.ack();
      // A tunnel queued twice, or removed by an unlink first, is already gone: not a deletion.
      if (result.success !== "deleted") {
        skipped += 1;
        return;
      }
      deleted += 1;
      if (legacy) deletedLegacy += 1;
      yield* Effect.logInfo("Deleted an inactive managed tunnel", { tunnelId, status, legacy });
    }),
    { concurrency: RELEASE_CONCURRENCY, discard: true },
  );

  const result = {
    received: messages.length,
    deleted,
    deletedLegacy,
    skipped,
    disabled,
    deferred,
    failed,
    rateLimited,
  };
  yield* Effect.annotateCurrentSpan(
    Object.fromEntries(
      Object.entries(result).map(([key, value]) => [`relay.managed_endpoint_reaper.${key}`, value]),
    ),
  );
  return result;
});
