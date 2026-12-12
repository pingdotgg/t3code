import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  EventId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ServerCommand,
  OrchestratorMcpFailure,
  OrchestratorMcpThreadImportInput,
  ProjectId,
  PROVIDER_SEND_TURN_MAX_INPUT_CHARS,
  ProviderInstanceId,
  RunId,
  ThreadId,
  threadMoveMessageId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";
import * as HandoffImport from "../peer/handoff/HandoffImport.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ImportedHistory from "./importedHistory.ts";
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
  linkOrigin: { sessionId: "session-laptop", label: "RuCode · Laptop" },
  messages: history,
  continuationPrompt: "Carry on from where you stopped on the laptop.",
};

const stores = Layer.mergeAll(EventStore.layer, ProjectionStore.layer).pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);

type Command = OrchestrationV2ServerCommand;

const layerDeparture = (
  departure:
    | Effect.Success<ReturnType<HandoffImport.HandoffImport["Service"]["departure"]>>
    | undefined,
) =>
  departure === undefined
    ? Layer.empty
    : Layer.mock(HandoffImport.HandoffImport)({ departure: () => Effect.succeed(departure) });

const layerFor = (
  dispatched: Ref.Ref<ReadonlyArray<Command>>,
  options: {
    readonly rejectContinuation?: boolean;
    /** While positive, a `message.dispatch` is rejected, and it counts down. */
    readonly rejectMessages?: Ref.Ref<number>;
    readonly departure?: Effect.Success<
      ReturnType<HandoffImport.HandoffImport["Service"]["departure"]>
    >;
    /** The provider instances this server has; a message naming another is refused, as the orchestrator does. */
    readonly configuredInstances?: ReadonlyArray<ProviderInstanceId>;
    /** Threads with a run in the given status. */
    readonly runStatuses?: ReadonlyMap<ThreadId, string>;
  } = {},
) =>
  ThreadImportService.layer.pipe(
    Layer.provide(
      Layer.unwrap(
        Effect.gen(function* () {
          const projections = yield* ProjectionStore.ProjectionStoreV2;
          return Layer.mock(ThreadManagement.ThreadManagementService)({
            getThreadShell: (threadId) => projections.getThreadShell(threadId).pipe(Effect.orDie),
            getShellSnapshot: (filter) => projections.getShellSnapshot(filter).pipe(Effect.orDie),
            dispatch: (command) =>
              Ref.update(dispatched, (seen) => [...seen, command]).pipe(
                Effect.andThen(
                  command.type === "message.dispatch" && options.rejectMessages !== undefined
                    ? Ref.getAndUpdate(options.rejectMessages, (left) => Math.max(0, left - 1))
                    : Effect.succeed(0),
                ),
                Effect.andThen((rejectingMessage) =>
                  options.rejectContinuation === true ||
                  rejectingMessage > 0 ||
                  (command.type === "message.dispatch" &&
                    options.configuredInstances !== undefined &&
                    command.modelSelection !== undefined &&
                    !options.configuredInstances.includes(command.modelSelection.instanceId))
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
            getThreadRecords: (threadId, fields, filter) =>
              options.runStatuses?.has(threadId) === true
                ? Effect.succeed({
                    runs: [
                      {
                        id: RunId.make(`run:${threadId}`),
                        userMessageId: "message:elsewhere",
                        status: options.runStatuses.get(threadId),
                      },
                    ],
                  } as never)
                : fields.includes("runs" as never)
                  ? Ref.get(dispatched).pipe(
                      Effect.map(
                        (commands) =>
                          ({
                            runs: [
                              {
                                id: RunId.make("run:continued"),
                                userMessageId: threadMoveMessageId(threadId),
                              },
                              { id: RunId.make("run:later"), userMessageId: "message:later" },
                              ...commands.flatMap((command) =>
                                command.type === "message.dispatch" &&
                                command.threadId === threadId &&
                                command.messageId !== threadMoveMessageId(threadId)
                                  ? [
                                      {
                                        id: RunId.make("run:returned"),
                                        userMessageId: command.messageId,
                                      },
                                    ]
                                  : [],
                              ),
                            ],
                          }) as never,
                      ),
                    )
                  : projections.getThreadRecords(threadId, fields, filter).pipe(Effect.orDie),
          });
        }),
      ),
    ),
    Layer.provideMerge(layerDeparture(options.departure)),
    Layer.provideMerge(
      options.configuredInstances === undefined
        ? Layer.empty
        : Layer.mock(ProviderRegistry.ProviderRegistry)({
            getProviders: Effect.succeed(
              options.configuredInstances.map((instanceId) => ({ instanceId }) as never),
            ),
          }),
    ),
    Layer.provideMerge(EventSink.layer),
    Layer.provideMerge(stores),
    Layer.provide(
      Layer.succeed(HostProcess.Environment, {
        DISPATCH_INITIATIVES_ROOT: "/nonexistent/t3-thread-import-initiatives",
      }),
    ),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-thread-import-" })),
    Layer.provide(Layer.mergeAll(NodeCrypto.layer, NodeServices.layer)),
  );

it.effect("an import writes the conversation as imported history, once", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<Command>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;

      const first = yield* imports.importThread(request);
      assert.isTrue(first.created);
      assert.equal(first.runId, RunId.make("run:continued"));
      const projection = yield* projections.getThreadProjection(first.threadId);
      assert.equal(projection.thread.historyOrigin, "v1_import");
      assert.deepEqual(projection.thread.linkOrigin, request.linkOrigin);
      assert.notProperty(projection.thread, "handoffLeftOut");
      assert.deepEqual(
        projection.messages.map((message) => [message.role, message.text, message.runId]),
        history.map((message) => [message.role, message.text, null]),
      );

      // A retry returns the same thread, writes nothing, and replays the same command.
      const retried = yield* imports.importThread(request);
      assert.deepEqual(retried, { ...first, created: false });
      const after = yield* projections.getThreadProjection(first.threadId);
      assert.equal(after.messages.length, history.length);
      const commands = yield* Ref.get(dispatched);
      assert.equal(commands.length, 2);
      assert.equal(commands[0]?.commandId, commands[1]?.commandId);

      // Landing in another project is refused, not silently moved.
      const moved = yield* imports
        .importThread({ ...request, projectId: ProjectId.make("project:other") })
        .pipe(Effect.flip);
      assert.equal(moved._tag, "ThreadImportProjectMismatchError");

      // Another link cannot continue a thread it did not move here.
      const foreign = yield* imports
        .importThread({
          ...request,
          linkOrigin: { sessionId: "session-other", label: "RuCode · Other" },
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
    const dispatched = yield* Ref.make<ReadonlyArray<Command>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const first = yield* imports.importThread(request);
      assert.isTrue(first.created);
      assert.isNull(first.runId);
      const retried = yield* imports.importThread(request);
      assert.deepEqual(retried, { ...first, created: false });
    }).pipe(Effect.provide(layerFor(dispatched, { rejectContinuation: true })));
  }),
);

