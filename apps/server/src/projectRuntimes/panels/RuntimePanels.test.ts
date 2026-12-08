import { assert, it } from "@effect/vitest";
import {
  PROJECT_RUNTIME_PRESETS,
  ProjectId,
  type ProjectRuntimeConfig,
  type ProjectRuntimeId,
  type RuntimePanelCounts,
  type RuntimePanelSubscriptionInput,
  type RuntimePanelUpdate,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ProjectStoreV2 } from "../../orchestration-v2/ProjectStore.ts";
import { ProjectionStoreV2 } from "../../orchestration-v2/ProjectionStore.ts";
import { ProcessRunner, type ProcessRunInput, type ProcessRunOutput } from "../../processRunner.ts";
import {
  ProjectRuntimeResolver,
  type ProjectRuntimeResolution,
} from "../ProjectRuntimeResolver.ts";
import { RuntimeService } from "../RuntimeService.ts";
import * as RuntimePanels from "./RuntimePanels.ts";

const projectId = ProjectId.make("project-a");
const runtimeId = "dev" as ProjectRuntimeId;
const REFRESH_SECONDS = 3;

const devRuntime = PROJECT_RUNTIME_PRESETS.find((preset) => preset.id === "dev")!.runtime;

const subscription = {
  projectId,
  runtimeId,
  panelId: "usher",
} satisfies RuntimePanelSubscriptionInput;

const output = (overrides: Partial<ProcessRunOutput> = {}): ProcessRunOutput => ({
  stdout: "",
  stderr: "",
  code: 0 as ProcessRunOutput["code"],
  timedOut: false,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
  ...overrides,
});

const panelJson = (jobIds: ReadonlyArray<string>) =>
  JSON.stringify({
    version: 1,
    summary: [],
    sections: [
      {
        id: "jobs",
        title: "Jobs",
        rows: jobIds.map((id) => ({
          id,
          label: `Job ${id}`,
          state: "queued",
          actions: ["cancel"],
        })),
      },
    ],
  });

const exit = (code: number, stderr: string) =>
  output({ code: code as ProcessRunOutput["code"], stderr });

const scenario = <A, E>(
  options: {
    readonly runtime?: ProjectRuntimeConfig;
    readonly resolution?: ProjectRuntimeResolution;
    readonly runtimeState?: "running" | "stopped";
    /** Receives the 0-based call number and the command it runs. */
    readonly script: (call: number, input: ProcessRunInput) => ProcessRunOutput;
  },
  body: (context: {
    readonly panels: RuntimePanels.RuntimePanels["Service"];
    readonly calls: ReadonlyArray<ProcessRunInput>;
    readonly runtimeStarts: () => number;
  }) => Effect.Effect<A, E>,
) => {
  const calls: Array<ProcessRunInput> = [];
  let runtimeStarts = 0;
  const runtime = options.runtime ?? devRuntime;
  const row = { projectId, title: "app", workspaceRoot: "/work/app" };
  const layer = RuntimePanels.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(
          ProcessRunner,
          ProcessRunner.of({
            run: (input) =>
              Effect.sync(() => {
                calls.push(input);
                return options.script(calls.length - 1, input);
              }),
          }),
        ),
        Layer.succeed(
          ProjectRuntimeResolver,
          ProjectRuntimeResolver.of({
            resolve: () =>
              Effect.succeed(
                options.resolution ?? {
                  kind: "runtime",
                  source: "chosen",
                  runtimeId,
                  runtime,
                },
              ),
            detect: () => Effect.succeed(null),
          }),
        ),
        Layer.mock(RuntimeService)({
          runState: () => Effect.succeed(options.runtimeState ?? "running"),
          reportExecExit: () => Effect.void,
          ensureReady: () =>
            Effect.sync(() => {
              runtimeStarts += 1;
              return null;
            }),
          start: () =>
            Effect.sync(() => {
              runtimeStarts += 1;
              return {} as never;
            }),
        }),
        Layer.mock(ProjectStoreV2)({ get: () => Effect.succeedSome(row as never) }),
        Layer.mock(ProjectionStoreV2)({ getThreadShell: () => Effect.succeed(null) }),
      ),
    ),
  );
  return Effect.gen(function* () {
    const panels = yield* RuntimePanels.RuntimePanels;
    return yield* body({ panels, calls, runtimeStarts: () => runtimeStarts });
  }).pipe(Effect.provide(layer), Effect.scoped);
};

