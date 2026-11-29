import { assert, it } from "@effect/vitest";
import { CommandId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as Sqlite from "../persistence/Sqlite.ts";
import * as EffectOutbox from "./EffectOutbox.ts";
import * as EffectWorker from "./EffectWorker.ts";

// StorageCleanup waits on `awaitSettled`, whose signals live in one outbox instance's memory, and
// the worker settles on its own instance. server.ts provides EffectOutbox.layer to StorageCleanup
// and the runtime provides it to the worker; one server build memoizes both to one instance.
class CleanupOutbox extends Context.Service<CleanupOutbox, EffectOutbox.EffectOutboxV2Shape>()(
  "t3/orchestration-v2/EffectOutbox.sharedInstance.test/CleanupOutbox",
) {}

const layerExecutor = Layer.succeed(
  EffectWorker.OrchestrationEffectExecutorV2,
  EffectWorker.OrchestrationEffectExecutorV2.of({ execute: () => Effect.void }),
);
const layerWorkerSide = EffectWorker.layer.pipe(
  Layer.provide(Layer.merge(EffectOutbox.layer, layerExecutor)),
);
// Shaped like StorageCleanup's wiring in server.ts: a consumer of EffectOutboxV2 with its own provide.
const layerCleanupSide = (outbox: typeof EffectOutbox.layer) =>
  Layer.effect(CleanupOutbox, EffectOutbox.EffectOutboxV2).pipe(Layer.provide(outbox));

const settlePurge = Effect.gen(function* () {
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const cleanup = yield* CleanupOutbox;
  const commandId = CommandId.make("storage-cleanup:subagent-chat:shared:1");
  const effectId = `effect:${commandId}:thread-content.purge`;
  yield* cleanup.enqueue([
    {
      id: effectId,
      commandId,
      threadId: ThreadId.make("thread:shared-instance"),
      request: { type: "thread-content.purge" },
    },
  ]);
  const waiting = yield* cleanup.awaitSettled(effectId).pipe(Effect.forkChild);
  yield* Effect.yieldNow;
  assert.isTrue(yield* worker.runOnce());
  const effect = yield* cleanup.get(effectId);
  assert.deepStrictEqual(
    Option.map(effect, ({ status }) => status),
    Option.some("succeeded"),
  );
  return Option.isSome(yield* Fiber.join(waiting).pipe(Effect.timeoutOption("1 second")));
});

it.live("awaitSettled resolves for a purge the worker settles, in one server-style build", () =>
  Effect.gen(function* () {
    assert.isTrue(yield* settlePurge);
  }).pipe(
    Effect.provide(
      Layer.merge(layerWorkerSide, layerCleanupSide(EffectOutbox.layer)).pipe(
        Layer.provideMerge(Sqlite.layerMemory),
      ),
    ),
  ),
);

it.live("a separately built outbox never hears the worker settle a purge", () =>
  Effect.gen(function* () {
    assert.isFalse(yield* settlePurge);
  }).pipe(
    Effect.provide(
      Layer.merge(layerWorkerSide, layerCleanupSide(Layer.fresh(EffectOutbox.layer))).pipe(
        Layer.provideMerge(Sqlite.layerMemory),
      ),
    ),
  ),
);
