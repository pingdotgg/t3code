import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  type RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import { AcpScript, makeAcpContractDriver } from "@t3tools/provider-acp/testing";
import {
  ProviderAdapterRuntimePolicy,
  ProviderAdapterTurnStartError,
  ProviderCompactionUnsupportedError,
} from "@t3tools/provider-core/server/ProviderAdapter";
import { FxSettings } from "@t3tools/provider-fx/settings";
import {
  FX_ACP_CANCEL_BEHAVIOR,
  FX_DRIVER_KIND,
  makeFxAdapter,
} from "@t3tools/provider-fx/testing";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import {
  decodeAcpReplayTranscript,
  makeAcpReplayCompletenessAssertion,
  makeAcpReplayRuntime,
} from "./AcpAdapter.testkit.ts";

const testLayer = AdapterHarness.testLayer();

const SESSION_ID = "fx-session-01";
const ENABLED_FX_SETTINGS = Schema.decodeSync(FxSettings)({ enabled: true });
/** The model `fx status --json` reports in the thread's folder, on the gateway. */
const FX_DEFAULT_MODEL = "anthropic/claude-opus-5.5";
const NAMED_MODEL = "anthropic/claude-sonnet-5.5";
const CUSTOM_MODEL = "openai/gpt-6.1-sol";
const CODEX_MODEL = "gpt-6.1-sol";
const FX_0_0_13_MODES = ["code", "ask"];
/** fx 0.0.14+, after vercel-labs/fx#1189. */
const FX_MAIN_MODES = ["auto", "ask", "full-access"];

/**
 * fx's session config as recorded from 0.0.13 (fixtures/simple), models
 * trimmed. fx lists its backend `provider` before `model`, both with
 * category `model`.
 */
const fxConfig = (input: {
  readonly model: string;
  readonly modes: ReadonlyArray<string>;
  readonly mode?: string;
  readonly backend?: string;
  /** The session's own model list, on a backend other than the gateway. */
  readonly models?: ReadonlyArray<string>;
}) => [
  AcpScript.selectOption("provider", "model", input.backend ?? "gateway", [
    "gateway",
    "codex",
    "grok",
  ]),
  AcpScript.selectOption(
    "model",
    "model",
    input.model,
    input.models ?? [NAMED_MODEL, FX_DEFAULT_MODEL, "openai/gpt-5.6-sol"],
  ),
  AcpScript.selectOption("mode", "mode", input.mode ?? "ask", input.modes),
  AcpScript.selectOption("effort", "thought_level", "xhigh", [
    "auto",
    "low",
    "medium",
    "high",
    "xhigh",
    "max",
  ]),
];

/**
 * fx's reply to `session/new` or `session/load`. fx 0.0.13 reports `ask`
 * while it enforces its saved default until a client writes the mode.
 */
const fxSession = (input: {
  readonly model: string;
  readonly modes: ReadonlyArray<string>;
  readonly backend?: string;
  readonly models?: ReadonlyArray<string>;
}) => ({
  sessionId: SESSION_ID,
  configOptions: fxConfig(input),
  modes: { currentModeId: "ask", availableModes: input.modes.map((id) => ({ id, name: id })) },
});

const initialize = [
  AcpScript.outbound("initialize"),
  AcpScript.answer("initialize", {
    protocolVersion: 1,
    agentCapabilities: {
      loadSession: true,
      promptCapabilities: { image: true, audio: false, embeddedContext: true },
    },
    agentInfo: { name: "fx", title: "fx", version: "0.0.13" },
    authMethods: [],
  }),
] as const;

const setConfig = (configId: string, value: string, configAfter: ReadonlyArray<unknown>) =>
  AcpScript.setConfig(SESSION_ID, configId, value, configAfter);

/**
 * Opens an fx session against a scripted ACP agent, which fails on any
 * frame the script does not expect. Every scripted frame must be used.
 */
