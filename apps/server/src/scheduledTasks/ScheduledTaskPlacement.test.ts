import { assert, it } from "@effect/vitest";
import { EnvironmentId, OrchestratorMcpFailure, ScheduledTask, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as HostPlacement from "../peer/HostPlacement.ts";
import { hostMocks, load } from "../peer/HostPlacement.testkit.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ScheduledTaskPlacement from "./ScheduledTaskPlacement.ts";

/** Which machine is chosen is HostPlacement's to test; these cover what a fire does with the choice. */
const placement = (input: Parameters<typeof hostMocks>[0]) =>
  ScheduledTaskPlacement.layer.pipe(
    Layer.provide(HostPlacement.layer),
    Layer.provide(hostMocks(input)),
  );

const task = Schema.decodeSync(ScheduledTask)({
  id: "scheduled-task:auto-dead-code",
  title: "auto: Dead code",
  prompt: "Find dead code.",
  enabled: true,
  schedule: { type: "interval", everyMs: 3_600_000 },
  projectId: "project-here",
  threadId: null,
  target: "local",
  threadMode: "new_thread",
  loadBalance: true,
  workspaceStrategy: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
  modelSelection: {
    instanceId: "claude_here",
    model: "claude-opus-5-5",
    options: [{ id: "effort", value: "high" }],
  },
  runtimeMode: "full-access",
  interactionMode: "default",
  createdBy: "user",
  creationSource: "web",
  createdAt: "2026-11-28T00:00:00.000Z",
  updatedAt: "2026-11-28T00:00:00.000Z",
  nextRunAt: null,
  lastRunAt: null,
  lastRunStatus: "never",
  lastRunError: null,
  runCount: 0,
});

const place = Effect.gen(function* () {
  const { launchElsewhere } = yield* ScheduledTaskPlacement.ScheduledTaskPlacement;
  return yield* launchElsewhere({
    task,
    prompt: task.prompt,
    fireKey: "auto-dead-code:1:scheduled",
  });
});

it.effect("starts the chat on the least busy linked machine with the task's repository", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<
      ReadonlyArray<{ environmentId: string; tool: string; args: unknown }>
    >([]);
    const placed = yield* place.pipe(
      Effect.provide(
        placement({
          here: load(0.9, 10),
          peers: [
            { environmentId: "box-2", resources: load(0.2, 100) },
            { environmentId: "box-3", resources: load(0.6, 60) },
          ],
          calls,
        }),
      ),
    );
    assert.deepEqual(Option.getOrUndefined(placed), {
      environmentId: EnvironmentId.make("box-2"),
      label: "box-2",
      threadId: "thread-on-box-2" as never,
    });
    const launches = (yield* Ref.get(calls)).filter((call) => call.tool === "t3_thread_launch");
    assert.deepEqual(launches, [
      {
        environmentId: "box-2",
        tool: "t3_thread_launch",
        args: {
          projectId: "project-box-2",
          title: "auto: Dead code",
          // The task's driver there, with the task's model and options.
          modelSelection: {
            instanceId: "claude_box-2",
            model: "claude-opus-5-5",
            options: [{ id: "effort", value: "high" }],
          },
          runtimeMode: "full-access",
          interactionMode: "default",
          workspaceStrategy: { type: "worktree", baseRef: "origin/main", startFromOrigin: true },
          message: "Find dead code.",
          clientRequestId: "scheduled-task:auto-dead-code:1:scheduled",
        },
      },
    ]);
  }),
);

/** Fires one after another through one service, as a task schedule would. */
it.effect("runs here when the machine there refuses, and when linked environments are off", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<
      ReadonlyArray<{ environmentId: string; tool: string; args: unknown }>
    >([]);
    const refused = yield* place.pipe(
      Effect.provide(
        placement({
          here: load(0.9, 10),
          peers: [{ environmentId: "box-2", resources: load(0.1, 100), launch: "refuse" }],
          calls,
        }),
      ),
    );
    assert.isTrue(Option.isNone(refused));
    // A refusal started nothing there, so it is not retried.
    const launches = (yield* Ref.get(calls)).filter((call) => call.tool === "t3_thread_launch");
    assert.equal(launches.length, 1);

    const off = yield* place.pipe(
      Effect.provide(
        placement({
          here: load(0.9, 10),
          peers: [{ environmentId: "box-2", resources: load(0.1, 100) }],
          calls,
          enabled: false,
        }),
      ),
    );
    assert.isTrue(Option.isNone(off));
  }),
);

it.effect("fails the fire rather than run it twice when the launch there may have started", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<
      ReadonlyArray<{ environmentId: string; tool: string; args: unknown }>
    >([]);
    const failure = yield* place.pipe(
      Effect.provide(
        placement({
          here: load(0.9, 10),
          peers: [{ environmentId: "box-2", resources: load(0.1, 100), launch: "drop" }],
          calls,
        }),
      ),
      Effect.flip,
    );
    assert.equal(
      failure.message,
      "Could not confirm the run started on box-2; it may be running there.",
    );
    // Retried once with the same key, which replays the launch there if it did start.
    const launches = (yield* Ref.get(calls)).filter((call) => call.tool === "t3_thread_launch");
    assert.equal(launches.length, 2);
    assert.equal(
      new Set(launches.map((call) => (call.args as { clientRequestId: string }).clientRequestId))
        .size,
      1,
    );
  }),
);

