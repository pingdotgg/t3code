import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Scope from "effect/Scope";
import * as LazyResource from "../LazyResource.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkflowDefinitions from "./WorkflowDefinitions.ts";
import * as Workflows from "./Workflows.ts";

type RuntimeContext = {
  readonly workflows: Workflows.Workflows["Service"];
  readonly definitions: WorkflowDefinitions.WorkflowDefinitions["Service"];
};

// The runtime is one resource because both public services are backed by the same gated scope.
class Runtime extends Context.Service<Runtime, RuntimeContext>()(
  // effect-diagnostics-next-line deterministicKeys:off -- this private tag is only the lazy loader's shared context.
  "t3/workflows/lazy/Runtime",
) {}

const loaded = Effect.map(
  Effect.promise(() => import("./WorkflowRuntime.ts")),
  (runtime) =>
    Layer.effect(
      Runtime,
      Effect.gen(function* () {
        return {
          workflows: yield* Workflows.Workflows,
          definitions: yield* WorkflowDefinitions.WorkflowDefinitions,
        };
      }),
    ).pipe(Layer.provide(runtime.layer)),
);

export const layer = Layer.fromBuildMemo((memoMap, scope) =>
  Effect.gen(function* () {
    const { get } = yield* LazyResource.makeLayer(Runtime, loaded);
    const settings = yield* ServerSettings.ServerSettingsService;
    // Subscribe before the snapshot so enabling workflows during startup is retained.
    const changes = yield* settings.subscribeChanges;
    const initialize = get.pipe(
      Effect.asVoid,
      Effect.catchCause((cause) => Effect.logError("Failed to initialize workflows", cause)),
    );
    const enabled = yield* settings.getSettings.pipe(
      Effect.map((current) => current.workflowsEnabled),
      Effect.orElseSucceed(() => false),
    );
    if (enabled) yield* initialize;
    yield* changes.pipe(
      Stream.runForEach((current) => (current.workflowsEnabled ? initialize : Effect.void)),
      Effect.forkScoped,
    );
    const current = Effect.map(get, (value) => value.workflows);
    const definitions = Effect.map(get, (value) => value.definitions);
    return Context.empty().pipe(
      Context.add(
        Workflows.Workflows,
        Workflows.Workflows.of({
          start: Effect.fn("Workflows.Workflows.start")((...args) =>
            Effect.flatMap(current, (service) => service.start(...args)),
          ),
          signal: Effect.fn("Workflows.Workflows.signal")((...args) =>
            Effect.flatMap(current, (service) => service.signal(...args)),
          ),
          answer: Effect.fn("Workflows.Workflows.answer")((...args) =>
            Effect.flatMap(current, (service) => service.answer(...args)),
          ),
          resume: Effect.fn("Workflows.Workflows.resume")((...args) =>
            Effect.flatMap(current, (service) => service.resume(...args)),
          ),
          cancel: Effect.fn("Workflows.Workflows.cancel")((...args) =>
            Effect.flatMap(current, (service) => service.cancel(...args)),
          ),
          withdraw: Effect.fn("Workflows.Workflows.withdraw")((...args) =>
            Effect.flatMap(current, (service) => service.withdraw(...args)),
          ),
          get: Effect.fn("Workflows.Workflows.get")((...args) =>
            Effect.flatMap(current, (service) => service.get(...args)),
          ),
          list: Effect.fn("Workflows.Workflows.list")((...args) =>
            Effect.flatMap(current, (service) => service.list(...args)),
          ),
          about: Effect.fn("Workflows.Workflows.about")((...args) =>
            Effect.flatMap(current, (service) => service.about(...args)),
          ),
          waitFor: Effect.fn("Workflows.Workflows.waitFor")((...args) =>
            Effect.flatMap(current, (service) => service.waitFor(...args)),
          ),
          questions: Effect.flatMap(current, (service) => service.questions),
          unfinished: Effect.flatMap(current, (service) => service.unfinished),
          hooks: Effect.flatMap(current, (service) => service.hooks),
          deliver: Effect.fn("Workflows.Workflows.deliver")((...args) =>
            Effect.flatMap(current, (service) => service.deliver(...args)),
          ),
          stored: Effect.fn("Workflows.Workflows.stored")((...args) =>
            Effect.flatMap(current, (service) => service.stored(...args)),
          ),
          storeSet: Effect.fn("Workflows.Workflows.storeSet")((...args) =>
            Effect.flatMap(current, (service) => service.storeSet(...args)),
          ),
          storeDelete: Effect.fn("Workflows.Workflows.storeDelete")((...args) =>
            Effect.flatMap(current, (service) => service.storeDelete(...args)),
          ),
          watch: Stream.unwrap(Effect.map(get, (value) => value.workflows.watch)),
          counts: Stream.unwrap(Effect.map(get, (value) => value.workflows.counts)),
          sweep: Effect.flatMap(current, (service) => service.sweep),
        }),
      ),
      Context.add(
        WorkflowDefinitions.WorkflowDefinitions,
        WorkflowDefinitions.WorkflowDefinitions.of({
          read: Effect.flatMap(definitions, (service) => service.read),
          save: Effect.fn("WorkflowDefinitions.WorkflowDefinitions.save")((...args) =>
            Effect.flatMap(definitions, (service) => service.save(...args)),
          ),
          remove: Effect.fn("WorkflowDefinitions.WorkflowDefinitions.remove")((...args) =>
            Effect.flatMap(definitions, (service) => service.remove(...args)),
          ),
        }),
      ),
    );
  }).pipe(
    Effect.provideService(Layer.CurrentMemoMap, memoMap),
    Effect.provideService(Scope.Scope, scope),
  ),
);