const openFxSession = Effect.fn("openFxSession")(function* (input: {
  readonly scenario: string;
  readonly frames: ReadonlyArray<ReturnType<typeof AcpScript.outbound>>;
  readonly runtimeMode: RuntimeMode;
  readonly model?: string;
  readonly defaultBackend?: string;
  readonly modeOptions?: ReadonlyArray<{ readonly id: string; readonly value: string }>;
  /** Loads this fx session instead of creating one. */
  readonly loadSessionId?: string;
  /** Then starts a turn on this model. */
  readonly turnModel?: string;
}) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const replayDir = yield* fileSystem.makeTempDirectoryScoped({
    prefix: `t3-fx-${input.scenario}-`,
  });
  const statusPath = path.join(replayDir, "status.json");
  const transcript = yield* decodeAcpReplayTranscript(
    AcpScript.transcript({
      provider: FX_DRIVER_KIND,
      scenario: input.scenario,
      entries: input.frames,
    }),
    FX_DRIVER_KIND,
  );
  const instanceId = ProviderInstanceId.make(`fx-${input.scenario}`);
  const adapter = yield* makeFxAdapter({
    instanceId,
    settings: ENABLED_FX_SETTINGS,
    environment: {},
    selfInvocation: yield* resolveSelfInvocation(),
    defaultChoice: (cwd) =>
      // "Default" resolves in the thread's own folder.
      Effect.succeed(
        cwd === replayDir
          ? { backend: input.defaultBackend ?? "gateway", model: FX_DEFAULT_MODEL }
          : undefined,
      ),
    makeRuntime: makeAcpReplayRuntime({
      transcript,
      statusPath,
      scriptPath: yield* path.fromFileUrl(
        new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
      ),
      childProcessSpawner,
      fileSystem,
    }),
  });
  const threadId = ThreadId.make(`thread-fx-${input.scenario}`);
  // The thread's effort matches the session's, so no effort write is scripted.
  const selectionOn = (model: string) => ({
    instanceId,
    model,
    options: [{ id: "effort", value: "xhigh" }, ...(input.modeOptions ?? [])],
  });
  const capabilities = yield* Effect.gen(function* () {
    const harness = yield* AdapterHarness.open(adapter, {
      threadId,
      cwd: replayDir,
      runtimeMode: input.runtimeMode,
      modelSelection: selectionOn(input.model ?? "default"),
      ...(input.loadSessionId === undefined ? {} : { initialNativeThreadId: input.loadSessionId }),
    });
    if (input.turnModel === undefined) return harness.capabilities;
    const thread = yield* harness.ensureThread();
    yield* thread.turn("Say hello", { modelSelection: selectionOn(input.turnModel) });
    yield* harness.assertCanonicalInvariants();
    return harness.capabilities;
  }).pipe(Effect.scoped);
  yield* makeAcpReplayCompletenessAssertion(fileSystem, statusPath, transcript);
  return capabilities;
});

AdapterContract.suite(
  "FxAdapter",
  makeAcpContractDriver({
    driver: FX_DRIVER_KIND,
    defaultModel: FX_DEFAULT_MODEL,
    runtimeDefaults: {
      configOptions: fxConfig({ model: FX_DEFAULT_MODEL, modes: FX_MAIN_MODES }),
      modes: {
        currentModeId: "ask",
        availableModes: FX_MAIN_MODES.map((id) => ({ id, name: id })),
      },
    },
    makeAdapter: ({ attach }) =>
      Effect.gen(function* () {
        const selfInvocation = yield* resolveSelfInvocation();
        return yield* makeFxAdapter({
          instanceId: ProviderInstanceId.make("fx-contract"),
          settings: ENABLED_FX_SETTINGS,
          environment: {},
          selfInvocation,
          defaultChoice: () => Effect.succeed({ backend: "gateway", model: FX_DEFAULT_MODEL }),
          makeRuntime: (input) => Effect.succeed(attach(input)),
        });
      }),
  }),
);