/** Collects updates in a fiber and leaves the subscription open until the fiber is interrupted. */
const collect = (
  panels: RuntimePanels.RuntimePanels["Service"],
  input: RuntimePanelSubscriptionInput = subscription,
) =>
  Effect.gen(function* () {
    const updates: Array<RuntimePanelUpdate> = [];
    const fiber = yield* panels.stream(input).pipe(
      Stream.runForEach((update) => Effect.sync(() => void updates.push(update))),
      Effect.forkChild,
    );
    // The stream opens the poller, the poller runs once, and the update reaches the subscriber.
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;
    yield* Effect.yieldNow;
    return { updates, fiber };
  });

const changingScript = (call: number) => output({ stdout: panelJson([`job-${call}`]) });

it.effect("two subscribers to one key cause one run per interval and none after both end", () =>
  scenario({ script: changingScript }, ({ panels, calls }) =>
    Effect.gen(function* () {
      const first = yield* collect(panels);
      const second = yield* collect(panels);
      assert.equal(calls.length, 1);

      yield* TestClock.adjust(`${REFRESH_SECONDS} seconds`);
      assert.equal(calls.length, 2);
      assert.equal(first.updates.length, 2);
      assert.equal(second.updates.length, 2);

      yield* Fiber.interrupt(first.fiber);
      yield* TestClock.adjust(`${REFRESH_SECONDS} seconds`);
      assert.equal(calls.length, 3);

      yield* Fiber.interrupt(second.fiber);
      yield* TestClock.adjust(`${REFRESH_SECONDS * 5} seconds`);
      assert.equal(calls.length, 3);
    }),
  ),
);

it.effect("a late subscriber starts with the cached snapshot and causes no run", () =>
  scenario({ script: changingScript }, ({ panels, calls }) =>
    Effect.gen(function* () {
      const early = yield* collect(panels);
      const late = yield* collect(panels);
      assert.equal(calls.length, 1);
      assert.deepEqual(late.updates, early.updates);
      assert.equal(late.updates.length, 1);
      yield* Fiber.interrupt(early.fiber);
      yield* Fiber.interrupt(late.fiber);
    }),
  ),
);

it.effect("a failed run keeps the last good result and reports the error", () =>
  scenario(
    {
      script: (call) =>
        call === 0 ? output({ stdout: panelJson(["job-1"]) }) : exit(127, "usher: not found"),
    },
    ({ panels }) =>
      Effect.gen(function* () {
        const { updates, fiber } = yield* collect(panels);
        yield* TestClock.adjust(`${REFRESH_SECONDS} seconds`);
        assert.equal(updates.length, 2);
        const [good, failed] = updates;
        assert.isNull(good?.error);
        assert.equal(failed?.error, "usher: not found (exit 127)");
        assert.deepEqual(failed?.result, good?.result);
        assert.equal(failed?.resultAt, good?.resultAt);
        assert.notEqual(failed?.errorAt, failed?.resultAt);
        yield* Fiber.interrupt(fiber);
      }),
  ),
);

it.effect("identical output on two runs publishes once", () =>
  scenario({ script: () => output({ stdout: panelJson(["job-1"]) }) }, ({ panels, calls }) =>
    Effect.gen(function* () {
      const { updates, fiber } = yield* collect(panels);
      yield* TestClock.adjust(`${REFRESH_SECONDS * 3} seconds`);
      assert.equal(calls.length, 4);
      assert.equal(updates.length, 1);
      yield* Fiber.interrupt(fiber);
    }),
  ),
);

it.effect("counts publish only when the number of running or queued rows changes", () =>
  scenario(
    {
      script: (call) =>
        output({ stdout: panelJson(call === 0 ? ["job-1"] : call === 1 ? ["job-2"] : ["a", "b"]) }),
    },
    ({ panels, calls }) =>
      Effect.gen(function* () {
        const counts: Array<RuntimePanelCounts> = [];
        const fiber = yield* panels.streamCounts(subscription).pipe(
          Stream.runForEach((update) => Effect.sync(() => void counts.push(update))),
          Effect.forkChild,
        );
        yield* Effect.yieldNow;
        yield* TestClock.adjust(`${REFRESH_SECONDS * 2} seconds`);
        assert.equal(calls.length, 3);
        assert.deepEqual(counts, [
          { running: 0, queued: 1 },
          { running: 0, queued: 2 },
        ]);
        yield* Fiber.interrupt(fiber);
      }),
  ),
);