// The laptop's thread moved to the box, where it became `boxThreadId`; the box now moves it back.
const originalId = ThreadId.make("thread:laptop-original");
const laptopProject = ProjectId.make("project:laptop");
const box = EnvironmentId.make("environment:box");
const boxThreadId = ThreadId.make("thread:import:on-the-box");
const originalCheckout = "/home/user/app";
const returnSource = { environmentId: box, threadId: boxThreadId, handoffId: "abcdef0123456789" };
const bundle = {
  attachmentId: "pending:bundle",
  branch: "fix/login",
  tip: "a".repeat(40),
  snapshot: "b".repeat(40),
};

const decodeImport = Schema.decodeUnknownSync(OrchestratorMcpThreadImportInput);
const wireLimitPaths = Array.from({ length: 10_000 }, (_, index) => `vendor/repo-${index}`);

it.each([
  { description: "an empty list", leftOut: [], paths: [] },
  {
    description: "paths with surrounding whitespace",
    leftOut: [" vendor/first ", "vendor/second"],
    paths: ["vendor/first", "vendor/second"],
  },
  { description: "10,000 paths", leftOut: wireLimitPaths, paths: wireLimitPaths },
])("the import wire preserves $description", ({ leftOut, paths }) => {
  const decoded = decodeImport({ ...request, bundle: { ...bundle, leftOut } });
  assert.deepEqual(decoded.bundle, { ...bundle, leftOut: paths });
});

it.each([
  { description: "10,001 paths", leftOut: [...wireLimitPaths, "vendor/extra"] },
  { description: "null", leftOut: null },
  { description: "a scalar", leftOut: "vendor/repo" },
  { description: "a non-string entry", leftOut: [42] },
  { description: "an empty path", leftOut: [""] },
  { description: "a blank path", leftOut: ["  "] },
])("the import wire rejects $description", ({ leftOut }) => {
  assert.throws(() => decodeImport({ ...request, bundle: { ...bundle, leftOut } }), /leftOut/);
});

const firstTwentyPaths = Array.from(
  { length: 20 },
  (_, index) => `vendor/repo-${String(index + 1).padStart(2, "0")}`,
);

