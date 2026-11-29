import { assert, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkflowDefinitions from "./WorkflowDefinitions.ts";
import * as Workflows from "./Workflows.ts";
import * as LazyWorkflows from "./lazy.ts";

const runtime = vi.hoisted(() => ({
  loads: 0,
  fail: false,
  onLoad: undefined as Effect.Effect<boolean> | undefined,
}));
vi.mock("./WorkflowRuntime.ts", async () => {
  const Effect = await import("effect/Effect");
  const Layer = await import("effect/Layer");
  const Workflows = await import("./Workflows.ts");
  const Definitions = await import("./WorkflowDefinitions.ts");
  return {
    layer: Layer.effectContext(
      Effect.gen(function* () {
        runtime.loads++;
        if (runtime.onLoad) yield* runtime.onLoad;
        if (runtime.fail) return yield* Effect.die("workflow initialization failed");
        return yield* Layer.build(
          Layer.mergeAll(
            Layer.mock(Workflows.Workflows)({}),
            Layer.mock(Definitions.WorkflowDefinitions)({}),
          ),
        );
      }),
    ),
  };
});

const setup = Effect.fn("test.setup")(function* (enabled: boolean) {
  runtime.loads = 0;
  runtime.fail = false;
  const initialized = yield* Deferred.make<void>();
  runtime.onLoad = Deferred.succeed(initialized, undefined);
  const context = yield* Layer.build(ServerSettings.layerTest({ workflowsEnabled: enabled }));
  const base = Context.get(context, ServerSettings.ServerSettingsService);
  const changes = yield* PubSub.unbounded<Effect.Success<typeof base.getSettings>>();
  let subscriptions = 0;
  const settings = ServerSettings.ServerSettingsService.of({
    ...base,
    updateSettings: (patch) =>
      base.updateSettings(patch).pipe(Effect.tap((current) => PubSub.publish(changes, current))),
    subscribeChanges: Effect.gen(function* () {
      yield* Effect.acquireRelease(
        Effect.sync(() => {
          subscriptions++;
        }),
        () =>
          Effect.sync(() => {
            subscriptions--;
          }),
      );
      return Stream.fromSubscription(yield* PubSub.subscribe(changes));
    }),
  });
  // @effect-diagnostics-next-line unsafeEffectTypeAssertion:off -- The mocked runtime needs no platform services.
  const layer = LazyWorkflows.layer as Layer.Layer<
    Workflows.Workflows | WorkflowDefinitions.WorkflowDefinitions,
    never,
    ServerSettings.ServerSettingsService
  >;
  return {
    build: Layer.build(
      layer.pipe(Layer.provide(Layer.succeed(ServerSettings.ServerSettingsService, settings))),
    ),
    settings,
    initialized: Deferred.await(initialized),
    subscriptions: () => subscriptions,
  };
});

it.effect("keeps disabled workflows unloaded at boot and disposes the settings subscription", () =>
  Effect.gen(function* () {
    let subscriptions = () => 0;
    yield* Effect.scoped(
      Effect.gen(function* () {
        const test = yield* setup(false);
        subscriptions = test.subscriptions;
        yield* test.build;
        assert.strictEqual(runtime.loads, 0);
        assert.strictEqual(subscriptions(), 1);
      }),
    );
    assert.strictEqual(subscriptions(), 0);
  }),
);

it.effect("initializes enabled workflows at boot without a service call", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const test = yield* setup(true);
      yield* test.build;
      assert.strictEqual(runtime.loads, 1);
    }),
  ),
);

it.effect("initializes workflows when settings enable them without a service call", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const test = yield* setup(false);
      yield* test.build;
      yield* test.settings.updateSettings({ workflowsEnabled: true });
      yield* test.initialized;
      assert.strictEqual(runtime.loads, 1);
    }),
  ),
);

it.effect("keeps the server layer available when workflow initialization fails", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const test = yield* setup(true);
      runtime.fail = true;
      const context = yield* test.build;
      assert.isDefined(Context.get(context, Workflows.Workflows));
      assert.strictEqual(runtime.loads, 1);
    }),
  ),
);