it.effect("reads a placed fire's chat on its machine, and reports none when it cannot", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<ReadonlyArray<{ tool: string; args: unknown }>>([]);
    const read = (answer: "settled" | "running" | "unreachable") =>
      Effect.gen(function* () {
        const { readPlacedRun } = yield* ScheduledTaskPlacement.ScheduledTaskPlacement;
        return yield* readPlacedRun({
          task,
          environmentId: EnvironmentId.make("box-2"),
          threadId: ThreadId.make("thread-on-box-2"),
        });
      }).pipe(
        Effect.provide(
          ScheduledTaskPlacement.layer.pipe(
            Layer.provide(
              Layer.mergeAll(
                Layer.mock(HostPlacement.HostPlacement)({}),
                Layer.mock(PeerMcpClient.PeerMcpClient)({
                  call: ({ tool, arguments: args, success }) =>
                    Ref.update(calls, (made) => [...made, { tool, args }]).pipe(
                      Effect.andThen(
                        answer === "unreachable"
                          ? Effect.fail(
                              new OrchestratorMcpFailure({
                                code: "orchestration_error",
                                message: "The linked environment stopped answering.",
                              }),
                            )
                          : Schema.decodeEffect(success)({
                              thread: {
                                ...peerThread,
                                settled: answer === "settled",
                                activeRunId: answer === "running" ? "run-2" : null,
                              },
                              recentRuns: [
                                {
                                  runId: "run-2",
                                  ordinal: 2,
                                  status: answer === "running" ? "running" : "completed",
                                  providerInstanceId: "claude_box-2",
                                  model: "claude-opus-5-5",
                                  requestedAt: "2026-11-30T10:00:00.000Z",
                                  startedAt: "2026-11-30T10:00:05.000Z",
                                  completedAt:
                                    answer === "running" ? null : "2026-11-30T12:00:00.000Z",
                                },
                              ],
                              items: [],
                              nextPosition: null,
                              hasMore: false,
                            }).pipe(Effect.orDie),
                      ),
                    ),
                }),
              ),
            ),
          ),
        ),
      );
    assert.deepEqual(Option.getOrUndefined(yield* read("running")), {
      closed: false,
      running: true,
      lastActivityAtMs: Date.parse("2026-11-30T10:00:05.000Z"),
    });
    assert.deepEqual(Option.getOrUndefined(yield* read("settled")), {
      closed: true,
      running: false,
      lastActivityAtMs: Date.parse("2026-11-30T12:00:00.000Z"),
    });
    assert.isTrue(Option.isNone(yield* read("unreachable")));
    const threadRead = {
      tool: "t3_thread_read",
      args: { threadId: "thread-on-box-2", limit: 1, runLimit: 1 },
    };
    assert.deepEqual(yield* Ref.get(calls), [threadRead, threadRead, threadRead]);
  }),
);

const peerThread = {
  threadId: "thread-on-box-2",
  projectId: "project-box-2",
  title: "auto: Dead code",
  createdBy: "user",
  creationSource: "web",
  status: "idle",
  latestRunId: "run-2",
  providerInstanceId: "claude_box-2",
  model: "claude-opus-5-5",
  runtimeMode: "full-access",
  interactionMode: "default",
  linkedPullRequest: null,
  titleRegeneration: null,
  branch: null,
  worktreePath: null,
  parentThreadId: null,
  relationshipToParent: null,
  runCount: 2,
  itemCount: 4,
  pendingRequestCount: 0,
  archived: false,
  settledAt: null,
  snoozed: false,
  snoozedUntil: null,
  createdAt: "2026-11-30T10:00:00.000Z",
  updatedAt: "2026-11-30T12:00:00.000Z",
};

it.effect("runs a fire that needs a worktree on this machine here without asking anyone", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<
      ReadonlyArray<{ environmentId: string; tool: string; args: unknown }>
    >([]);
    const { launchElsewhere } = yield* ScheduledTaskPlacement.ScheduledTaskPlacement;
    const placed = yield* launchElsewhere({
      task: {
        ...task,
        workspaceStrategy: { type: "existing_worktree", worktreePath: "/home/user/app-wt" },
      },
      prompt: task.prompt,
      fireKey: "auto-dead-code:1:scheduled",
    }).pipe(
      Effect.provide(
        placement({
          here: load(0.9, 10),
          peers: [{ environmentId: "box-2", resources: load(0.1, 100) }],
          calls,
        }),
      ),
    );
    assert.isTrue(Option.isNone(placed));
    assert.deepEqual(yield* Ref.get(calls), []);
  }),
);