it.effect.each([
  {
    description: "one path",
    leftOut: ["vendor/only"],
    expected: { paths: ["vendor/only"], total: 1 },
  },
  {
    description: "two unsorted paths",
    leftOut: ["vendor/zebra", "vendor/apple"],
    expected: { paths: ["vendor/apple", "vendor/zebra"], total: 2 },
  },
  {
    description: "exactly twenty paths",
    leftOut: firstTwentyPaths.toReversed(),
    expected: { paths: firstTwentyPaths, total: 20 },
  },
  {
    description: "twenty-one paths",
    leftOut: ["vendor/repo-21", ...firstTwentyPaths.toReversed()],
    expected: { paths: firstTwentyPaths, total: 21 },
  },
  {
    description: "twenty-five paths",
    leftOut: [
      "vendor/repo-25",
      "vendor/repo-24",
      "vendor/repo-23",
      "vendor/repo-22",
      "vendor/repo-21",
      ...firstTwentyPaths.toReversed(),
    ],
    expected: { paths: firstTwentyPaths, total: 25 },
  },
  { description: "an empty workspace list", leftOut: [], expected: undefined },
  { description: "an older peer's bundle", leftOut: undefined, expected: undefined },
])(
  "a new imported thread stores the expected left-out list for $description",
  ({ leftOut, expected }) =>
    Effect.gen(function* () {
      const dispatched = yield* Ref.make<ReadonlyArray<Command>>([]);
      yield* Effect.gen(function* () {
        const imports = yield* ThreadImportService.ThreadImportService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const workspace = Effect.succeed({
          worktreePath: "/worktrees/app/incoming",
          branch: "fix/login",
          undo: Effect.void,
          ...(leftOut === undefined ? {} : { leftOut }),
        });

        const decoded = decodeImport({ ...request, bundle });
        assert.deepEqual(decoded.bundle, bundle);
        const landed = yield* imports.importThread({
          ...request,
          bundle: decoded.bundle,
          workspace,
        });
        const projection = yield* projections.getThreadProjection(landed.threadId);
        assert.equal(projection.thread.title, request.title);
        assert.equal(projection.thread.branch, "fix/login");
        assert.equal(projection.thread.worktreePath, "/worktrees/app/incoming");
        assert.deepEqual(projection.thread.linkOrigin, request.linkOrigin);
        if (expected === undefined) {
          assert.notProperty(projection.thread, "handoffLeftOut");
        } else {
          assert.deepPropertyVal(projection.thread, "handoffLeftOut", expected);
        }
      }).pipe(Effect.provide(layerFor(dispatched)));
    }),
);

it.effect("concurrent imports and later retries keep the first workspace's left-out list", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<Command>>([]);
    const prepared = yield* Ref.make(0);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const workspace = (path: string) =>
        Ref.update(prepared, (count) => count + 1).pipe(
          Effect.as({
            worktreePath: "/worktrees/app/incoming",
            branch: "fix/login",
            leftOut: [path],
            undo: Effect.void,
          }),
        );
      const firstRequest = { ...request, bundle, workspace: workspace("vendor/first") };
      const [first, concurrent] = yield* Effect.all(
        [imports.importThread(firstRequest), imports.importThread(firstRequest)],
        { concurrency: 2 },
      );
      assert.equal(concurrent.threadId, first.threadId);
      assert.deepEqual([first.created, concurrent.created].sort(), [false, true]);
      const retried = yield* imports.importThread({
        ...firstRequest,
        workspace: workspace("vendor/later"),
      });
      assert.equal(retried.threadId, first.threadId);
      assert.isFalse(retried.created);
      assert.equal(yield* Ref.get(prepared), 1);
      const projection = yield* projections.getThreadProjection(first.threadId);
      assert.deepPropertyVal(projection.thread, "handoffLeftOut", {
        paths: ["vendor/first"],
        total: 1,
      });
    }).pipe(Effect.provide(layerFor(dispatched)));
  }),
);

const boxWork = [
  ...history,
  {
    role: "user" as const,
    text: ThreadImportService.DEFAULT_CONTINUATION,
    createdAt: "2026-10-06T10:02:00.000Z",
  },
  {
    role: "user" as const,
    text: "BOX_QUESTION: run the e2e suite.",
    createdAt: "2026-10-06T10:03:00.000Z",
  },
  {
    role: "assistant" as const,
    text: "BOX_ANSWER: the suite passes.",
    createdAt: "2026-10-06T10:04:00.000Z",
  },
];
const returnRequest = {
  ...request,
  source: returnSource,
  projectId: laptopProject,
  linkOrigin: { sessionId: "session-box", label: "RuCode · Box", access: "full-access" as const },
  messages: boxWork,
  continuationPrompt: "RETURN_PROMPT: finish up here.",
};

