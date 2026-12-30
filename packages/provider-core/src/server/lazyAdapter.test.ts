import { assert, it } from "@effect/vitest";
import {
  MessageId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { TextGenerationError } from "@t3tools/contracts/git";
import type {
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Scope from "effect/Scope";

import { makeLazyProviderAdapter, makeLazyProviderTextGeneration } from "./lazyAdapter.ts";
import {
  ProviderAdapter,
  type ProviderAdapterOpenSessionInput,
  type ProviderAdapterSessionRuntime,
} from "./ProviderAdapter.ts";
import { turnScopedSelectionTransition } from "./selectionTransition.ts";
import type { ProviderTextGeneration } from "./textGeneration.ts";

class TestDependency extends Context.Service<TestDependency, { readonly label: string }>()(
  "@t3tools/provider-core/server/lazyAdapter.test/TestDependency",
) {}

const DRIVER = ProviderDriverKind.make("codex");
const INSTANCE_ID = ProviderInstanceId.make("codex-default");
const CAPABILITIES: OrchestrationV2ProviderCapabilities = {
  toolPolicy: { enforcement: "none" },
  sessions: {
    supportsMultipleProviderThreadsPerSession: false,
    supportsModelSwitchInSession: true,
    supportsProviderSwitchingViaHandoff: true,
    supportsRuntimeModeSwitchInSession: false,
    pendingRequestsSurviveRestart: false,
  },
  threads: {
    canCreateEmptyThread: true,
    canReadThreadSnapshot: false,
    canRollbackThread: false,
    canForkThread: false,
    canForkFromTurn: false,
    canForkWhileSourceRunning: false,
    canForkFromSubagentThread: false,
    exposesNativeThreadId: false,
  },
  turns: {
    exposesNativeTurnId: false,
    emitsTurnStarted: true,
    emitsTurnCompleted: true,
    supportsInterrupt: true,
    supportsNativeResume: false,
    supportsActiveSteering: false,
    activeSteeringDuringCompaction: false,
    supportsSteeringByInterruptRestart: false,
    supportsQueuedMessages: false,
    terminalStatusQuality: "weak",
  },
  streaming: {
    streamsAssistantText: true,
    streamsReasoning: false,
    streamsToolOutput: false,
    streamsPlanText: false,
    emitsMessageCompleted: true,
  },
  tools: {
    exposesToolItemIds: false,
    emitsToolStarted: false,
    emitsToolCompleted: false,
    emitsToolOutput: false,
    supportsMcpTools: false,
    supportsDynamicToolCallbacks: false,
    supportsBackgroundWait: false,
  },
  approvals: {
    supportsCommandApproval: false,
    supportsFileReadApproval: false,
    supportsFileChangeApproval: false,
    supportsApplyPatchApproval: false,
    approvalsHaveNativeRequestIds: false,
    approvalCallbacksAreLiveOnly: true,
    approvalsCanOriginateFromSubagents: false,
  },
  planning: {
    emitsPlanUpdated: false,
    emitsTodoList: false,
    emitsProposedPlan: false,
    supportsStructuredQuestions: false,
    planDeltasHaveItemIds: false,
  },
  subagents: {
    supportsSubagents: false,
    exposesSubagentThreadIds: false,
    emitsSubagentLifecycle: false,
    canWaitForSubagents: false,
    canCloseSubagents: false,
    canForkSubagentThread: false,
  },
  context: {
    acceptsSystemContext: false,
    acceptsDeveloperContext: false,
    acceptsSyntheticUserContext: false,
    canGenerateSummaries: false,
    canConsumeHandoffSummaries: false,
    supportsDeltaHandoff: false,
    supportsFullThreadHandoff: false,
    maxRecommendedHandoffChars: null,
  },
  checkpointing: {
    appCanCheckpointFilesystem: false,
    supportsNestedCheckpointScopes: false,
    providerCanRollbackConversation: false,
    providerRollbackReturnsSnapshot: false,
    providerCanReadConversationSnapshot: false,
  },
  identity: {
    nativeThreadIds: "none",
    nativeTurnIds: "none",
    nativeItemIds: "none",
    nativeRequestIds: "none",
  },
  runtimePolicy: {
    enforcement: "native",
  },
};

const OPEN_INPUT: ProviderAdapterOpenSessionInput = {
  threadId: ThreadId.make("thread-1"),
  providerSessionId: ProviderSessionId.make("session-1"),
  modelSelection: {
    instanceId: INSTANCE_ID,
    model: "test-model",
  },
  runtimePolicy: {
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: "/tmp",
  },
};

it.effect("shares a pending preload with a send, retries failed loads, and cleans up scopes", () =>
  Effect.gen(function* () {
    const ownerScope = yield* Scope.make();
    let loadAttempts = 0;
    let imports = 0;
    const coldImport = Promise.withResolvers<void>();
    let shouldFail = true;
    const finalized: Array<string> = [];
    const openedLabels: Array<string> = [];

    const adapter = yield* makeLazyProviderAdapter({
      instanceId: INSTANCE_ID,
      driver: DRIVER,
      hasNeedsOwnTurn: true,
      getCapabilities: () => Effect.succeed(CAPABILITIES),
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => (++imports === 1 ? coldImport.promise : Promise.resolve()),
      create: () =>
        Effect.gen(function* () {
          loadAttempts += 1;
          const attempt = loadAttempts;
          const dep = yield* TestDependency;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              finalized.push(`attempt-${attempt}`);
            }),
          );
          if (shouldFail) {
            shouldFail = false;
            return yield* Effect.fail("construction failed" as const);
          }
          return ProviderAdapter.of({
            instanceId: INSTANCE_ID,
            driver: DRIVER,
            getCapabilities: () => Effect.succeed(CAPABILITIES),
            planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
            needsOwnTurn: ({ text }) => Effect.succeed(text.startsWith("/skill")),
            openSession: () =>
              Effect.sync(() => {
                openedLabels.push(dep.label);
                return {} as ProviderAdapterSessionRuntime;
              }),
          });
        }),
    }).pipe(
      Effect.provideService(TestDependency, { label: "captured-service" }),
      Scope.provide(ownerScope),
    );

    assert.deepStrictEqual(yield* adapter.getCapabilities(), CAPABILITIES);
    assert.deepStrictEqual(
      yield* adapter.planSelectionTransition({
        current: OPEN_INPUT.modelSelection,
        target: OPEN_INPUT.modelSelection,
        sessionCapabilities: CAPABILITIES,
      }),
      turnScopedSelectionTransition(),
    );
    assert.isFalse(
      yield* adapter.needsOwnTurn!({
        text: "/skill run",
        providerThreadId: ProviderThreadId.make("pt-1"),
      }),
    );
    assert.strictEqual(loadAttempts, 0);

    assert.strictEqual(imports, 0);
    yield* adapter.preload!;
    yield* adapter.preload!;
    assert.strictEqual(imports, 1);
    assert.strictEqual(loadAttempts, 0);
    const earlySend = yield* adapter
      .openSession(OPEN_INPUT)
      .pipe(Effect.scoped, Effect.exit, Effect.forkChild({ startImmediately: true }));
    coldImport.reject(new Error("Cannot load module"));
    const failedImport = yield* Fiber.join(earlySend);
    assert.strictEqual(
      Exit.findErrorOption(failedImport).pipe(
        Option.map((error) => error._tag),
        Option.getOrNull,
      ),
      "ProviderAdapterOpenSessionError",
    );
    assert.strictEqual(imports, 1);
    assert.strictEqual(loadAttempts, 0);

    const sessionScope1 = yield* Scope.make();
    const firstExit = yield* Effect.exit(
      adapter.openSession(OPEN_INPUT).pipe(Scope.provide(sessionScope1)),
    );
    yield* Scope.close(sessionScope1, Exit.void);
    assert.strictEqual(
      Exit.findErrorOption(firstExit).pipe(
        Option.map((error) => error._tag),
        Option.getOrNull,
      ),
      "ProviderAdapterOpenSessionError",
    );
    assert.strictEqual(loadAttempts, 1);
    assert.deepStrictEqual(finalized, ["attempt-1"]);

    const sessionScope2 = yield* Scope.make();
    yield* Effect.all([adapter.openSession(OPEN_INPUT), adapter.openSession(OPEN_INPUT)], {
      concurrency: "unbounded",
    }).pipe(Scope.provide(sessionScope2));
    yield* Scope.close(sessionScope2, Exit.void);

    assert.strictEqual(imports, 2);
    assert.strictEqual(loadAttempts, 2);
    assert.deepStrictEqual(openedLabels, ["captured-service", "captured-service"]);
    assert.deepStrictEqual(finalized, ["attempt-1"]);

    assert.isTrue(
      yield* adapter.needsOwnTurn!({
        text: "/skill run",
        providerThreadId: ProviderThreadId.make("pt-1"),
      }),
    );

    yield* Scope.close(ownerScope, Exit.void);
    assert.deepStrictEqual(finalized, ["attempt-1", "attempt-2"]);
  }),
);

