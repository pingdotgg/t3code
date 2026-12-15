import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  type CommandId,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  threadMoveMessageId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import { OrchestratorDispatchError } from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ThreadImportService from "./ThreadImportService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

// A thread handed off from another environment arrives with its conversation as run-less
// imported history, which the orchestrator hands to the first run here. The run itself is
// the orchestrator's; this covers what the import writes and that a retry writes nothing.

const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const source = {
  environmentId: EnvironmentId.make("environment:laptop"),
  threadId: ThreadId.make("thread:on-the-laptop"),
  handoffId: "handoff-1",
};
const history = [
  {
    role: "user" as const,
    text: "Find why the login test flakes.",
    createdAt: "2026-10-06T10:00:00.000Z",
  },
  {
    role: "assistant" as const,
    text: "The session cookie races the redirect.",
    createdAt: "2026-10-06T10:01:00.000Z",
  },
];
const request = {
  source,
  projectId: ProjectId.make("project:box"),
  title: "Flaky login test",
  modelSelection,
  runtimeMode: "full-access" as const,
  interactionMode: "default" as const,
  linkOrigin: { sessionId: "session-laptop", label: "T3 Code · Laptop" },
  messages: history,
  continuationPrompt: "Carry on from where you stopped on the laptop.",
};

const stores = Layer.mergeAll(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

const layerFor = (dispatched: Ref.Ref<ReadonlyArray<CommandId>>, rejectContinuation = false) =>
  ThreadImportService.layer.pipe(
    Layer.provide(
      Layer.unwrap(
        Effect.gen(function* () {
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          return Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (threadId) => projections.getThreadShell(threadId).pipe(Effect.orDie),
            dispatch: (command) =>
              Ref.update(dispatched, (seen) => [...seen, command.commandId]).pipe(
                Effect.andThen(
                  rejectContinuation
                    ? Effect.fail(
                        new OrchestratorDispatchError({
                          commandId: command.commandId,
                          commandType: command.type,
                          cause: "The model is unavailable.",
                        }),
                      )
                    : Effect.succeed({} as never),
                ),
              ),
            getThreadRecords: (threadId) =>
              Effect.succeed({
                runs: [
                  { id: RunId.make("run:continued"), userMessageId: threadMoveMessageId(threadId) },
                  { id: RunId.make("run:later"), userMessageId: "message:later" },
                ],
              } as never),
          });
        }),
      ),
    ),
    Layer.provide(EventSink.layer),
    Layer.provideMerge(stores),
    Layer.provide(NodeCrypto.layer),
  );

it.effect("an import writes the conversation as imported history, once", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      // A project still being cloned takes no new thread.
      const cloning = Effect.fail("still cloning" as const);
      const early = yield* imports.importThread({ ...request, admit: cloning }).pipe(Effect.flip);
      assert.equal(early, "still cloning");

      const first = yield* imports.importThread(request);
      assert.isTrue(first.created);
      assert.equal(first.runId, RunId.make("run:continued"));
      const projection = yield* projections.getThreadProjection(first.threadId);
      assert.equal(projection.thread.historyOrigin, "v1_import");
      assert.deepEqual(projection.thread.linkOrigin, request.linkOrigin);
      assert.deepEqual(
        projection.messages.map((message) => [message.role, message.text, message.runId]),
        history.map((message) => [message.role, message.text, null]),
      );

      // A retry returns the same thread, writes nothing, and replays the same command, even
      // where it would no longer be admitted.
      const retried = yield* imports.importThread({ ...request, admit: cloning });
      assert.deepEqual(retried, { ...first, created: false });
      const after = yield* projections.getThreadProjection(first.threadId);
      assert.equal(after.messages.length, history.length);
      const commands = yield* Ref.get(dispatched);
      assert.equal(commands.length, 2);
      assert.equal(commands[0], commands[1]);

      // Landing in another project is refused, not silently moved.
      const moved = yield* imports
        .importThread({ ...request, projectId: ProjectId.make("project:other") })
        .pipe(Effect.flip);
      assert.equal(moved._tag, "ThreadImportProjectMismatchError");

      // Another link cannot continue a thread it did not move here.
      const foreign = yield* imports
        .importThread({
          ...request,
          linkOrigin: { sessionId: "session-other", label: "T3 Code · Other" },
        })
        .pipe(Effect.flip);
      assert.equal(foreign._tag, "ThreadImportOtherLinkError");

      // Another handoff of the same source thread is a new thread; without a prompt, no run.
      const again = yield* imports.importThread({
        ...request,
        source: { ...source, handoffId: "handoff-2" },
        continuationPrompt: undefined,
      });
      assert.notEqual(again.threadId, first.threadId);
      assert.isNull(again.runId);
      assert.equal((yield* Ref.get(dispatched)).length, 2);
    }).pipe(Effect.provide(layerFor(dispatched)));
  }),
);

it.effect("a continuation failure still confirms the imported thread", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const first = yield* imports.importThread(request);
      assert.isTrue(first.created);
      assert.isNull(first.runId);
      const retried = yield* imports.importThread(request);
      assert.deepEqual(retried, { ...first, created: false });
    }).pipe(Effect.provide(layerFor(dispatched, true)));
  }),
);

it.effect(
  "rechecks admission inside the write transaction and undoes the workspace on failure",
  () =>
    Effect.gen(function* () {
      const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
      yield* Effect.gen(function* () {
        const imports = yield* ThreadImportService.ThreadImportService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        let deleted = false;
        let undone = false;
        const failure = yield* imports
          .importThread({
            ...request,
            admit: Effect.suspend(() =>
              deleted ? Effect.fail("project deleted" as const) : Effect.void,
            ),
            workspace: Effect.sync(() => {
              deleted = true;
              return {
                worktreePath: "/tmp/imported-worktree",
                branch: "handoff/branch",
                undo: Effect.sync(() => {
                  undone = true;
                }),
              };
            }),
          })
          .pipe(Effect.flip);
        assert.equal(failure, "project deleted");
        assert.isTrue(undone);
        const snapshot = yield* Effect.flatten(projections.readShellSnapshot());
        assert.equal(snapshot.threads.length, 0);
      }).pipe(Effect.provide(layerFor(dispatched)));
    }),
);

it.effect("completes workspace undo uninterruptibly when cancelled after admission rejection", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const undoStarted = yield* Deferred.make<void>();
      const releaseUndo = yield* Deferred.make<void>();
      let deleted = false;
      let undoCompleted = false;
      const fiber = yield* imports
        .importThread({
          ...request,
          admit: Effect.suspend(() =>
            deleted ? Effect.fail("project deleted" as const) : Effect.void,
          ),
          workspace: Effect.sync(() => {
            deleted = true;
            return {
              worktreePath: "/tmp/imported-worktree",
              branch: "handoff/branch",
              undo: Deferred.succeed(undoStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseUndo)),
                Effect.andThen(
                  Effect.sync(() => {
                    undoCompleted = true;
                  }),
                ),
              ),
            };
          }),
        })
        .pipe(Effect.forkChild);
      yield* Deferred.await(undoStarted);
      const interrupting = yield* Fiber.interrupt(fiber).pipe(Effect.forkChild);
      yield* Effect.yieldNow;
      assert.isFalse(undoCompleted);
      yield* Deferred.succeed(releaseUndo, undefined);
      yield* Fiber.join(interrupting);
      assert.isTrue(undoCompleted);
      const snapshot = yield* Effect.flatten(projections.readShellSnapshot());
      assert.equal(snapshot.threads.length, 0);
    }).pipe(Effect.provide(layerFor(dispatched)));
  }),
);