/** The laptop's thread as it is once it left: departed to the box, with its conversation. */
const writeDepartedThread = (
  input: {
    readonly id?: ThreadId;
    readonly departedTo?: ThreadId;
    readonly messages?: ReadonlyArray<ImportedHistory.ImportedHistoryMessage>;
    /** A thread that never left, so it has no handoff. */
    readonly stayed?: boolean;
    readonly title?: string;
    readonly worktreePath?: string | null;
  } = {},
) =>
  Effect.gen(function* () {
    const sink = yield* EventSink.EventSinkV2;
    const id = input.id ?? originalId;
    const now = yield* DateTime.now;
    const thread: OrchestrationV2AppThread = {
      createdBy: "user",
      creationSource: "web",
      id,
      projectId: laptopProject,
      title: input.title ?? "Flaky login test",
      providerInstanceId: modelSelection.instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: "fix/login",
      worktreePath: input.worktreePath === undefined ? originalCheckout : input.worktreePath,
      linkedPullRequest: null,
      branchPullRequest: null,
      activeProviderThreadId: null,
      ...(input.stayed === true
        ? {}
        : {
            handoff: {
              state: "departed" as const,
              handoffId: "departure-1",
              environmentId: box,
              label: "Box",
              threadId: input.departedTo ?? boxThreadId,
            },
          }),
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: id },
      forkedFrom: null,
      createdAt: now,
      updatedAt: now,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      unsettledAt: null,
      snoozedUntil: null,
      snoozedAt: null,
      pinnedAt: null,
      pinOrderKey: null,
      activeOrderKey: null,
      lastVisitedAt: null,
      deletedAt: null,
    };
    yield* sink.write({
      events: [
        {
          id: EventId.make(`test:thread:${id}:created`),
          type: "thread.created",
          threadId: id,
          providerInstanceId: modelSelection.instanceId,
          occurredAt: now,
          payload: thread,
        },
        ...(input.messages ?? history).flatMap((message, index) =>
          ImportedHistory.importedMessageEvents({ prefix: "test", threadId: id, index, message }),
        ),
      ],
    });
  });

type Returning = Effect.Success<typeof ThreadImportService.ReturningCheckout>;

/** A checkout preparation that records where it was asked to land, and refuses in place when `changed`. */
const recordingWorkspace = (seen: Ref.Ref<ReadonlyArray<Returning>>, changed = false) =>
  Effect.gen(function* () {
    const returning = yield* ThreadImportService.ReturningCheckout;
    yield* Ref.update(seen, (all) => [...all, returning]);
    if (returning?._tag === "InPlace") {
      if (changed) {
        return yield* new ThreadImportService.ReturningCheckoutChangedError({
          reason: "HEAD moved",
        });
      }
      return { worktreePath: returning.worktreePath, branch: "fix/login", undo: Effect.void };
    }
    return {
      worktreePath: "/worktrees/app/fresh",
      branch: returning?._tag === "FreshBranch" ? returning.branch : bundle.branch,
      undo: Effect.void,
    };
  });

const leftAsItWas = {
  _tag: "Left" as const,
  checkout: originalCheckout,
  tip: bundle.tip,
  snapshot: bundle.snapshot,
};

const returnMessages = (commands: ReadonlyArray<Command>, threadId: ThreadId) =>
  commands.flatMap((command) =>
    command.type === "message.dispatch" && command.threadId === threadId ? [command] : [],
  );

