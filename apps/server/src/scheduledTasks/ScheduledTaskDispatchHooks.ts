import type { ProjectId, ScheduledTask, ScheduledTaskError, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import type * as Scope from "effect/Scope";

export interface ScheduledTaskDispatchPrepareInput {
  readonly task: ScheduledTask;
  readonly trigger: "scheduled" | "manual" | "webhook";
  readonly prompt: string;
  readonly targetThreadId: ThreadId;
  readonly projectId: ProjectId;
}

export interface ScheduledTaskDispatchHook {
  readonly prepareDispatch?: (
    input: ScheduledTaskDispatchPrepareInput,
  ) => Effect.Effect<{ readonly prompt?: string | undefined } | void, ScheduledTaskError>;
  readonly onDispatched?: (input: {
    readonly task: ScheduledTask;
    readonly trigger: "scheduled" | "manual" | "webhook";
    readonly threadId: ThreadId;
  }) => Effect.Effect<void>;
  readonly onDispatchFailed?: (input: {
    readonly task: ScheduledTask;
    readonly trigger: "scheduled" | "manual" | "webhook";
    readonly targetThreadId: ThreadId;
  }) => Effect.Effect<void>;
}

export class ScheduledTaskDispatchHooks extends Context.Service<
  ScheduledTaskDispatchHooks,
  {
    readonly register: (hook: ScheduledTaskDispatchHook) => Effect.Effect<void, never, Scope.Scope>;
    readonly list: () => Effect.Effect<ReadonlyArray<ScheduledTaskDispatchHook>>;
  }
>()("t3/scheduledTasks/ScheduledTaskDispatchHooks") {}

const make = Effect.gen(function* () {
  const hooksRef = yield* Ref.make<ReadonlyArray<ScheduledTaskDispatchHook>>([]);

  const register: ScheduledTaskDispatchHooks["Service"]["register"] = Effect.fn(
    "ScheduledTaskDispatchHooks.register",
  )(function* (hook) {
    yield* Effect.acquireRelease(
      Ref.update(hooksRef, (hooks) => [...hooks, hook]),
      () => Ref.update(hooksRef, (hooks) => hooks.filter((entry) => entry !== hook)),
    );
  });

  const list: ScheduledTaskDispatchHooks["Service"]["list"] = Effect.fn(
    "ScheduledTaskDispatchHooks.list",
  )(function* () {
    return yield* Ref.get(hooksRef);
  });

  return ScheduledTaskDispatchHooks.of({ register, list });
});

export const layer = Layer.effect(ScheduledTaskDispatchHooks, make);