it.effect("a subscription for another runtime fails with runtime-mismatch and runs nothing", () =>
  scenario({ script: changingScript }, ({ panels, calls }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(
        Stream.runDrain(panels.stream({ ...subscription, runtimeId: "other" as ProjectRuntimeId })),
      );
      assert.equal(error.reason, "runtime-mismatch");
      assert.equal(calls.length, 0);
    }),
  ),
);

it.effect("a missing runtime fails with unknown-runtime and runs nothing", () =>
  scenario(
    { resolution: { kind: "missing", runtimeId: "dev" }, script: changingScript },
    ({ panels, calls }) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(Stream.runDrain(panels.stream(subscription)));
        assert.equal(error.reason, "unknown-runtime");
        assert.equal(calls.length, 0);
      }),
  ),
);

const cancelInput = {
  ...subscription,
  sectionId: "jobs",
  rowId: "job-7",
  actionId: "cancel",
};

const seedCache = (panels: RuntimePanels.RuntimePanels["Service"]) =>
  Effect.gen(function* () {
    const { fiber } = yield* collect(panels);
    yield* Fiber.interrupt(fiber);
  });

const cancelScript = (cancelOutput: ProcessRunOutput) => (call: number, input: ProcessRunInput) =>
  input.args?.[0] === "cancel" ? cancelOutput : output({ stdout: panelJson(["job-7"]) });

it.effect(
  "runAction rejects an undeclared action and an uncached row without running anything",
  () =>
    scenario({ script: cancelScript(output()) }, ({ panels, calls }) =>
      Effect.gen(function* () {
        yield* seedCache(panels);
        const runsBefore = calls.length;
        const undeclared = yield* Effect.flip(
          panels.runAction({ ...cancelInput, actionId: "nuke" }),
        );
        assert.equal(undeclared.reason, "unknown-action");
        const uncached = yield* Effect.flip(panels.runAction({ ...cancelInput, rowId: "job-99" }));
        assert.equal(uncached.reason, "row-not-found");
        assert.equal(calls.length, runsBefore);
      }),
    ),
);

it.effect("runAction runs the preset's cancel command, then reruns the panel at once", () =>
  scenario({ script: cancelScript(output()) }, ({ panels, calls }) =>
    Effect.gen(function* () {
      yield* seedCache(panels);
      const result = yield* panels.runAction(cancelInput);
      assert.deepEqual(result, { _tag: "Succeeded" });
      assert.equal(calls.length, 3);
      assert.deepEqual(
        [calls[1]?.command, ...(calls[1]?.args ?? [])],
        ["usherd", "cancel", "job-7", "--note", "Cancelled from T3"],
      );
      assert.deepEqual(calls[2]?.args, ["status", "--format", "t3-panel"]);
    }),
  ),
);

it.effect("a failed runAction returns the stderr line and still reruns the panel at once", () =>
  scenario({ script: cancelScript(exit(1, "unknown job\n")) }, ({ panels, calls }) =>
    Effect.gen(function* () {
      yield* seedCache(panels);
      const result = yield* panels.runAction(cancelInput);
      assert.deepEqual(result, { _tag: "Failed", message: "unknown job", exitCode: 1 });
      assert.equal(calls.length, 3);
    }),
  ),
);

it.effect("a runtime panel on a stopped runtime reports it and never starts the runtime", () =>
  scenario(
    {
      runtimeState: "stopped",
      runtime: {
        ...devRuntime,
        panels: [{ ...devRuntime.panels![0]!, runIn: "runtime" }],
      },
      script: changingScript,
    },
    ({ panels, calls, runtimeStarts }) =>
      Effect.gen(function* () {
        const { updates, fiber } = yield* collect(panels);
        assert.equal(updates[0]?.error, "Runtime is stopped");
        assert.isNull(updates[0]?.result);
        assert.equal(calls.length, 0);
        assert.equal(runtimeStarts(), 0);
        yield* Fiber.interrupt(fiber);
      }),
  ),
);