it.effect("a thread moved back by the thread it became continues as itself, once", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<Command>>([]);
    const seen = yield* Ref.make<ReadonlyArray<Returning>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* writeDepartedThread();
      const workspace = recordingWorkspace(seen).pipe(
        Effect.map((checkout) => ({ ...checkout, leftOut: ["vendor/on-the-box"] })),
      );

      const returned = yield* imports.importThread({ ...returnRequest, bundle, workspace });
      assert.deepEqual(returned, {
        threadId: originalId,
        projectId: laptopProject,
        created: true,
        runId: RunId.make("run:returned"),
      });
      // The original thread, not a new one.
      assert.deepEqual(
        (yield* projections.getShellSnapshot({ projectId: laptopProject })).threads.map(
          (shell) => shell.id,
        ),
        [originalId],
      );
      const projection = yield* projections.getThreadProjection(originalId);
      assert.notProperty(projection.thread, "handoffLeftOut");
      // Its checkout is updated where it is, against the snapshot it left.
      assert.deepEqual(yield* Ref.get(seen), [
        { _tag: "InPlace", worktreePath: originalCheckout, departureHandoffId: "departure-1" },
      ]);
      const commands = yield* Ref.get(dispatched);
      const cleared = commands.filter((command) => command.type === "thread.handoff.update");
      assert.equal(cleared.length, 1);
      assert.deepInclude(cleared[0], {
        threadId: originalId,
        expected: "departed",
        handoff: null,
      });
      const [message, ...more] = returnMessages(commands, originalId);
      assert.equal(more.length, 0);
      assert.deepEqual(message?.linkedSender, {
        environmentId: box,
        threadId: boxThreadId,
        title: returnRequest.title,
      });
      assert.deepEqual(message?.dispatchMode, { type: "start_immediately" });
      const text = message?.text ?? "";
      // Only what was written on the box, oldest first, then what to do next.
      assert.include(text, "Box");
      assert.isBelow(text.indexOf("BOX_QUESTION"), text.indexOf("BOX_ANSWER"));
      assert.isAbove(text.indexOf("BOX_QUESTION"), -1);
      assert.notInclude(text, history[0]!.text);
      assert.notInclude(text, history[1]!.text);
      assert.notInclude(text, ThreadImportService.DEFAULT_CONTINUATION);
      assert.isTrue(text.endsWith(returnRequest.continuationPrompt));
      // The clear runs before the message, which a departed thread would refuse.
      assert.isBelow(
        commands.findIndex((command) => command.type === "thread.handoff.update"),
        commands.findIndex((command) => command.type === "message.dispatch"),
      );

      const retried = yield* imports.importThread({ ...returnRequest, bundle, workspace });
      assert.deepEqual(retried, { ...returned, created: false });
      assert.equal((yield* Ref.get(seen)).length, 1);
      const resent = returnMessages(yield* Ref.get(dispatched), originalId);
      assert.equal(resent.length, 2);
      assert.equal(resent[1]?.commandId, resent[0]?.commandId);
      assert.equal(resent[1]?.messageId, resent[0]?.messageId);
      assert.deepEqual(
        (yield* projections.getShellSnapshot({ projectId: laptopProject })).threads.map(
          (shell) => shell.id,
        ),
        [originalId],
      );

      // A retry continues the thread only as the return that brought it back.
      const foreign = yield* imports
        .importThread({
          ...returnRequest,
          linkOrigin: { sessionId: "session-other", label: "RuCode · Other" },
        })
        .pipe(Effect.flip);
      assert.equal(foreign._tag, "ThreadImportOtherLinkError");
      const elsewhere = yield* imports
        .importThread({ ...returnRequest, projectId: ProjectId.make("project:other") })
        .pipe(Effect.flip);
      assert.equal(elsewhere._tag, "ThreadImportProjectMismatchError");
    }).pipe(Effect.provide(layerFor(dispatched, { departure: leftAsItWas })));
  }),
);

it.effect.each([
  {
    from: "another thread of the same environment",
    source: { ...returnSource, threadId: ThreadId.make("thread:import:unrelated") },
  },
  {
    from: "the same thread id in another environment",
    source: { ...returnSource, environmentId: EnvironmentId.make("environment:elsewhere") },
  },
])("an import from $from is not a return", ({ source: unrelatedSource }) =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<Command>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      yield* writeDepartedThread();
      const unrelated = yield* imports.importThread({
        ...returnRequest,
        source: unrelatedSource,
      });
      assert.notEqual(unrelated.threadId, originalId);
      assert.isTrue(unrelated.created);
      const commands = yield* Ref.get(dispatched);
      assert.isFalse(commands.some((command) => command.type === "thread.handoff.update"));
      assert.equal(returnMessages(commands, originalId).length, 0);
    }).pipe(Effect.provide(layerFor(dispatched)));
  }),
);

it.effect("without its newest message on the other side, only later messages come back", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<Command>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      yield* writeDepartedThread();
      yield* imports.importThread({
        ...returnRequest,
        messages: [
          history[0]!,
          { ...history[1]!, text: "AT_DEPARTURE_EDITED: the cookie races." },
          {
            role: "user",
            text: "LATER_ON_BOX: keep going.",
            createdAt: "2026-10-06T10:01:00.001Z",
          },
        ],
      });
      const [message] = returnMessages(yield* Ref.get(dispatched), originalId);
      assert.include(message?.text ?? "", "LATER_ON_BOX");
      assert.notInclude(message?.text ?? "", "AT_DEPARTURE_EDITED");
      assert.notInclude(message?.text ?? "", history[0]!.text);
    }).pipe(Effect.provide(layerFor(dispatched)));
  }),
);

it.effect("a return message too long to send drops its oldest entries and says so", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<Command>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      yield* writeDepartedThread();
      const long = (marker: string, minute: number) => ({
        role: "assistant" as const,
        text: `${marker} ${"x".repeat(50_000)}`,
        createdAt: `2026-10-06T10:1${minute}:00.000Z`,
      });
      yield* imports.importThread({
        ...returnRequest,
        messages: [...history, long("OLDEST", 1), long("MIDDLE", 2), long("NEWEST", 3)],
      });
      const [message] = returnMessages(yield* Ref.get(dispatched), originalId);
      const text = message?.text ?? "";
      assert.isAtMost(text.length, PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
      assert.notInclude(text, "OLDEST");
      assert.include(text, "MIDDLE");
      assert.include(text, "NEWEST");
      assert.include(text, "1 earlier message was left out");
      assert.isTrue(text.endsWith(returnRequest.continuationPrompt));
    }).pipe(Effect.provide(layerFor(dispatched)));
  }),
);

