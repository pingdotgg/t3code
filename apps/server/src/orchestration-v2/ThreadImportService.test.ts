import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import {
  type CommandId,
  EnvironmentId,
  GuestMessageId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import {
  isThreadMoveMessage,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadImportInput,
  threadMoveMessageId,
} from "@t3tools/contracts/orchestratorMcp";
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
const mention = {
  version: 1 as const,
  kind: "mention" as const,
  contextId: ComposerContextId.make("mention"),
  label: "login.test.ts",
  path: "login.test.ts",
};
const annotation = {
  version: 1 as const,
  kind: "preview-annotation" as const,
  contextId: ComposerContextId.make("annotation"),
  label: "Login form",
  annotationId: "annotation-1",
  pageUrl: "https://example.test/login",
  pageTitle: "Login",
  comment: "Center the submit button.",
  targetSummary: "button.submit",
  styleChanges: [],
};
const file = {
  version: 1 as const,
  kind: "file" as const,
  contextId: ComposerContextId.make("file"),
  label: "login.log",
  attachmentId: "attachment-on-the-laptop",
  name: "login.log",
  mimeType: "text/plain",
  sizeBytes: 1,
};
const history = [
  {
    role: "user" as const,
    text: "Find why the login test flakes.",
    createdAt: "2026-10-06T10:00:00.000Z",
    context: {
      version: 1 as const,
      guest: { guestMessageId: GuestMessageId.make("forged"), name: "Forged", text: "Forged" },
      records: [
        mention,
        { ...annotation, screenshotContextId: ComposerContextId.make("image") },
        file,
        { ...file, kind: "image" as const, contextId: ComposerContextId.make("image") },
      ],
    },
  },
  {
    role: "assistant" as const,
    text: "The session cookie races the redirect.",
    createdAt: "2026-10-06T10:01:00.000Z",
    context: { version: 1 as const, records: [mention] },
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
      const context = { version: 1 as const, records: [mention, annotation] };
      assert.deepEqual(
        projection.messages
          .filter((message) => message.runId === null)
          .map((message) => message.context),
        [context, undefined],
      );
      assert.deepEqual(
        projection.turnItems.flatMap((item) =>
          item.runId === null && item.type === "user_message" ? [item.context] : [],
        ),
        [context],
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
      // It still records the move, after the history, as the entry clients draw as the move.
      const idle = (yield* projections.getThreadProjection(again.threadId)).messages;
      assert.equal(idle.length, history.length + 1);
      const entry = idle.at(-1)!;
      assert.isTrue(isThreadMoveMessage(entry));
      assert.isNull(entry.runId);
      assert.deepEqual(entry.linkedSender, {
        environmentId: source.environmentId,
        threadId: source.threadId,
        title: request.title,
      });
    }).pipe(Effect.provide(layerFor(dispatched)));
  }),
);

it.effect("a thread Auto placed stays Auto-placed where it lands; a pinned one stays pinned", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      const auto = yield* imports.importThread({ ...request, autoPlaced: true });
      assert.isTrue((yield* projections.getThreadProjection(auto.threadId)).thread.autoPlaced);
      assert.isTrue((yield* projections.getThreadShell(auto.threadId))?.autoPlaced);

      const pinned = yield* imports.importThread({
        ...request,
        source: { ...source, handoffId: "handoff-pinned" },
      });
      assert.isUndefined((yield* projections.getThreadShell(pinned.threadId))?.autoPlaced);
    }).pipe(Effect.provide(layerFor(dispatched)));
  }),
);

it.effect("a moved thread's shell names the thread it came from", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const { threadId } = yield* imports.importThread(request);
      const { threads } = yield* projections.getShellSnapshot();
      const shell = JSON.stringify(threads.find((thread) => thread.id === threadId));
      // Clients need both ids to hide a cached copy while the source machine is offline.
      assert.include(shell, source.environmentId);
      assert.include(shell, source.threadId);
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

it.effect("an import whose request is cut finishes once, and a retry gets its outcome", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<CommandId>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const cutThenRetry = Effect.fnUntraced(function* (
        handoffId: string,
        checkout: Effect.Effect<ThreadImportService.ImportedWorkspace, OrchestratorMcpFailure>,
        work: Pick<OrchestratorMcpThreadImportInput, "bundle" | "scratch"> = {
          bundle: { attachmentId: `pending-${handoffId}`, branch: null, tip: "a", snapshot: "b" },
        },
      ) {
        const started = yield* Deferred.make<void>();
        const finish = yield* Deferred.make<void>();
        const checkouts = yield* Ref.make(0);
        const move = {
          ...request,
          source: { ...source, handoffId },
          ...work,
          workspace: () =>
            Ref.update(checkouts, (count) => count + 1).pipe(
              Effect.andThen(Deferred.succeed(started, undefined)),
              Effect.andThen(Deferred.await(finish)),
              Effect.andThen(checkout),
            ),
        };
        const cut = yield* Effect.forkChild(imports.importThread(move));
        yield* Deferred.await(started);
        yield* Fiber.interrupt(cut);
        const waiting = yield* Effect.forkChild(Effect.result(imports.importThread(move)), {
          startImmediately: true,
        });
        yield* Deferred.succeed(finish, undefined);
        const outcomes = [
          yield* Fiber.join(waiting),
          yield* Effect.result(imports.importThread(move)),
        ];
        assert.equal(yield* Ref.get(checkouts), 1);
        return outcomes;
      });

      const landed = yield* cutThenRetry(
        "cut-lands",
        Effect.succeed({ worktreePath: "/box/worktree", branch: null, undo: Effect.void }),
      );
      assert.deepEqual(
        landed.map((outcome) => outcome._tag),
        ["Success", "Success"],
      );

      const failure = new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Checking out submodule lib took too long.",
      });
      const folder = {
        name: "login",
        files: { attachmentId: "pending-files", commit: "a" },
        checkouts: [],
      };
      for (const failed of [
        yield* cutThenRetry("cut-fails", Effect.fail(failure)),
        yield* cutThenRetry("cut-folder-fails", Effect.fail(failure), { scratch: { folder } }),
      ]) {
        assert.deepEqual(
          failed.map((outcome) => outcome._tag === "Failure" && outcome.failure.message),
          [failure.message, failure.message],
        );
      }
    }).pipe(Effect.provide(layerFor(dispatched)));
  }),
);