it.effect(
  "loads text generation once on first call, retries failed loads, and cleans up scopes",
  () =>
    Effect.gen(function* () {
      const ownerScope = yield* Scope.make();
      let loadAttempts = 0;
      let shouldFail = true;
      const finalized: Array<string> = [];

      const textGen = yield* makeLazyProviderTextGeneration({
        driver: DRIVER,
        load: Effect.gen(function* () {
          loadAttempts += 1;
          const attempt = loadAttempts;
          const dep = yield* TestDependency;
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              finalized.push(`attempt-${attempt}`);
            }),
          );
          if (shouldFail) {
            shouldFail = false;
            return yield* Effect.die(new Error("Cannot find module"));
          }
          const unsupported = (operation: string) =>
            Effect.fail(new TextGenerationError({ operation, detail: "unused" }));
          return {
            generateCommitMessage: () => unsupported("generateCommitMessage"),
            generatePrContent: () => unsupported("generatePrContent"),
            generateBranchName: () => unsupported("generateBranchName"),
            generateThreadTitle: () => Effect.succeed({ title: `title:${dep.label}` }),
            generateReviewGuide: () => unsupported("generateReviewGuide"),
            generatePingSummary: () => unsupported("generatePingSummary"),
            generateTranscriptionPostProcessing: () =>
              unsupported("generateTranscriptionPostProcessing"),
          } satisfies ProviderTextGeneration;
        }),
      }).pipe(
        Effect.provideService(TestDependency, { label: "tg-service" }),
        Scope.provide(ownerScope),
      );

      assert.strictEqual(loadAttempts, 0);

      const input = {
        cwd: "/tmp",
        message: "hello",
        modelSelection: OPEN_INPUT.modelSelection,
      };
      const firstExit = yield* Effect.exit(textGen.generateThreadTitle(input));
      assert.strictEqual(
        Exit.findErrorOption(firstExit).pipe(
          Option.map((error) => error._tag),
          Option.getOrNull,
        ),
        "TextGenerationError",
      );
      assert.strictEqual(loadAttempts, 1);
      assert.deepStrictEqual(finalized, ["attempt-1"]);

      const [r1, r2] = yield* Effect.all(
        [textGen.generateThreadTitle(input), textGen.generateThreadTitle(input)],
        { concurrency: "unbounded" },
      );
      assert.strictEqual(loadAttempts, 2);
      assert.deepStrictEqual(r1, { title: "title:tg-service" });
      assert.deepStrictEqual(r2, { title: "title:tg-service" });
      assert.deepStrictEqual(finalized, ["attempt-1"]);

      yield* Scope.close(ownerScope, Exit.void);
      assert.deepStrictEqual(finalized, ["attempt-1", "attempt-2"]);
    }),
);