it.effect.each([
  { checkout: "changed since it left", departure: leftAsItWas, why: "HEAD moved" },
  {
    checkout: "lost its departure snapshot",
    departure: {
      _tag: "Missing" as const,
      checkout: originalCheckout,
      reason: "the snapshot taken when the thread left is gone",
    },
    why: "the snapshot taken when the thread left is gone",
  },
])(
  "a return whose checkout $checkout lands as a new thread on a fresh branch",
  ({ departure, why }) =>
    Effect.gen(function* () {
      const dispatched = yield* Ref.make<ReadonlyArray<Command>>([]);
      const seen = yield* Ref.make<ReadonlyArray<Returning>>([]);
      yield* Effect.gen(function* () {
        const imports = yield* ThreadImportService.ThreadImportService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        yield* writeDepartedThread();
        const workspace = recordingWorkspace(seen, true).pipe(
          Effect.map((checkout) => ({ ...checkout, leftOut: ["vendor/on-the-box"] })),
        );

        const landed = yield* imports.importThread({ ...returnRequest, bundle, workspace });
        assert.notEqual(landed.threadId, originalId);
        assert.isTrue(landed.created);
        const fresh = (yield* Ref.get(seen)).at(-1);
        assert.equal(fresh?._tag, "FreshBranch");
        assert.equal(fresh?._tag === "FreshBranch" ? fresh.branch : "", "fix/login-abcdef01");
        const projection = yield* projections.getThreadProjection(landed.threadId);
        assert.equal(projection.thread.branch, "fix/login-abcdef01");
        assert.deepPropertyVal(projection.thread, "handoffLeftOut", {
          paths: ["vendor/on-the-box"],
          total: 1,
        });
        const reason = projection.messages.at(-1)?.text ?? "";
        assert.include(reason, originalCheckout);
        assert.include(reason, why);
        assert.include(reason, "fix/login-abcdef01");
        // The original stays where it was: departed, and sent nothing.
        const original = yield* projections.getThreadShell(originalId);
        assert.equal(original?.handoff?.state, "departed");
        const commands = yield* Ref.get(dispatched);
        assert.isFalse(commands.some((command) => command.type === "thread.handoff.update"));
        assert.equal(returnMessages(commands, originalId).length, 0);

        // A retry keeps the new thread and prepares nothing again.
        const retried = yield* imports.importThread({ ...returnRequest, bundle, workspace });
        assert.deepEqual(retried, { ...landed, created: false });
        assert.equal((yield* Ref.get(seen)).length, departure._tag === "Left" ? 2 : 1);
      }).pipe(Effect.provide(layerFor(dispatched, { departure })));
    }),
);

it.effect("a return refused before its checkout changed tells the sender nothing was created", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<Command>>([]);
    const seen = yield* Ref.make<ReadonlyArray<Returning>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* writeDepartedThread();
      // What HandoffImport reports when the work coming back builds on commits this side lacks.
      const lacksBase = Effect.gen(function* () {
        yield* Ref.update(seen, (all) => [...all, null]);
        return yield* new OrchestratorMcpFailure({
          code: "invalid_request",
          message: "This checkout lacks the commits the handoff builds on, even after fetching.",
        });
      });

      const refused = yield* imports
        .importThread({ ...returnRequest, bundle, workspace: lacksBase })
        .pipe(Effect.flip);

      // The sender may release its copy only on a refusal that opens this way.
      assert.equal(refused._tag, "OrchestratorMcpFailure");
      if (refused._tag !== "OrchestratorMcpFailure") return;
      assert.equal(refused.code, "invalid_request");
      assert.isTrue(refused.message.startsWith(ThreadImportService.REFUSED_BEFORE_WRITE));
      assert.equal((yield* Ref.get(seen)).length, 1);
      const original = yield* projections.getThreadShell(originalId);
      assert.equal(original?.handoff?.state, "departed");
      const commands = yield* Ref.get(dispatched);
      assert.isFalse(commands.some((command) => command.type === "thread.handoff.update"));
      assert.equal(returnMessages(commands, originalId).length, 0);
    }).pipe(Effect.provide(layerFor(dispatched, { departure: leftAsItWas })));
  }),
);

