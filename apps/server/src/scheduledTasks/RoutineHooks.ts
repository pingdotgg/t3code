import type { MessageId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RoutinePauseBy } from "@t3tools/contracts/bots";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

/** What a bot routine's run is launched with, and the thread recorded as the bot's beforehand. */
export interface RoutineLaunch {
  readonly threadId: ThreadId;
  readonly modelSelection: ModelSelection;
  readonly runtimeMode: RuntimeMode;
}

export type RoutineGate =
  | { readonly _tag: "run"; readonly launch?: RoutineLaunch }
  | { readonly _tag: "skip"; readonly reason: string };

export interface RoutinePauseInput {
  readonly by: RoutinePauseBy;
  readonly byRef?: string;
  readonly reason: string;
  readonly detail?: string;
}

export interface RoutineRunFinished {
  readonly messageId: MessageId;
  readonly threadId: ThreadId;
  readonly runId: RunId | null;
  readonly status: "completed" | "failed" | "interrupted" | "cancelled" | "rolled_back";
  readonly error: string | null;
}

/**
 * What bots add to their scheduled tasks. The scheduler calls these only for tasks with a
 * `botId`; bots provide them, so the scheduler never depends on bots. The default does nothing.
 */
export interface RoutineHooksShape {
  /** Before a run is marked running: refuse it, or say how to launch its fresh thread. */
  readonly beforeRun: (input: {
    readonly task: ScheduledTask;
    readonly messageId: MessageId;
    /** The bound thread, or the one the launch will create when `launch` is returned. */
    readonly boundThreadId: ThreadId | null;
  }) => Effect.Effect<RoutineGate>;
  /** The run's message went out (threadId set) or failed to (null). */
  readonly runDispatched: (input: {
    readonly task: ScheduledTask;
    readonly messageId: MessageId;
    readonly startedAt: string;
    readonly threadId: ThreadId | null;
    readonly error: string | null;
  }) => Effect.Effect<void>;
  /** The run reached a terminal state. A returned pause stops the routine. */
  readonly runFinished: (
    input: RoutineRunFinished,
  ) => Effect.Effect<{ readonly pause?: RoutinePauseInput }>;
  /** A routine was paused or resumed; a pause is recorded unless one is already open. */
  readonly enabledChanged: (input: {
    readonly task: ScheduledTask;
    readonly enabled: boolean;
    readonly pause: RoutinePauseInput;
  }) => Effect.Effect<void>;
  /** A one-off routine used up its runs or expired and deleted itself. */
  readonly removed: (input: {
    readonly task: ScheduledTask;
    readonly reason: "expired" | "runs_used";
  }) => Effect.Effect<void>;
}

export const noRoutineHooks: RoutineHooksShape = {
  beforeRun: () => Effect.succeed({ _tag: "run" }),
  runDispatched: () => Effect.void,
  runFinished: () => Effect.succeed({}),
  enabledChanged: () => Effect.void,
  removed: () => Effect.void,
};

export class RoutineHooks extends Context.Reference<RoutineHooksShape>(
  "t3/scheduledTasks/RoutineHooks",
  { defaultValue: () => noRoutineHooks },
) {}

/**
 * Where bots install their hooks once they start. The scheduler is built before bots are, so it
 * reads the hooks through this slot; until bots install theirs, routines run with the defaults.
 */
export class RoutineHooksSlot extends Context.Service<
  RoutineHooksSlot,
  { readonly install: (hooks: RoutineHooksShape) => Effect.Effect<void> }
>()("t3/scheduledTasks/RoutineHooks/RoutineHooksSlot") {}

/** One slot for the server: the scheduler reads it and bots fill it. */
export const layerSlot = Layer.effectContext(
  Effect.sync(() => {
    let installed: RoutineHooksShape = noRoutineHooks;
    const hooks: RoutineHooksShape = {
      beforeRun: (input) => Effect.suspend(() => installed.beforeRun(input)),
      runDispatched: (input) => Effect.suspend(() => installed.runDispatched(input)),
      runFinished: (input) => Effect.suspend(() => installed.runFinished(input)),
      enabledChanged: (input) => Effect.suspend(() => installed.enabledChanged(input)),
      removed: (input) => Effect.suspend(() => installed.removed(input)),
    };
    return Context.make(RoutineHooks, hooks).pipe(
      Context.add(
        RoutineHooksSlot,
        RoutineHooksSlot.of({
          install: Effect.fn("RoutineHooksSlot.install")((next: RoutineHooksShape) =>
            Effect.sync(() => {
              installed = next;
            }),
          ),
        }),
      ),
    );
  }),
);