it.effect("reads capabilities from the loaded adapter once it has loaded", () =>
  Effect.gen(function* () {
    let loadAttempts = 0;
    const loadedCapabilities: OrchestrationV2ProviderCapabilities = {
      ...CAPABILITIES,
      turns: { ...CAPABILITIES.turns, supportsSteeringByInterruptRestart: true },
    };

    const adapter = yield* makeLazyProviderAdapter({
      instanceId: INSTANCE_ID,
      driver: DRIVER,
      hasReadSteers: true,
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => Promise.resolve(),
      create: () =>
        Effect.sync(() => {
          loadAttempts += 1;
          return ProviderAdapter.of({
            instanceId: INSTANCE_ID,
            driver: DRIVER,
            getCapabilities: () => Effect.succeed(loadedCapabilities),
            planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
            readSteers: ({ steers }) => Effect.succeed(steers.map((steer) => steer.messageId)),
            openSession: () => Effect.succeed({} as ProviderAdapterSessionRuntime),
          });
        }),
    });

    assert.strictEqual(loadAttempts, 0);
    // A restarted server asks before any session has loaded the adapter.
    const messageId = MessageId.make("steer");
    assert.deepStrictEqual(
      yield* adapter.readSteers!({
        cwd: null,
        providerThread: {} as OrchestrationV2ProviderThread,
        steers: [{ providerTurnId: ProviderTurnId.make("turn"), messageId }],
      }),
      [messageId],
    );
    assert.deepStrictEqual(yield* adapter.getCapabilities(), loadedCapabilities);
    assert.deepStrictEqual(yield* adapter.getCapabilities(), loadedCapabilities);
    assert.strictEqual(loadAttempts, 1);

    // Supplied capabilities only stand in until a session loads the adapter, which may learn
    // more from the live runtime (OpenCode's native goals come from the connected version).
    let constructed = false;
    const withStatic = yield* makeLazyProviderAdapter({
      instanceId: INSTANCE_ID,
      driver: DRIVER,
      getCapabilities: () => Effect.succeed(CAPABILITIES),
      planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
      loadModule: () => Promise.resolve(),
      create: () =>
        Effect.sync(() => {
          constructed = true;
          return ProviderAdapter.of({
            instanceId: INSTANCE_ID,
            driver: DRIVER,
            getCapabilities: () => Effect.succeed(loadedCapabilities),
            planSelectionTransition: () => Effect.succeed(turnScopedSelectionTransition()),
            openSession: () => Effect.succeed({} as ProviderAdapterSessionRuntime),
          });
        }),
    });
    yield* withStatic.preload!;
    assert.isFalse(constructed);
    assert.deepStrictEqual(yield* withStatic.getCapabilities(), CAPABILITIES);
    yield* withStatic.openSession(OPEN_INPUT);
    assert.deepStrictEqual(yield* withStatic.getCapabilities(), loadedCapabilities);
  }).pipe(Effect.scoped),
);
