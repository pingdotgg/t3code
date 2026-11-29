import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ScheduledTask,
  type HostResourcesSnapshot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";
import * as Schema from "effect/Schema";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as PeerLinks from "../peer/PeerLinks.ts";
import * as PeerMcpClient from "../peer/PeerMcpClient.ts";
import * as ProjectService from "../project/ProjectService.ts";
import { RepositoryIdentityResolver } from "../project/RepositoryIdentityResolver.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as HostResources from "../resourceTelemetry/HostResources.ts";
import * as ScheduledTaskPlacement from "./ScheduledTaskPlacement.ts";

const REPOSITORY = "github.com/acme/app";
const GiB = 1024 ** 3;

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

const load = (cpuUtilization: number, availableGiB: number): HostResourcesSnapshot => ({
  // Placement compares receipt times, not the sampling clock.
  sampledAt: 0,
  cpuUtilization,
  cpuCount: 32,
  availableMemoryBytes: availableGiB * GiB,
  totalMemoryBytes: 128 * GiB,
});

interface Peer {
  readonly environmentId: string;
  readonly resources: HostResourcesSnapshot | undefined;
  readonly projects?: ReadonlyArray<{ id: string; canonicalKey: string }>;
  readonly launch?: "ok" | "refuse" | "drop";
  readonly access?: "read-only" | "full-access";
  readonly status?: "reachable" | "unreachable";
}

const project = (id: string, canonicalKey: string) => ({
  id,
  title: id,
  workspaceRoot: `/home/user/${id}`,
  repositoryIdentity: {
    canonicalKey,
    locator: { source: "git-remote", remoteName: "origin", remoteUrl: `https://${canonicalKey}` },
  },
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-11-28T00:00:00.000Z",
  updatedAt: "2026-11-28T00:00:00.000Z",
  deletedAt: null,
});

const placement = (input: {
  readonly here: HostResourcesSnapshot;
  readonly peers: ReadonlyArray<Peer>;
  readonly calls: Ref.Ref<ReadonlyArray<{ environmentId: string; tool: string; args: unknown }>>;
  readonly enabled?: boolean;
}) => {
  const byId = new Map(input.peers.map((peer) => [peer.environmentId, peer]));
  return ScheduledTaskPlacement.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(PeerLinks.PeerLinks)({
          enabled: Effect.succeed(input.enabled ?? true),
          list: Effect.succeed(
            input.peers.map((peer) => ({
              environmentId: EnvironmentId.make(peer.environmentId),
              label: peer.environmentId,
              urls: [`https://${peer.environmentId}`],
              access: peer.access ?? "full-access",
              linkedAt: DateTime.makeUnsafe("2026-11-27T00:00:00.000Z"),
              expiresAt: DateTime.makeUnsafe("2026-12-27T00:00:00.000Z"),
              lastReachedAt: null,
              lastError: null,
              status: peer.status ?? "reachable",
            })),
          ),
        }),
        Layer.mock(PeerMcpClient.PeerMcpClient)({
          call: ({ environmentId, tool, arguments: args, success }) =>
            Effect.gen(function* () {
              yield* Ref.update(input.calls, (calls) => [...calls, { environmentId, tool, args }]);
              const peer = byId.get(environmentId)!;
              const result = (() => {
                switch (tool) {
                  case "t3_environment_read":
                    return {
                      environmentId,
                      label: environmentId,
                      serverVersion: "0.1.149",
                      platform: { os: "linux", arch: "x64" },
                      preferences: {
                        defaultThreadEnvMode: "local",
                        newWorktreesStartFromOrigin: true,
                        enableProviderUpdateChecks: true,
                        backgroundActivity: { profile: "balanced" },
                        sourceControlWritingStyle: {
                          mode: "default",
                          followChangeRequestTemplates: true,
                          customInstructions: "",
                          truncated: false,
                        },
                      },
                      ...(peer.resources === undefined ? {} : { resources: peer.resources }),
                    };
                  case "t3_project_list":
                    return {
                      projects: (
                        peer.projects ?? [
                          { id: `project-${environmentId}`, canonicalKey: REPOSITORY },
                        ]
                      ).map(({ id, canonicalKey }) => project(id, canonicalKey)),
                      nextCursor: null,
                    };
                  case "orchestrator_capabilities":
                    return {
                      parentThreadId: null,
                      inheritedProviderInstanceId: null,
                      inheritedModel: null,
                      runtimeMode: "full-access",
                      interactionMode: "default",
                      providers: [
                        {
                          providerInstanceId: `codex_${environmentId}`,
                          driverKind: "codex",
                          displayName: null,
                          models: [],
                          canRunChildTask: true,
                          canRunCrossProviderChildTask: true,
                          constraints: [],
                        },
                        {
                          providerInstanceId: `claude_${environmentId}`,
                          driverKind: "claudeAgent",
                          displayName: null,
                          models: [],
                          canRunChildTask: true,
                          canRunCrossProviderChildTask: true,
                          constraints: [],
                        },
                      ],
                      features: {
                        appOwnedSubagents: true,
                        asyncPolling: true,
                        cancellation: true,
                        batchThreadCreation: true,
                        threadManagement: true,
                        incrementalThreadRead: true,
                        scheduledTasks: true,
                        maxBatchThreads: 10,
                      },
                    };
                  case "t3_thread_launch":
                    if (peer.launch !== undefined && peer.launch !== "ok") return peer.launch;
                    return {
                      threadId: `thread-on-${environmentId}`,
                      projectId: `project-${environmentId}`,
                      modelSelection: {
                        instanceId: `claude_${environmentId}`,
                        model: "claude-opus-5-5",
                      },
                      runId: null,
                      status: null,
                    };
                }
                throw new Error(`unexpected tool ${tool}`);
              })();
              if (result === "refuse")
                return yield* new OrchestratorMcpFailure({
                  code: "model_unavailable",
                  message: "That model is not available there.",
                });
              if (result === "drop")
                return yield* new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "The linked environment stopped answering.",
                });
              return yield* Schema.decodeEffect(success)(result).pipe(Effect.orDie);
            }),
        }),
        Layer.mock(HostResources.HostResources)({ read: Effect.succeed(input.here) }),
        Layer.mock(ProjectService.ProjectService)({
          getById: () => Effect.succeedSome({ workspaceRoot: "/home/user/app" } as never),
        }),
        Layer.mock(RepositoryIdentityResolver)({
          resolve: () => Effect.succeed({ canonicalKey: REPOSITORY } as never),
        }),
        Layer.mock(ProviderRegistry.ProviderRegistry)({
          getProviders: Effect.succeed([
            { instanceId: "claude_here", driver: "claudeAgent" } as never,
          ]),
        }),
        Layer.mock(ServerEnvironment.ServerEnvironment)({
          getEnvironmentId: Effect.succeed(EnvironmentId.make("here")),
        }),
      ),
    ),
  );
};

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
const fires = (count: number) =>
  Effect.gen(function* () {
    const { launchElsewhere } = yield* ScheduledTaskPlacement.ScheduledTaskPlacement;
    return yield* Effect.forEach(
      Array.from({ length: count }, (_, index) => index),
      (index) =>
        launchElsewhere({
          task,
          prompt: task.prompt,
          fireKey: `auto-dead-code:${index}:scheduled`,
        }),
    );
  });