it.effect("a return whose message cannot start is not confirmed, and asking again sends it", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<Command>>([]);
    const seen = yield* Ref.make<ReadonlyArray<Returning>>([]);
    const rejectMessages = yield* Ref.make(1);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      yield* writeDepartedThread();
      const workspace = recordingWorkspace(seen);

      const failed = yield* imports
        .importThread({ ...returnRequest, bundle, workspace })
        .pipe(Effect.flip);

      // The thread here is live again: the sender must neither take its copy back nor call the
      // move done, which only an unknown outcome gives.
      assert.equal(failed._tag, "OrchestratorMcpFailure");
      assert.equal(
        failed._tag === "OrchestratorMcpFailure" ? failed.code : "",
        "orchestration_error",
      );
      const first = yield* Ref.get(dispatched);
      assert.equal(first.filter((command) => command.type === "thread.handoff.update").length, 1);

      const retried = yield* imports.importThread({ ...returnRequest, bundle, workspace });
      assert.deepEqual(retried, {
        threadId: originalId,
        projectId: laptopProject,
        created: false,
        runId: RunId.make("run:returned"),
      });
      const sent = returnMessages(yield* Ref.get(dispatched), originalId);
      assert.equal(sent.length, 2);
      assert.equal(sent[1]?.commandId, sent[0]?.commandId);
      assert.equal((yield* Ref.get(seen)).length, 1);
    }).pipe(Effect.provide(layerFor(dispatched, { departure: leftAsItWas, rejectMessages })));
  }),
);

it.effect("a return over a link below full access leaves the thread it left alone", () =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<Command>>([]);
    const seen = yield* Ref.make<ReadonlyArray<Returning>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* writeDepartedThread();
      // Any link can name the box's thread; this one was paired at limited access.
      const limited = {
        sessionId: "session-elsewhere",
        label: "RuCode · Elsewhere",
        access: "auto" as const,
      };

      const landed = yield* imports.importThread({
        ...returnRequest,
        linkOrigin: limited,
        bundle,
        workspace: recordingWorkspace(seen),
      });

      assert.notEqual(landed.threadId, originalId);
      assert.isTrue(landed.created);
      // Its checkout was never asked to change, and the work landed elsewhere.
      assert.deepEqual(
        (yield* Ref.get(seen)).map((returning) => returning?._tag),
        ["FreshBranch"],
      );
      const original = yield* projections.getThreadShell(originalId);
      assert.equal(original?.handoff?.state, "departed");
      const commands = yield* Ref.get(dispatched);
      assert.isFalse(commands.some((command) => command.type === "thread.handoff.update"));
      assert.equal(returnMessages(commands, originalId).length, 0);
      // What arrives is held to that link, like any other thread it moves here.
      const arrived = yield* projections.getThreadProjection(landed.threadId);
      assert.deepEqual(arrived.thread.linkOrigin, limited);
      assert.include(arrived.messages.at(-1)?.text ?? "", "RuCode · Elsewhere");
    }).pipe(Effect.provide(layerFor(dispatched, { departure: leftAsItWas })));
  }),
);

const busyId = ThreadId.make("thread:laptop-busy");

/** Returns the departed thread while `setup` holds its checkout, and reports where it landed. */
const returnWhile = (input: {
  readonly departure: typeof leftAsItWas;
  readonly runStatuses?: ReadonlyMap<ThreadId, string>;
  readonly setup: ReturnType<typeof writeDepartedThread> | Effect.Effect<void>;
  readonly originalWorktreePath?: string | null;
}) =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<Command>>([]);
    const seen = yield* Ref.make<ReadonlyArray<Returning>>([]);
    return yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      yield* writeDepartedThread(
        input.originalWorktreePath === undefined
          ? {}
          : { worktreePath: input.originalWorktreePath },
      );
      yield* input.setup;
      const landed = yield* imports.importThread({
        ...returnRequest,
        bundle,
        workspace: recordingWorkspace(seen),
      });
      const original = yield* projections.getThreadShell(originalId);
      const reason =
        landed.threadId === originalId
          ? ""
          : ((yield* projections.getThreadProjection(landed.threadId)).messages.at(-1)?.text ?? "");
      return {
        landed,
        reason,
        asked: (yield* Ref.get(seen)).map((returning) => returning?._tag),
        originalState: original?.handoff?.state ?? null,
        returnMessages: returnMessages(yield* Ref.get(dispatched), originalId).length,
      };
    }).pipe(
      Effect.provide(
        layerFor(dispatched, {
          departure: input.departure,
          ...(input.runStatuses === undefined ? {} : { runStatuses: input.runStatuses }),
        }),
      ),
    );
  });

it.effect.each(["running", "starting", "waiting", "queued", "preparing"])(
  "a return while another thread's run is %s in its checkout lands in a new worktree",
  (status) =>
    Effect.gen(function* () {
      const result = yield* returnWhile({
        departure: leftAsItWas,
        runStatuses: new Map([[busyId, status]]),
        setup: writeDepartedThread({ id: busyId, stayed: true, title: "Busy neighbour" }),
      });
      assert.notEqual(result.landed.threadId, originalId);
      assert.isTrue(result.landed.created);
      // The checkout was never asked to change in place.
      assert.deepEqual(result.asked, ["FreshBranch"]);
      assert.equal(result.originalState, "departed");
      assert.equal(result.returnMessages, 0);
      assert.include(result.reason, originalCheckout);
      assert.include(result.reason, "Busy neighbour");
      assert.include(result.reason, "fix/login-abcdef01");
    }),
);

