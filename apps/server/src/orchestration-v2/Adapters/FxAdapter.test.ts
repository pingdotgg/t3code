import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import {
  AcpScript,
  makeAcpContractDriver,
  makeFakeAcpRuntime,
  type FakeAcpRuntimeController,
} from "@t3tools/provider-acp/testing";
import { FxSettings } from "@t3tools/provider-fx/settings";
import {
  FX_ACP_CANCEL_BEHAVIOR,
  FX_DRIVER_KIND,
  makeFxAdapter,
} from "@t3tools/provider-fx/testing";
import * as AdapterContract from "@t3tools/provider-testing/adapterContract";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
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

  it.effect.each([
    { label: "advertises compact", commands: ["compact"] as const, compact: true },
    { label: "omits compact", commands: ["rename"] as const, compact: false },
  ])("wires compactThread and $label ($compact)", ({ commands, compact }) =>
    Effect.gen(function* () {
      const fxInit = {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          _meta: { fx: { steering: true } },
        },
        agentInfo: { name: "fx", title: "fx", version: "0.0.21" },
        authMethods: [],
      };
      const configOptions = fxConfig({ model: FX_DEFAULT_MODEL, modes: FX_MAIN_MODES });
      let captured: FakeAcpRuntimeController | undefined;
      const instanceId = ProviderInstanceId.make(`fx-compact-${commands.join("-")}`);
      const adapter = yield* makeFxAdapter({
        instanceId,
        settings: ENABLED_FX_SETTINGS,
        environment: {},
        selfInvocation: yield* resolveSelfInvocation(),
        defaultChoice: () => Effect.succeed({ backend: "gateway", model: FX_DEFAULT_MODEL }),
        makeRuntime: (input) =>
          Effect.gen(function* () {
            const fake = yield* makeFakeAcpRuntime({
              sessionId: SESSION_ID,
              initializeResult: fxInit,
              configOptions,
              onStart: Effect.fn("fxCompact.onStart")(function* (ctrl) {
                yield* ctrl.emitAvailableCommands(
                  commands.map((name) => ({ name, description: `${name} command` })),
                );
                return {
                  sessionId: SESSION_ID,
                  initializeResult: fxInit,
                  sessionSetupResult: {
                    sessionId: SESSION_ID,
                    configOptions,
                    modes: {
                      currentModeId: "ask",
                      availableModes: FX_MAIN_MODES.map((id) => ({ id, name: id })),
                    },
                  },
                  modelConfigId: "model",
                };
              }),
              onPrompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
            });
            captured = fake.controller;
            return fake.attach(input);
          }),
      });
      const harness = yield* AdapterHarness.open(adapter, {
        threadId: ThreadId.make(`thread-fx-compact-${commands.join("-")}`),
        cwd: yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped({
          prefix: "t3-fx-compact-",
        }),
        runtimeMode: "full-access",
        modelSelection: {
          instanceId,
          model: "default",
          options: [{ id: "effort", value: "xhigh" }],
        },
      });
      assert.isDefined(harness.session.compactThread);
      const thread = yield* harness.ensureThread();
      if (compact) {
        const turn = yield* thread.compact("Compact the conversation.");
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        assert.isTrue(
          harness
            .turnItems(turn)
            .some((item) => item.type === "compaction" && item.status === "completed"),
        );
        assert.deepEqual(
          captured!.prompts().map((prompt) => prompt.prompt),
          [[{ type: "text", text: "/compact" }]],
        );
      } else {
        const error = yield* thread.compact("Compact the conversation.").pipe(Effect.flip);
        assert.instanceOf(error, ProviderAdapter.ProviderAdapterTurnStartError);
        assert.instanceOf(error.cause, ProviderAdapter.ProviderCompactionUnsupportedError);
        assert.deepEqual(
          captured!.prompts().map((prompt) => prompt.prompt),
          [],
        );
      }
    }).pipe(Effect.scoped, Effect.provide(testLayer)),
  );
});
