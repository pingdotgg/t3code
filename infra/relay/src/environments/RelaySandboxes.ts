import * as Alchemy from "alchemy";
import * as Cloudflare from "@alchemy.run/cloudflare";
import { EnvironmentWakeRpcs } from "@t3tools/contracts/sandbox";
import * as Config from "effect/Config";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";
import * as Stream from "effect/Stream";

import { RelaySandboxEnsureDeadLetterQueue, RelaySandboxEnsureQueue } from "../queues.ts";
import * as EnvironmentWakeClient from "./EnvironmentWakeClient.ts";
import * as SandboxEnsureQueue from "./SandboxEnsureQueue.ts";
import * as SandboxWake from "./SandboxWake.ts";
import * as SandboxWakeObject from "./SandboxWakeObject.ts";

/**
 * Binds the `SandboxWake` RPC Worker another stack deploys (see `infra/plana/sandboxWake.run.ts`).
 * `Cloudflare.RpcWorker.bind` needs the Worker class in this stack, so this builds the same
 * per-call client over a service binding to a Worker reference.
 */
const layerWakeBinding = Layer.effect(
  EnvironmentWakeClient.SandboxWakeBinding,
  Effect.gen(function* () {
    const stack = yield* Config.option(Config.NonEmptyString("RELAY_SANDBOX_WAKE_STACK"));
    if (Option.isNone(stack)) return Option.none();
    const runtimeContext: Alchemy.BaseRuntimeContext = yield* Cloudflare.Worker;
    const fetchWakeWorker = yield* Cloudflare.Workers.Fetch(
      yield* Cloudflare.Worker.ref("SandboxWake", { stack: stack.value }),
    );
    const protocol = RpcClient.layerProtocolHttp({ url: "http://sandbox-wake/" }).pipe(
      Layer.provide(RpcSerialization.layerNdjson),
      Layer.provide(
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make((request) =>
            fetchWakeWorker(request).pipe(
              Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
              Effect.mapError((reason) => new HttpClientError.HttpClientError({ reason })),
            ),
          ),
        ),
      ),
    );
    // A fresh client per call: Cloudflare refuses I/O objects made during another request.
    const call = <A, E>(
      use: (client: EnvironmentWakeClient.EnvironmentWakeRpcClient) => Effect.Effect<A, E>,
    ) =>
      RpcClient.make(EnvironmentWakeRpcs).pipe(
        Effect.flatMap(use),
        Effect.provide(protocol),
        Effect.scoped,
      );
    return Option.some(
      EnvironmentWakeClient.makeRpc({
        retainIdleTunnel: (target) => call((client) => client.retainIdleTunnel(target)),
        ensureSandbox: (request) => call((client) => client.ensureSandbox(request)),
        restartSandbox: (request) => call((client) => client.restartSandbox(request)),
        deleteSandbox: (request) => call((client) => client.deleteSandbox(request)),
        keepSandboxAwake: (request) => call((client) => client.keepSandboxAwake(request)),
      }),
    );
  }).pipe(Effect.orDie),
);

/** The bindings `make` and the wake objects use: the wake Worker and the objects' namespace. */
export const layerBindings = SandboxWakeObject.layer.pipe(
  Layer.provideMerge(layerWakeBinding),
  Layer.provideMerge(Cloudflare.Workers.FetchBinding),
);

type EnsureQueueServices = Effect.Services<ReturnType<typeof SandboxEnsureQueue.processMessage>>;

/**
 * Everything a relay adds to run account sandboxes. Without `RELAY_SANDBOX_WAKE_STACK` it gives
 * the no-op services and declares no queue.
 */
export const make = Effect.fnUntraced(function* (runtimeContext: Alchemy.BaseRuntimeContext) {
  const binding = yield* EnvironmentWakeClient.SandboxWakeBinding;
  const wakeObjects = yield* SandboxWakeObject.SandboxWakeObject;
  if (Option.isNone(binding)) {
    return {
      layer: Layer.mergeAll(
        EnvironmentWakeClient.layerNoop,
        SandboxWake.layerNoop,
        SandboxEnsureQueue.layerNoop,
      ),
      consumeEnsureQueue: <E, R>(_services: Layer.Layer<EnsureQueueServices, E, R>) => Effect.void,
    };
  }
  const queue = yield* RelaySandboxEnsureQueue;
  const deadLetterQueue = yield* RelaySandboxEnsureDeadLetterQueue;
  const sender = yield* Cloudflare.Queues.WriteQueue(queue);

  const layer = Layer.mergeAll(
    Layer.succeed(EnvironmentWakeClient.EnvironmentWakeClient, binding.value),
    Layer.succeed(SandboxWake.SandboxWake, {
      awaitReady: Effect.fn("SandboxWake.awaitReady")(function (target, wait) {
        return wakeObjects
          .getByName(target.userId)
          .awaitReady(target, Duration.toMillis(wait))
          .pipe(
            Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
            Effect.catchCause((cause) =>
              Effect.logWarning("Sandbox wake object call failed", { cause }).pipe(
                Effect.as({ status: "failed" as const, reason: "wake_failed" as const }),
              ),
            ),
          );
      }),
      ensureUnlinked: Effect.fn("SandboxWake.ensureUnlinked")(function* ({ userId, linkGrant }) {
        const result = yield* wakeObjects
          .getByName(userId)
          .ensureUnlinked(userId, linkGrant)
          .pipe(
            Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
            Effect.catchCause((cause) =>
              Effect.logWarning("Sandbox wake object unlinked ensure failed", { cause }).pipe(
                Effect.as<SandboxWake.SandboxUnlinkedEnsureResult>({
                  status: "failed",
                  reason: "ensure_failed",
                }),
              ),
            ),
          );
        if (result.status === "failed") {
          return yield* new EnvironmentWakeClient.SandboxEnsureError({ reason: result.reason });
        }
        return result;
      }),
      clear: Effect.fn("SandboxWake.clear")(function (userId) {
        return wakeObjects
          .getByName(userId)
          .clear()
          .pipe(
            Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
            Effect.catchCause((cause) =>
              Effect.logWarning("Sandbox wake object clear failed", { userId, cause }),
            ),
          );
      }),
    }),
    Layer.succeed(SandboxEnsureQueue.SandboxEnsureQueue, {
      send: Effect.fn("SandboxEnsureQueue.send")(
        function* (job) {
          return yield* sender.send(job);
        },
        Effect.provideService(Alchemy.RuntimeContext, runtimeContext),
      ),
    }),
  );

  const consumeEnsureQueue = <E, R>(services: Layer.Layer<EnsureQueueServices, E, R>) =>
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
          Stream.mapEffect(SandboxEnsureQueue.processMessage, { concurrency: "unbounded" }),
          Stream.runDrain,
          Effect.provide(services),
        ),
    );

  return { layer, consumeEnsureQueue };
});
