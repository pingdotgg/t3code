import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ThreadId, type OrchestrationV2ServerCommand } from "@t3tools/contracts";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as BackgroundPolicy from "../background/BackgroundPolicy.ts";
import * as HostPowerMonitor from "../background/HostPowerMonitor.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as EventSink from "./EventSink.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as WorktreeBranchSync from "./WorktreeBranchSync.ts";
import { makeThread, threadCreatedEvent } from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

it.effect(
  "reconciles shared worktree branches without changing root checkouts or detached HEADs",
  () =>
    Effect.gen(function* () {
      const reconciled = yield* Deferred.make<void>();
      const quiescence = Quiescence.makeController();
      const commands: OrchestrationV2ServerCommand[] = [];
      let linkResolutions = 0;
      const now = yield* DateTime.now;

      const databaseLayer = SqlitePersistence.layerMemory;
      const baseRuntime = ProviderReplayHarness.layerWithRegistry(
        { name: "worktree-branch-sync" },
        ProviderAdapterRegistry.layerFromAdapters([]),
        { databaseLayer, runEffectWorker: false },
      );
      const decoratedThreads = Layer.effect(
        ThreadManagement.ThreadManagementService,
        Effect.gen(function* () {
          const threads = yield* ThreadManagement.ThreadManagementService;
          return ThreadManagement.ThreadManagementService.of({
            ...threads,
            dispatch: (command) =>
              Effect.gen(function* () {
                commands.push(command);
                if (
                  command.type === "thread.metadata.update" &&
                  command.threadId === ThreadId.make("generated")
                ) {
                  return yield* new Orchestrator.OrchestratorDispatchError({
                    commandId: command.commandId,
                    commandType: command.type,
                    cause: "Thread moved before branch metadata could be applied.",
                  });
                }
                return { sequence: commands.length, storedEvents: [] };
              }),
          });
        }),
      ).pipe(Layer.provide(baseRuntime));

      const layer = Layer.mergeAll(
        baseRuntime,
        decoratedThreads,
        Layer.succeed(Quiescence.Quiescence, quiescence.tracker),
        FileSystem.layerNoop({
          // The link is retargeted to /worktree after the first event resolves it.
          realPath: (path) =>
            Effect.succeed(
              path === "/link/worktree"
                ? linkResolutions++ === 0
                  ? "/elsewhere"
                  : "/worktree"
                : path,
            ),
        }),
      );

      yield* Effect.gen(function* () {
        const sink = yield* EventSink.EventSinkV2;
        const seeded = [
          makeThread(ThreadId.make("generated"), now, {
            branch: "t3/unify-converter-branches",
            worktreePath: "/worktree",
            updatedAt: DateTime.add(now, { minutes: 1 }),
          }),
          makeThread(ThreadId.make("shared"), now, {
            branch: "t3/bfc349ae",
            worktreePath: "/link/worktree",
          }),
          makeThread(ThreadId.make("current"), now, {
            branch: "union",
            worktreePath: "/worktree",
          }),
          makeThread(ThreadId.make("root"), now, {
            branch: "main",
            worktreePath: null,
          }),
          makeThread(ThreadId.make("other"), now, {
            branch: "feature",
            worktreePath: "/other",
          }),
          makeThread(ThreadId.make("archived"), now, {
            branch: "t3/bfc349ae",
            worktreePath: "/worktree",
            archivedAt: now,
          }),
        ];
        yield* sink.write({
          events: seeded.map((thread) => threadCreatedEvent(`seed:${thread.id}`, thread, now)),
        });

        yield* Layer.build(
          WorktreeBranchSync.layerWith({
            currentBranch: () => Effect.succeed("union"),
            branchChanges: Stream.fromIterable([null, "t3/bfc349ae", "union"]).pipe(
              Stream.map((refName) => ({ cwd: "/worktree", refName })),
              Stream.ensuring(Deferred.succeed(reconciled, undefined)),
            ),
          }),
        );
        yield* Deferred.await(reconciled);
        yield* quiescence.awaitIdle;
        assert.deepEqual(
          commands.map((command) => {
            assert.equal(command.type, "thread.metadata.update");
            if (command.type !== "thread.metadata.update") throw new Error("Unexpected command");
            return [
              command.threadId,
              command.branch,
              command.expectedBranch,
              command.expectedWorktreePath,
            ];
          }),
          [
            ["shared", "union", "t3/bfc349ae", "/link/worktree"],
            ["generated", "union", "t3/unify-converter-branches", "/worktree"],
            ["archived", "union", "t3/bfc349ae", "/worktree"],
          ],
        );
      }).pipe(Effect.provide(layer));
    }),
);

it.effect("wires WorktreeBranchSync.layer over VcsStatusBroadcaster and GitWorkflowService", () =>
  Effect.gen(function* () {
    const databaseLayer = SqlitePersistence.layerMemory;
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "worktree-branch-sync-default-layer" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer, runEffectWorker: false },
    );
    const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-wbs-layer-" }).pipe(
      Layer.provideMerge(NodeServices.layer),
      Layer.provideMerge(NodeCrypto.layer),
    );
    const layerSettings = ServerSettings.layerTest();
    const vcsSupport = Layer.mergeAll(VcsDriverRegistry.layer, GitVcsDriver.layer).pipe(
      Layer.provideMerge(Layer.mergeAll(VcsProcess.layer, VcsProjectConfig.layer)),
      Layer.provideMerge(layerConfig),
    );
    const gitWorkflow = GitWorkflowService.layerGitOnly.pipe(Layer.provideMerge(vcsSupport));
    const backgroundPolicy = BackgroundPolicy.layer.pipe(
      Layer.provide(Layer.effect(HostPowerMonitor.HostPowerMonitor, HostPowerMonitor.make())),
      Layer.provideMerge(layerSettings),
    );
    const broadcaster = VcsStatusBroadcaster.layer.pipe(
      Layer.provideMerge(Layer.mergeAll(gitWorkflow, backgroundPolicy, baseRuntime)),
    );
    yield* Layer.build(
      WorktreeBranchSync.layer.pipe(
        Layer.provideMerge(broadcaster),
        Layer.provideMerge(gitWorkflow),
        Layer.provideMerge(baseRuntime),
      ),
    );
  }).pipe(Effect.scoped),
);