it.effect("a return while another thread runs in the project root it shares lands elsewhere", () =>
  Effect.gen(function* () {
    const result = yield* returnWhile({
      departure: leftAsItWas,
      originalWorktreePath: null,
      runStatuses: new Map([[busyId, "running"]]),
      setup: writeDepartedThread({ id: busyId, stayed: true, worktreePath: null }),
    });
    assert.notEqual(result.landed.threadId, originalId);
    assert.deepEqual(result.asked, ["FreshBranch"]);
    assert.equal(result.originalState, "departed");
  }),
);

it.effect.each([
  {
    case: "another thread's run in its checkout has finished",
    status: "completed",
    worktreePath: originalCheckout,
  },
  {
    case: "another thread runs in another checkout",
    status: "running",
    worktreePath: "/worktrees/app/elsewhere",
  },
])("a return when $case comes back in place", ({ status, worktreePath }) =>
  Effect.gen(function* () {
    const result = yield* returnWhile({
      departure: leftAsItWas,
      runStatuses: new Map([[busyId, status]]),
      setup: writeDepartedThread({ id: busyId, stayed: true, worktreePath }),
    });
    assert.equal(result.landed.threadId, originalId);
    assert.deepEqual(result.asked, ["InPlace"]);
    assert.equal(result.returnMessages, 1);
  }),
);

/** A checkout holding a dispatch wave's alive marker for `pid`. */
const checkoutWithWave = (pid: number) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const checkout = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-import-wave-" });
    const work = path.join(checkout, ".claude", "work");
    yield* fs.makeDirectory(work, { recursive: true });
    yield* fs.writeFileString(path.join(work, "wave-run-2.json.alive"), JSON.stringify({ pid }));
    return checkout;
  });

it.effect("a return while a dispatch wave runs in its checkout lands in a new worktree", () =>
  Effect.gen(function* () {
    const checkout = yield* checkoutWithWave(process.pid);
    const result = yield* returnWhile({
      departure: { ...leftAsItWas, checkout },
      originalWorktreePath: checkout,
      setup: Effect.void,
    });
    assert.notEqual(result.landed.threadId, originalId);
    assert.deepEqual(result.asked, ["FreshBranch"]);
    assert.equal(result.originalState, "departed");
    assert.equal(result.returnMessages, 0);
    assert.include(result.reason, checkout);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("a return whose checkout holds only a finished wave's marker comes back in place", () =>
  Effect.gen(function* () {
    // Above the largest pid Linux hands out, so no process has it.
    const checkout = yield* checkoutWithWave(4_194_304 + 1);
    const result = yield* returnWhile({
      departure: { ...leftAsItWas, checkout },
      originalWorktreePath: checkout,
      setup: Effect.void,
    });
    assert.equal(result.landed.threadId, originalId);
    assert.deepEqual(result.asked, ["InPlace"]);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect.each([
  {
    case: "a provider instance this server lacks starts with the thread's own model",
    incoming: { instanceId: ProviderInstanceId.make("claude-on-box"), model: "claude-x" },
    expected: modelSelection,
  },
  {
    case: "a provider instance this server has starts with the model it came back with",
    incoming: { instanceId: modelSelection.instanceId, model: "gpt-5.5" },
    expected: { instanceId: modelSelection.instanceId, model: "gpt-5.5" },
  },
])("a return naming $case, and is confirmed", ({ incoming, expected }) =>
  Effect.gen(function* () {
    const dispatched = yield* Ref.make<ReadonlyArray<Command>>([]);
    const seen = yield* Ref.make<ReadonlyArray<Returning>>([]);
    yield* Effect.gen(function* () {
      const imports = yield* ThreadImportService.ThreadImportService;
      yield* writeDepartedThread();
      const workspace = recordingWorkspace(seen);
      const returning = { ...returnRequest, modelSelection: incoming, bundle, workspace };

      const returned = yield* imports.importThread(returning);
      assert.deepEqual(returned, {
        threadId: originalId,
        projectId: laptopProject,
        created: true,
        runId: RunId.make("run:returned"),
      });
      const [message] = returnMessages(yield* Ref.get(dispatched), originalId);
      assert.deepEqual(message?.modelSelection, expected);

      // Asking again confirms the same thread, so the sender stops.
      const retried = yield* imports.importThread(returning);
      assert.deepEqual(retried, { ...returned, created: false });
      const sent = returnMessages(yield* Ref.get(dispatched), originalId);
      assert.equal(sent[1]?.commandId, sent[0]?.commandId);
      assert.deepEqual(sent[1]?.modelSelection, expected);
    }).pipe(
      Effect.provide(
        layerFor(dispatched, {
          departure: leftAsItWas,
          configuredInstances: [modelSelection.instanceId],
        }),
      ),
    );
  }),
);
