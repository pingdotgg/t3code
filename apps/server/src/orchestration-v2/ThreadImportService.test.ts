import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import { type CommandId, EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { OrchestratorMcpFailure, threadMoveMessageId } from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import { OrchestratorDispatchError } from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ThreadImportService from "./ThreadImportService.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";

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

const codexAdapter: ProviderAdapter.ProviderAdapter["Service"] = {
  instanceId: ProviderInstanceId.make("codex"),
  driver: ProviderDriverKind.make("codex"),
  getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("ThreadImportService test does not run the effect worker"),
};

const layerFor = (dispatched: Ref.Ref<ReadonlyArray<CommandId>>, rejectContinuation = false) => {
  const baseRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "thread-import-service" },
    ProviderAdapterRegistry.layerFromAdapters([codexAdapter]),
    {
      databaseLayer: SqlitePersistence.layerMemory,
      runEffectWorker: false,
      settings: {
        providerInstances: {
          [modelSelection.instanceId]: { driver: codexAdapter.driver, enabled: true },
        },
      },
    },
  );
  const decoratedThreads = Layer.effect(
    ThreadManagement.ThreadManagementService,
    Effect.gen(function* () {
      const threads = yield* ThreadManagement.ThreadManagementService;
      return ThreadManagement.ThreadManagementService.of({
        ...threads,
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
                : threads.dispatch(command),
            ),
          ),
      });
    }),
  ).pipe(Layer.provide(baseRuntime));

  return Layer.mergeAll(
    baseRuntime,
    ThreadImportService.layer.pipe(
      Layer.provide(Layer.mergeAll(baseRuntime, decoratedThreads, NodeCrypto.layer)),
    ),
  );
};

it.effect("an import writes the conversation as imported history, once", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      const first = yield* imports.importThread(request);
      assert.isTrue(first.created);
      assert.isNotNull(first.runId);
      const projection = yield* projections.getThreadProjection(first.threadId);
      assert.equal(projection.thread.historyOrigin, "v1_import");
      assert.deepEqual(projection.thread.linkOrigin, request.linkOrigin);
      assert.deepEqual(
        projection.messages
          .filter((message) => message.runId === null)
          .map((message) => [message.role, message.text, message.runId]),
        history.map((message) => [message.role, message.text, null]),
      );
      const continuedRun = projection.runs.find((run) => run.id === first.runId);
      assert.equal(continuedRun?.userMessageId, threadMoveMessageId(first.threadId));

      // A retry returns the same thread, writes nothing, and replays the same command.
      const retried = yield* imports.importThread(request);
      assert.deepEqual(retried, { ...first, created: false });
      const after = yield* projections.getThreadProjection(first.threadId);
      assert.equal(
        after.messages.filter((message) => message.runId === null).length,
        history.length,
      );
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

it.effect.each(["lands", "fails"] as const)(
  "a checkout that outlives its request %s for the retry, prepared once",
  (ending) =>
    Effect.gen(function* () {
      const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
      yield* Effect.gen(function* () {
        const imports = yield* ThreadImportService.ThreadImportService;
        const preparing = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        let prepared = 0;
        const refusal = new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "Checking out submodule libs/a took too long.",
        });
        const moving = {
          ...request,
          bundle: { attachmentId: "pending-1", branch: null, tip: "tip", snapshot: "snapshot" },
          workspace: () =>
            Effect.gen(function* () {
              prepared += 1;
              yield* Deferred.succeed(preparing, undefined);
              yield* Deferred.await(finish);
              if (ending === "fails") return yield* refusal;
              return { worktreePath: "/worktrees/moved", branch: null, undo: Effect.void };
            }),
        };
        // The tunnel cuts the first request while the checkout is still being prepared.
        const cut = yield* imports.importThread(moving).pipe(Effect.forkChild);
        yield* Deferred.await(preparing);
        yield* Fiber.interrupt(cut);

        const retry = yield* imports.importThread(moving).pipe(Effect.result, Effect.forkChild);
        yield* Deferred.succeed(finish, undefined);
        const outcome = yield* Fiber.join(retry);
        const late = yield* imports.importThread(moving).pipe(Effect.result);
        assert.equal(prepared, 1);
        if (ending === "fails") {
          assert.deepInclude(outcome, { _tag: "Failure", failure: refusal });
          assert.deepInclude(late, { _tag: "Failure", failure: refusal });
        } else {
          assert.equal(outcome._tag, "Success");
          assert.equal(late._tag, "Success");
          assert.deepEqual(yield* imports.stopImport(source), { stopped: false });
        }
      }).pipe(Effect.provide(layerFor(dispatched)));
    }),
);

it.effect("a stopped import takes its checkout back and refuses late requests", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const preparing = yield* Deferred.make<void>();
      const rolledBack = yield* Deferred.make<void>();
      const workspace = () =>
        Deferred.succeed(preparing, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(rolledBack, undefined)),
        );
      const waiting = yield* imports
        .importThread({ ...request, workspace })
        .pipe(Effect.exit, Effect.forkChild);
      yield* Deferred.await(preparing);
      assert.deepEqual(yield* imports.stopImport(source), { stopped: true });
      assert.isTrue(yield* Deferred.isDone(rolledBack));
      assert.equal((yield* Fiber.join(waiting))._tag, "Failure");
      const late = yield* imports.importThread(request).pipe(Effect.flip);
      assert.equal(late.message, "This move was stopped.");
    }).pipe(Effect.provide(layerFor(dispatched)));
  }),
);
