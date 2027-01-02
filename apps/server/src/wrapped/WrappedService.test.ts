import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as LegacyV1ThreadImporter from "../orchestration-v2/legacy/LegacyV1ThreadImporter.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import { layerReaderDatabase } from "../persistence/testkit/SqliteRouting.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as UsageService from "../usage/UsageService.ts";
import * as WrappedService from "./WrappedService.ts";

const makeLayer = (options?: {
  readonly readRates?: UsageService.UsageService["Service"]["readRates"];
}) => {
  const layerDatabase = layerReaderDatabase;
  const layerEventStore = EventStore.layer.pipe(Layer.provideMerge(layerDatabase));
  const layerProjectionStore = ProjectionStore.layer.pipe(
    Layer.provide(NodeCrypto.layerDigest),
    Layer.provideMerge(layerDatabase),
  );
  const layerStores = Layer.mergeAll(layerDatabase, layerEventStore, layerProjectionStore);
  const layerEventSink = EventSink.layer.pipe(Layer.provide(layerStores));
  const layerImporter = LegacyV1ThreadImporter.layer.pipe(
    Layer.provide(Layer.mergeAll(layerStores, layerEventSink)),
  );
  const layerSettings = Layer.succeed(ServerSettings.ServerSettingsService, {
    getSettings: Effect.succeed({ usageModelAliases: {} }),
  } as unknown as ServerSettings.ServerSettingsService["Service"]);
  const layerProviders = Layer.succeed(ProviderRegistry.ProviderRegistry, {
    getProviders: Effect.succeed([]),
  } as unknown as ProviderRegistry.ProviderRegistry["Service"]);
  const layerUsage = Layer.succeed(UsageService.UsageService, {
    readRates: options?.readRates ?? Effect.succeed(new Map()),
  } as unknown as UsageService.UsageService["Service"]);
  const layerWrapped = WrappedService.layer.pipe(
    Layer.provide(Layer.mergeAll(layerDatabase, layerSettings, layerProviders, layerUsage)),
  );
  return Layer.mergeAll(layerStores, layerEventSink, layerImporter, layerWrapped);
};

const seedLegacyThreadWithPrompts = (promptCount: number) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const threadId = ThreadId.make("thread:legacy-wrapped");
    yield* sql`
      INSERT INTO projection_projects (
        project_id, title, workspace_root, scripts_json, created_at, updated_at
      ) VALUES (
        'project:wrapped', 'Wrapped project', '/tmp/wrapped', '[]',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
      )
    `;
    yield* sql`
      INSERT INTO projection_threads (
        thread_id, project_id, title, model_selection_json, runtime_mode,
        interaction_mode, created_at, updated_at
      ) VALUES (
        ${threadId}, 'project:wrapped', 'Legacy wrapped thread',
        '{"instanceId":"codex","model":"gpt-5.4"}', 'full-access', 'default',
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
      )
    `;
    for (let index = 0; index < promptCount; index += 1) {
      const day = String(index + 1).padStart(2, "0");
      const at = `2026-06-${day}T12:00:00.000Z`;
      yield* sql`
        INSERT INTO projection_thread_messages (
          message_id, thread_id, role, text, is_streaming, created_at, updated_at
        ) VALUES (
          ${`msg:${day}`}, ${threadId}, 'user', ${`Prompt ${index + 1}`}, 0, ${at}, ${at}
        )
      `;
    }
  });

it.effect("does not cache a partial legacy migration result as final", () =>
  Effect.gen(function* () {
    yield* seedLegacyThreadWithPrompts(24);
    const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
    const wrapped = yield* WrappedService.WrappedService;

    yield* importer.reconcileShells;
    const partial = yield* wrapped.read();
    assert.equal(partial.prompts.length, 1);
    assert.isDefined(partial.spend);
    assert.isUndefined(partial.countsPaths);
    assert.isUndefined(partial.threadsRestored);

    yield* importer.importPendingTranscripts;
    const complete = yield* wrapped.read();
    assert.equal(complete.prompts.length, 24);
    assert.equal(complete.countsPaths, 1);
    assert.equal(complete.threadsRestored, 1);

    // Subsequent reads return the cached final year.
    const cached = yield* wrapped.read();
    assert.strictEqual(cached, complete);
  }).pipe(Effect.provide(makeLayer())),
);

it.effect("does not reuse an inflight partial read once legacy transcripts finish restoring", () =>
  Effect.gen(function* () {
    const firstReadStarted = yield* Deferred.make<void>();
    const releaseFirstRead = yield* Deferred.make<void>();
    let rateReads = 0;

    const layer = makeLayer({
      readRates: Effect.suspend(() => {
        rateReads += 1;
        if (rateReads === 1) {
          return Deferred.succeed(firstReadStarted, undefined).pipe(
            Effect.andThen(Deferred.await(releaseFirstRead)),
            Effect.as(new Map()),
          );
        }
        return Effect.succeed(new Map());
      }),
    });

    yield* Effect.gen(function* () {
      yield* seedLegacyThreadWithPrompts(24);
      const importer = yield* LegacyV1ThreadImporter.LegacyV1ThreadImporter;
      const wrapped = yield* WrappedService.WrappedService;

      yield* importer.reconcileShells;
      const firstFiber = yield* Effect.forkChild(wrapped.read());
      yield* Deferred.await(firstReadStarted);

      yield* importer.importPendingTranscripts;
      const secondFiber = yield* Effect.forkChild(wrapped.read());
      // Let the second read run past the inflight check without waiting on the blocked first read.
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Deferred.succeed(releaseFirstRead, undefined);
      const second = yield* Fiber.join(secondFiber);
      const first = yield* Fiber.join(firstFiber);
      assert.equal(second.prompts.length, 24);
      assert.equal(second.countsPaths, 1);
      assert.equal(second.threadsRestored, 1);
      assert.equal(first.prompts.length, 1);
      assert.isUndefined(first.threadsRestored);

      // The later completed read must remain cached, not overwritten by the earlier partial read.
      const final = yield* wrapped.read();
      assert.strictEqual(final, second);
    }).pipe(Effect.provide(layer));
  }),
);