it.effect("spreads a burst of fires over equal machines, counting the ones that ran here", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<
      ReadonlyArray<{ environmentId: string; tool: string; args: unknown }>
    >([]);
    const placed = yield* fires(6).pipe(
      Effect.provide(
        placement({
          here: load(0.1, 100),
          peers: [{ environmentId: "box-2", resources: load(0.1, 100) }],
          calls,
        }),
      ),
    );
    assert.equal(placed.filter(Option.isNone).length, 3);
    assert.equal(placed.filter(Option.isSome).length, 3);
  }),
);

it.effect("stops counting a fire against its machine after a minute", () =>
  Effect.gen(function* () {
    const { launchElsewhere } = yield* ScheduledTaskPlacement.ScheduledTaskPlacement;
    const fire = (index: number) =>
      launchElsewhere({ task, prompt: task.prompt, fireKey: `auto-dead-code:${index}:scheduled` });
    // Equal machines tie, and a tie runs here.
    assert.isTrue(Option.isNone(yield* fire(0)));
    yield* TestClock.adjust("59 seconds");
    assert.isTrue(Option.isSome(yield* fire(1)));
    yield* TestClock.adjust("2 seconds");
    // The first fire has aged out; the second still counts against box-2.
    assert.isTrue(Option.isNone(yield* fire(2)));
  }).pipe(
    Effect.provide(
      placement({
        here: load(0.1, 100),
        peers: [{ environmentId: "box-2", resources: load(0.1, 100) }],
        calls: Ref.makeUnsafe<
          ReadonlyArray<{ environmentId: string; tool: string; args: unknown }>
        >([]),
      }),
    ),
  ),
);

it.effect("runs here when this server is the least busy", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<
      ReadonlyArray<{ environmentId: string; tool: string; args: unknown }>
    >([]);
    const placed = yield* place.pipe(
      Effect.provide(
        placement({
          here: load(0.1, 110),
          peers: [{ environmentId: "box-2", resources: load(0.7, 40) }],
          calls,
        }),
      ),
    );
    assert.isTrue(Option.isNone(placed));
    assert.isFalse((yield* Ref.get(calls)).some((call) => call.tool === "t3_thread_launch"));
  }),
);

it.effect("leaves out machines that cannot take the run, and runs here if none can", () =>
  Effect.gen(function* () {
    const calls = yield* Ref.make<
      ReadonlyArray<{ environmentId: string; tool: string; args: unknown }>
    >([]);
    const placed = yield* place.pipe(
      Effect.provide(
        placement({
          here: load(0.9, 10),
          peers: [
            // An older server reports no load.
            { environmentId: "old", resources: undefined },
            {
              environmentId: "other-repo",
              resources: load(0, 120),
              projects: [{ id: "p", canonicalKey: "github.com/acme/other" }],
            },
            {
              environmentId: "two-clones",
              resources: load(0, 120),
              projects: [
                { id: "a", canonicalKey: REPOSITORY },
                { id: "b", canonicalKey: REPOSITORY },
              ],
            },
            { environmentId: "read-only", resources: load(0, 120), access: "read-only" },
            { environmentId: "asleep", resources: load(0, 120), status: "unreachable" },
          ],
          calls,
        }),
      ),
    );
    assert.isTrue(Option.isNone(placed));
    const asked = new Set((yield* Ref.get(calls)).map((call) => call.environmentId));
    assert.isFalse(asked.has("read-only"));
    assert.isFalse(asked.has("asleep"));
  }),
);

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
