import { assert, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ServerCommand } from "@t3tools/contracts/orchestrationV2";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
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

it.effect("backfills active and archived worktrees without a branch-change event", () =>
  Effect.gen(function* () {
    const commands: OrchestrationV2ServerCommand[] = [];
    const now = yield* DateTime.now;
    const databaseLayer = SqlitePersistence.layerMemory;
    const baseRuntime = ProviderReplayHarness.layerWithRegistry(
      { name: "worktree-branch-backfill" },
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
            Effect.sync(() => {
              commands.push(command);
              return { sequence: commands.length, storedEvents: [] };
            }),
        });
      }),
    ).pipe(Layer.provide(baseRuntime));
    const layer = Layer.mergeAll(
      baseRuntime,
      decoratedThreads,
      FileSystem.layerNoop({ realPath: (path) => Effect.succeed(path) }),
    );

    yield* Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const seeded = [
        makeThread(ThreadId.make("active"), now, {
          branch: "generated",
          worktreePath: "/worktree",
        }),
        makeThread(ThreadId.make("archived"), now, {
          branch: null,
          worktreePath: "/worktree",
          archivedAt: now,
        }),
        makeThread(ThreadId.make("root"), now, { branch: "main", worktreePath: null }),
      ];
      yield* sink.write({
        events: seeded.map((thread) => threadCreatedEvent(`seed:${thread.id}`, thread, now)),
      });
      yield* WorktreeBranchSync.backfillWith(() => Effect.succeed("actual"));
      assert.deepEqual(
        commands.map((command) => {
          if (command.type !== "thread.metadata.update") throw new Error("Unexpected command");
          return [command.threadId, command.branch, command.expectedBranch];
        }),
        [
          ["active", "actual", "generated"],
          ["archived", "actual", null],
        ],
      );
    }).pipe(Effect.provide(layer));
  }),
);