describe("FxAdapter", () => {
  it.effect("runs Auto as `code` on 0.0.13, and Auto and Full access as fx names them later", () =>
    Effect.forEach(
      [
        { scenario: "auto-0-0-13", runtimeMode: "auto", modes: FX_0_0_13_MODES, written: "code" },
        { scenario: "auto-main", runtimeMode: "auto", modes: FX_MAIN_MODES, written: "auto" },
        {
          scenario: "full-access-main",
          runtimeMode: "full-access",
          modes: FX_MAIN_MODES,
          written: "full-access",
        },
      ] as const,
      ({ scenario, runtimeMode, modes, written }) =>
        openFxSession({
          scenario,
          runtimeMode,
          frames: [
            ...initialize,
            AcpScript.outbound("session/new", {
              cwd: "<workspace>",
              mcpServers: "<any>",
              _meta: { fx: { profileMcpServers: true } },
            }),
            AcpScript.answer("session/new", fxSession({ model: FX_DEFAULT_MODEL, modes })),
            ...setConfig(
              "mode",
              written,
              fxConfig({ model: FX_DEFAULT_MODEL, modes, mode: written }),
            ),
          ],
        }),
      { discard: true },
    ).pipe(Effect.provide(testLayer)),
  );

  // fx documents that `session/cancel` only stops waiting for subagent reports, while
  // `session/close` stops the work its subagents are running (fx.sh/docs/using-fx/acp).
  const stopAsyncSubagent = (scenario: string, closeAnswer: ReturnType<typeof AcpScript.answer>) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const replayDir = yield* fileSystem.makeTempDirectoryScoped({
        prefix: `t3-fx-${scenario}-`,
      });
      const statusPath = path.join(replayDir, "status.json");
      const sent =
        '{"ok":true,"result":"Sent to writer, which works on it now. Do not call wait; its report arrives on its own."}';
      const transcript = yield* decodeAcpReplayTranscript(
        AcpScript.transcript({
          provider: FX_DRIVER_KIND,
          scenario,
          entries: [
            ...initialize,
            AcpScript.outbound("session/new", {
              cwd: "<workspace>",
              mcpServers: "<any>",
              _meta: { fx: { profileMcpServers: true } },
            }),
            AcpScript.answer(
              "session/new",
              fxSession({ model: FX_DEFAULT_MODEL, modes: FX_MAIN_MODES }),
            ),
            ...setConfig(
              "mode",
              "full-access",
              fxConfig({ model: FX_DEFAULT_MODEL, modes: FX_MAIN_MODES, mode: "full-access" }),
            ),
            AcpScript.outbound("session/prompt"),
            AcpScript.update(SESSION_ID, {
              sessionUpdate: "tool_call",
              toolCallId: "parent_1",
              name: "subagent",
              title: "Subagent · writer",
              kind: "other",
              status: "pending",
              rawInput: {
                action: "message",
                agent: "writer",
                message: "Run sleep 20, then create after-stop.txt",
              },
            }),
            AcpScript.update(SESSION_ID, {
              sessionUpdate: "tool_call_update",
              toolCallId: "parent_1",
              status: "completed",
              content: [{ type: "content", content: { type: "text", text: sent } }],
            }),
            {
              type: "expect_outbound",
              label: "session/cancel",
              frame: {
                kind: "notification",
                method: "session/cancel",
                params: { sessionId: SESSION_ID },
              },
            },
            AcpScript.answer("session/prompt", { stopReason: "cancelled" }),
            AcpScript.outbound("session/close", { sessionId: SESSION_ID }),
            closeAnswer,
          ],
        }),
        FX_DRIVER_KIND,
      );
      const instanceId = ProviderInstanceId.make(`fx-${scenario}`);
      const adapter = yield* makeFxAdapter({
        instanceId,
        settings: ENABLED_FX_SETTINGS,
        environment: {},
        selfInvocation: yield* resolveSelfInvocation(),
        defaultChoice: () => Effect.succeed({ backend: "gateway", model: FX_DEFAULT_MODEL }),
        makeRuntime: makeAcpReplayRuntime({
          transcript,
          statusPath,
          scriptPath: yield* path.fromFileUrl(
            new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
          ),
          childProcessSpawner,
          fileSystem,
          cancelBehavior: FX_ACP_CANCEL_BEHAVIOR,
        }),
      });
      const selection = {
        instanceId,
        model: "default",
        options: [{ id: "effort", value: "xhigh" }],
      };
      yield* Effect.gen(function* () {
        const harness = yield* AdapterHarness.open(adapter, {
          threadId: ThreadId.make(`thread-fx-${scenario}`),
          cwd: replayDir,
          runtimeMode: "full-access",
          modelSelection: selection,
        });
        const thread = yield* harness.ensureThread();
        const turn = yield* thread.startTurn("Delegate to writer", { modelSelection: selection });
        yield* harness.awaitEventOf(
          "subagent.updated",
          (event) => event.subagent.status === "running",
        );
        yield* turn.interrupt({ requestRuntimeRestart: true });
        // Stop has returned: fx must already have been told to end the subagent's work.
        yield* makeAcpReplayCompletenessAssertion(fileSystem, statusPath, transcript);
      }).pipe(Effect.scoped);
    }).pipe(Effect.provide(testLayer));

  it.effect("Stop ends a subagent fx still runs after the parent's message call", () =>
    stopAsyncSubagent("stop-async-subagent", AcpScript.answer("session/close", {})),
  );

  // The turn has already ended as stopped, so Stop ends the fx process instead of failing.
  it.effect("Stop still succeeds when fx refuses to close the session", () =>
    stopAsyncSubagent(
      "stop-async-subagent-close-refused",
      AcpScript.errorAnswer("session/close", { code: -32603, message: "close failed" }),
    ),
  );

  it.effect("keeps supervised sessions in the mode set by their runtime policy", () =>
    openFxSession({
      scenario: "supervised-mode-policy",
      runtimeMode: "approval-required",
      modeOptions: [
        { id: "_t3/session-mode", value: "auto" },
        { id: "mode", value: "auto" },
      ],
      frames: [
        ...initialize,
        AcpScript.outbound("session/new", {
          cwd: "<workspace>",
          mcpServers: "<any>",
          _meta: { fx: { profileMcpServers: true } },
        }),
        AcpScript.answer(
          "session/new",
          fxSession({ model: FX_DEFAULT_MODEL, modes: FX_MAIN_MODES }),
        ),
        ...setConfig("mode", "ask", fxConfig({ model: FX_DEFAULT_MODEL, modes: FX_MAIN_MODES })),
      ],
    }).pipe(Effect.provide(testLayer)),
  );

  it.effect("switches the session's backend, then its model, for a backend's model", () =>
    openFxSession({
      scenario: "backend-model",
      runtimeMode: "approval-required",
      model: `codex:${CODEX_MODEL}`,
      turnModel: "gateway:openai/gpt-5.6-sol",
      frames: [
        ...initialize,
        AcpScript.outbound("session/new"),
        AcpScript.answer(
          "session/new",
          fxSession({ model: FX_DEFAULT_MODEL, modes: FX_0_0_13_MODES }),
        ),
        // fx already picks the thread's model on Codex, so only the backend is written.
        ...setConfig(
          "provider",
          "codex",
          fxConfig({
            model: CODEX_MODEL,
            backend: "codex",
            models: [CODEX_MODEL, "gpt-5.4-mini"],
            modes: FX_0_0_13_MODES,
          }),
        ),
        ...setConfig(
          "mode",
          "ask",
          fxConfig({
            model: CODEX_MODEL,
            backend: "codex",
            models: [CODEX_MODEL, "gpt-5.4-mini"],
            modes: FX_0_0_13_MODES,
          }),
        ),
        // The next turn moves the same session to a gateway model; the id
        // after the backend goes to fx whole, slash included.
        ...setConfig(
          "provider",
          "gateway",
          fxConfig({ model: NAMED_MODEL, modes: FX_0_0_13_MODES }),
        ),
        ...setConfig(
          "model",
          "openai/gpt-5.6-sol",
          fxConfig({ model: "openai/gpt-5.6-sol", modes: FX_0_0_13_MODES }),
        ),
        AcpScript.outbound("session/prompt"),
        AcpScript.answer("session/prompt", { stopReason: "end_turn" }),
      ],
    }).pipe(Effect.provide(testLayer)),
  );

  // fx 0.0.13's gateway takes any model id (src/acp/server.zig
  // handleSetConfigOption) and lists the current one even when its catalog
  // does not, so a custom model reaches fx instead of running on another,
  // and switching back afterwards leaves it again.
  it.effect("sends a custom model fx does not list, and leaves it for Default", () =>
    openFxSession({
      scenario: "custom-model",
      runtimeMode: "approval-required",
      model: CUSTOM_MODEL,
      turnModel: "default",
      frames: [
        ...initialize,
        AcpScript.outbound("session/new"),
        AcpScript.answer(
          "session/new",
          fxSession({ model: FX_DEFAULT_MODEL, modes: FX_0_0_13_MODES }),
        ),
        ...setConfig(
          "model",
          CUSTOM_MODEL,
          fxConfig({ model: CUSTOM_MODEL, modes: FX_0_0_13_MODES }),
        ),
        ...setConfig("mode", "ask", fxConfig({ model: CUSTOM_MODEL, modes: FX_0_0_13_MODES })),
        // Back on Default, which the session started on: fx runs the custom
        // model now, so the write must go out again.
        ...setConfig(
          "model",
          FX_DEFAULT_MODEL,
          fxConfig({ model: FX_DEFAULT_MODEL, modes: FX_0_0_13_MODES }),
        ),
        AcpScript.outbound("session/prompt"),
        AcpScript.answer("session/prompt", { stopReason: "end_turn" }),
      ],
    }).pipe(Effect.provide(testLayer)),
  );

  const runFxCompactionReplay = Effect.fn("runFxCompactionReplay")(function* (input: {
    readonly scenario: string;
    readonly advertised: boolean;
    readonly promptFrames: ReadonlyArray<ReturnType<typeof AcpScript.outbound>>;
  }) {
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const replayDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: `t3-fx-${input.scenario}-`,
    });
    const statusPath = path.join(replayDir, "status.json");
    const frames: Array<ReturnType<typeof AcpScript.outbound>> = [
      ...initialize,
      AcpScript.outbound("session/new"),
      AcpScript.answer("session/new", fxSession({ model: FX_DEFAULT_MODEL, modes: FX_MAIN_MODES })),
      {
        type: "emit_inbound",
        label: "available_commands_update",
        frame: {
          kind: "notification",
          method: "session/update",
          params: {
            sessionId: SESSION_ID,
            update: {
              sessionUpdate: "available_commands_update",
              availableCommands: input.advertised
                ? [{ name: "compact", description: "Summarize context into a fresh window" }]
                : [],
            },
          },
        },
      },
      ...setConfig(
        "mode",
        "full-access",
        fxConfig({ model: FX_DEFAULT_MODEL, modes: FX_MAIN_MODES }),
      ),
      ...input.promptFrames,
    ];
    const transcript = yield* decodeAcpReplayTranscript(
      AcpScript.transcript({
        provider: FX_DRIVER_KIND,
        scenario: input.scenario,
        entries: frames,
      }),
      FX_DRIVER_KIND,
    );
    const instanceId = ProviderInstanceId.make(`fx-${input.scenario}`);
    const adapter = yield* makeFxAdapter({
      instanceId,
      settings: ENABLED_FX_SETTINGS,
      environment: {},
      selfInvocation: yield* resolveSelfInvocation(),
      defaultChoice: () => Effect.succeed({ backend: "gateway", model: FX_DEFAULT_MODEL }),
      makeRuntime: makeAcpReplayRuntime({
        transcript,
        statusPath,
        scriptPath: yield* path.fromFileUrl(
          new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
        ),
        childProcessSpawner,
        fileSystem,
      }),
    });
    const threadId = ThreadId.make(`thread-fx-${input.scenario}`);
    const modelSelection = {
      instanceId,
      model: "default",
      options: [{ id: "effort", value: "xhigh" }],
    };
    const runtimePolicy = ProviderAdapterRuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: replayDir,
    });
    const outcome = yield* Effect.gen(function* () {
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(`provider-session-fx-${input.scenario}`),
        modelSelection,
        runtimePolicy,
      });
      assert.isDefined(session.compactThread);
      const providerThread = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const startExit = yield* Effect.exit(
        session.compactThread!({
          appThread: {
            createdBy: "user",
            creationSource: "web",
            id: threadId,
            projectId: ProjectId.make(`project:${threadId}`),
            title: "fx compaction test",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: runtimePolicy.runtimeMode,
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: providerThread.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          threadId,
          runId: RunId.make(`run:${threadId}:1`),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make(`attempt:${threadId}:1`),
          rootNodeId: NodeId.make(`node:${threadId}:1`),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make(`message:${threadId}:1`),
            text: "/compact",
            attachments: [],
          },
          modelSelection,
          runtimePolicy,
        }),
      );
      if (Exit.isFailure(startExit)) return { startExit, events: [] as const };
      const events = yield* session.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      return { startExit, events: Array.from(events) };
    }).pipe(Effect.scoped);
    yield* makeAcpReplayCompletenessAssertion(fileSystem, statusPath, transcript);
    return outcome;
  });

  it.effect.each([
    { advertised: true, scenario: "compact-advertised" },
    { advertised: false, scenario: "compact-unadvertised" },
  ])(
    "runs /compact only when fx advertises it (advertised=$advertised)",
    ({ advertised, scenario }) =>
      Effect.gen(function* () {
        const { startExit, events } = yield* runFxCompactionReplay({
          scenario,
          advertised,
          promptFrames: advertised
            ? [
                AcpScript.outbound("session/prompt", {
                  sessionId: SESSION_ID,
                  prompt: [{ type: "text", text: "/compact" }],
                }),
                AcpScript.answer("session/prompt", { stopReason: "end_turn" }),
              ]
            : [],
        });
        if (advertised) {
          assert.isTrue(Exit.isSuccess(startExit));
          assert.isTrue(
            events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "compaction" &&
                event.turnItem.status === "completed",
            ),
          );
        } else {
          if (!Exit.isFailure(startExit)) {
            assert.fail("expected compaction to fail when fx does not advertise /compact");
          }
          const error = Cause.squash(startExit.cause);
          assert.instanceOf(error, ProviderAdapterTurnStartError);
          assert.instanceOf(error.cause, ProviderCompactionUnsupportedError);
        }
      }).pipe(Effect.provide(testLayer)),
  );

  it.effect("surfaces actionable fx compaction errors instead of generic provider failures", () =>
    Effect.gen(function* () {
      const { startExit, events } = yield* runFxCompactionReplay({
        scenario: "compact-noop",
        advertised: true,
        promptFrames: [
          AcpScript.outbound("session/prompt", {
            sessionId: SESSION_ID,
            prompt: [{ type: "text", text: "/compact" }],
          }),
          {
            type: "emit_inbound",
            label: "session/prompt.error",
            frame: {
              kind: "response",
              method: "session/prompt",
              error: { code: -32600, message: "No context to compact." },
            },
          },
        ],
      });
      assert.isTrue(Exit.isSuccess(startExit));
      const terminal = events.find((event) => event.type === "turn.terminal");
      assert.isDefined(terminal);
      assert.equal(terminal!.status, "failed");
      assert.equal(terminal!.failure?.message, "No context to compact.");
    }).pipe(Effect.provide(testLayer)),
  );
});
