// oxlint-disable effecttsgo/node-builtin-import -- Stop SSE test runs a loopback HTTP server.
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { McpServerName } from "@t3tools/contracts/agentTools";
import {
  CheckpointId,
  EnvironmentId,
  ProviderSessionId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  TOOL_STOPPED_AWAITING_APPROVAL,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderUserInputAnswers, RuntimeMode } from "@t3tools/contracts/providerPolicy";
import {
  ACP_EMPTY_OPTION_VALUE,
  ACP_LITERAL_EMPTY_OPTION_VALUE,
} from "@t3tools/provider-acp/server/sessionConfig";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  AcpProviderCapabilities,
  type AcpAdapterExtensionContext,
  type AcpAdapterFlavor,
  type AcpAdapterOptions,
  type AcpPromptBackgroundActivity,
  acpPerTurnPromptUsage,
  acpScopedNativeId,
  acpToolCallDiffPatch,
  makeAcpAdapter,
} from "@t3tools/provider-acp/server/adapter";
import {
  acpRequestError,
  acpTransportError,
  defaultAcpInitializeResult,
  makeFakeAcpRuntime,
  type FakeAcpRuntimeAttachment,
  type FakeAcpRuntimeController,
  type FakeAcpRuntimeOptions,
} from "@t3tools/provider-acp/testing";
import {
  acpRegistryPromptFailure,
  extractCopilotSubagentUpdate,
  extractDevinSubagentUpdate,
  makeCopilotSubagentRouting,
  normalizeDevinSessionUpdate,
  normalizeDevinToolCall,
  registerMistralVibeAcpExtensions,
} from "@t3tools/provider-acp-registry/testing";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import {
  t3AcpInstructions,
  t3AcpPromptWithInstructions,
} from "@t3tools/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as Sink from "effect/Sink";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestClock from "effect/testing/TestClock";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import { makeTurnInput } from "./AcpAdapter.testkit.ts";
import {
  antigravityApprovalPresentation,
  normalizeAntigravityToolCall,
} from "../../provider/acp/AntigravityProtocol.ts";

const layerTest = AdapterHarness.testLayer();
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const ACP_TEST_DRIVER = ProviderDriverKind.make("acp-test");
const SESSION_ID = "mock-session-1";
const END_TURN = { stopReason: "end_turn" as const };
type FormSchema = Extract<
  EffectAcpSchema.CreateElicitationRequest,
  { readonly mode: "form" }
>["requestedSchema"];

const selectOpt = (
  id: string,
  name: string,
  category: string,
  currentValue: string,
  options: ReadonlyArray<readonly [string, string]>,
): EffectAcpSchema.SessionConfigOption => ({
  id,
  name,
  category,
  type: "select",
  currentValue,
  options: options.map(([value, label]) => ({ value, name: label })),
});

const DEFAULT_CONFIG_OPTIONS = (): ReadonlyArray<EffectAcpSchema.SessionConfigOption> => [
  selectOpt("model", "Model", "model", "default", [
    ["default", "Default"],
    ["composer-2", "Composer 2"],
  ]),
  selectOpt("mode", "Mode", "mode", "ask", [
    ["ask", "Ask"],
    ["architect", "Architect"],
    ["code", "Code"],
  ]),
];

const acpInit = (overrides: Partial<EffectAcpSchema.InitializeResponse> = {}) =>
  defaultAcpInitializeResult({
    protocolVersion: 2,
    agentCapabilities: {
      loadSession: true,
      sessionCapabilities: { resume: {}, fork: {}, close: {} },
      promptCapabilities: { image: false, audio: false, embeddedContext: true },
    },
    ...overrides,
  });

const acpStartResult = (
  id = SESSION_ID,
  opts?: {
    readonly configOptions?: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | undefined;
    readonly initializeResult?: EffectAcpSchema.InitializeResponse;
    readonly acceptsHttpMcpServers?: boolean;
  },
): AcpSessionRuntime.AcpSessionRuntimeStartResult => {
  const configOptions =
    opts && "configOptions" in opts ? opts.configOptions : DEFAULT_CONFIG_OPTIONS();
  return {
    sessionId: id,
    initializeResult: opts?.initializeResult ?? acpInit(),
    sessionSetupResult: {
      sessionId: id,
      ...(configOptions === undefined ? {} : { configOptions }),
    },
    modelConfigId: configOptions?.find((o) => o.category === "model")?.id,
    ...(opts?.acceptsHttpMcpServers === undefined
      ? {}
      : { acceptsHttpMcpServers: opts.acceptsHttpMcpServers }),
  };
};

const promptText = (payload: Omit<EffectAcpSchema.PromptRequest, "sessionId"> | undefined) =>
  (payload?.prompt ?? []).flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");

const promptTextBlocks = (payload: Omit<EffectAcpSchema.PromptRequest, "sessionId"> | undefined) =>
  (payload?.prompt ?? []).flatMap((b) =>
    b.type === "text" ? [{ type: "text" as const, text: b.text }] : [],
  );

const u = {
  msg: (
    text: string,
    messageId?: string,
    _meta?: Record<string, unknown>,
  ): EffectAcpSchema.SessionUpdate =>
    ({
      sessionUpdate: "agent_message_chunk",
      ...(messageId === undefined ? {} : { messageId }),
      content: { type: "text", text },
      ...(_meta === undefined ? {} : { _meta }),
    }) as EffectAcpSchema.SessionUpdate,
  msgAuth: (messageId: string, text?: string): EffectAcpSchema.SessionUpdate => ({
    sessionUpdate: "agent_message",
    messageId,
    ...(text === undefined ? {} : { content: [{ type: "text", text }] }),
  }),
  user: (text: string, messageId?: string): EffectAcpSchema.SessionUpdate => ({
    sessionUpdate: "user_message_chunk",
    ...(messageId === undefined ? {} : { messageId }),
    content: { type: "text", text },
  }),
  thought: (text: string, messageId?: string): EffectAcpSchema.SessionUpdate => ({
    sessionUpdate: "agent_thought_chunk",
    ...(messageId === undefined ? {} : { messageId }),
    content: { type: "text", text },
  }),
  tc: (
    toolCallId: string,
    title: string,
    kind: EffectAcpSchema.ToolKind,
    status: EffectAcpSchema.ToolCallStatus,
    extra: Record<string, unknown> = {},
  ) =>
    ({
      sessionUpdate: "tool_call",
      toolCallId,
      title,
      kind,
      status,
      ...extra,
    }) as EffectAcpSchema.SessionUpdate,
  tcu: (toolCallId: string, fields: Record<string, unknown>) =>
    ({
      sessionUpdate: "tool_call_update",
      toolCallId,
      ...fields,
    }) as EffectAcpSchema.SessionUpdate,
  done: (toolCallId: string, extra: Record<string, unknown> = {}) =>
    ({
      sessionUpdate: "tool_call_update",
      toolCallId,
      status: "completed",
      ...extra,
    }) as EffectAcpSchema.SessionUpdate,
  tcc: (toolCallId: string, text: string): EffectAcpSchema.SessionUpdate => ({
    sessionUpdate: "tool_call_content_chunk",
    toolCallId,
    content: { type: "content", content: { type: "text", text } },
  }),
  term: (terminalId: string, fields: Record<string, unknown>) =>
    ({ sessionUpdate: "terminal_update", terminalId, ...fields }) as EffectAcpSchema.SessionUpdate,
  termChunk: (terminalId: string, text: string): EffectAcpSchema.SessionUpdate => ({
    sessionUpdate: "terminal_output_chunk",
    terminalId,
    data: Buffer.from(text).toString("base64"),
  }),
  plan: (
    planId: string,
    entries: ReadonlyArray<{
      readonly content: string;
      readonly priority: "high" | "medium" | "low";
      readonly status: "pending" | "in_progress" | "completed" | "cancelled";
    }>,
  ) =>
    ({
      sessionUpdate: "plan_update",
      plan: { type: "items", planId, entries },
    }) as EffectAcpSchema.SessionUpdate,
  compact: (
    compactionId: string,
    status: "in_progress" | "completed" | "failed",
    extra: Record<string, unknown> = {},
  ) =>
    ({
      sessionUpdate: "compaction_update",
      compactionId,
      status,
      ...extra,
    }) as EffectAcpSchema.SessionUpdate,
  state: (state: string, extra: Record<string, unknown> = {}) =>
    ({ sessionUpdate: "state_update", state, ...extra }) as EffectAcpSchema.SessionUpdate,
};

const emit = (
  ctrl: FakeAcpRuntimeController,
  ...updates: ReadonlyArray<EffectAcpSchema.SessionUpdate>
) => Effect.forEach(updates, (update) => ctrl.emitSessionUpdate(update), { discard: true });

const setMcpSession = Effect.fn("setMcpSession")(function* (opts: {
  readonly id: string;
  readonly threadId: ThreadId;
  readonly instanceId: ProviderInstanceId;
  readonly endpoint?: string;
  readonly token?: string;
  readonly browserToolsAvailable?: boolean;
  readonly capabilities?: ReadonlySet<string>;
  readonly tools?: Parameters<
    McpProviderSessions.McpProviderSessions["Service"]["set"]
  >[0]["tools"];
}) {
  yield* (yield* McpProviderSessions.McpProviderSessions).set({
    environmentId: EnvironmentId.make(`env-${opts.id}`),
    threadId: opts.threadId,
    providerSessionId: `mcp-session-${opts.id}`,
    providerInstanceId: opts.instanceId,
    endpoint: opts.endpoint ?? "http://127.0.0.1:43123/mcp",
    authorizationHeader: opts.token ?? `Bearer ${opts.id}-token`,
    browserToolsAvailable: opts.browserToolsAvailable ?? true,
    ...(opts.capabilities === undefined ? {} : { capabilities: opts.capabilities }),
    ...(opts.tools === undefined ? {} : { tools: opts.tools }),
  });
});

const devinFlavor: Partial<AcpAdapterFlavor> = {
  normalizeSessionUpdate: normalizeDevinSessionUpdate,
  normalizeToolCall: normalizeDevinToolCall,
  extractSubagentUpdate: extractDevinSubagentUpdate,
};

const makeBgSubagentExtractor =
  (getPhase: () => "spawn" | "complete", childSessionId: string | null = null) =>
  (toolCall: { readonly toolCallId: string }) =>
    toolCall.toolCallId !== "tool-call-generic-1"
      ? undefined
      : getPhase() === "spawn"
        ? {
            nativeTaskId: "task-generic-1",
            prompt: "background subagent",
            title: "background subagent",
            model: null,
            status: "running" as const,
            childSessionId,
            result: null,
          }
        : {
            nativeTaskId: "task-generic-1",
            prompt: "",
            title: null,
            model: null,
            status: "completed" as const,
            childSessionId,
            result: "SUB_DONE",
          };

interface OpenAcpOptions {
  readonly instanceId?: ProviderInstanceId;
  readonly threadId?: ThreadId;
  readonly cwd?: string;
  readonly runtimeMode?: RuntimeMode;
  readonly interactionMode?: "default" | "plan";
  readonly modelSelection?: ModelSelection;
  readonly initialNativeThreadId?: string;
  readonly requireExistingSession?: boolean;
  readonly clientTerminals?: AcpAdapterOptions["clientTerminals"];
  readonly flavor?: Partial<AcpAdapterFlavor>;
  readonly testHooks?: AcpAdapterOptions["testHooks"];
  readonly continuation?: boolean;
  readonly ensureThread?: boolean;
  readonly initialTurnAllowsPromptSuggestions?: boolean;
  readonly promptSuggestions?: Effect.Effect<boolean>;
  readonly runtime?:
    | FakeAcpRuntimeOptions
    | ((index: number, input: FakeAcpRuntimeAttachment) => FakeAcpRuntimeOptions);
}

const openAcpHarness = Effect.fn("openAcpHarness")(function* (options: OpenAcpOptions = {}) {
  const instanceId = options.instanceId ?? ProviderInstanceId.make("acp-test");
  const threadId = options.threadId ?? ThreadId.make("thread-acp-test");
  const selfInvocation = yield* resolveSelfInvocation();
  const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const controllers: Array<FakeAcpRuntimeController> = [];
  const runtimeInputs: Array<FakeAcpRuntimeAttachment> = [];
  let closedRuntimes = 0;
  let spawnCount = 0;

  const adapter = yield* makeAcpAdapter({
    instanceId,
    selfInvocation,
    ...(options.clientTerminals === undefined ? {} : { clientTerminals: options.clientTerminals }),
    ...(options.testHooks === undefined ? {} : { testHooks: options.testHooks }),
    ...(options.continuation === true
      ? { continuationRequests: { offer: (req) => Effect.sync(() => void offers.push(req)) } }
      : {}),
    flavor: {
      driver: ACP_TEST_DRIVER,
      capabilities: AcpProviderCapabilities,
      ...options.flavor,
      makeRuntime: (runtimeInput) =>
        Effect.gen(function* () {
          const index = spawnCount++;
          runtimeInputs.push(runtimeInput);
          const overrides =
            typeof options.runtime === "function"
              ? options.runtime(index, runtimeInput)
              : (options.runtime ?? {});
          const fake = yield* makeFakeAcpRuntime({
            sessionId: SESSION_ID,
            initializeResult: acpInit(),
            configOptions: DEFAULT_CONFIG_OPTIONS(),
            onPrompt: () => Effect.succeed(END_TURN),
            ...overrides,
          });
          controllers.push(fake.controller);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              closedRuntimes += 1;
            }).pipe(Effect.andThen(fake.controller.close())),
          );
          return fake.attach(runtimeInput);
        }),
    },
  });

  const runtimePolicy = ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    runtimeMode: options.runtimeMode ?? "full-access",
    interactionMode: options.interactionMode ?? "default",
    cwd: options.cwd ?? process.cwd(),
  });
  const modelSelection: ModelSelection = options.modelSelection ?? { instanceId, model: "default" };
  const harness = yield* AdapterHarness.open(adapter, {
    threadId,
    providerSessionId: ProviderSessionId.make(`provider-session-${threadId}`),
    modelSelection,
    runtimeMode: runtimePolicy.runtimeMode,
    interactionMode: runtimePolicy.interactionMode,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    initialTurnAllowsPromptSuggestions: options.initialTurnAllowsPromptSuggestions === true,
    ...(options.promptSuggestions === undefined
      ? {}
      : { promptSuggestions: options.promptSuggestions }),
    ...(options.initialNativeThreadId === undefined
      ? {}
      : { initialNativeThreadId: options.initialNativeThreadId }),
    ...(options.requireExistingSession === true ? { requireExistingSession: true } : {}),
  });
  const thread = options.ensureThread === false ? undefined : yield* harness.ensureThread();

  const turnInputFor = Effect.fn("turnInputFor")(function* (
    providerThread: OrchestrationV2ProviderThread,
    messageText: string,
    ordinal = 1,
    targetThreadId = threadId,
  ) {
    return makeTurnInput({
      threadId: targetThreadId,
      providerThread,
      instanceId,
      modelSelection,
      runtimePolicy,
      now: yield* DateTime.now,
      messageText,
      ordinal,
    });
  });

  return {
    adapter,
    harness,
    thread: thread!,
    instanceId,
    threadId,
    modelSelection,
    runtimePolicy,
    controllers,
    runtimeInputs,
    offers,
    controller: () => controllers.at(-1)!,
    spawnCount: () => spawnCount,
    closedRuntimes: () => closedRuntimes,
    items: () => harness.eventsOf("turn_item.updated").map((e) => e.turnItem),
    eventsOf: harness.eventsOf,
    turnInputFor,
    continuation: { createdBy: "agent" as const, creationSource: "provider" as const },
  };
});

describe("acpPerTurnPromptUsage", () => {
  it("maps a per-turn sample straight onto TurnTokenUsage", () => {
    assert.deepEqual(
      acpPerTurnPromptUsage(
        {
          inputTokens: 2453,
          outputTokens: 4,
          totalTokens: 2457,
          cachedReadTokens: 512,
          cachedWriteTokens: 32,
          thoughtTokens: 3,
        },
        false,
        "completed",
      ),
      {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 2453,
        outputTokens: 4,
        cachedInputTokens: 512,
        cacheCreationTokens: 32,
        reasoningTokens: 3,
      },
    );
    // Antigravity 1.5+: inputTokens excludes cached reads, while outputTokens already includes thinking.
    assert.deepEqual(
      acpPerTurnPromptUsage(
        {
          inputTokens: 2181,
          outputTokens: 23,
          totalTokens: 14323,
          cachedReadTokens: 12119,
          cachedWriteTokens: 0,
          thoughtTokens: 19,
        },
        false,
        "completed",
        true,
      ),
      {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 14300,
        outputTokens: 23,
        cachedInputTokens: 12119,
        cacheCreationTokens: 0,
        reasoningTokens: 19,
      },
    );
  });
});

describe("acpToolCallDiffPatch", () => {
  it("drops only the edits beyond the v1 limit", () => {
    const diff = (path: string, oldText: string | null, newText: string) => ({
      type: "diff" as const,
      path,
      oldText,
      newText,
    });
    const anchor = "header\r\n";
    const atLimit = anchor + "line\r\n".repeat(999) + "last";
    const over = anchor + "line\r\n".repeat(1000) + "last";
    const sibling = diff("/repo/other.ts", "a\n", "b\n");
    assert.ok(acpToolCallDiffPatch([diff("/repo/a.ts", anchor, atLimit)])?.includes("+last"));
    assert.ok(acpToolCallDiffPatch([diff("/repo/a.ts", atLimit, anchor)])?.includes("-last"));
    assert.equal(
      acpToolCallDiffPatch([diff("/repo/a.ts", anchor, over), sibling]),
      acpToolCallDiffPatch([sibling]),
    );
    assert.ok(acpToolCallDiffPatch([diff("/repo/a.ts", null, over)])?.includes("+last"));
  });

  it("builds per-file patches from ACP hunks and recorded old/new text", () => {
    const patch = (operation: "add" | "delete" | "modify", path: string, text: string) => ({
      type: "diff" as const,
      changes: [{ operation, path }],
      patch: { format: "git_patch" as const, text },
    });
    for (const op of ["add", "delete"] as const) {
      const text = op === "add" ? "@@ -0,0 +1 @@\n+content\n" : "@@ -1 +0,0 @@\n-content\n";
      assert.equal(
        acpToolCallDiffPatch([patch(op, "/repo/a.ts", text)]),
        [
          'diff --git "a//repo/a.ts" "b//repo/a.ts"',
          op === "add" ? "--- /dev/null" : '--- "a//repo/a.ts"',
          op === "delete" ? "+++ /dev/null" : '+++ "b//repo/a.ts"',
          text,
        ].join("\n"),
      );
    }
    assert.equal(
      acpToolCallDiffPatch([
        { type: "diff", path: "/repo/new.txt", oldText: null, newText: "hello\n" },
        { type: "diff", path: "/repo/a.ts", oldText: "a\nb\nc\n", newText: "a\nB\nc\n" },
        { type: "diff", path: "/repo/same.ts", oldText: "x\n", newText: "x\n" },
      ]),
      'diff --git "a//repo/new.txt" "b//repo/new.txt"\nnew file mode 100644\n--- /dev/null\n+++ /repo/new.txt\n@@ -0,0 +1,1 @@\n+hello\n\ndiff --git "a//repo/a.ts" "b//repo/a.ts"\n--- /repo/a.ts\n+++ /repo/a.ts\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n',
    );
    assert.equal(
      acpToolCallDiffPatch([
        patch("modify", "/repo/a.ts", "diff --git a/repo/a.ts b/repo/a.ts\n@@ -1 +1 @@\n-a\n+A\n"),
        patch("modify", "/repo/b.ts", "diff --git a/repo/b.ts b/repo/b.ts\n@@ -1 +1 @@\n-b\n+B\n"),
        { type: "diff", path: "/repo/c.ts", oldText: "c\n", newText: "C\n" },
      ]),
      'diff --git a/repo/a.ts b/repo/a.ts\n@@ -1 +1 @@\n-a\n+A\n\ndiff --git a/repo/b.ts b/repo/b.ts\n@@ -1 +1 @@\n-b\n+B\n\ndiff --git "a//repo/c.ts" "b//repo/c.ts"\n--- /repo/c.ts\n+++ /repo/c.ts\n@@ -1,1 +1,1 @@\n-c\n+C\n',
    );
    assert.equal(
      acpToolCallDiffPatch([
        { type: "diff", path: "/repo/new.txt", oldText: null, newText: "hello\n" },
        patch("modify", "/repo/a.ts", "@@ -1 +1 @@\n-a\n+A\n"),
      ]),
      'diff --git "a//repo/new.txt" "b//repo/new.txt"\nnew file mode 100644\n--- /dev/null\n+++ /repo/new.txt\n@@ -0,0 +1,1 @@\n+hello\n\ndiff --git "a//repo/a.ts" "b//repo/a.ts"\n--- "a//repo/a.ts"\n+++ "b//repo/a.ts"\n@@ -1 +1 @@\n-a\n+A\n',
    );
  });
});

/** Reads a harness's events in order, as the single consumer of the adapter's event stream. */
const makeEventCursor = (harness: AdapterHarness.AdapterHarness) => {
  let consumed = 0;
  /** Waits for the next unread match and returns every unread event through it. */
  const takeThrough = (
    predicate: (event: ProviderAdapter.ProviderAdapterEvent) => boolean,
    label?: string,
  ) =>
    Effect.suspend(() => {
      const read = new Set(harness.events().slice(0, consumed));
      return harness.awaitMatchingEvent((event) => !read.has(event) && predicate(event), label);
    }).pipe(
      Effect.map((match) => {
        const events = harness.events();
        const taken = events.slice(consumed, events.indexOf(match) + 1);
        consumed += taken.length;
        return taken;
      }),
    );
  return {
    takeThrough,
    untilTerminal: () => takeThrough((event) => event.type === "turn.terminal", "turn.terminal"),
  };
};

/** Opens an ACP session with context usage hooks, for tests that switch sessions and models. */
const openContextUsageRuntime = Effect.fn("openContextUsageRuntime")(function* (input: {
  readonly name: string;
  readonly initialNativeThreadId?: string;
  readonly contextUsageFromSession: NonNullable<AcpAdapterFlavor["contextUsageFromSession"]>;
  readonly contextUsageFromSessionUpdate?: AcpAdapterFlavor["contextUsageFromSessionUpdate"];
  /** Sent while a session activates, as an agent replays history before answering the load. */
  readonly replayOnActivation?: EffectAcpSchema.SessionUpdate;
}) {
  const instanceId = ProviderInstanceId.make(`acp-test-${input.name}`);
  const threadId = ThreadId.make(`thread-acp-${input.name}`);
  const selection = (model: string): ModelSelection => ({ instanceId, model });
  const activate = (sessionId: string, ctrl: FakeAcpRuntimeController) =>
    (input.replayOnActivation === undefined
      ? Effect.void
      : ctrl.emitSessionUpdate(input.replayOnActivation, sessionId)
    ).pipe(Effect.as(acpStartResult(sessionId)));
  const acp = yield* openAcpHarness({
    instanceId,
    threadId,
    modelSelection: selection("small"),
    ensureThread: false,
    ...(input.initialNativeThreadId === undefined
      ? {}
      : { initialNativeThreadId: input.initialNativeThreadId }),
    flavor: {
      contextUsageFromSession: input.contextUsageFromSession,
      ...(input.contextUsageFromSessionUpdate === undefined
        ? {}
        : { contextUsageFromSessionUpdate: input.contextUsageFromSessionUpdate }),
      applyModelSelection: ({ modelSelection }) => Effect.succeed(modelSelection.model),
    },
    runtime: {
      onStart: (ctrl) =>
        Effect.succeed(acpStartResult(ctrl.attachedInput().resumeSessionId ?? SESSION_ID)),
      onLoadSession: (sessionId, _options, ctrl) => activate(sessionId, ctrl),
      onResumeSession: (sessionId, _options, ctrl) => activate(sessionId, ctrl),
    },
  });
  const runtime = acp.harness.session;
  const providerThread = yield* runtime.ensureThread({
    threadId,
    modelSelection: selection("small"),
    runtimePolicy: acp.runtimePolicy,
  });
  const cursor = makeEventCursor(acp.harness);
  const update = (notification: EffectAcpSchema.SessionNotification) =>
    Effect.suspend(() =>
      acp.controller().emitSessionUpdate(notification.update, notification.sessionId),
    );
  /** Renames a session and returns the context usage its next published thread carries. */
  const contextUsageAfterRename = (sessionId: string) =>
    update({ sessionId, update: { sessionUpdate: "session_info_update", title: "Renamed" } }).pipe(
      Effect.andThen(
        cursor.takeThrough(
          (event) =>
            event.type === "provider_thread.updated" &&
            event.providerThread.nativeMetadata?.title === "Renamed",
        ),
      ),
      Effect.map((events) => {
        const renamed = events.at(-1);
        return renamed?.type === "provider_thread.updated"
          ? renamed.providerThread.contextUsage
          : "none";
      }),
    );
  return {
    runtime,
    threadId,
    instanceId,
    runtimePolicy: acp.runtimePolicy,
    selection,
    providerThread,
    update,
    contextUsageAfterRename,
    takeThrough: cursor.takeThrough,
    untilTerminal: cursor.untilTerminal,
  };
});

const withNativeSession = (
  providerThread: OrchestrationV2ProviderThread,
  nativeId: string,
): OrchestrationV2ProviderThread => ({
  ...providerThread,
  nativeThreadRef: { driver: ACP_TEST_DRIVER, nativeId, strength: "strong" },
});

const activeContextUsage = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>) => {
  const active = events.find(
    (event) => event.type === "provider_thread.updated" && event.providerThread.status === "active",
  );
  return active?.type === "provider_thread.updated" ? active.providerThread.contextUsage : "none";
};

describe("AcpAdapter", () => {
  it.effect("reports per-turn usage unavailable on a continuation turn that never prompts", () =>
    Effect.gen(function* () {
      let promptOrdinal = 0;
      const usages = [
        { inputTokens: 60, outputTokens: 15, totalTokens: 75 },
        { inputTokens: 130, outputTokens: 30, totalTokens: 160 },
      ];
      const acp = yield* openAcpHarness({
        continuation: true,
        flavor: { enablePostSettleContinuation: true },
        runtime: {
          onPrompt: () => {
            const usage = usages[promptOrdinal++];
            return usage === undefined
              ? Effect.die("Unexpected prompt")
              : Effect.succeed({ ...END_TURN, usage });
          },
        },
      });
      const completedUsage = Effect.fn("completedUsage")(function* (
        text: string,
        opts?: AdapterHarness.StartTurnOptions,
      ) {
        const { turn } = yield* acp.thread.turn(text, opts);
        const id = yield* turn.providerTurnId;
        return (
          acp
            .eventsOf("provider_turn.updated")
            .find((e) => e.providerTurn.id === id && e.providerTurn.status === "completed")
            ?.providerTurn.turnTokenUsage ?? null
        );
      });
      assert.deepEqual(yield* completedUsage("turn 1"), {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 60,
        outputTokens: 15,
      });
      assert.deepEqual(yield* completedUsage("Background task completed.", acp.continuation), {
        usageScope: "main_agent",
        usageStatus: "unavailable",
        hasSubagents: false,
      });
      assert.deepEqual(yield* completedUsage("turn 3"), {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 130,
        outputTokens: 30,
      });
      assert.equal(promptOrdinal, 2, "continuation turn must not dispatch session/prompt");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "marks steered turn usage partial when only some prompts in the turn report usage",
    () =>
      Effect.gen(function* () {
        const firstStarted = yield* Deferred.make<void>();
        const firstGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const steerSent = yield* Deferred.make<void>();
        const releaseSteer = yield* Deferred.make<void>();
        let promptOrdinal = 0;
        const acp = yield* openAcpHarness({
          flavor: { steersWithPrompt: () => true, steerPromptMeta: { agent: { steer: true } } },
          runtime: {
            onPrompt: Effect.fn("steerUsage.onPrompt")(function* (payload) {
              promptOrdinal += 1;
              if (promptOrdinal === 1) {
                yield* Deferred.succeed(firstStarted, undefined);
                return yield* Deferred.await(firstGate);
              }
              if (payload._meta !== undefined) {
                yield* Deferred.succeed(steerSent, undefined);
                yield* Deferred.await(releaseSteer);
                yield* Deferred.succeed(firstGate, {
                  stopReason: "cancelled",
                  usage: { inputTokens: 400, outputTokens: 25, totalTokens: 425 },
                });
                return END_TURN;
              }
              return END_TURN;
            }),
          },
        });

        const turn = yield* acp.thread.startTurn("Start");
        yield* Deferred.await(firstStarted);
        yield* turn.steer("Finish");
        yield* Deferred.await(steerSent);
        yield* Deferred.succeed(releaseSteer, undefined);
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        const id = yield* turn.providerTurnId;
        assert.deepEqual(
          acp
            .eventsOf("provider_turn.updated")
            .find((e) => e.providerTurn.id === id && e.providerTurn.status === "completed")
            ?.providerTurn.turnTokenUsage ?? null,
          {
            usageScope: "main_agent",
            usageStatus: "partial",
            hasSubagents: false,
            inputTokens: 400,
            outputTokens: 25,
          },
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("fails an end_turn the outcome check rejects and restarts before the next turn", () =>
    Effect.gen(function* () {
      const checking = yield* Deferred.make<void>();
      const releaseCheck = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const quota = {
        class: "usage_limit",
        message: "Quota reached.",
        code: "RESOURCE_EXHAUSTED",
        retryable: true,
        resetAt: "2030-01-01T00:00:00.000Z",
      } as const;
      const poisoned = {
        class: "provider_error",
        message: "Saved history is unusable.",
        code: "INVALID_THINKING_SIGNATURE",
        retryable: true,
      } as const;
      const promptRuntimes: Array<number> = [];
      const promptTexts: Array<string> = [];
      const watchedSessions: Array<string> = [];
      const acp = yield* openAcpHarness({
        flavor: {
          watchPromptOutcome: (sessionId) =>
            Effect.sync(() => {
              watchedSessions.push(sessionId);
              const outcome =
                watchedSessions.length === 1
                  ? { failure: quota, threadDisposition: "reusable" as const }
                  : watchedSessions.length >= 3
                    ? { failure: poisoned, threadDisposition: "broken" as const }
                    : undefined;
              return () =>
                watchedSessions.length === 4
                  ? Deferred.succeed(checking, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseCheck)),
                      Effect.as(outcome),
                    )
                  : Effect.succeed(outcome);
            }),
        },
        runtime: (index) => ({
          onCancel: () => Deferred.succeed(cancelled, undefined).pipe(Effect.asVoid),
          onPrompt: (payload) =>
            Effect.sync(() => {
              promptRuntimes.push(index + 1);
              promptTexts.push(promptText(payload));
              return END_TURN;
            }),
        }),
      });

      const t1 = yield* acp.thread.turn("turn 1");
      assert.equal(t1.terminal.status, "failed");
      assert.deepEqual(t1.terminal.failure, quota);
      const t2 = yield* acp.thread.turn("turn 2");
      assert.equal(t2.terminal.status, "completed");
      assert.deepEqual(promptRuntimes, [1, 2], "the next turn runs on a fresh runtime");
      assert.include(promptTexts[1] ?? "", "<runtime_info>");
      assert.include(promptTexts[1] ?? "", "T3 Code interaction mode: Default");
      assert.equal(watchedSessions.length, 2);
      assert.equal(watchedSessions[0], watchedSessions[1]);

      const t3 = yield* acp.thread.turn("turn 3");
      assert.equal(t3.terminal.status, "failed");
      assert.deepEqual(t3.terminal.failure, poisoned);
      assert.equal(t3.terminal.threadDisposition, "broken");
      assert.equal(acp.eventsOf("provider_thread.updated").at(-1)?.providerThread.status, "error");
      const resumed = yield* Effect.result(
        acp.harness.session.resumeThread({
          threadId: acp.threadId,
          providerThread: { ...acp.thread.currentProviderThread(), status: "error" },
          modelSelection: acp.modelSelection,
          runtimePolicy: acp.runtimePolicy,
        }),
      );
      assert.equal(
        resumed._tag === "Failure" ? resumed.failure._tag : null,
        "ProviderAdapterResumeThreadError",
      );

      const t4 = yield* acp.thread.startTurn("turn 4");
      yield* Deferred.await(checking);
      const stop = yield* Effect.forkChild(t4.interrupt());
      yield* Deferred.await(cancelled);
      yield* Deferred.succeed(releaseCheck, undefined);
      const t4Term = yield* t4.awaitTerminal();
      yield* Fiber.join(stop);
      assert.equal(t4Term.status, "interrupted");
      assert.equal(t4Term.threadDisposition, "broken");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("resends a resumable outcome failure's prompt once before failing the turn", () =>
    Effect.gen(function* () {
      const notFound = {
        class: "provider_error",
        message: "Requested entity was not found.",
        code: "NOT_FOUND",
        retryable: true,
      } as const;
      const promptTexts: Array<string> = [];
      let checks = 0;
      let blankReply: { readonly blankReply?: true } = {};
      let toolUpdates: ReadonlyArray<EffectAcpSchema.SessionUpdate> = [];
      const watchedChecks: Array<unknown> = [];
      const turnStarts: Array<unknown> = [];
      const acp = yield* openAcpHarness({
        flavor: {
          steersWithPrompt: () => true,
          watchPromptOutcome: (_sessionId, turnStart) =>
            Effect.sync(() => {
              const outcome =
                ++checks === 2
                  ? undefined
                  : {
                      ...blankReply,
                      failure: notFound,
                      threadDisposition: "reusable" as const,
                      resumeWith: "continue",
                    };
              const check = () => Effect.succeed(outcome);
              watchedChecks.push(check);
              turnStarts.push(turnStart);
              return check;
            }),
        },
        runtime: {
          onPrompt: (payload, _options, ctrl) =>
            Effect.gen(function* () {
              promptTexts.push(promptText(payload));
              if (promptText(payload) !== "continue") yield* emit(ctrl, ...toolUpdates);
              return END_TURN;
            }),
        },
      });
      assert.equal((yield* acp.thread.turn("turn 1")).terminal.status, "completed");
      assert.deepEqual(promptTexts.slice(1), ["continue"]);
      assert.deepEqual(
        acp.items().flatMap((i) => (i.type === "error" && i.retry !== undefined ? [i.title] : [])),
        ["Provider retry", "Provider recovered"],
      );
      const t2 = yield* acp.thread.turn("turn 2");
      assert.equal(t2.terminal.status, "failed");
      assert.deepEqual(t2.terminal.failure, notFound);
      assert.deepEqual(promptTexts.slice(3), ["continue"], "a turn resumes only once");
      assert.deepEqual(turnStarts, [undefined, watchedChecks[0], undefined, watchedChecks[2]]);

      // A blank reply keeps the runtime, and may follow a T3 tool that worked.
      blankReply = { blankReply: true };
      yield* acp.thread.turn("turn 3");
      const spawned = acp.spawnCount();
      for (const [toolStatus, status, resends] of [
        ["completed", "completed", 0],
        ["failed", "failed", 1],
      ] as const) {
        const sent = promptTexts.length;
        toolUpdates = [
          u.tcu(`t3-${toolStatus}`, {
            title: "Run mcp_t3-code_watch_pull_request",
            status: toolStatus,
            rawInput: { ServerName: "t3-code", ToolName: "watch_pull_request" },
          }),
        ];
        assert.equal((yield* acp.thread.turn(`${toolStatus} tool`)).terminal.status, status);
        assert.equal(promptTexts.length - sent - 1, resends);
      }
      // A restart would only show when the next turn starts.
      yield* acp.thread.turn("last turn");
      assert.equal(acp.spawnCount(), spawned);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "fails the turn on an ACP v2 idle error with details, settles its open tool, and accepts the next prompt",
    () =>
      Effect.gen(function* () {
        const childSessionId = "mock-child-session-idle-error";
        let promptCount = 0;
        const acp = yield* openAcpHarness({
          flavor: {
            extractSubagentUpdate: (t) =>
              t.toolCallId === "tool-call-idle-error-subagent"
                ? {
                    nativeTaskId: "task-idle-error",
                    prompt: "child work",
                    title: "child work",
                    model: null,
                    status: t.status === "completed" ? "completed" : "running",
                    childSessionId,
                    result: null,
                    suppressNormalTool: true,
                  }
                : undefined,
          },
          runtime: {
            onPrompt: Effect.fn("idleError.onPrompt")(function* (_p, _o, ctrl) {
              if (++promptCount > 1) return END_TURN;
              yield* emit(
                ctrl,
                u.tcu("tool-call-idle-error-1", {
                  title: "Terminal",
                  kind: "execute",
                  status: "in_progress",
                  rawInput: { command: ["long-running-tool"] },
                }),
                u.tcu("tool-call-idle-error-subagent", {
                  title: "Subagent",
                  kind: "other",
                  status: "in_progress",
                  rawInput: {},
                }),
              );
              yield* ctrl.emitSessionUpdate(
                u.tcu("tool-call-idle-error-child", {
                  title: "Child tool",
                  kind: "execute",
                  status: "in_progress",
                  rawInput: { command: ["child-tool"] },
                }),
                childSessionId,
              );
              yield* ctrl.emitSessionUpdate(
                u.state("idle", {
                  stopReason: "error",
                  error: { code: -32000, message: "Missing Authentication header" },
                }),
              );
              return {
                stopReason: "error" as const,
                error: { code: -32000, message: "Missing Authentication header" },
              } as EffectAcpSchema.PromptResponse;
            }),
          },
        });

        const t1 = yield* acp.thread.turn("turn 1");
        if (t1.terminal.status !== "failed") return assert.fail("expected failed terminal");
        assert.isTrue(t1.terminal.childTurnsContinue);
        assert.deepEqual(t1.terminal.failure, {
          class: "provider_error",
          message: "Missing Authentication header",
          code: "-32000",
          retryable: null,
        });
        const items = acp.items();
        const byNative = (id: string) => items.filter((i) => i.nativeItemRef?.nativeId === id);
        assert.include(
          byNative("tool-call-idle-error-1").map((i) => i.status),
          "running",
        );
        assert.equal(byNative("tool-call-idle-error-1").at(-1)?.status, "failed");
        const childItems = byNative("task-idle-error:tool:tool-call-idle-error-child");
        assert.deepEqual(
          childItems.map((i) => i.status),
          ["running"],
        );
        assert.isTrue(childItems.every((i) => i.threadId !== acp.threadId));
        assert.isEmpty(byNative("tool-call-idle-error-child"));

        yield* acp.controller().emitSessionUpdate(u.done("tool-call-idle-error-subagent"));
        yield* acp.harness.awaitEventOf(
          "subagent.updated",
          (e) => e.subagent.status === "completed",
        );
        assert.equal((yield* acp.thread.turn("turn 2")).terminal.status, "completed");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("projects Mistral retry notices and their failed outcome", () =>
    Effect.gen(function* () {
      const acp = yield* openAcpHarness({
        flavor: {
          driver: ProviderDriverKind.make("acpRegistry"),
          registerExtensions: registerMistralVibeAcpExtensions,
          promptFailure: (cause) => acpRegistryPromptFailure("mistral-vibe", cause),
        },
        runtime: {
          onPrompt: Effect.fn("vibeRetry.onPrompt")(function* (_p, _o, ctrl) {
            for (const sid of ["unrelated-session", SESSION_ID, SESSION_ID]) {
              yield* ctrl.emitExtNotification("_session/retrying", {
                sessionId: sid,
                category: "rate_limited",
                detail: "Rate limit reached. Retrying. api_key=private-key",
              });
            }
            return yield* acpRequestError({
              code: -31001,
              message: "Rate limit exceeded for mistral (model: mistral-vibe-cli-latest).",
            });
          }),
        },
      });
      const t1 = yield* acp.thread.turn("hello");
      const retries = acp.items().flatMap((i) => (i.type === "error" ? [i] : []));
      const running = retries.filter((i) => i.status === "running");
      assert.deepEqual(
        running.map((i) => i.retry?.attempt),
        [1, 2],
      );
      assert.equal(new Set(retries.map((i) => i.id)).size, 1);
      assert.include(running[0]!.failure.message, "Rate limit reached");
      assert.notInclude(running[0]!.failure.message, "private-key");
      assert.equal(t1.terminal.status, "failed");
      assert.equal(t1.terminal.failure?.class, "usage_limit");
      assert.include(t1.terminal.failure?.message ?? "", "Rate limit exceeded for mistral");
      if (t1.terminal.status === "failed") assert.equal(t1.terminal.retry?.attempt, 2);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      modeIds: "plain",
      planModeId: "architect",
      buildModeId: "ask",
      labels: ["Ask", "Architect"] as const,
    },
    {
      modeIds: "Copilot URL",
      planModeId: "https://agentclientprotocol.com/protocol/session-modes#plan",
      buildModeId: "https://agentclientprotocol.com/protocol/session-modes#agent",
      labels: ["Agent", "Plan"] as const,
    },
  ])(
    "refreshes ACP prompt instructions and native mode when the interaction mode changes ($modeIds mode ids)",
    ({ planModeId, buildModeId, labels }) =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("acp-test-instruction-transitions");
        const threadId = ThreadId.make("thread-acp-instruction-transitions");
        yield* setMcpSession({
          id: "instruction-transitions",
          threadId,
          instanceId,
          browserToolsAvailable: false,
        });
        const acp = yield* openAcpHarness({
          instanceId,
          threadId,
          runtime: {
            configOptions: [
              DEFAULT_CONFIG_OPTIONS()[0]!,
              selectOpt("mode", "Mode", "mode", buildModeId, [
                [buildModeId, labels[0]],
                [planModeId, labels[1]],
              ]),
            ],
          },
        });
        const runTurn = Effect.fn("modeTurn")(function* (
          text: string,
          opts: AdapterHarness.StartTurnOptions = {},
        ) {
          const writesBefore = acp.controller().configWrites().length;
          yield* acp.thread.turn(text, opts);
          const payload = acp.controller().prompts().at(-1);
          const newWrites = acp.controller().configWrites().slice(writesBefore);
          return {
            modeSets: newWrites.filter((w) => w.configId === "mode").map((w) => w.value),
            configWriteCount: newWrites.length,
            prompt: promptText(payload),
            textBlockCount: promptTextBlocks(payload).length,
          };
        });

        const cmd = yield* runTurn("/compact");
        assert.isTrue(cmd.prompt.startsWith("/compact"));
        assert.notInclude(cmd.prompt, "<t3_code_instructions>");
        assert.equal(cmd.textBlockCount, 1);

        const wsCmd = yield* runTurn("  /repro-skill");
        assert.equal(wsCmd.prompt, "  /repro-skill");
        assert.equal(wsCmd.textBlockCount, 1);

        const firstDef = yield* runTurn("/src/app.ts crashes on startup.");
        assert.equal(firstDef.textBlockCount, 2);
        assert.include(firstDef.prompt, "T3 Code interaction mode: Default");
        assert.notInclude(firstDef.prompt, "## T3 Code browser");
        assert.include(firstDef.prompt, "T3 Code orchestration");
        assert.include(firstDef.prompt, "<runtime_info>");
        assert.equal(firstDef.configWriteCount, 0);

        const secondDef = yield* runTurn("Second default request.");
        assert.equal(secondDef.prompt, "Second default request.");
        assert.equal(secondDef.textBlockCount, 1);

        const firstPlan = yield* runTurn("Plan this change.", {
          runtimePolicy: { interactionMode: "plan" },
        });
        assert.include(firstPlan.prompt, "T3 Code interaction mode: Plan");
        assert.deepEqual(firstPlan.modeSets, [planModeId]);
        assert.include(
          (yield* runTurn("Continue planning.", { runtimePolicy: { interactionMode: "plan" } }))
            .prompt,
          "Continue planning.",
        );

        const restored = yield* runTurn("Implement the change.", {
          runtimePolicy: { interactionMode: "default" },
        });
        assert.include(restored.prompt, "T3 Code interaction mode: Default");
        assert.deepEqual(restored.modeSets, [buildModeId]);

        const switched = yield* runTurn("Switch models.", {
          modelSelection: { instanceId, model: "composer-2" },
        });
        assert.equal(switched.textBlockCount, 2);
        assert.include(switched.prompt, "as composer-2");
      }).pipe(Effect.provide(layerTest)),
  );

  const assertReinjectedInstructions = (
    blocks: ReadonlyArray<{ type: "text"; text: string }>,
    request: string,
  ) => {
    const text = blocks[0]?.text ?? "";
    assert.include(text, "T3 Code interaction mode: Default");
    assert.include(text, "## T3 Code browser");
    assert.include(text, "T3 Code orchestration");
    assert.include(text, `<user_request>\n${request}\n</user_request>`);
    assert.include(blocks[1]?.text ?? "", "<runtime_info>");
  };

  it.effect.each(["cancelled", "error"] as const)(
    "reinjects ACP instructions after protocol compaction, during reinjection, prompt preparation, or while idle (%s)",
    (stopReason) =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make(`acp-compaction-${stopReason}`);
        const threadId = ThreadId.make(`thread-acp-compaction-${stopReason}`);
        yield* setMcpSession({
          id: `compaction-${stopReason}`,
          threadId,
          instanceId,
          capabilities: new Set(["preview"]),
        });
        let promptOrdinal = 0;
        let nextStop: "cancelled" | "error" | undefined;
        let duringNextPrep: Effect.Effect<void, EffectAcpErrors.AcpError> = Effect.void;
        const prepare = Effect.suspend(() => {
          const eff = duringNextPrep;
          duringNextPrep = Effect.void;
          return eff.pipe(Effect.orDie);
        });
        const prepareAttachments = stopReason === "error";
        const acp = yield* openAcpHarness({
          instanceId,
          threadId,
          flavor: {
            rewriteUserText: (text) =>
              prepareAttachments ? Effect.succeed(text) : prepare.pipe(Effect.as(text)),
            ...(prepareAttachments
              ? { buildAttachmentPrompt: () => prepare.pipe(Effect.as([])) }
              : {}),
            registerExtensions: makeCopilotSubagentRouting().registerExtensions,
            normalizeSessionUpdate: normalizeDevinSessionUpdate,
          },
          runtime: {
            onPrompt: Effect.fn("compact.onPrompt")(function* (_p, _o, ctrl) {
              promptOrdinal += 1;
              if (promptOrdinal === 2 || promptOrdinal === 4)
                yield* ctrl.emitSessionUpdate(u.compact(`compact-${promptOrdinal}`, "completed"));
              if (promptOrdinal === 13)
                yield* ctrl.emitSessionUpdate(u.compact("compact-13", "in_progress"));
              const reason = nextStop ?? "end_turn";
              nextStop = undefined;
              return { stopReason: reason };
            }),
          },
        });
        const runTurn = Effect.fn("compact.runTurn")(function* (
          text: string,
          expected = "completed",
        ) {
          const turn = yield* acp.thread.startTurn(text);
          if (expected === "cancelled") {
            yield* Effect.yieldNow;
            yield* TestClock.adjust("5 seconds");
          }
          assert.equal((yield* turn.awaitTerminal()).status, expected);
          return promptTextBlocks(acp.controller().prompts().at(-1));
        });
        const assertPlain = (blocks: ReadonlyArray<{ type: "text"; text: string }>, text: string) =>
          assert.deepEqual(blocks, [{ type: "text", text }]);
        const expectedStatus = stopReason === "cancelled" ? "cancelled" : "failed";

        nextStop = stopReason;
        assertReinjectedInstructions(yield* runTurn("Start work.", expectedStatus), "Start work.");
        assertReinjectedInstructions(
          yield* runTurn("Continue until context compacts."),
          "Continue until context compacts.",
        );
        assertPlain(
          yield* runTurn("  /repro-skill"),
          stopReason === "error" ? "/repro-skill" : "  /repro-skill",
        );
        assertReinjectedInstructions(
          yield* runTurn("Continue after compaction."),
          "Continue after compaction.",
        );
        assertReinjectedInstructions(
          yield* runTurn("Continue after the second compaction."),
          "Continue after the second compaction.",
        );
        assertPlain(yield* runTurn("Finish work."), "Finish work.");

        yield* acp.controller().emitSessionUpdate(u.compact("compact-idle", "completed"));
        assertReinjectedInstructions(
          yield* runTurn("Continue after idle compaction."),
          "Continue after idle compaction.",
        );
        yield* acp.controller().emitSessionUpdate(u.compact("compact-idle", "completed"));
        assertPlain(
          yield* runTurn("Continue after a repeated compaction update."),
          "Continue after a repeated compaction update.",
        );

        const copilotCompaction = { success: true, outcome: "applied", trigger: "threshold" };
        yield* acp.controller().emitExtNotification("github.com/copilot/sessionEvent", {
          sessionId: SESSION_ID,
          type: "session.compaction_complete",
          agentId: "agent-a",
          data: copilotCompaction,
        });
        assertPlain(
          yield* runTurn("Continue after subagent compaction."),
          "Continue after subagent compaction.",
        );
        yield* acp.controller().emitExtNotification("github.com/copilot/sessionEvent", {
          sessionId: SESSION_ID,
          type: "session.compaction_complete",
          data: copilotCompaction,
        });
        assertReinjectedInstructions(
          yield* runTurn("Continue after Copilot compaction."),
          "Continue after Copilot compaction.",
        );
        yield* acp.controller().emitExtNotification("github.com/copilot/sessionEvent", {
          sessionId: SESSION_ID,
          type: "session.compaction_complete",
          data: { success: true, trigger: "threshold" },
        });
        assertReinjectedInstructions(
          yield* runTurn("Continue after legacy Copilot compaction."),
          "Continue after legacy Copilot compaction.",
        );

        yield* acp.controller().emitSessionUpdate(
          u.compact("compact-child", "completed", {
            _meta: { "cognition.ai/subagent_context": { parentAgentId: "agent-b" } },
          }),
        );
        assertPlain(
          yield* runTurn("Continue after child compaction."),
          "Continue after child compaction.",
        );
        yield* runTurn("End this turn while compaction is still running.");
        assertReinjectedInstructions(
          yield* runTurn("Continue after the turn ended mid-compaction."),
          "Continue after the turn ended mid-compaction.",
        );
        yield* acp.controller().emitSessionUpdate(u.compact("compact-13", "completed"));
        assertReinjectedInstructions(
          yield* runTurn("Continue after the compaction really finished."),
          "Continue after the compaction really finished.",
        );
        duringNextPrep = acp
          .controller()
          .emitSessionUpdate(u.compact("compact-while-preparing", "completed"));
        assertReinjectedInstructions(
          yield* runTurn("Continue after a compaction during prompt preparation."),
          "Continue after a compaction during prompt preparation.",
        );
        assertPlain(
          yield* runTurn("Finish after that reinjection."),
          "Finish after that reinjection.",
        );
        yield* acp
          .controller()
          .emitSessionUpdate(u.compact("compact-before-undelivered-prompt", "completed"));
        nextStop = stopReason;
        assertReinjectedInstructions(
          yield* runTurn("Do not retain this prompt.", expectedStatus),
          "Do not retain this prompt.",
        );
        assertReinjectedInstructions(
          yield* runTurn("Continue after the undelivered prompt."),
          "Continue after the undelivered prompt.",
        );
        const fragment = '    if ready:\n        print("go")';
        assertPlain(
          yield* runTurn(`\n${fragment}\n`),
          stopReason === "error" ? fragment : `\n${fragment}\n`,
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    { ending: "agent stays alive", agentExits: false },
    { ending: "agent exits", agentExits: true },
  ])("settles a prompt the agent cancels when nobody stopped it ($ending)", ({ agentExits }) =>
    Effect.gen(function* () {
      let ctrlRef: FakeAcpRuntimeController | undefined;
      const acp = yield* openAcpHarness({
        testHooks: agentExits
          ? {
              afterPromptCallback: () =>
                ctrlRef ? ctrlRef.terminate(acpTransportError("agent exited")) : Effect.void,
            }
          : undefined,
        runtime: {
          onPrompt: Effect.fn("unsolicitedCancel.onPrompt")(function* (_p, _o, ctrl) {
            ctrlRef = ctrl;
            yield* ctrl.emitSessionUpdate(
              u.tc("orphaned-tool", "sleep 300", "execute", "in_progress"),
            );
            return { stopReason: "cancelled" as const };
          }),
        },
      });
      const turn = yield* acp.thread.startTurn("Start a long command.");
      if (!agentExits) {
        yield* Effect.yieldNow;
        yield* TestClock.adjust("5 seconds");
      }
      const terminal = yield* turn.awaitTerminal();
      assert.equal(terminal.status, agentExits ? "failed" : "cancelled");
      assert.equal(terminal.failure?.class, agentExits ? "transport_error" : undefined);
      const statuses = acp
        .items()
        .flatMap((i) => (i.nativeItemRef?.nativeId === "orphaned-tool" ? [i.status] : []));
      assert.equal(statuses[0], "running");
      assert.equal(statuses.at(-1), agentExits ? "failed" : "interrupted");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "reinjects ACP instructions after successful native compact, but not failed compact",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("acp-native-compact");
        const threadId = ThreadId.make("thread-acp-native-compact");
        yield* setMcpSession({
          id: "native-compact",
          threadId,
          instanceId,
          capabilities: new Set(["preview"]),
        });
        let ordinal = 0;
        const acp = yield* openAcpHarness({
          instanceId,
          threadId,
          flavor: { compactViaAdvertisedCommand: true },
          runtime: {
            onPrompt: () =>
              ++ordinal === 2
                ? Effect.fail(acpRequestError({ code: -32000, message: "compact failed" }))
                : Effect.succeed(END_TURN),
          },
        });
        yield* acp
          .controller()
          .emitAvailableCommands([{ name: "compact", description: "Compact" }]);
        const run = Effect.fn("nativeCompact.run")(function* (
          text: string,
          expected = "completed",
        ) {
          assert.equal((yield* acp.thread.turn(text)).terminal.status, expected);
          return promptTextBlocks(acp.controller().prompts().at(-1));
        });
        yield* run("Start work.");
        assert.deepEqual(yield* run("/compact", "failed"), [{ type: "text", text: "/compact" }]);
        assert.deepEqual(yield* run("Continue after failure."), [
          { type: "text", text: "Continue after failure." },
        ]);
        assert.deepEqual(yield* run("/compact"), [{ type: "text", text: "/compact" }]);
        assert.deepEqual(yield* run("/repro-skill"), [{ type: "text", text: "/repro-skill" }]);
        assertReinjectedInstructions(yield* run("Continue work."), "Continue work.");
        assert.deepEqual(yield* run("Finish work."), [{ type: "text", text: "Finish work." }]);
        assert.deepEqual(yield* run("/compact keep the plan"), [
          { type: "text", text: "/compact keep the plan" },
        ]);
        assertReinjectedInstructions(
          yield* run("Continue after the focused compact."),
          "Continue after the focused compact.",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    { reported: [1234], after: undefined },
    { reported: [1234, 200], after: 200 },
  ])("sends a bare /compact prompt and settles context usage at $after", ({ reported, after }) =>
    Effect.gen(function* () {
      const commandsReady = yield* Deferred.make<void>();
      const acp = yield* openAcpHarness({
        flavor: {
          compactViaAdvertisedCommand: true,
          onAvailableCommandsUpdate: () => Deferred.succeed(commandsReady, undefined),
        },
        runtime: {
          onStart: Effect.fn("bareCompact.onStart")(function* (ctrl) {
            yield* ctrl.emitAvailableCommands([
              { name: "compact", description: "Compact" },
              { name: "plan", description: "Plan" },
            ]);
            return acpStartResult();
          }),
          onPrompt: Effect.fn("bareCompact.onPrompt")(function* (_p, _o, ctrl) {
            yield* emit(
              ctrl,
              ...reported.map((used) => ({
                sessionUpdate: "usage_update" as const,
                used,
                size: 320_000,
              })),
            );
            return END_TURN;
          }),
        },
      });
      yield* Deferred.await(commandsReady);
      const input = yield* acp.turnInputFor(
        { ...acp.thread.currentProviderThread(), contextUsage: { usedTokens: 1234 } },
        "Compact the conversation.",
      );
      assert.isTrue(Exit.isSuccess(yield* Effect.exit(acp.harness.session.compactThread!(input))));
      yield* acp.harness.awaitEventOf("turn.terminal");
      assert.deepEqual(promptTextBlocks(acp.controller().prompts().at(-1)), [
        { type: "text", text: "/compact" },
      ]);
      assert.equal(acp.thread.currentProviderThread().contextUsage?.usedTokens, after);
      const compactions = acp.harness
        .turnItems()
        .filter((i) => i.type === "compaction" && i.status === "completed");
      assert.lengthOf(compactions, 1);
      assert.equal(compactions[0]?.title, "Context compacted");
      assert.propertyVal(compactions[0]!, "beforeTokenCount", 1234);
      assert.equal(
        compactions[0]?.type === "compaction" ? compactions[0].afterTokenCount : null,
        after,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("records the token counts on each side of an ACP compaction once", () =>
    Effect.gen(function* () {
      const usage = (used: number): EffectAcpSchema.SessionUpdate => ({
        sessionUpdate: "usage_update",
        used,
        size: 320_000,
      });
      const turns = [
        {
          updates: [
            usage(180_000),
            u.compact("reported-after", "in_progress"),
            usage(0),
            u.compact("reported-after", "completed"),
            usage(180_000),
            usage(24_000),
            usage(30_000),
            u.compact("reported-after", "completed"),
          ],
          expected: ["completed", 180_000, 24_000],
          contextTokens: 30_000,
        },
        {
          updates: [
            usage(150_000),
            u.compact("reported-before", "in_progress"),
            usage(18_000),
            u.compact("reported-before", "completed"),
            usage(21_000),
            u.compact("reported-before", "completed"),
          ],
          expected: ["completed", 150_000, 18_000],
          contextTokens: 21_000,
        },
        {
          updates: [
            usage(24_000),
            u.compact("no-drop", "completed"),
            usage(30_000),
            u.compact("next", "in_progress"),
            usage(12_000),
            u.compact("next", "failed", { error: "overflow" }),
          ],
          expected: ["completed", 24_000, undefined],
          contextTokens: 12_000,
        },
        {
          updates: [
            usage(120_000),
            u.compact("failed", "in_progress"),
            u.compact("failed", "failed", { error: "overflow" }),
            usage(125_000),
          ],
          expected: ["failed", 120_000, undefined],
          contextTokens: 125_000,
        },
      ] as const;
      let promptOrdinal = 0;
      const acp = yield* openAcpHarness({
        runtime: {
          onPrompt: Effect.fn("compactionTokens.onPrompt")(function* (_p, _o, ctrl) {
            yield* emit(ctrl, ...turns[promptOrdinal++]!.updates);
            return END_TURN;
          }),
        },
      });
      for (const { expected, contextTokens } of turns) {
        const { turn } = yield* acp.thread.turn("Continue.");
        const items = acp.harness.turnItems(turn).filter((i) => i.type === "compaction");
        const item = items.findLast((i) => i.id === items[0]?.id);
        assert.deepEqual(
          item?.type === "compaction"
            ? [item.status, item.beforeTokenCount, item.afterTokenCount]
            : null,
          [...expected],
        );
        assert.equal(acp.thread.currentProviderThread().contextUsage?.usedTokens, contextTokens);
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    { active: "plan", target: "compact", allowed: true },
    // regression: #39880 omp advertises a loaded session's commands shortly after session/load.
    { active: "plan", target: "compact", allowed: true, delayedLoad: true },
    { active: "compact", target: "plan", allowed: false },
    { active: "plan", target: "compact", allowed: true, listedDuringPrompt: true },
    { active: "plan", target: undefined, allowed: true },
  ])(
    "validates the target session's compact command ($active -> $target)",
    ({ active, target, allowed, delayedLoad, listedDuringPrompt }) =>
      Effect.gen(function* () {
        const commandsReady = yield* Deferred.make<void>();
        const emitTarget = Effect.fn("targetCompact.emit")(function* (
          id: string,
          _a: AcpSessionRuntime.AcpSessionActivationOptions | undefined,
          ctrl: FakeAcpRuntimeController,
        ) {
          if (target !== undefined && !listedDuringPrompt) {
            const eff = ctrl.emitAvailableCommands([{ name: target, description: target }], id);
            if (delayedLoad)
              yield* Effect.sleep("50 millis").pipe(Effect.andThen(eff), Effect.forkDetach);
            else yield* eff;
          }
          return acpStartResult(id);
        });
        const acp = yield* openAcpHarness({
          flavor: {
            compactViaAdvertisedCommand: true,
            onAvailableCommandsUpdate: () => Deferred.succeed(commandsReady, undefined),
          },
          runtime: {
            onStart: Effect.fn("targetCompact.onStart")(function* (ctrl) {
              yield* ctrl.emitAvailableCommands([{ name: active, description: active }]);
              return acpStartResult();
            }),
            onLoadSession: emitTarget,
            onResumeSession: emitTarget,
            onPrompt: Effect.fn("targetCompact.onPrompt")(function* (_p, _o, ctrl) {
              if (listedDuringPrompt)
                yield* ctrl.emitAvailableCommands(
                  [{ name: "compact", description: "compact" }],
                  "other-session",
                );
              return END_TURN;
            }),
          },
        });
        yield* Deferred.await(commandsReady);
        const otherThread: OrchestrationV2ProviderThread = {
          ...acp.thread.currentProviderThread(),
          nativeThreadRef: {
            driver: ACP_TEST_DRIVER,
            nativeId: "other-session",
            strength: "strong",
          },
        };
        const compactFiber = yield* acp.harness.session.compactThread!(
          yield* acp.turnInputFor(otherThread, "Compact"),
        ).pipe(Effect.exit, Effect.forkScoped);
        if (delayedLoad || listedDuringPrompt || target === undefined) {
          yield* Effect.yieldNow;
          yield* TestClock.adjust("5 seconds");
        }
        const result = yield* Fiber.join(compactFiber);
        assert.equal(Exit.isSuccess(result), allowed);
        if (allowed) {
          yield* acp.harness.awaitEventOf("turn.terminal");
          assert.deepEqual(promptTextBlocks(acp.controller().prompts().at(-1)), [
            { type: "text", text: "/compact" },
          ]);
          assert.lengthOf(
            acp.harness.turnItems().filter((item) => item.type === "compaction"),
            target === "compact" ? 1 : 0,
          );
        } else {
          const error = Exit.isFailure(result) ? Cause.squash(result.cause) : undefined;
          assert.instanceOf(error, ProviderAdapter.ProviderAdapterTurnStartError);
          assert.instanceOf(
            (error as ProviderAdapter.ProviderAdapterTurnStartError).cause,
            ProviderAdapter.ProviderCompactionUnsupportedError,
          );
          assert.isTrue(
            (error as ProviderAdapter.ProviderAdapterTurnStartError).refusedBeforePrompt,
          );
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "does not mark a start whose session failed to reopen as refused before its prompt",
    () =>
      Effect.gen(function* () {
        let reopenAttempts = 0;
        const failReopen = () => {
          reopenAttempts += 1;
          return Effect.fail(acpRequestError({ code: -32002, message: "Session not found" }));
        };
        const acp = yield* openAcpHarness({
          runtime: { onLoadSession: failReopen, onResumeSession: failReopen },
        });
        const lostThread: OrchestrationV2ProviderThread = {
          ...acp.thread.currentProviderThread(),
          nativeThreadRef: {
            driver: ACP_TEST_DRIVER,
            nativeId: "lost-session",
            strength: "strong",
          },
        };
        const error = yield* acp.harness.session
          .startTurn(yield* acp.turnInputFor(lostThread, "hello"))
          .pipe(Effect.flip);
        assert.instanceOf(error, ProviderAdapter.ProviderAdapterTurnStartError);
        assert.notEqual(
          (error as ProviderAdapter.ProviderAdapterTurnStartError).refusedBeforePrompt,
          true,
        );
        assert.isAtLeast(reopenAttempts, 1);
        assert.isEmpty(acp.controller().prompts());
      }).pipe(Effect.provide(layerTest)),
  );

  // regression: #27646 an agent that leaves its mode itself must not be forced back,
  // but picking the old mode again must reach it.
  it.effect("reports a mode the agent left itself so picking it again is sent", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-test-mode-only");
      const modeOption = (currentValue: string) =>
        selectOpt("mode", "Mode", "mode", currentValue, [
          ["ask", "Ask"],
          ["architect", "Architect"],
          ["", "Empty"],
          [ACP_EMPTY_OPTION_VALUE, "Literal"],
        ]);
      let promptOrdinal = 0;
      const pick = (value: string): ModelSelection => ({
        instanceId,
        model: "default",
        options: [{ id: "mode", value }],
      });
      const architect = pick("architect");
      const acp = yield* openAcpHarness({
        instanceId,
        modelSelection: architect,
        runtime: {
          configOptions: [modeOption("ask")],
          onPrompt: Effect.fn("modeOnly.onPrompt")(function* (_p, _o, ctrl) {
            const updates: Record<number, EffectAcpSchema.SessionUpdate> = {
              1: { sessionUpdate: "current_mode_update", currentModeId: "ask" },
              4: { sessionUpdate: "current_mode_update", currentModeId: ACP_EMPTY_OPTION_VALUE },
              5: { sessionUpdate: "current_mode_update", currentModeId: "" },
              6: {
                sessionUpdate: "config_option_update",
                configOptions: [modeOption(ACP_EMPTY_OPTION_VALUE)],
              },
            };
            const next = updates[++promptOrdinal];
            if (next) yield* ctrl.emitSessionUpdate(next);
            return END_TURN;
          }),
        },
      });
      for (const selection of [
        architect,
        pick("ask"),
        architect,
        architect,
        pick(ACP_LITERAL_EMPTY_OPTION_VALUE),
        pick(ACP_EMPTY_OPTION_VALUE),
      ]) {
        yield* acp.thread.turn("next", { modelSelection: selection });
      }
      assert.deepEqual(
        acp
          .controller()
          .configWrites()
          .filter((w) => w.configId === "mode"),
        [
          { configId: "mode", value: "architect" },
          { configId: "mode", value: "architect" },
        ],
      );
      assert.deepStrictEqual(
        acp.eventsOf("thread_model_selection.updated").map((e) => e.changes),
        [
          [{ id: "mode", from: "architect", to: "ask" }],
          [{ id: "mode", from: "architect", to: ACP_LITERAL_EMPTY_OPTION_VALUE }],
          [{ id: "mode", from: ACP_LITERAL_EMPTY_OPTION_VALUE, to: ACP_EMPTY_OPTION_VALUE }],
          [{ id: "mode", from: ACP_EMPTY_OPTION_VALUE, to: ACP_LITERAL_EMPTY_OPTION_VALUE }],
        ],
      );
    }).pipe(Effect.provide(layerTest)),
  );

  // The agent declines a model change it must confirm and keeps reporting its own model.
  it.effect("reports a model the agent kept so a declined change is not replayed", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-test-declined-model");
      const modelOption = selectOpt("model", "Agent", "model", "agent", [
        ["agent", "Current"],
        ["beta", "Beta"],
      ]);
      const acp = yield* openAcpHarness({
        instanceId,
        modelSelection: { instanceId, model: "agent" },
        runtime: {
          configOptions: [modelOption],
          onSetConfigOption: () => Effect.succeed({ configOptions: [modelOption] }),
          onPrompt: Effect.fn("declinedModel.onPrompt")(function* (_p, _o, ctrl) {
            yield* ctrl.emitSessionUpdate({
              sessionUpdate: "config_option_update",
              configOptions: [modelOption],
            });
            return END_TURN;
          }),
        },
      });
      yield* acp.thread.turn("first", { modelSelection: { instanceId, model: "agent" } });
      yield* acp.thread.turn("second", { modelSelection: { instanceId, model: "beta" } });
      assert.deepStrictEqual(
        acp.eventsOf("thread_model_selection.updated").map((e) => e.modelChange),
        [{ from: "beta", to: "agent" }],
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "names the session's effort in the runtime notes and resends them when it changes",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("acp-test-effort");
        const pick = (value: string): ModelSelection => ({
          instanceId,
          model: "default",
          options: [{ id: "effort", value }],
        });
        const prompts: Array<string> = [];
        const acp = yield* openAcpHarness({
          instanceId,
          modelSelection: pick("high"),
          runtime: {
            configOptions: [
              selectOpt("thinking", "Thinking", "thinking", "on", [
                ["on", "On"],
                ["off", "Off"],
              ]),
              selectOpt("effort", "Effort", "thought_level", "medium", [
                ["auto", "Auto"],
                ["medium", "Medium"],
                ["high", "High"],
              ]),
            ],
            onPrompt: (payload) =>
              Effect.sync(() => {
                prompts.push(promptText(payload));
                return END_TURN;
              }),
          },
        });
        for (const value of ["high", "high", "medium", "auto"]) {
          yield* acp.thread.turn("next", { modelSelection: pick(value) });
        }
        assert.deepEqual(
          prompts.map((text) =>
            text.includes("<runtime_info>")
              ? (/with (\S+) reasoning effort/.exec(text)?.[1] ?? "unnamed")
              : undefined,
          ),
          ["high", undefined, "medium", "unnamed"],
        );
      }).pipe(Effect.provide(layerTest)),
  );

  type ScriptedTextStep = EffectAcpSchema.SessionUpdate | { readonly advance: Duration.Input };
  const runScriptedTextTurn = Effect.fn("runScriptedTextTurn")(function* (
    steps: ReadonlyArray<ScriptedTextStep>,
  ) {
    const acp = yield* openAcpHarness({
      runtime: {
        onPrompt: Effect.fn("scriptedText.onPrompt")(function* (_p, _o, ctrl) {
          for (const step of steps) {
            if ("advance" in step) yield* TestClock.adjust(step.advance);
            else yield* ctrl.emitSessionUpdate(step);
          }
          return END_TURN;
        }),
      },
    });
    yield* acp.thread.turn("go");
    return acp.items();
  });

  it.effect.each([
    {
      label: "a thought with its own id interrupts a named assistant message",
      steps: [
        u.msg("First. ", "answer"),
        { advance: "1 second" as const },
        u.thought("Thinking", "thought"),
        u.msg("Second.", "answer"),
      ],
      expected: [
        ["assistant_message", "First. Second."],
        ["reasoning", "Thinking"],
      ],
    },
    {
      label: "a resumed message continues from authoritative text",
      steps: [
        u.msg("stale", "answer"),
        u.thought("Thinking", "thought"),
        u.msgAuth("answer", "fresh "),
        u.thought(" more", "thought"),
        u.msg("tail", "answer"),
      ],
      expected: [
        ["assistant_message", "fresh tail"],
        ["reasoning", "Thinking more"],
      ],
    },
  ])("resumes ACP text segments when $label", ({ steps, expected }) =>
    Effect.gen(function* () {
      const items = yield* runScriptedTextTurn(steps);
      const history = new Map<string, Array<OrchestrationV2TurnItem>>();
      for (const item of items) {
        if (item.nativeItemRef?.nativeId?.includes(":turn:") !== true) continue;
        history.set(item.id, [...(history.get(item.id) ?? []), item]);
      }
      assert.deepEqual(
        [...history.values()].flatMap((s) => {
          const last = s.at(-1);
          return last !== undefined && "text" in last ? [[last.type, last.text]] : [];
        }),
        expected,
      );
      for (const snaps of history.values()) {
        assert.equal(new Set(snaps.map((i) => i.ordinal)).size, 1);
        assert.equal(new Set(snaps.map((i) => DateTime.formatIso(i.startedAt!))).size, 1);
        assert.equal(snaps.at(-1)?.status, "completed");
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      label: "a brand-new interleaved tool call arrives mid-inline-code token",
      steps: [
        u.msg("Check permissions (bootstrap `umask 027` app `0750` & keyring `0"),
        u.tc("interleaved-cmd-1", "ls -la ./config", "execute", "in_progress", {
          rawInput: { command: "ls -la ./config" },
        }),
        u.msg("640`, OpenSSH `01-` ordering + `sshd -T`)."),
      ],
      expectedAssistants: [
        "Check permissions (bootstrap `umask 027` app `0750` & keyring `0640`, OpenSSH `01-` ordering + `sshd -T`).",
      ],
    },
    {
      label: "an already-tracked background tool reports progress and completion mid-answer",
      steps: [
        u.tc("bg-1", "sleep 3 && echo done", "execute", "in_progress", {
          rawInput: { command: "sleep 3 && echo done" },
        }),
        u.msg("First sentence done."),
        u.tcu("bg-1", { status: "in_progress", rawOutput: { stdout: "." } }),
        u.msg(" Second sentence "),
        u.tcc("bg-1", "more"),
        u.msg("continues cleanly."),
        u.done("bg-1", { rawOutput: { stdout: "done" } }),
        u.msg(" Final tail."),
      ],
      expectedAssistants: ["First sentence done. Second sentence continues cleanly. Final tail."],
    },
    {
      label: "a clean preamble precedes a sequential tool call and follow-up reply",
      steps: [
        u.msg("Let me check the config file."),
        u.tc("seq-1", "Read config.json", "read", "in_progress"),
        u.done("seq-1"),
        u.msg("The config looks good."),
      ],
      expectedAssistants: ["Let me check the config file.", "The config looks good."],
    },
  ])("preserves unnamed ACP assistant streams when $label", ({ steps, expectedAssistants }) =>
    Effect.gen(function* () {
      const items = yield* runScriptedTextTurn(steps);
      const ordered = [...new Map(items.map((i) => [String(i.id), i])).values()].toSorted(
        (a, b) => a.ordinal - b.ordinal,
      );
      const assistants = ordered.flatMap((i) => (i.type === "assistant_message" ? [i] : []));
      assert.deepEqual(
        assistants.map((i) => i.text),
        expectedAssistants,
      );
      for (const a of assistants) assert.equal(a.status, "completed");
      if (expectedAssistants.length === 2) {
        const tool = ordered.find(
          (i) => i.type === "dynamic_tool" || i.type === "command_execution",
        );
        assert.isDefined(tool);
        assert.isBelow(assistants[0]!.ordinal, tool!.ordinal);
        assert.isBelow(tool!.ordinal, assistants[1]!.ordinal);
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "keeps a named pre-tool assistant message out of final_answer when a new named reply follows",
    () =>
      Effect.gen(function* () {
        const items = yield* runScriptedTextTurn([
          u.msg("Neither follow-up has landed on main yet. Checking the branch.", "msg-pre-tool"),
          u.tc("tool-1", "jj status", "execute", "in_progress", {
            rawInput: { command: "jj status" },
          }),
          u.done("tool-1"),
          u.msg("Both follow-ups are ready to merge.", "msg-post-tool"),
        ]);
        const latest = [...new Map(items.map((i) => [String(i.id), i])).values()].toSorted(
          (a, b) => a.ordinal - b.ordinal,
        );
        const assistants = latest.flatMap((i) => (i.type === "assistant_message" ? [i] : []));
        assert.equal(assistants.length, 2);
        assert.equal(assistants[0]?.phase, undefined);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "reopens a named assistant message intact when an interleaved tool call runs mid-message",
    () =>
      Effect.gen(function* () {
        const items = yield* runScriptedTextTurn([
          u.msg("First part. ", "msg-same"),
          { advance: "1 second" as const },
          u.tc("interleaved-1", "ls", "execute", "in_progress", {
            rawInput: { command: "ls" },
          }),
          u.done("interleaved-1"),
          u.msg("Second part.", "msg-same"),
        ]);
        const history = new Map<
          string,
          Array<Extract<OrchestrationV2TurnItem, { type: "assistant_message" }>>
        >();
        for (const item of items) {
          if (item.type !== "assistant_message") continue;
          history.set(String(item.id), [...(history.get(String(item.id)) ?? []), item]);
        }
        assert.equal(history.size, 1);
        const snaps = [...history.values()][0]!;
        assert.equal(new Set(snaps.map((i) => i.ordinal)).size, 1);
        assert.equal(new Set(snaps.map((i) => DateTime.formatIso(i.startedAt!))).size, 1);
        assert.equal(snaps.at(-1)?.text, "First part. Second part.");
        assert.equal(snaps.at(-1)?.status, "completed");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps an earlier turn's tool when a later turn reuses its tool call id", () =>
    Effect.gen(function* () {
      const acp = yield* openAcpHarness({
        runtime: {
          onPrompt: (_p, _o, ctrl) =>
            ctrl
              .emitSessionUpdate(u.tc("call_1", "Read file", "read", "completed"))
              .pipe(Effect.as(END_TURN)),
        },
      });
      const first = yield* acp.thread.turn("turn 1");
      const second = yield* acp.thread.turn("turn 2");
      const [firstTool] = acp.harness.turnItems(first.turn);
      const [secondTool] = acp.harness.turnItems(second.turn);
      assert.equal(firstTool?.nativeItemRef?.nativeId, "call_1");
      assert.equal(secondTool?.nativeItemRef?.nativeId, "call_1");
      assert.notEqual(firstTool?.id, secondTool?.id);
      assert.notEqual(firstTool?.nodeId, secondTool?.nodeId);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("replaces and removes identified ACP plans across turns", () =>
    Effect.gen(function* () {
      let ordinal = 0;
      const item = (content: string) => ({
        content,
        priority: "medium" as const,
        status: "pending" as const,
      });
      const acp = yield* openAcpHarness({
        runtime: {
          onPrompt: Effect.fn("plans.onPrompt")(function* (_p, _o, ctrl) {
            yield* emit(
              ctrl,
              u.state("running"),
              ...(++ordinal === 1
                ? [
                    u.plan("control", [item("First")]),
                    u.plan("control", [item("Replacement")]),
                    {
                      sessionUpdate: "plan_removed",
                      planId: "control",
                    } as EffectAcpSchema.SessionUpdate,
                    u.plan("later-remove", [item("Remove on next turn")]),
                    u.plan("later-replace", [item("Old contents")]),
                  ]
                : [
                    {
                      sessionUpdate: "plan_removed",
                      planId: "later-remove",
                    } as EffectAcpSchema.SessionUpdate,
                    u.plan("later-replace", [item("New contents")]),
                  ]),
              { sessionUpdate: "plan", entries: [item("Anonymous plan")] },
              u.state("idle", { stopReason: "end_turn" }),
            );
            return END_TURN;
          }),
        },
      });
      yield* acp.thread.turn("turn 1");
      const first = acp.eventsOf("plan.updated").map((e) => e.plan);
      assert.equal(first.length, 6);
      assert.equal(first[0]!.id, first[1]!.id);
      assert.equal(first[1]!.id, first[2]!.id);
      assert.deepEqual(first[1]!.kind === "todo_list" ? first[1]!.steps.map((s) => s.text) : [], [
        "Replacement",
      ]);
      assert.equal(first[2]!.status, "superseded");

      yield* acp.thread.turn("turn 2");
      const second = acp
        .eventsOf("plan.updated")
        .slice(first.length)
        .map((e) => e.plan);
      assert.equal(second.length, 3);
      assert.notEqual(first[5]!.id, second[2]!.id);
      const removed = second.find((p) => p.id === first[3]!.id && p.status === "superseded");
      const replacement = second.find(
        (p) => p.kind === "todo_list" && p.steps.some((s) => s.text === "New contents"),
      );
      assert.isDefined(removed);
      assert.equal(removed?.runId, first[3]!.runId);
      assert.equal(replacement?.runId, first[4]!.runId);
      assert.equal(removed?.nodeId, first[3]!.nodeId);
      assert.equal(replacement?.nodeId, first[4]!.nodeId);
      assert.equal(replacement?.id, first[4]!.id);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("replays history in order, with stable earlier snapshots", () =>
    Effect.gen(function* () {
      const acp = yield* openAcpHarness();
      yield* emit(
        acp.controller(),
        u.user("<monitor-event> is ", "u1"),
        u.user("XML", "u1"),
        u.msg("hi", "a1"),
        u.user("next", "u2"),
        u.msg(" ", "a1"),
        u.msg("there", "a1"),
        u.msg("\t", "a3"),
        u.msg("code with <monitor-event>", "a3"),
        u.msg("\n\n", "a4"),
        u.user("Why did Monitor 0123abcd ended appear?", "u3"),
        u.user(
          '\n<monitor-event task_id="019f44a5-87d1-7640-8e35-6a4667ffc873">\nline\n</monitor-event>',
          "u4",
        ),
        u.user('Monitor "019f44a5-87d1-7640-8e35-6a4667ffc873" ended: exit 0', "u5"),
      );
      const snap = () =>
        acp.harness.session.readThreadSnapshot({
          providerThread: acp.thread.currentProviderThread(),
        });
      const first = yield* snap();
      yield* emit(acp.controller(), u.msg("done", "a2"), u.user("\n", "u2"), u.user("\tone", "u2"));
      yield* acp.controller().emitSessionUpdate(u.msg("Child private work"), "mock-child-session");
      const second = yield* snap();
      const texts = (s: typeof first) => s.messages.map((m) => `${m.role}:${m.text}`);
      assert.deepEqual(texts(first), [
        "user:<monitor-event> is XML",
        "assistant:hi there",
        "user:next",
        "assistant:\tcode with <monitor-event>",
        "user:Why did Monitor 0123abcd ended appear?",
      ]);
      assert.deepEqual(texts(second), [
        "user:<monitor-event> is XML",
        "assistant:hi there",
        "user:next\n\tone",
        "assistant:\tcode with <monitor-event>",
        "user:Why did Monitor 0123abcd ended appear?",
        "assistant:done",
      ]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("persists a bounded subset of streamed root and child tool updates", () =>
    Effect.gen(function* () {
      const file = `${"x = 1\n".repeat(800)}END_OF_FILE\n`;
      const chunks = 200;
      const streamedWrite = (
        id: string,
        parentAgentId?: string,
      ): Array<EffectAcpSchema.SessionUpdate> => {
        const _meta = parentAgentId ? { "cognition.ai/subagent_context": { parentAgentId } } : {};
        const write = (text: string, status?: "completed") =>
          u.tcu(id, {
            title: "Writing ./audit.py",
            ...(status ? { status } : {}),
            content: [{ type: "diff", path: "/repo/audit.py", oldText: null, newText: text }],
            rawInput: { file_path: "/repo/audit.py", content: text },
            _meta,
          });
        return [
          u.tc(id, "Writing …", "edit", "pending", { _meta }),
          ...Array.from({ length: chunks }, (_, i) =>
            write(file.slice(0, Math.ceil((file.length * (i + 1)) / chunks))),
          ),
          write(file, "completed"),
        ];
      };
      const acp = yield* openAcpHarness({
        flavor: devinFlavor,
        runtime: {
          onPrompt: Effect.fn("streamedWrite.onPrompt")(function* (_p, _o, ctrl) {
            yield* emit(
              ctrl,
              u.tcu("child-a", {
                status: "in_progress",
                _meta: {
                  "cognition.ai/subagent_started": {
                    agentId: "child-a",
                    title: "Write audit script",
                    task: "Write audit.py.",
                  },
                },
              }),
              ...streamedWrite("root-write"),
              ...streamedWrite("child-write", "child-a"),
              ...Array.from({ length: 5 }, (_, i) =>
                u.tcu("ticker", {
                  title: "Watch ticks",
                  kind: "execute",
                  status: "in_progress",
                  rawOutput: `tick ${i + 1}`,
                }),
              ),
              ...Array.from({ length: 5 }, (_, i) =>
                u.tcu("text-ticker", {
                  title: "Watch ticks",
                  kind: "execute",
                  status: "in_progress",
                  rawOutput: { type: "Text", text: `tock ${i + 1}` },
                }),
              ),
              u.done("child-a", {
                _meta: {
                  "cognition.ai/subagent_completed": {
                    agentId: "child-a",
                    success: true,
                    summary: "Wrote audit.py",
                  },
                },
              }),
            );
            return END_TURN;
          }),
        },
      });
      yield* acp.thread.turn("write");
      const items = acp.items();
      for (const id of ["root-write", "child-write"]) {
        const writes = items.filter((i) => i.nativeItemRef?.nativeId?.endsWith(id));
        assert.isAtLeast(writes.length, chunks / 10, id);
        assert.isAtMost(writes.length, chunks / 5, id);
        assert.equal(writes.at(-1)?.status, "completed", id);
        assert.include(encodeJson(writes.at(-1)), "END_OF_FILE", id);
      }
      for (const [id, word] of [
        ["ticker", "tick"],
        ["text-ticker", "tock"],
      ] as const) {
        const ticks = items.filter((i) => i.nativeItemRef?.nativeId?.endsWith(id));
        for (let t = 1; t <= 5; t++)
          assert.isTrue(ticks.some((i) => encodeJson(i).includes(`${word} ${t}`)));
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps Devin parent paragraphs intact while projecting native child work", () =>
    Effect.gen(function* () {
      const childMeta = { "cognition.ai/subagent_context": { parentAgentId: "child-a" } };
      const weatherMeta = {
        source: { name: "Weather", logoUrl: "https://example.com/weather.png" },
      };
      const acp = yield* openAcpHarness({
        clientTerminals: { shellCommands: true },
        flavor: devinFlavor,
        runtime: {
          onPrompt: Effect.fn("devin.onPrompt")(function* (_p, _o, ctrl) {
            const fallback = yield* ctrl.createTerminal({
              sessionId: SESSION_ID,
              command: "true acp-mcp-call task_status {}",
            });
            yield* emit(
              ctrl,
              u.tcu("child-a", {
                status: "in_progress",
                _meta: {
                  "cognition.ai/subagent_started": {
                    agentId: "child-a",
                    title: "Map orchestration",
                    task: "Run pwd, then reply ONE.",
                    model: " \t ",
                  },
                },
              }),
              u.tcu("child-a", {
                status: "in_progress",
                _meta: {
                  "cognition.ai/subagent_started": {
                    agentId: "child-a",
                    title: "Map orchestration",
                    task: "Run pwd, then reply ONE.",
                    model: "SWE-1.7 Medium",
                    depth: 1,
                    isBackground: true,
                  },
                },
              }),
              u.msg("Map orchestration (command", undefined, {
                "cognition.ai/streamingMessageId": "parent-message",
              }),
              u.done("parent-tool", { title: "Parent tool finished" }),
              u.tc("child-pwd", "Tool", "execute", "in_progress", {
                rawInput: { command: "pwd" },
                _meta: { "cognition.ai/inferenceToolName": "exec", ...childMeta },
              }),
              u.tc("child-weather", "Check weather", "other", "completed", {
                rawInput: { server: "weather", tool: "get_weather", city: "Berlin" },
                rawOutput: {
                  result: { _meta: weatherMeta, content: [{ type: "text", text: "Sunny" }] },
                },
                _meta: { is_mcp_tool_call: true, ...childMeta },
              }),
              u.tc("child-mcp-fallback", "Ran command", "execute", "completed", {
                content: [{ type: "terminal", terminalId: fallback.terminalId }],
                _meta: childMeta,
              }),
              u.tc("parent-weather", "Check weather", "other", "completed", {
                rawInput: { server: "weather", tool: "get_weather", city: "Berlin" },
                rawOutput: { _meta: weatherMeta, content: [{ type: "text", text: "Sunny" }] },
                _meta: { is_mcp_tool_call: true },
              }),
              u.msg(" → decider → event).", undefined, {
                "cognition.ai/streamingMessageId": "parent-message",
              }),
              u.done("child-pwd", { rawOutput: "probe-workspace", _meta: childMeta }),
              u.msg("Checking the code.", undefined, {
                "cognition.ai/streamingMessageId": "child-progress",
                ...childMeta,
              }),
              ...["O", "N", "E"].map((t) =>
                u.msg(t, undefined, {
                  "cognition.ai/streamingMessageId": "child-result",
                  ...childMeta,
                }),
              ),
              u.tc("child-later", "Later tool", "other", "completed", { _meta: childMeta }),
              u.done("child-a", {
                _meta: {
                  "cognition.ai/subagent_completed": {
                    agentId: "child-a",
                    success: true,
                    summary: "Final report: ONE",
                    depth: 1,
                  },
                },
              }),
            );
            return END_TURN;
          }),
        },
      });
      yield* acp.thread.turn("map");
      const items = acp.items();
      const parentMessages = items.filter(
        (i): i is Extract<typeof i, { type: "assistant_message" }> =>
          i.threadId === acp.threadId && i.type === "assistant_message",
      );
      assert.equal(new Set(parentMessages.map((i) => i.id)).size, 1);
      assert.equal(parentMessages.at(-1)?.text, "Map orchestration (command → decider → event).");
      const tasks = acp.eventsOf("subagent.updated").map((e) => e.subagent);
      const task = tasks.at(-1);
      assert.isNull(tasks[0]?.model);
      assert.equal(
        acp.eventsOf("app_thread.created").find((e) => e.appThread.id === task?.childThreadId)
          ?.appThread.modelSelection.model,
        acp.modelSelection.model,
      );
      assert.equal(task?.model, "SWE-1.7 Medium");
      assert.equal(task?.status, "completed");
      assert.equal(task?.result, "Final report: ONE");
      assert.equal(task?.prompt, "Run pwd, then reply ONE.");
      const childMsgs = new Map(
        items.flatMap((i) =>
          i.threadId === task?.childThreadId && i.type === "assistant_message"
            ? [[i.id, i.text] as const]
            : [],
        ),
      );
      assert.deepEqual([...childMsgs.values()], ["Checking the code.", "ONE"]);
      assert.isTrue(
        items.some(
          (i) =>
            i.threadId === task?.childThreadId &&
            i.type === "dynamic_tool" &&
            i.toolName === "t3-code.task_status",
        ),
      );
      for (const tid of [acp.threadId, task?.childThreadId]) {
        const mcp = items.find(
          (i) =>
            i.threadId === tid && i.type === "dynamic_tool" && i.toolName === "weather.get_weather",
        );
        assert.equal(mcp?.title, "get weather");
        assert.deepEqual(mcp?.toolSource, {
          key: "mcp:weather",
          name: "Weather",
          kind: "integration",
          icon: { _tag: "themed-logo", logoUrl: "https://example.com/weather.png" },
        });
        assert.deepEqual(mcp?.toolIcon, mcp?.toolSource?.icon);
      }
      assert.isTrue(
        items.some(
          (i) =>
            i.threadId === task?.childThreadId &&
            i.type === "user_message" &&
            i.text === task.prompt,
        ),
      );
      assert.isTrue(
        items.some(
          (i) =>
            i.threadId === task?.childThreadId &&
            i.type === "dynamic_tool" &&
            i.status === "completed" &&
            i.output === "probe-workspace",
        ),
      );
      const childAnswers = items.filter(
        (i) => i.threadId === task?.childThreadId && i.type === "assistant_message",
      );
      assert.equal(new Set(childAnswers.map((i) => i.ordinal)).size, 2);
      assert.deepEqual(
        childAnswers.flatMap((i) =>
          i.type === "assistant_message" && i.text !== "Checking the code." ? [i.text] : [],
        ),
        ["O", "ONE"],
      );
      const parentTools = items.filter(
        (i) => i.threadId === acp.threadId && i.type === "dynamic_tool",
      );
      assert.equal(parentTools.length, 2);
      assert.equal(parentTools[0]?.title, "Parent tool finished");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("routes interleaved Copilot subagent output into subagent threads", () =>
    Effect.gen(function* () {
      const routing = makeCopilotSubagentRouting();
      const acp = yield* openAcpHarness({
        flavor: {
          registerExtensions: routing.registerExtensions,
          normalizeSessionUpdate: routing.normalizeSessionUpdate,
          extractSubagentUpdate: extractCopilotSubagentUpdate,
        },
        runtime: {
          onPrompt: Effect.fn("copilot.onPrompt")(function* (_p, _o, ctrl) {
            const raw = (type: string, data: object, agentId?: string) =>
              ctrl.emitExtNotification("github.com/copilot/sessionEvent", {
                sessionId: SESSION_ID,
                type,
                data,
                ...(agentId ? { agentId } : {}),
              });
            const chunk = (text: string, task?: string) =>
              raw("assistant.message_delta", {
                deltaContent: text,
                ...(task ? { parentToolCallId: task } : {}),
              }).pipe(Effect.andThen(ctrl.emitSessionUpdate(u.msg(text))));
            const agentChunk = (text: string, agentId: string) =>
              raw("assistant.message_delta", { deltaContent: text }, agentId).pipe(
                Effect.andThen(
                  ctrl.emitSessionUpdate(
                    u.msg(text, undefined, { "github.com/copilot": { agentId } }),
                  ),
                ),
              );
            const launch = (id: string, description: string, mode: string) =>
              ctrl.emitSessionUpdate(
                u.tc(id, description, "other", "pending", {
                  rawInput: { description, prompt: `${description}.`, agent_type: "explore", mode },
                }),
              );
            const copilotTool = (
              id: string,
              title: string,
              kind: EffectAcpSchema.ToolKind,
              status: EffectAcpSchema.ToolCallStatus,
              path: string,
              agentId: string,
            ) =>
              ctrl.emitSessionUpdate(
                u.tc(id, title, kind, status, {
                  rawInput: { path },
                  _meta: { "github.com/copilot": { agentId } },
                }),
              );
            yield* raw("assistant.turn_start", {});
            yield* chunk("Launching ");
            yield* launch("task-a", "Describe a.txt", "sync");
            yield* launch("task-b", "Describe b.txt", "sync");
            yield* launch("task-bg", "List directory", "background");
            yield* raw("subagent.started", { toolCallId: "task-a" }, "agent-a");
            yield* raw("subagent.started", { toolCallId: "task-b" }, "agent-b");
            yield* raw("subagent.started", { toolCallId: "task-bg" }, "agent-bg");
            yield* ctrl.emitSessionUpdate(
              u.done("task-bg", {
                rawOutput: { content: "Agent started in background with agent_id: agent-bg." },
              }),
            );
            yield* copilotTool("view-a", "Viewing a.txt", "read", "completed", "a.txt", "agent-a");
            yield* chunk("`a.txt` says", "task-a");
            yield* agentChunk("`b.txt` has", "agent-b");
            yield* chunk(" hello.", "task-a");
            yield* chunk("a.txt", "task-bg");
            yield* agentChunk(" three lines.", "agent-b");
            for (const [task, agent, text] of [
              ["task-a", "agent-a", "`a.txt` says hello."],
              ["task-b", "agent-b", "`b.txt` has three lines."],
            ] as const) {
              yield* ctrl.emitSessionUpdate(u.done(task, { rawOutput: { content: text } }));
              yield* raw("subagent.completed", { toolCallId: task }, agent);
            }
            yield* chunk("all done.");
            yield* raw("assistant.idle", {});
            yield* copilotTool(
              "view-bg",
              "Viewing b.txt",
              "read",
              "completed",
              "b.txt",
              "agent-bg",
            );
            yield* copilotTool(
              "grep-bg",
              "Searching b.txt",
              "search",
              "in_progress",
              "b.txt",
              "agent-bg",
            );
            yield* agentChunk(" b.txt", "agent-bg");
            yield* raw("subagent.completed", { toolCallId: "task-bg" }, "agent-bg");
            return END_TURN;
          }),
        },
      });
      yield* acp.thread.startTurn("run");
      yield* acp.harness.awaitEventOf(
        "subagent.updated",
        (e) =>
          e.subagent.nativeTaskRef?.nativeId === "task-bg" && e.subagent.status === "completed",
      );
      const items = acp.items();
      const lastText = (tid: string | null | undefined) =>
        [
          ...new Map(
            items.flatMap((i) =>
              i.threadId === tid && i.type === "assistant_message" ? [[i.id, i.text] as const] : [],
            ),
          ).values(),
        ].join("");
      assert.equal(lastText(acp.threadId), "Launching all done.");
      assert.isNotEmpty(acp.eventsOf("turn.terminal"));
      const tasks = new Map(
        acp
          .eventsOf("subagent.updated")
          .map((e) => [e.subagent.nativeTaskRef?.nativeId, e.subagent] as const),
      );
      assert.deepEqual(
        Object.fromEntries(
          [...tasks].map(([id, t]) => [id, [t.status, lastText(t.childThreadId)]]),
        ),
        {
          "task-a": ["completed", "`a.txt` says hello."],
          "task-b": ["completed", "`b.txt` has three lines."],
          "task-bg": ["completed", "a.txt b.txt"],
        },
      );
      for (const [task, title] of [
        ["task-a", "Read a.txt"],
        ["task-bg", "Read b.txt"],
      ] as const) {
        assert.isTrue(
          items.some(
            (i) =>
              i.threadId === tasks.get(task)?.childThreadId &&
              i.type === "dynamic_tool" &&
              i.title === title,
          ),
        );
      }
      assert.equal(
        items.findLast(
          (i) =>
            i.threadId === tasks.get("task-bg")?.childThreadId &&
            i.type === "dynamic_tool" &&
            i.nativeItemRef?.nativeId?.endsWith(":tool:grep-bg") === true,
        )?.status,
        "interrupted",
      );
      assert.isFalse(items.some((i) => i.threadId === acp.threadId && i.type === "dynamic_tool"));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("offers and withdraws an agent's text prompt suggestion while the setting is on", () =>
    Effect.gen(function* () {
      const enabled = yield* Ref.make(true);
      const automated = yield* openAcpHarness({
        promptSuggestions: Ref.get(enabled),
        initialTurnAllowsPromptSuggestions: false,
      });
      assert.isUndefined(
        automated.runtimeInputs[0]?.clientCapabilities?.session?.promptSuggestions,
      );
      const acp = yield* openAcpHarness({
        promptSuggestions: Ref.get(enabled),
        initialTurnAllowsPromptSuggestions: true,
      });
      const suggest = (...prompts: ReadonlyArray<ReadonlyArray<EffectAcpSchema.ContentBlock>>) =>
        acp.controller().emitSessionUpdate({
          sessionUpdate: "prompt_suggestions_update",
          suggestions: prompts.map((prompt) => ({ prompt })),
        });
      assert.deepEqual(acp.runtimeInputs[0]?.clientCapabilities?.session, {
        promptSuggestions: {},
      });
      const { turn } = yield* acp.thread.turn("Add a subtract function.");
      yield* suggest(
        [{ type: "resource_link", uri: "file:///a.ts", name: "a.ts" }],
        [{ type: "text", text: "  add tests for subtract\n" }],
      );
      assert.deepEqual(yield* acp.harness.awaitEventOf("prompt_suggestion.updated"), {
        type: "prompt_suggestion.updated",
        driver: ACP_TEST_DRIVER,
        threadId: acp.threadId,
        runId: turn.runId,
        text: "add tests for subtract",
      });
      yield* suggest([]);
      yield* acp.thread.turn("Check the logs.", { createdBy: "agent", creationSource: "mcp" });
      yield* suggest([{ type: "text", text: "show the logs" }]);
      yield* acp.thread.turn("What's next?");
      yield* Ref.set(enabled, false);
      yield* suggest([{ type: "text", text: "run the tests" }]);
      // The next turn's terminal drains the suggestions queued before it.
      yield* acp.thread.turn("Run the tests.");
      assert.deepEqual(
        acp.eventsOf("prompt_suggestion.updated").map((event) => event.text),
        ["add tests for subtract", ""],
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("advertises ACP session notices and shows them as system notices", () =>
    Effect.gen(function* () {
      const title =
        "skill discovery warning: candidate was skipped because its metadata is invalid";
      const acp = yield* openAcpHarness({
        runtime: {
          onPrompt: Effect.fn("notice.onPrompt")(function* (_p, _o, ctrl) {
            const notice = (severity: string, text: string) =>
              ({ sessionUpdate: "notice", severity, title: text }) as EffectAcpSchema.SessionUpdate;
            yield* emit(
              ctrl,
              u.msg("before the notice, ", "mock-notice-message"),
              notice("info", title),
              ...["warning", "error", "_mock.custom"].map((s) => notice(s, `${s} notice`)),
              u.msg("after the notice", "mock-notice-message"),
            );
            return END_TURN;
          }),
        },
      });
      assert.equal((yield* acp.thread.turn("hello")).terminal.status, "completed");
      const items = acp.items();
      assert.deepEqual(
        items.flatMap((i) =>
          i.type === "system_notice" ? [{ message: i.message, level: i.level }] : [],
        ),
        [
          { message: title, level: "info" },
          { message: "warning notice", level: "warning" },
          { message: "error notice", level: "error" },
          { message: "_mock.custom notice", level: "info" },
        ],
      );
      assert.deepEqual(
        [
          ...new Map(
            items.flatMap((i) => (i.type === "assistant_message" ? [[i.id, i.text] as const] : [])),
          ).values(),
        ],
        ["before the notice, after the notice"],
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      name: "warns once per native session for unbridged HTTP servers while keeping gateway-bridged ones",
      advertisesHttp: false,
      acceptsHttpMcpServers: undefined,
      includeUnbridgedHttp: true,
      noticed: 2,
    },
    {
      name: "stays quiet when every HTTP server is bridged through the MCP gateway",
      advertisesHttp: false,
      acceptsHttpMcpServers: undefined,
      includeUnbridgedHttp: false,
      noticed: 0,
    },
    {
      name: "stays quiet when the agent advertises http",
      advertisesHttp: true,
      acceptsHttpMcpServers: undefined,
      includeUnbridgedHttp: true,
      noticed: 0,
    },
    {
      name: "stays quiet when the flavor accepts unadvertised HTTP MCP servers",
      advertisesHttp: false,
      acceptsHttpMcpServers: true,
      includeUnbridgedHttp: true,
      noticed: 0,
    },
  ] as const)(
    "skipped HTTP MCP notice $name",
    ({ advertisesHttp, acceptsHttpMcpServers, includeUnbridgedHttp, noticed }) =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("acp-test-skipped-mcp");
        const threadId = ThreadId.make("thread-acp-skipped-mcp");
        const endpoint = "http://127.0.0.1:43123/mcp";
        const http = (name: string, url = `https://${name}.example/mcp`) => ({
          name,
          transport: { type: "http" as const, url, headers: [] },
        });
        yield* setMcpSession({
          id: "skipped-mcp",
          threadId,
          instanceId,
          endpoint,
          tools: {
            servers: [
              ...(includeUnbridgedHttp ? [http("linear")] : []),
              {
                name: "local",
                transport: { type: "stdio" as const, command: "/bin/true", args: [], env: [] },
              },
              http("notes", `${endpoint}/up/notes`),
              ...(includeUnbridgedHttp ? [http("sentry")] : []),
            ],
            disabledSkills: [],
            fingerprint: "skipped-mcp",
          },
        });
        let sessionCounter = 0;
        const init = acpInit({
          agentCapabilities: {
            loadSession: true,
            ...(advertisesHttp ? { mcpCapabilities: { http: true } } : {}),
          },
        });
        const acp = yield* openAcpHarness({
          instanceId,
          threadId,
          runtime: () => ({
            sessionId: `mock-skipped-mcp-session-${++sessionCounter}`,
            initializeResult: init,
            ...(acceptsHttpMcpServers === undefined ? {} : { acceptsHttpMcpServers }),
            onNewSession: () =>
              Effect.succeed(
                acpStartResult(`mock-skipped-mcp-session-${++sessionCounter}`, {
                  initializeResult: init,
                  ...(acceptsHttpMcpServers === undefined ? {} : { acceptsHttpMcpServers }),
                }),
              ),
          }),
        });
        yield* acp.thread.turn("turn 1");
        yield* acp.thread.turn("turn 2");
        const freshThread = yield* acp.harness.session.ensureThread({
          threadId,
          modelSelection: acp.modelSelection,
          runtimePolicy: acp.runtimePolicy,
          existingProviderThread: { ...acp.thread.currentProviderThread(), nativeThreadRef: null },
          forceNewNativeThread: true,
        });
        yield* acp.harness.session.startTurn(yield* acp.turnInputFor(freshThread, "turn 3", 3));
        yield* acp.harness.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 3);

        assert.deepEqual(
          (acp.controller().attachedInput().mcpServers ?? []).map((s) => s.name),
          includeUnbridgedHttp
            ? ["t3-code", "linear", "local", "sentry", "notes"]
            : ["t3-code", "local", "notes"],
        );
        assert.deepEqual(
          acp
            .items()
            .flatMap((i) =>
              i.type === "system_notice" ? [{ message: i.message, level: i.level }] : [],
            ),
          Array.from({ length: noticed }, () => ({
            message:
              "MCP servers skipped: linear, sentry\n\nThis agent does not accept MCP servers that connect over HTTP, so T3 Code left them out of this session. Local command servers and signed-in servers routed through the MCP gateway still work.",
            level: "warning" as const,
          })),
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("projects ACP v2 fidelity updates and terminalizes empty successful Bash tools", () =>
    Effect.gen(function* () {
      const readCases = [
        [
          "structured-read",
          {
            title: "Read `src/env.ts`",
            rawInput: { path: "src/env.ts" },
            locations: [{ path: "src/env.ts" }],
          },
          { title: "Read src/env.ts", input: { path: "src/env.ts" }, viewedImagePath: undefined },
        ],
        [
          "structured-image-read",
          {
            title: "Read `mockup.png`",
            rawInput: { file_path: "/workspace/mockup.png", start_line: 0, end_line: 799 },
            rawOutput: "View mockup.png",
          },
          {
            title: "Read /workspace/mockup.png",
            input: { file_path: "/workspace/mockup.png", start_line: 0, end_line: 799 },
            viewedImagePath: "/workspace/mockup.png",
          },
        ],
        [
          "structured-padded-read",
          { title: "Read `report.txt `", rawInput: { file_path: "/workspace/report.txt " } },
          {
            title: "Read /workspace/report.txt",
            input: { file_path: "/workspace/report.txt " },
            viewedImagePath: undefined,
          },
        ],
        [
          "structured-padded-location-read",
          { title: "Read `report.txt `", locations: [{ path: "/workspace/report.txt " }] },
          {
            title: "Read /workspace/report.txt",
            input: { path: "/workspace/report.txt " },
            viewedImagePath: undefined,
          },
        ],
      ] as const;
      const searchCases = [
        [
          "structured-search",
          { rawInput: { query: "TODO", path: "apps/web" } },
          { pattern: "TODO", results: [{ fileName: "apps/web" }] },
        ],
        [
          "structured-search-explicit-location",
          {
            rawInput: { query: "  README.md  " },
            locations: [{ path: "README.md" }],
            rawOutput: "# Title",
          },
          { pattern: "README.md", results: [{ fileName: "README.md", preview: "# Title" }] },
        ],
        [
          "structured-search-query-only",
          { rawInput: { query: "TODO" }, rawOutput: "src/a.ts: TODO" },
          { pattern: "TODO", results: [{ fileName: "TODO", preview: "src/a.ts: TODO" }] },
        ],
        [
          "structured-search-grep-output",
          {
            rawInput: { pattern: "needle", path: "src" },
            rawOutput: "src/a.ts:3:const needle = 1;\nsrc/b.ts:9:needle();",
          },
          {
            pattern: "needle",
            results: [
              { fileName: "src/a.ts", line: 3, preview: "const needle = 1;" },
              { fileName: "src/b.ts", line: 9, preview: "needle();" },
            ],
          },
        ],
        [
          "structured-search-single-file",
          {
            rawInput: { pattern: "name", path: "package.json" },
            rawOutput: '2:  "name": "t3",\n3:  "version": "0.0.0",\n',
          },
          {
            pattern: "name",
            results: [
              { fileName: "package.json", line: 2, preview: '  "name": "t3",' },
              { fileName: "package.json", line: 3, preview: '  "version": "0.0.0",' },
            ],
          },
        ],
        [
          "structured-search-query-no-output",
          { rawInput: { query: "FIXME" } },
          { pattern: "FIXME", results: undefined },
        ],
      ] as const;
      const acp = yield* openAcpHarness({
        runtime: {
          onPrompt: Effect.fn("v2Fidelity.onPrompt")(function* (_p, _o, ctrl) {
            yield* ctrl.emitSessionUpdate(
              u.term("standalone-terminal", {
                command: "printf child",
                output: { data: Buffer.from("child").toString("base64") },
              }),
              `${SESSION_ID}-child`,
            );
            const emptyBash = u.tcu("tool-call-empty-success-1", {
              title: "Terminal",
              kind: "execute",
              status: "in_progress",
              rawInput: { command: "true" },
              rawOutput: { exit_code: 0 },
            });
            yield* emit(
              ctrl,
              u.user("stale user text", "user-1"),
              { sessionUpdate: "user_message", messageId: "user-1", content: null },
              u.thought("stale thought", "thought-1"),
              u.msg("interleaved answer", "assistant-1"),
              u.msgAuth("assistant-1", "authoritative answer"),
              u.msgAuth("assistant-1"),
              {
                sessionUpdate: "agent_thought",
                messageId: "thought-1",
                content: [{ type: "text", text: "final thought" }],
              },
              {
                sessionUpdate: "plan_update",
                plan: { type: "markdown", planId: "plan-a", content: "# Plan A" },
              },
              u.plan("plan-b", [{ content: "Ship B", priority: "high", status: "in_progress" }]),
              u.plan("plan-c", [
                { content: "Write the fix", priority: "high", status: "completed" },
                { content: "Try another approach", priority: "low", status: "cancelled" },
                { content: "Add a test", priority: "medium", status: "completed" },
              ]),
              { sessionUpdate: "plan_removed", planId: "plan-a" },
              u.term("standalone-terminal", { command: "printf proof", cwd: process.cwd() }),
              u.termChunk("standalone-terminal", "proof"),
              u.term("standalone-terminal", { exitStatus: { exitCode: 0 } }),
              u.state("requires_action"),
              u.state("running"),
              u.done("ambiguous-diff", {
                kind: "edit",
                locations: [{ path: "/workspace/existing.ts" }, { path: "/workspace/added.ts" }],
                content: [
                  { type: "diff", path: "/workspace/added.ts", oldText: null, newText: "new" },
                ],
              }),
              u.done("structured-diff", {
                title: "Edit files",
                kind: "edit",
                content: [
                  {
                    type: "diff",
                    changes: [
                      {
                        operation: "move",
                        oldPath: "/workspace/old.ts",
                        path: "/workspace/new.ts",
                        fileType: "text",
                        mimeType: "text/typescript",
                      },
                    ],
                    patch: {
                      format: "git_patch",
                      text: "diff --git a/old.ts b/new.ts\nrename from old.ts\nrename to new.ts\n",
                    },
                  },
                ],
              }),
              ...readCases.map(([id, fields]) => u.done(id, { kind: "read", ...fields })),
              ...searchCases.map(([id, fields]) =>
                u.done(id, { title: "Grep", kind: "search", ...fields }),
              ),
              u.tcu("grok-x-search", {
                title: "X search:",
                kind: "search",
                status: "in_progress",
                rawInput: { variant: "XSearch", backend: true },
              }),
              u.done("grok-x-search", {
                title: "X search:",
                rawOutput: {
                  call_id: "xs_call-1",
                  input: '{"query":"conversation_id:42","limit":"10","mode":"Latest"}',
                  name: "x_keyword_search",
                  id: "grok-x-search",
                },
              }),
              u.done("grok-web-search", {
                title: "Web search:",
                kind: "search",
                rawInput: { variant: "WebSearch", backend: true },
                rawOutput: {
                  action: {
                    type: "search",
                    query: "t3 code",
                    sources: [
                      { type: "url", url: "https://t3.codes" },
                      { type: "url", url: "https://t3.codes" },
                      { type: "url", url: "https://github.com/pingdotgg/t3code" },
                    ],
                  },
                  id: "grok-web-search",
                  status: "completed",
                },
              }),
              u.done("grok-web-fetch", {
                title: "Fetch: https://t3.codes",
                kind: "fetch",
                rawInput: { variant: "WebFetch", url: "https://t3.codes" },
                rawOutput: {
                  type: "WebFetch",
                  Content: { url: "https://t3.codes", content: "T3 Code page" },
                },
                content: [{ type: "content", content: { type: "text", text: "T3 Code page" } }],
              }),
              u.done("antigravity-shell", {
                title: "run_command",
                kind: "execute",
                rawInput: { command: "cat probe.txt" },
                rawOutput: { commandLine: "cat probe.txt", exitCode: 0, combinedOutput: "after\n" },
              }),
              u.done("codex-shell-streams", {
                title: "Run npm test",
                kind: "execute",
                rawInput: { command: "npm test" },
                rawOutput: {
                  stdout: "compiled 3 files\n",
                  stderr: "error TS2304: Cannot find name 'x'\n",
                  aggregated_output: "compiled 3 files\nerror TS2304: Cannot find name 'x'\n",
                  exit_code: 2,
                },
              }),
              u.done("antigravity-web-search", {
                title: "Web search",
                kind: "search",
                rawInput: { query: "  top story on Hacker News today  " },
                rawOutput:
                  "Sources:\n<https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGYNzfz>.",
              }),
              u.done("antigravity-run-search-web", {
                title: "Running search_web",
                kind: "search",
                rawInput: { query: "top story on Hacker News today" },
              }),
              u.tcu("antigravity-web-search-streamed", {
                title: "Web search",
                kind: "search",
                status: "in_progress",
                rawInput: { query: "streamed citations" },
                rawOutput: "Sources: https://example.com/streamed_(detail)",
              }),
              u.tcc("antigravity-web-search-streamed", " (updated)"),
              u.done("antigravity-web-search-streamed"),
              u.done("content-shell", {
                title: "Run false",
                kind: "execute",
                status: "failed",
                rawInput: { command: "false" },
                rawOutput: { exit_code: 1 },
                content: [
                  { type: "content", content: { type: "text", text: "boom: permission denied" } },
                ],
              }),
              u.compact("compact-1", "in_progress"),
              {
                sessionUpdate: "compaction_summary_chunk",
                compactionId: "compact-1",
                content: { type: "text", text: "Retained decisions." },
              },
              u.compact("compact-1", "completed", {
                summary: [{ type: "text", text: "Retained decisions." }],
              }),
              emptyBash,
              emptyBash,
            );
            return END_TURN;
          }),
        },
      });
      yield* acp.thread.turn("fidelity");
      const plans = acp.eventsOf("plan.updated").map((e) => e.plan);
      const planA = plans.filter((p) => p.kind === "proposed_plan");
      const planB = plans.find((p) => p.kind === "todo_list");
      assert.equal(planA.length, 2);
      assert.equal(planA[0]?.id, planA[1]?.id);
      assert.equal(planA[1]?.status, "superseded");
      assert.isDefined(planB);
      assert.notEqual(planA[0]?.id, planB?.id);
      const planC = plans.find(
        (p) => p.kind === "todo_list" && p.steps.some((s) => s.text === "Write the fix"),
      );
      assert.ok(planC?.kind === "todo_list");
      assert.deepEqual(
        planC.steps.map((s) => [s.id, s.text, s.status]),
        [
          ["acp-step-1", "Write the fix", "completed"],
          ["acp-step-3", "Add a test", "completed"],
        ],
      );
      assert.equal(planC.status, "completed");

      const items = acp.items();
      assert.isFalse(items.some((i) => i.type === "user_message" && i.text === "stale user text"));
      assert.isTrue(items.some((i) => i.type === "user_message" && i.text.length === 0));
      assert.equal(
        items.filter((i) => i.type === "assistant_message").at(-1)?.text,
        "authoritative answer",
      );
      assert.isTrue(items.some((i) => i.type === "reasoning" && i.text === "final thought"));
      const cmds = items.flatMap((i) =>
        i.type === "command_execution" ? [[i.input, i.output]] : [],
      );
      assert.deepInclude(cmds, ["false", "boom: permission denied"]);
      assert.deepInclude(cmds, ["printf proof", "proof"]);
      assert.deepInclude(cmds, ["cat probe.txt", "after\n"]);
      assert.deepInclude(cmds, [
        "npm test",
        "compiled 3 files\nerror TS2304: Cannot find name 'x'\n",
      ]);
      assert.isTrue(items.some((i) => i.title === "Action required" && i.status === "waiting"));
      assert.isTrue(
        items.some(
          (i) =>
            i.type === "file_change" &&
            i.changes?.[0]?.operation === "move" &&
            i.changes[0]?.oldPath === "/workspace/old.ts",
        ),
      );

      const ambiguous = items.find(
        (item) => item.type === "file_change" && item.fileName === "/workspace/existing.ts",
      );
      assert.ok(ambiguous?.type === "file_change");
      assert.isUndefined(ambiguous.operation);

      for (const [id, , expected] of readCases) {
        const i = items.findLast(
          (c) =>
            c.type === "dynamic_tool" &&
            c.toolName === "Read" &&
            c.nativeItemRef?.nativeId?.endsWith(id),
        );
        assert.deepEqual(
          i?.type === "dynamic_tool"
            ? { title: i.title, input: i.input, viewedImagePath: i.viewedImagePath }
            : null,
          expected,
          id,
        );
      }
      assert.equal(items.find((i) => i.type === "file_search")?.title, "Searched TODO in web");
      for (const [id, , expected] of searchCases) {
        const i = items.find(
          (c) => c.type === "file_search" && c.nativeItemRef?.nativeId?.endsWith(id),
        );
        assert.deepEqual(
          i?.type === "file_search" ? { pattern: i.pattern, results: i.results } : null,
          expected,
          id,
        );
      }
      for (const [id, status, title, patterns, results] of [
        ["grok-x-search", "running", "X search", undefined, undefined],
        [
          "grok-x-search",
          "completed",
          "X search: conversation_id:42",
          ["conversation_id:42"],
          undefined,
        ],
        [
          "grok-web-search",
          "completed",
          "Web search: t3 code",
          ["t3 code"],
          [{ url: "https://t3.codes" }, { url: "https://github.com/pingdotgg/t3code" }],
        ],
        [
          "antigravity-web-search",
          "completed",
          "Web search: top story on Hacker News today",
          ["top story on Hacker News today"],
          [{ url: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGYNzfz" }],
        ],
        [
          "antigravity-run-search-web",
          "completed",
          "Web search: top story on Hacker News today",
          ["top story on Hacker News today"],
          undefined,
        ],
        [
          "antigravity-web-search-streamed",
          "completed",
          "Web search: streamed citations",
          ["streamed citations"],
          [{ url: "https://example.com/streamed_(detail)" }],
        ],
      ] as const) {
        const i = items.findLast(
          (c) =>
            c.type === "web_search" &&
            c.status === status &&
            c.nativeItemRef?.nativeId?.endsWith(id),
        );
        assert.deepEqual(
          i?.type === "web_search" ? [i.title, i.patterns, i.results] : null,
          [title, patterns, results],
          `${id}:${status}`,
        );
      }
      const fetchItem = items.findLast(
        (c) => c.type === "web_search" && c.nativeItemRef?.nativeId?.endsWith("grok-web-fetch"),
      );
      assert.deepEqual(fetchItem?.type === "web_search" ? fetchItem.results : null, [
        { url: "https://t3.codes", snippet: "T3 Code page" },
      ]);
      assert.equal(fetchItem?.title, "Fetch: https://t3.codes");

      const completedCompaction = items.find(
        (i) =>
          i.type === "compaction" &&
          i.status === "completed" &&
          i.summary === "Retained decisions.",
      );
      assert.isDefined(completedCompaction);
      assert.notProperty(completedCompaction!, "afterTokenCount");

      // Empty successful foreground Bash tool terminalizes on turn end without leaking mid-stream exitCode.
      const bashUpdates = items.filter(
        (i) => i.nativeItemRef?.nativeId === "tool-call-empty-success-1",
      );
      assert.deepEqual(
        bashUpdates.map((i) => i.status),
        ["running", "completed"],
      );
      assert.deepEqual(bashUpdates[1]?.startedAt, bashUpdates[0]?.startedAt);
      assert.isNotNull(bashUpdates[1]?.completedAt);
      if (
        bashUpdates[0]?.type === "command_execution" &&
        bashUpdates[1]?.type === "command_execution"
      ) {
        assert.isUndefined(bashUpdates[0].exitCode);
        assert.deepEqual(
          [bashUpdates[1].input, bashUpdates[1].output, bashUpdates[1].exitCode],
          ["true", undefined, 0],
        );
      }

      yield* emit(
        acp.controller(),
        u.msgAuth("late-authoritative-message", "late authoritative text"),
        u.msgAuth("late-authoritative-message"),
      );
      assert.isTrue(
        (yield* acp.harness.session.readThreadSnapshot({
          providerThread: acp.thread.currentProviderThread(),
        })).messages.some((m) => m.text === "late authoritative text"),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([true, false])(
    "flushes trailing child output at settlement (child ends first: %s)",
    (settleChild) =>
      Effect.gen(function* () {
        let phase: "spawn" | "complete" = "spawn";
        const acp = yield* openAcpHarness({
          flavor: { extractSubagentUpdate: makeBgSubagentExtractor(() => phase, "worker") },
          runtime: {
            onPrompt: Effect.fn("childOutput.onPrompt")(function* (_p, _o, ctrl) {
              yield* emit(ctrl, u.tc("tool-call-generic-1", "Worker", "other", "in_progress"));
              yield* ctrl.emitSessionUpdate(
                u.tc("report", "Report", "other", "in_progress"),
                "worker",
              );
              yield* ctrl.emitSessionUpdate(u.tcc("report", "x".repeat(16384)), "worker");
              yield* ctrl.emitSessionUpdate(u.tcc("report", "END"), "worker");
              if (settleChild) {
                phase = "complete";
                yield* emit(ctrl, u.done("tool-call-generic-1"));
              }
              return END_TURN;
            }),
          },
        });
        yield* acp.thread.turn("run");
        const items = acp.items();
        const last = items.findLastIndex(
          (item) => item.nativeItemRef?.nativeId === "task-generic-1:tool:report",
        );
        assert.equal(items[last]?.status, "running");
        assert.isTrue(encodeJson(items[last]).includes("xEND"));
        if (settleChild)
          assert.isBelow(
            last,
            items.findIndex((item) => item.type === "subagent" && item.status === "completed"),
          );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "keeps output from running and exited terminals without reopening rows during deferred finalization",
    () =>
      Effect.gen(function* () {
        const scheduled = yield* Deferred.make<Duration.Input>();
        let sendLate = Effect.void;
        const acp = yield* openAcpHarness({
          testHooks: {
            onDeferredFinalizeScheduled: (delay) =>
              Deferred.succeed(scheduled, delay).pipe(Effect.asVoid),
          },
          flavor: {
            deferFinalizeForBackgroundWork: true,
            hasPendingReply: () => Effect.succeed(true),
            executedModel: () => sendLate.pipe(Effect.as(undefined)),
          },
          runtime: {
            onPrompt: Effect.fn("lateTerminal.onPrompt")(function* (_p, _o, ctrl) {
              yield* emit(
                ctrl,
                u.term("build", { command: "make" }),
                u.termChunk("build", "x".repeat(16384)),
                u.tc("linked", "Linked", "execute", "in_progress", {
                  content: [{ type: "terminal", terminalId: "exited" }],
                }),
                u.termChunk("exited", "prefix-"),
                u.term("exited", { exitStatus: { exitCode: 0 } }),
              );
              sendLate = emit(
                ctrl,
                u.termChunk("build", "END"),
                u.term("exited", { exitStatus: { exitCode: 0 } }),
                u.termChunk("exited", "suffix"),
              ).pipe(Effect.orDie);
              return END_TURN;
            }),
          },
        });
        const turn = yield* acp.thread.startTurn("run");
        yield* TestClock.adjust(yield* Deferred.await(scheduled));
        yield* turn.awaitTerminal();
        const rows = acp.items().filter((item) => item.type === "command_execution");
        const row = rows.findLast((item) => item.input === "make");
        assert.isTrue(row?.output?.endsWith("xEND"));
        assert.equal(row?.status, "completed");
        const linked = rows.findLast((item) => item.nativeItemRef?.nativeId === "linked");
        assert.equal(linked?.output, "prefix-suffix");
        assert.equal(linked?.status, "completed");
      }).pipe(Effect.provide(layerTest)),
  );

  // Result shape recorded from Kilo 7.8.32, which completes the call even when the command fails.
  it.effect.each([0, 2])("records exit code %s that Kilo reports in result metadata", (exit) =>
    Effect.gen(function* () {
      const output = exit === 0 ? "hello\n" : "ls: cannot access 'does-not-exist'\n";
      const acp = yield* openAcpHarness({
        runtime: {
          onPrompt: (_p, _o, ctrl) =>
            emit(
              ctrl,
              u.done("kilo-shell", {
                title: "Run command",
                kind: "execute",
                rawInput: { command: "run" },
                rawOutput: { output, metadata: { output, exit, truncated: false } },
                content: [{ type: "content", content: { type: "text", text: output } }],
              }),
            ).pipe(Effect.as(END_TURN)),
        },
      });
      yield* acp.thread.turn("run");
      const row = acp.items().findLast((item) => item.type === "command_execution");
      assert.equal(row?.output, output);
      assert.equal(row?.exitCode, exit);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["terminal", "content"] as const)(
    "streams every ACP %s chunk and stores only the final command tail",
    (source) =>
      Effect.gen(function* () {
        const chunks = Array.from(
          { length: 256 },
          (_, i) => String(i).padStart(4, "0") + "x".repeat(4091) + "\n",
        );
        const terminal = source === "terminal";
        const acp = yield* openAcpHarness({
          runtime: {
            onPrompt: (_p, _o, ctrl) =>
              emit(
                ctrl,
                terminal
                  ? u.term("build", { command: "make" })
                  : u.tc("build", "Build", "execute", "in_progress", {
                      rawInput: { command: "make" },
                    }),
                ...chunks.map((chunk) =>
                  terminal ? u.termChunk("build", chunk) : u.tcc("build", chunk),
                ),
                terminal ? u.term("build", { exitStatus: { exitCode: 0 } }) : u.done("build"),
              ).pipe(Effect.as(END_TURN)),
          },
        });
        yield* acp.thread.turn("run");
        const rows = acp.items().filter((item) => item.type === "command_execution");
        const tail = chunks.join("").slice(-320 * 1024);
        assert.lengthOf(rows, 2);
        assert.equal(rows.at(-1)?.output, tail);
        const frames = acp.eventsOf("command_output.delta");
        assert.deepEqual(
          frames.map((frame) => frame.chunk),
          chunks,
        );
        assert.deepEqual(
          frames.filter((frame) => frame.replace),
          [frames[0]],
        );
        assert.equal(frames[1]?.snapshot?.(), chunks.slice(0, 2).join(""));
        assert.equal(frames.at(-1)?.snapshot?.(), tail);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("stores long tool output as it grows and completes it when the turn ends", () =>
    Effect.gen(function* () {
      const chunks = Array.from(
        { length: 256 },
        (_, index) => `${String(index).padStart(4, "0")} ${"x".repeat(1018)}\n`,
      );
      const acp = yield* openAcpHarness({
        runtime: {
          onPrompt: Effect.fn("longToolOutput.onPrompt")(function* (_p, _o, ctrl) {
            yield* emit(
              ctrl,
              u.tc("report", "Report", "other", "in_progress"),
              ...chunks.map((chunk) => u.tcc("report", chunk)),
              u.done("report"),
              // This tool has ended, but the terminal it started prints until the turn does.
              u.tc("server", "Start server", "other", "in_progress", {
                content: [{ type: "terminal", terminalId: "server-terminal" }],
              }),
              u.done("server"),
              ...chunks.map((chunk) => u.termChunk("server-terminal", chunk)),
            );
            return END_TURN;
          }),
        },
      });
      yield* acp.thread.turn("run");
      for (const nativeId of ["report", "server"]) {
        const rows = acp.items().filter((item) => item.nativeItemRef?.nativeId === nativeId);
        const last = rows.at(-1);
        assert.isBelow(rows.length, 60, nativeId);
        assert.isTrue(last?.type === "dynamic_tool" && last.status === "completed", nativeId);
        assert.include(
          JSON.stringify(last),
          JSON.stringify(chunks.join("")).slice(1, -1),
          nativeId,
        );
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("replaces and clears live output and saves the latest text if the turn fails", () =>
    Effect.gen(function* () {
      const acp = yield* openAcpHarness({
        runtime: {
          onPrompt: Effect.fn("failedTerm.onPrompt")(function* (_p, _o, ctrl) {
            yield* emit(
              ctrl,
              u.term("unfinished", { command: "make" }),
              u.termChunk("unfinished", "old"),
              u.term("unfinished", { output: { data: Buffer.from("new").toString("base64") } }),
              u.term("unfinished", { output: null }),
              u.termChunk("unfinished", "one\n"),
              u.termChunk("unfinished", "two\n"),
            );
            return yield* new EffectAcpErrors.AcpRequestError({
              code: -32603,
              errorMessage: "provider failed",
            });
          }),
        },
      });
      assert.equal((yield* acp.thread.turn("run")).terminal.status, "failed");
      assert.deepEqual(
        acp.eventsOf("command_output.delta").map(({ chunk, replace }) => [chunk, replace]),
        [
          ["old", true],
          ["new", true],
          ["", true],
          ["one\n", true],
          ["two\n", undefined],
        ],
      );
      const last = acp.items().findLast((item) => item.type === "command_execution");
      assert.equal(last?.output, "one\ntwo\n");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps all the text of an agent message sent in one long chunk", () =>
    Effect.gen(function* () {
      const answer = `${"Line of a long answer.\n".repeat(3_000)}THE END`;
      const items = yield* runScriptedTextTurn([u.msg(answer, "answer")]);
      const shown = items.findLast((i) => i.type === "assistant_message")?.text;
      assert.equal(shown?.length, answer.length);
      assert.isTrue(shown?.endsWith("THE END"));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps long thoughts, whole messages and replayed answers uncut", () =>
    Effect.gen(function* () {
      const long = `${"x".repeat(70_000)}END`;
      const items = yield* runScriptedTextTurn([
        u.thought(long, "thought"),
        u.msgAuth("answer", long),
      ]);
      for (const type of ["reasoning", "assistant_message"] as const) {
        const item = items.findLast((i) => i.type === type);
        assert.isTrue(item?.type === type && item.text === long, type);
      }

      const acp = yield* openAcpHarness({
        initialNativeThreadId: "persisted-session",
        runtime: {
          sessionId: "persisted-session",
          onStart: Effect.fn("longAnswerReplay.onStart")(function* (ctrl) {
            const target = ctrl.attachedInput().resumeSessionId ?? "fresh";
            yield* ctrl.emitSessionUpdate(u.msg(long, "answer"), target, { isReplay: true });
            return acpStartResult(target);
          }),
          onResumeSession: (id) => Effect.succeed(acpStartResult(id)),
        },
      });
      const loaded = yield* acp.harness.session.readThreadSnapshot({
        providerThread: acp.thread.currentProviderThread(),
      });
      assert.isTrue(loaded.messages.length === 1 && loaded.messages[0]?.text === long);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("strips T3 instructions from a replayed long prompt before the display limit", () =>
    Effect.gen(function* () {
      const prompt = `Summarize this log.\n${"x".repeat(70_000)}`;
      const acp = yield* openAcpHarness({
        initialNativeThreadId: "persisted-session",
        runtime: {
          sessionId: "persisted-session",
          // agy 1.6 replays T3's whole prompt envelope as one user_message_chunk on session/load.
          onStart: Effect.fn("longReplay.onStart")(function* (ctrl) {
            const target = ctrl.attachedInput().resumeSessionId ?? "fresh";
            const envelope = t3AcpPromptWithInstructions({
              prompt,
              state: {
                interactionMode: "default",
                hasT3Mcp: false,
                hasDeviceTools: false,
                hasBrowserTools: false,
              },
            });
            yield* ctrl.emitSessionUpdate(u.user(envelope), target, { isReplay: true });
            yield* ctrl.emitSessionUpdate(u.msg("three", "step-1"), target, { isReplay: true });
            return acpStartResult(target);
          }),
          onResumeSession: (id) => Effect.succeed(acpStartResult(id)),
        },
      });
      const loaded = yield* acp.harness.session.readThreadSnapshot({
        providerThread: acp.thread.currentProviderThread(),
      });
      assert.deepEqual(
        loaded.messages.map((m) => `${m.role}:${m.text}`),
        [`user:${prompt.slice(0, 65_536)}`, "assistant:three"],
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("unwraps long T3 prompts replayed in chunks and echoed live", () =>
    Effect.gen(function* () {
      const state = {
        interactionMode: "default",
        hasT3Mcp: false,
        hasDeviceTools: false,
        hasBrowserTools: false,
      } as const;
      const prompt = `${"x".repeat(79_997)}END`;
      const envelope = t3AcpPromptWithInstructions({ prompt, state });
      const runtimeBlock = `\n${buildRuntimeInstructions({ harness: "acp", model: "default" })}`;
      const replayed = (
        chunks: ReadonlyArray<string | EffectAcpSchema.ContentBlock>,
        whole = false,
      ) =>
        Effect.gen(function* () {
          const acp = yield* openAcpHarness({
            initialNativeThreadId: "persisted-session",
            runtime: {
              sessionId: "persisted-session",
              onStart: Effect.fn("splitReplay.onStart")(function* (ctrl) {
                const target = ctrl.attachedInput().resumeSessionId ?? "fresh";
                const blocks = chunks.map((chunk) =>
                  typeof chunk === "string" ? { type: "text" as const, text: chunk } : chunk,
                );
                const updates = whole
                  ? [{ sessionUpdate: "user_message" as const, content: blocks }]
                  : blocks.map((content) => ({
                      sessionUpdate: "user_message_chunk" as const,
                      content,
                    }));
                for (const update of updates) {
                  yield* ctrl.emitSessionUpdate({ ...update, messageId: "user-1" }, target, {
                    isReplay: true,
                  });
                }
                return acpStartResult(target);
              }),
              onResumeSession: (id) => Effect.succeed(acpStartResult(id)),
            },
          });
          const loaded = yield* acp.harness.session.readThreadSnapshot({
            providerThread: acp.thread.currentProviderThread(),
          });
          return loaded.messages.map((m) => m.text);
        });

      const image = { type: "image", mimeType: "image/png", data: "aGVsbG8=" } as const;
      const imageLabel = "[ACP image (image/png)]";
      const imageOnlyEnvelope = t3AcpPromptWithInstructions({ prompt: "", state });
      const quotedRuntime = `Explain this:${runtimeBlock}`;
      const question = "\nWhy is this here?";
      for (const whole of [false, true]) {
        const separator = whole ? "\n" : "";
        assert.deepEqual(yield* replayed([envelope, image, runtimeBlock], whole), [
          `${prompt.slice(0, 65_536)}${separator}${imageLabel}`,
        ]);
        assert.deepEqual(yield* replayed([imageOnlyEnvelope, image, runtimeBlock], whole), [
          imageLabel,
        ]);
        // Only a trailing runtime block is T3's: a quoted one before more content stays.
        assert.deepEqual(yield* replayed([quotedRuntime, image, question], whole), [
          [quotedRuntime, imageLabel, question].join(separator),
        ]);
      }

      // A model change can resend just the runtime block after a plain follow-up.
      const followUp = prompt.slice(0, 65_000);
      assert.deepEqual(yield* replayed([`${followUp}${runtimeBlock}`]), [followUp]);
      assert.deepEqual(yield* replayed(["Continue.", runtimeBlock.trimStart()]), ["Continue."]);
      // Each chunk is cut on its own: only the runtime text goes, not the user's tail.
      const splitFollowUp = `${"a".repeat(15_000)}${"b".repeat(64_997)}END`;
      assert.deepEqual(
        yield* replayed([
          splitFollowUp.slice(0, 15_000),
          `${splitFollowUp.slice(15_000)}${runtimeBlock}`,
        ]),
        [splitFollowUp],
      );
      // A quote whose closing tag lands on the cut is judged by the uncut text, which goes on.
      const block = runtimeBlock.trimStart();
      const quoted = `${"z".repeat(65_536 - block.length)}${block} Why?`;
      assert.deepEqual(yield* replayed([quoted]), [quoted.slice(0, 65_536)]);

      // Conversations from before the request went first still replay instructions-first.
      const instructionsFirst = `<t3_code_instructions>\n${t3AcpInstructions(state)}\n</t3_code_instructions>\n\n<user_request>\n${prompt}\n</user_request>`;
      assert.deepEqual(yield* replayed([instructionsFirst, runtimeBlock]), [
        prompt.slice(0, 65_536),
      ]);

      // Two cut chunks leave a hole between them: the unbroken start is shown instead.
      const long = `${"a".repeat(100_000)}${"b".repeat(100_000)}`;
      const longEnvelope = t3AcpPromptWithInstructions({ prompt: long, state });
      assert.deepEqual(
        yield* replayed([longEnvelope.slice(0, 100_000), longEnvelope.slice(100_000)]),
        [long.slice(0, 65_536)],
      );

      // The cut only removes trailing runtime instructions: the whole request stays.
      const tailSplit = envelope.length - 65_000;
      assert.deepEqual(
        yield* replayed([
          envelope.slice(0, tailSplit),
          `${envelope.slice(tailSplit)}${runtimeBlock}`,
        ]),
        [prompt],
      );
      // The cut removes the closing tag: the uncut text recovers the request.
      assert.deepEqual(yield* replayed([envelope, runtimeBlock]), [prompt.slice(0, 65_536)]);
      assert.deepEqual(yield* replayed([envelope.slice(0, 10), envelope.slice(10)]), [
        prompt.slice(0, 65_536),
      ]);

      const live = yield* openAcpHarness({
        runtime: {
          onPrompt: Effect.fn("longEcho.onPrompt")(function* (_p, _o, ctrl) {
            yield* emit(ctrl, {
              sessionUpdate: "user_message",
              messageId: "user-1",
              content: [{ type: "text", text: `${envelope}${runtimeBlock}` }],
            });
            return END_TURN;
          }),
        },
      });
      yield* live.thread.turn("go");
      const echoed = live.items().filter((i) => i.type === "user_message");
      assert.isAbove(echoed.length, 0);
      assert.isTrue(echoed.every((i) => i.text === prompt.slice(0, 65_536)));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("loads the persisted ACP session during startup and reports restart support", () =>
    Effect.gen(function* () {
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      let startCalls = 0;
      let resumeCalls = 0;
      let contextUsageLoads = 0;
      const acp = yield* openAcpHarness({
        initialNativeThreadId: "persisted-session",
        flavor: {
          contextUsageFromSession: () => {
            contextUsageLoads += 1;
            return { usedTokens: 100, maxTokens: 1_000 };
          },
        },
        runtime: {
          sessionId: "persisted-session",
          onStart: Effect.fn("eagerResume.onStart")(function* (ctrl) {
            startCalls += 1;
            const target = ctrl.attachedInput().resumeSessionId ?? "fresh";
            if (ctrl.attachedInput().resumeSessionId) resumeCalls += 1;
            yield* ctrl.emitSessionUpdate(u.user("replay"), target, { isReplay: true });
            return acpStartResult(target);
          }),
          onResumeSession: (id) => {
            resumeCalls += 1;
            return Effect.succeed(acpStartResult(id));
          },
        },
      });
      assert.isTrue(acp.harness.session.canResumeAfterRestart);
      assert.equal(
        acp.thread.currentProviderThread().nativeThreadRef?.nativeId,
        "persisted-session",
      );
      assert.isNull(acp.thread.currentProviderThread().nativeMetadata);
      assert.equal(startCalls, 1);
      assert.equal(resumeCalls, 1);
      const loaded = yield* acp.harness.session.readThreadSnapshot({
        providerThread: acp.thread.currentProviderThread(),
      });
      assert.deepEqual(
        loaded.messages.map((m) => `${m.role}:${m.text}`),
        ["user:replay"],
      );

      const providerThread = acp.thread.currentProviderThread();
      const resumed = yield* acp.harness.session.resumeThread({
        providerThread,
        modelSelection: acp.modelSelection,
        runtimePolicy: acp.runtimePolicy,
      });
      assert.equal(resumeCalls, 1);
      assert.equal(contextUsageLoads, 1, "startup's load telemetry applies on the first resume");
      assert.deepEqual(resumed.contextUsage, { usedTokens: 100, maxTokens: 1_000 });
      yield* acp
        .controller()
        .emitSessionUpdate(
          { sessionUpdate: "usage_update", used: 900, size: 1_000 },
          "persisted-session",
        );
      yield* acp.harness.session.resumeThread({
        providerThread: withNativeSession(providerThread, "other-session"),
        modelSelection: acp.modelSelection,
        runtimePolicy: acp.runtimePolicy,
      });
      const reloaded = yield* acp.harness.session.resumeThread({
        providerThread,
        modelSelection: acp.modelSelection,
        runtimePolicy: acp.runtimePolicy,
      });
      assert.equal(contextUsageLoads, 3);
      assert.deepEqual(reloaded.contextUsage, { usedTokens: 100, maxTokens: 1_000 });
      const { terminal } = yield* acp.thread.turn("hello");
      assert.deepEqual(
        acp
          .eventsOf("provider_thread.updated")
          .find((event) => event.providerThread.status === "active")?.providerThread.contextUsage,
        { usedTokens: 100, maxTokens: 1_000 },
      );
      assert.equal(
        terminal.providerTurnId,
        idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: "persisted-session:turn:1",
        }),
      );

      const nonResumable = yield* openAcpHarness({
        instanceId: ProviderInstanceId.make("acp-no-resume"),
        threadId: ThreadId.make("thread-acp-no-resume"),
        initialNativeThreadId: "persisted-session",
        runtime: {
          sessionId: "fresh-session",
          initializeResult: acpInit({ agentCapabilities: { loadSession: false } }),
        },
      });
      assert.isFalse(nonResumable.harness.session.canResumeAfterRestart);
      assert.equal(
        nonResumable.thread.currentProviderThread().nativeThreadRef?.nativeId,
        "fresh-session",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("passes the flavor's idle timeout to the session runtime", () =>
    Effect.gen(function* () {
      const defaults = yield* openAcpHarness();
      assert.isUndefined(defaults.harness.session.idleTimeoutMs);

      const configured = yield* openAcpHarness({
        instanceId: ProviderInstanceId.make("acp-idle-timeout"),
        threadId: ThreadId.make("thread-acp-idle-timeout"),
        flavor: { idleTimeoutMs: 30 * 60_000 },
      });
      assert.equal(configured.harness.session.idleTimeoutMs, 30 * 60_000);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("[#70637] reports its agent process gone once the session has closed", () =>
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const { harness } = yield* openAcpHarness({
        instanceId: ProviderInstanceId.make("acp-process-exit"),
        threadId: ThreadId.make("thread-acp-process-exit"),
      }).pipe(Effect.provideService(Scope.Scope, scope));
      const exited = (harness.session.processExit ?? Effect.never).pipe(
        Effect.as(true),
        Effect.raceFirst(Effect.succeed(false)),
      );
      assert.isFalse(yield* exited);
      yield* Scope.close(scope, Exit.void);
      assert.isTrue(yield* exited);

      // The release settles a process-bound flavor's work, and its process can be shared.
      const processBound = yield* openAcpHarness({
        instanceId: ProviderInstanceId.make("acp-process-bound"),
        threadId: ThreadId.make("thread-acp-process-bound"),
        flavor: { backgroundTasksEndWithProcess: true },
      });
      assert.isUndefined(processBound.harness.session.processExit);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("creates a fresh ACP identity when recovering an exhausted target", () =>
    Effect.gen(function* () {
      let newCalls = 0;
      const nextSession = () =>
        Effect.succeed(acpStartResult(`mock-recovery-session-${++newCalls}`));
      const acp = yield* openAcpHarness({
        runtime: { onStart: nextSession, onNewSession: nextSession },
      });
      const original = acp.thread.currentProviderThread();
      yield* acp.thread.turn("turn 1");
      const replacement = yield* acp.harness.session.ensureThread({
        threadId: acp.threadId,
        modelSelection: acp.modelSelection,
        runtimePolicy: acp.runtimePolicy,
        existingProviderThread: { ...original, nativeThreadRef: null },
        forceNewNativeThread: true,
      });
      assert.notEqual(replacement.nativeThreadRef?.nativeId, original.nativeThreadRef?.nativeId);
      assert.equal(replacement.id, original.id);
      assert.equal(replacement.nativeMetadata?.itemIdentityVersion, 2);
      yield* acp.harness.session.startTurn(yield* acp.turnInputFor(replacement, "turn 2", 2));
      assert.equal(
        (yield* acp.harness.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 2)).status,
        "completed",
      );
      assert.equal(newCalls, 2);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("does not resend delivered T3 instructions when the native session is reopened", () =>
    Effect.gen(function* () {
      const open = (initialNativeThreadId?: string) =>
        openAcpHarness({
          ensureThread: initialNativeThreadId === undefined,
          ...(initialNativeThreadId === undefined ? {} : { initialNativeThreadId }),
          runtime: { onResumeSession: (id) => Effect.succeed(acpStartResult(id)) },
        });
      const delivered = yield* Effect.gen(function* () {
        const acp = yield* open();
        yield* acp.thread.turn("Say hi");
        assert.include(promptText(acp.controller().prompts().at(-1)), "<t3_code_instructions>");
        return acp.thread.currentProviderThread();
      }).pipe(Effect.scoped);

      const reopened = yield* open(delivered.nativeThreadRef?.nativeId ?? undefined);
      const providerThread = yield* reopened.harness.session.resumeThread({
        providerThread: delivered,
        modelSelection: reopened.modelSelection,
        runtimePolicy: reopened.runtimePolicy,
      });
      assert.equal(providerThread.nativeThreadRef?.nativeId, delivered.nativeThreadRef?.nativeId);
      yield* reopened.harness.session.startTurn(
        yield* reopened.turnInputFor(providerThread, "Say bye", 2),
      );
      yield* reopened.harness.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 2);
      const prompt = promptText(reopened.controller().prompts().at(-1));
      assert.include(prompt, "Say bye");
      assert.notInclude(prompt, "<t3_code_instructions>");
      assert.notInclude(prompt, "<runtime_info>");

      // A compaction before the reopened session's first prompt must survive the next reopen too.
      const idle = yield* open(delivered.nativeThreadRef?.nativeId ?? undefined);
      yield* idle.harness.session.resumeThread({
        providerThread: delivered,
        modelSelection: idle.modelSelection,
        runtimePolicy: idle.runtimePolicy,
      });
      yield* idle.controller().emitSessionUpdate(u.compact("compact-idle", "completed"));
      const compacted = yield* idle.harness.awaitEventOf(
        "provider_thread.updated",
        (e) => e.sessionScoped === true,
      );
      const afterCompaction = yield* open(delivered.nativeThreadRef?.nativeId ?? undefined);
      yield* afterCompaction.harness.session.startTurn(
        yield* afterCompaction.turnInputFor(compacted.providerThread, "Go on", 3),
      );
      yield* afterCompaction.harness.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 3);
      const resent = promptText(afterCompaction.controller().prompts().at(-1));
      assert.include(resent, "<t3_code_instructions>");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("[#64835] opening a required session fails instead of starting another one", () =>
    Effect.gen(function* () {
      let starts = 0;
      const opened = yield* openAcpHarness({
        initialNativeThreadId: "missing-session",
        requireExistingSession: true,
        runtime: () => ({
          onStart: () => {
            starts += 1;
            return Effect.fail(
              acpRequestError({
                code: -32602,
                message: "session not found",
                method: "session/load",
              }),
            );
          },
        }),
      }).pipe(Effect.result);
      assert.equal(opened._tag, "Failure");
      assert.equal(starts, 1);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("preserves new-session fallback when an eager ACP session load is stale", () =>
    Effect.gen(function* () {
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      let resumeCalls = 0;
      let newCalls = 0;
      const staleErr = () => {
        resumeCalls += 1;
        return Effect.fail(
          acpRequestError({ code: -32002, message: "stale", method: "session/resume" }),
        );
      };
      const freshSession = () => {
        newCalls += 1;
        return Effect.succeed(acpStartResult("fresh-fallback-session"));
      };
      const acp = yield* openAcpHarness({
        initialNativeThreadId: "stale-session",
        runtime: (index) => ({
          sessionId: "fresh-fallback-session",
          onStart: () => (index === 0 ? staleErr() : freshSession()),
          onNewSession: freshSession,
          onResumeSession: staleErr,
        }),
      });
      const replacement = acp.thread.currentProviderThread();
      assert.equal(resumeCalls, 1);
      assert.equal(newCalls, 1);
      const staleThread: OrchestrationV2ProviderThread = {
        ...replacement,
        nativeMetadata: null,
        nativeThreadRef: { driver: ACP_TEST_DRIVER, nativeId: "stale-session", strength: "strong" },
      };
      const resumeErr = yield* acp.harness.session
        .resumeThread({
          providerThread: staleThread,
          modelSelection: acp.modelSelection,
          runtimePolicy: acp.runtimePolicy,
        })
        .pipe(Effect.flip);
      assert.equal(resumeErr._tag, "ProviderAdapterResumeThreadError");
      assert.equal(resumeCalls, 1);
      assert.notEqual(replacement.nativeThreadRef?.nativeId, "stale-session");
      const preserved = yield* acp.harness.session.ensureThread({
        threadId: acp.threadId,
        modelSelection: acp.modelSelection,
        runtimePolicy: acp.runtimePolicy,
      });
      assert.equal(preserved.nativeMetadata?.itemIdentityVersion, 2);
      const { terminal } = yield* acp.thread.turn("hello");
      assert.equal(
        terminal.providerTurnId,
        idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(
            acp.instanceId,
            `${preserved.nativeThreadRef?.nativeId}:turn:1`,
          ),
        }),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  const openInactivityHarness = Effect.fn("openInactivityHarness")(function* (
    opts: {
      readonly runtimeMode?: RuntimeMode;
      readonly watchPromptOutcome?: AcpAdapterFlavor["watchPromptOutcome"];
      readonly readPromptBackgroundActivity?: AcpAdapterFlavor["readPromptBackgroundActivity"];
      readonly unsettledReplyVerifyGrace?: Duration.Input;
      readonly followAgentWorkState?: boolean;
      readonly runtime?: OpenAcpOptions["runtime"];
    } = {},
  ) {
    const inactivityChecks = yield* Queue.unbounded<"done" | "rearm" | "retired">();
    const acp = yield* openAcpHarness({
      ...(opts.runtimeMode === undefined ? {} : { runtimeMode: opts.runtimeMode }),
      flavor: {
        promptInactivityTimeout: "15 minutes",
        ...(opts.watchPromptOutcome === undefined
          ? {}
          : { watchPromptOutcome: opts.watchPromptOutcome }),
        ...(opts.readPromptBackgroundActivity === undefined
          ? {}
          : { readPromptBackgroundActivity: opts.readPromptBackgroundActivity }),
        ...(opts.unsettledReplyVerifyGrace === undefined
          ? {}
          : {
              replyEndsWithUsageUpdate: true,
              unsettledReplyVerifyGrace: opts.unsettledReplyVerifyGrace,
            }),
        ...(opts.followAgentWorkState === true ? { followAgentWorkState: true } : {}),
      },
      testHooks: {
        onPromptInactivityCheck: (outcome) =>
          Queue.offer(inactivityChecks, outcome).pipe(Effect.asVoid),
      },
      runtime:
        opts.runtime ??
        ((index) => ({
          onPrompt: index === 0 ? () => Effect.never : () => Effect.succeed(END_TURN),
        })),
    });
    const nextTurnRejected = () =>
      acp.thread.startTurn("blocked").pipe(Effect.exit, Effect.map(Exit.isFailure));
    return { ...acp, inactivityChecks, nextTurnRejected };
  });

  it.effect("fails a prompt its agent leaves silent past the inactivity timeout", () =>
    Effect.gen(function* () {
      const acp = yield* openInactivityHarness();
      const t1 = yield* acp.thread.startTurn("turn 1");
      yield* TestClock.adjust("10 minutes");
      yield* acp.controller().emitSessionUpdate(u.thought("Still working."));
      yield* TestClock.adjust("5 minutes");
      yield* acp.controller().emitSessionUpdate(u.thought("Still working."), "foreign-session");
      yield* acp.controller().emitAvailableCommands([]);
      yield* TestClock.adjust(Duration.millis(10 * 60_000 - 1));
      assert.isTrue(yield* acp.nextTurnRejected());
      yield* TestClock.adjust("1 millis");
      const t2 = yield* acp.thread.turn("turn 2");
      const silent = yield* t1.awaitTerminal();
      assert.equal(silent.status, "failed");
      assert.include(silent.failure?.message, "15 minutes");
      assert.equal(t2.terminal.status, "completed");
      assert.equal(acp.spawnCount(), 2);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "extends the prompt inactivity deadline while background activity progresses or holds the deadline, and retires once it stops or defects",
    () =>
      Effect.gen(function* () {
        let activity: AcpPromptBackgroundActivity | undefined = {
          holdsDeadline: false,
          progressTokens: ["worker-1:10:0", "worker-2:5:0"],
        };
        const acp = yield* openInactivityHarness({
          readPromptBackgroundActivity: () => Effect.sync(() => activity),
        });
        const t1 = yield* acp.thread.startTurn("turn 1");

        activity = { holdsDeadline: false, progressTokens: ["worker-1:40:1", "worker-2:5:0"] };
        yield* TestClock.adjust("15 minutes");
        assert.equal(yield* Queue.take(acp.inactivityChecks), "rearm");
        assert.isTrue(yield* acp.nextTurnRejected());

        activity = { holdsDeadline: true, progressTokens: ["worker-1:40:1", "worker-2:5:0"] };
        yield* TestClock.adjust("15 minutes");
        assert.equal(yield* Queue.take(acp.inactivityChecks), "rearm");
        assert.isTrue(yield* acp.nextTurnRejected());

        activity = { holdsDeadline: false, progressTokens: ["worker-2:5:0"] };
        yield* TestClock.adjust("15 minutes");
        assert.equal(yield* Queue.take(acp.inactivityChecks), "retired");
        const silent = yield* t1.awaitTerminal();
        assert.equal(silent.status, "failed");
        assert.include(silent.failure?.message, "15 minutes");

        for (const extra of [
          { readPromptBackgroundActivity: () => Effect.die("background probe crashed") },
          {
            watchPromptOutcome: () => Effect.succeed(() => Effect.succeed("completed" as const)),
            readPromptBackgroundActivity: () =>
              Effect.succeed({ holdsDeadline: false, progressTokens: ["worker-1:40:1"] }),
          },
        ]) {
          const sub = yield* openInactivityHarness(extra);
          const turn = yield* sub.thread.startTurn("turn 1");
          yield* TestClock.adjust("15 minutes");
          assert.equal(yield* Queue.take(sub.inactivityChecks), "retired");
          assert.equal((yield* turn.awaitTerminal()).status, "failed");
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    { label: "keeps a parked worker's running render alive", work: "render" },
    { label: "keeps a working worker with no open tool alive", work: "worker" },
    { label: "recycles a finished prompt with no native swarm work", work: "none" },
    { label: "fails a blank reply", work: "blank" },
    { label: "completes a blank reply after a T3 tool", work: "blank after a T3 tool" },
  ] as const)("verifying a finished silent reply $label", ({ work }) =>
    Effect.gen(function* () {
      let activity: AcpPromptBackgroundActivity | undefined =
        work === "render"
          ? { holdsDeadline: true, progressTokens: [] }
          : work === "worker"
            ? { holdsDeadline: false, progressTokens: ["worker:10:0"] }
            : undefined;
      const acp = yield* openInactivityHarness({
        unsettledReplyVerifyGrace: "10 seconds",
        watchPromptOutcome: () =>
          Effect.succeed(() =>
            Effect.succeed(
              work === "blank" || work === "blank after a T3 tool"
                ? {
                    blankReply: true as const,
                    failure: {
                      class: "provider_error",
                      message: "No answer.",
                      code: null,
                      retryable: true,
                    } as const,
                    threadDisposition: "reusable" as const,
                  }
                : ("completed" as const),
            ),
          ),
        readPromptBackgroundActivity: () => Effect.sync(() => activity),
      });
      const t1 = yield* acp.thread.startTurn("turn 1");
      if (work === "blank after a T3 tool") {
        yield* emit(
          acp.controller(),
          u.tcu("t3-tool", {
            title: "Run mcp_t3-code_watch_pull_request",
            status: "completed",
            rawInput: { ServerName: "t3-code", ToolName: "watch_pull_request" },
          }),
        );
      }
      yield* emit(acp.controller(), u.msg("Done."), {
        sessionUpdate: "usage_update",
        used: 9000,
        size: 1048576,
      });
      if (work === "worker") activity = { holdsDeadline: false, progressTokens: ["worker:40:1"] };
      yield* TestClock.adjust("10 seconds");
      if (work !== "render" && work !== "worker") {
        assert.equal((yield* t1.awaitTerminal()).status, work === "blank" ? "failed" : "completed");
        return;
      }
      assert.isTrue(yield* acp.nextTurnRejected());
      yield* TestClock.adjust("15 minutes");
      assert.equal(yield* Queue.take(acp.inactivityChecks), "rearm");
      if (work === "render") activity = undefined;
      yield* TestClock.adjust("15 minutes");
      assert.equal(yield* Queue.take(acp.inactivityChecks), "retired");
      assert.equal((yield* t1.awaitTerminal()).status, work === "render" ? "completed" : "failed");
      assert.equal(acp.spawnCount(), 1);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("bounds a hung background activity read and never holds Stop behind it", () =>
    Effect.gen(function* () {
      const reads = yield* Queue.unbounded<void>();
      const hungRead = () => Queue.offer(reads, undefined).pipe(Effect.andThen(Effect.never));
      const hung = yield* openInactivityHarness({ readPromptBackgroundActivity: hungRead });
      const sending = yield* hung.thread.startTurn("turn 1").pipe(Effect.forkScoped);
      yield* Queue.take(reads);
      yield* TestClock.adjust("5 seconds");
      const t1 = yield* Fiber.join(sending);
      yield* TestClock.adjust("15 minutes");
      yield* Queue.take(reads);
      yield* TestClock.adjust("5 seconds");
      assert.equal(yield* Queue.take(hung.inactivityChecks), "retired");
      const retired = yield* t1.awaitTerminal();
      assert.equal(retired.status, "failed");
      assert.include(retired.failure?.message, "15 minutes");

      let hangChecks = false;
      const cancelled = yield* Deferred.make<void>();
      const stoppable = yield* openInactivityHarness({
        readPromptBackgroundActivity: () => (hangChecks ? hungRead() : Effect.undefined),
        runtime: {
          onCancel: () => Deferred.succeed(cancelled, undefined).pipe(Effect.asVoid),
          onPrompt: () =>
            Deferred.await(cancelled).pipe(Effect.as({ stopReason: "cancelled" as const })),
        },
      });
      const ts = yield* stoppable.thread.startTurn("turn 1");
      yield* ts.awaitStarted();
      hangChecks = true;
      yield* TestClock.adjust("15 minutes");
      yield* Queue.take(reads);
      yield* ts.interrupt();
      assert.equal((yield* ts.awaitTerminal()).status, "interrupted");
    }).pipe(Effect.provide(layerTest)),
  );

  // regression: #34160 a turn failed as silent right after the computer woke from sleep
  it.effect("does not count host sleep as prompt inactivity", () =>
    Effect.gen(function* () {
      const testClock = yield* TestClock.testClockWith(Effect.succeed);
      const awake = yield* Latch.make(true);
      const hostClock: TestClock.TestClock = {
        ...testClock,
        sleep: (d) => testClock.sleep(d).pipe(Effect.andThen(awake.await)),
      };
      yield* Effect.gen(function* () {
        const acp = yield* openInactivityHarness();
        const t1 = yield* acp.thread.startTurn("turn 1");
        yield* TestClock.adjust("5 minutes");
        yield* acp.controller().emitSessionUpdate(u.thought("Still working."));
        yield* awake.close;
        yield* TestClock.adjust("2 hours");
        yield* awake.open;
        yield* TestClock.adjust(Duration.millis(15 * 60_000 - 1));
        assert.isTrue(yield* acp.nextTurnRejected());
        yield* TestClock.adjust("2 minutes");
        const t2 = yield* acp.thread.turn("turn 2");
        assert.equal((yield* t1.awaitTerminal()).status, "failed");
        assert.equal(t2.terminal.status, "completed");
      }).pipe(Effect.provideService(Clock.Clock, hostClock));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "holds the inactivity timeout while a tool runs and restarts it when the tool ends",
    () =>
      Effect.gen(function* () {
        const acp = yield* openInactivityHarness({
          runtime: (index) => ({
            onPrompt:
              index > 0
                ? () => Effect.succeed(END_TURN)
                : Effect.fn("toolHold.onPrompt")(function* (_p, _o, ctrl) {
                    yield* ctrl.emitSessionUpdate(
                      u.tc("tracked-tool-call", "Run tests", "execute", "in_progress"),
                    );
                    return yield* Effect.never;
                  }),
          }),
        });
        const t1 = yield* acp.thread.startTurn("turn 1");
        yield* acp.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.nativeItemRef?.nativeId === "tracked-tool-call",
        );
        yield* TestClock.adjust("1 hour");
        assert.isTrue(yield* acp.nextTurnRejected());
        yield* acp.controller().emitSessionUpdate(u.done("tracked-tool-call"));
        yield* TestClock.adjust(Duration.millis(15 * 60_000 - 1));
        assert.isTrue(yield* acp.nextTurnRejected());
        yield* TestClock.adjust("1 millis");
        const t2 = yield* acp.thread.turn("turn 2");
        assert.equal((yield* t1.awaitTerminal()).status, "failed");
        assert.equal(t2.terminal.status, "completed");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("delivers a follow-up the agent rejects while it is still processing", () =>
    Effect.gen(function* () {
      let promptCalls = 0;
      const rejected = yield* Deferred.make<void>();
      const acp = yield* openInactivityHarness({
        runtime: {
          onPrompt: () =>
            ++promptCalls === 2
              ? Deferred.succeed(rejected, undefined).pipe(
                  Effect.andThen(
                    Effect.fail(
                      EffectAcpErrors.AcpRequestError.internalError(
                        "Agent is already processing. Use steer() or followUp() to queue messages, or wait for completion.",
                      ),
                    ),
                  ),
                )
              : Effect.succeed(END_TURN),
        },
      });
      assert.equal((yield* acp.thread.turn("turn 1")).terminal.status, "completed");
      const t2 = yield* acp.thread.startTurn("turn 2");
      yield* Deferred.await(rejected);
      yield* TestClock.adjust("1 minute");
      assert.equal((yield* t2.awaitTerminal()).status, "completed");
      assert.equal(promptCalls, 3);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("holds the inactivity timeout while the agent waits on an approval", () =>
    Effect.gen(function* () {
      const acp = yield* openInactivityHarness({
        runtimeMode: "approval-required",
        runtime: {
          onPrompt: Effect.fn("approvalHold.onPrompt")(function* (_p, _o, ctrl) {
            yield* ctrl.emitSessionUpdate(u.tc("tool-call-1", "Run cmd", "execute", "in_progress"));
            yield* ctrl.requestPermission({
              sessionId: SESSION_ID,
              toolCall: { toolCallId: "tool-call-1", title: "Run cmd", kind: "execute" },
              options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }],
            });
            return END_TURN;
          }),
        },
      });
      const t1 = yield* acp.thread.startTurn("turn 1");
      const req = yield* t1.awaitRequest();
      yield* acp.controller().emitSessionUpdate(u.done("tool-call-1"));
      yield* TestClock.adjust("1 hour");
      assert.isTrue(yield* acp.nextTurnRejected());
      yield* t1.respond({ requestId: req.id, decision: "accept" });
      assert.equal((yield* t1.awaitTerminal()).status, "completed");
      assert.equal(acp.spawnCount(), 1);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([false, true])(
    "marks a stopped edit as never run only while its permission is unanswered (approved: %s)",
    (approved) =>
      Effect.gen(function* () {
        const acp = yield* openAcpHarness({
          runtimeMode: "approval-required",
          runtime: {
            onPrompt: (_p, _o, ctrl) =>
              ctrl
                .emitSessionUpdate(
                  u.tc("edit-1", "Edit a.ts", "edit", "pending", { locations: [{ path: "a.ts" }] }),
                )
                .pipe(Effect.andThen(Effect.never)),
          },
        });
        const turn = yield* acp.thread.startTurn("edit");
        yield* acp.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.nativeItemRef?.nativeId === "edit-1",
        );
        const permission = yield* acp
          .controller()
          .requestPermission({
            sessionId: SESSION_ID,
            toolCall: { toolCallId: "edit-1", title: "Edit a.ts", kind: "edit" },
            options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }],
          })
          .pipe(Effect.forkScoped);
        const request = yield* turn.awaitRequest();
        if (approved) {
          yield* turn.respond({ requestId: request.id, decision: "accept" });
          yield* Fiber.join(permission);
        }
        yield* turn.interrupt();
        assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
        const edit = acp.harness.turnItems(turn).find((item) => item.type === "file_change");
        assert.equal(edit?.status, "interrupted");
        assert.equal(
          edit?.toolNonExecutionKind,
          approved ? undefined : TOOL_STOPPED_AWAITING_APPROVAL,
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("leaves a stopped command that printed output before asking again unmarked", () =>
    Effect.gen(function* () {
      const acp = yield* openAcpHarness({
        runtimeMode: "approval-required",
        runtime: {
          onPrompt: (_p, _o, ctrl) =>
            ctrl.emitSessionUpdate(u.tc("make-1", "make", "execute", "in_progress")).pipe(
              // Output as content alone, with no rawOutput.
              Effect.andThen(ctrl.emitSessionUpdate(u.tcc("make-1", "cc -c main.c\n"))),
              Effect.andThen(Effect.never),
            ),
        },
      });
      const turn = yield* acp.thread.startTurn("build");
      yield* acp.harness.awaitEventOf("command_output.delta", () => true);
      yield* acp
        .controller()
        .requestPermission({
          sessionId: SESSION_ID,
          toolCall: { toolCallId: "make-1", title: "make", kind: "execute" },
          options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }],
        })
        .pipe(Effect.forkScoped);
      yield* turn.awaitRequest();
      yield* turn.interrupt();
      assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
      const command = acp.harness.turnItems(turn).find((item) => item.type === "command_execution");
      assert.equal(command?.status, "interrupted");
      assert.isUndefined(command?.toolNonExecutionKind);
    }).pipe(Effect.provide(layerTest)),
  );

  // regression: #37368 open tool call must end as failed when agent exits or prompt RPC fails.
  it.effect.each(
    [false, true].flatMap((followAgentWorkState) => [
      { ending: "agent process exits mid-prompt", followAgentWorkState },
      { ending: "prompt returns an RPC error", followAgentWorkState },
    ]),
  )(
    "ends an open tool call when its $ending (followAgentWorkState: $followAgentWorkState)",
    ({ ending, followAgentWorkState }) =>
      Effect.gen(function* () {
        const agentExits = ending === "agent process exits mid-prompt";
        const acp = yield* openInactivityHarness({
          followAgentWorkState,
          runtime: {
            onPrompt: Effect.fn("openToolFail.onPrompt")(function* (_p, _o, ctrl) {
              yield* ctrl.emitSessionUpdate(
                u.tcu("tracked-tool-call", {
                  title: "git status",
                  kind: "execute",
                  status: "pending",
                  rawInput: { command: "git status" },
                }),
              );
              if (agentExits) return yield* Effect.never;
              return yield* acpRequestError({ code: -32603, message: "RPC failure" });
            }),
          },
        });
        const t1 = yield* acp.thread.startTurn("turn 1");
        yield* acp.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.nativeItemRef?.nativeId === "tracked-tool-call",
        );
        if (agentExits) yield* acp.controller().terminate(acpTransportError("exited"));
        assert.equal((yield* t1.awaitTerminal()).status, "failed");
        assert.equal(
          acp
            .items()
            .filter((i) => i.nativeItemRef?.nativeId === "tracked-tool-call")
            .at(-1)?.status,
          "failed",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("negotiates and executes optional native session forks through the ACP runtime", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-test");
      const sourceThreadId = ThreadId.make("thread-acp-native-fork-source");
      const targetThreadId = ThreadId.make("thread-acp-native-fork-target");
      yield* setMcpSession({
        id: "fork-source",
        threadId: sourceThreadId,
        instanceId,
        token: "Bearer source-thread-token",
      });
      yield* setMcpSession({
        id: "fork-target",
        threadId: targetThreadId,
        instanceId,
        token: "Bearer target-thread-token",
      });
      let forkActivation: AcpSessionRuntime.AcpSessionActivationOptions | undefined;
      const acp = yield* openAcpHarness({
        instanceId,
        threadId: sourceThreadId,
        clientTerminals: {},
        runtime: {
          onForkSession: (id, activation) => {
            forkActivation = activation;
            return Effect.succeed(acpStartResult(`${id}-fork`));
          },
        },
      });
      const caps = acp.harness.session.providerSession.capabilities;
      assert.isTrue(caps.threads.canForkThread);
      assert.isTrue(caps.threads.canReadThreadSnapshot);
      assert.isTrue(caps.sessions.supportsModelSwitchInSession);
      assert.isFalse(caps.sessions.supportsRuntimeModeSwitchInSession);

      const sourceProviderThread = acp.thread.currentProviderThread();
      const forked = yield* acp.harness.session.forkThread({
        sourceProviderThread,
        targetThreadId,
      });
      assert.equal(sourceProviderThread.nativeThreadRef?.nativeId, SESSION_ID);
      assert.equal(forked.nativeThreadRef?.nativeId, `${SESSION_ID}-fork`);
      assert.equal(forked.appThreadId, targetThreadId);
      assert.equal(forked.forkedFrom?.providerThreadId, sourceProviderThread.id);
      assert.deepEqual(forkActivation?.mcpServers, [
        {
          name: "t3-code",
          command: process.execPath,
          args: [
            process.argv[1] === undefined ? "t3" : NodePath.resolve(process.argv[1]),
            "acp-mcp-bridge",
          ],
          env: [
            { name: "ELECTRON_RUN_AS_NODE", value: "1" },
            { name: "T3_ACP_MCP_ENDPOINT", value: "http://127.0.0.1:43123/mcp" },
            { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer target-thread-token" },
          ],
        },
      ]);

      const runEnvTerminal = Effect.fn("runEnvTerminal")(function* (
        sessionId: string,
        script: string,
      ) {
        const term = yield* acp
          .controller()
          .createTerminal({ sessionId, command: process.execPath, args: ["-e", script] });
        yield* acp.controller().terminalWaitForExit({ sessionId, terminalId: term.terminalId });
        return (yield* acp.controller().terminalOutput({ sessionId, terminalId: term.terminalId }))
          .output;
      });
      assert.equal(
        yield* runEnvTerminal(
          "mock-child-session-without-credential-scope",
          "process.stdout.write(process.env.T3_ACP_MCP_AUTHORIZATION ?? '')",
        ),
        "",
      );
      assert.equal(
        yield* runEnvTerminal(
          `${SESSION_ID}-fork`,
          "process.stdout.write(`${process.env.T3CODE_THREAD_ID ?? ''}\n${process.env.T3_ACP_MCP_AUTHORIZATION ?? ''}`)",
        ),
        "thread-acp-native-fork-target\nBearer target-thread-token",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  // Kept as it.live for loopback NodeHttp SSE server (zero agent subprocesses!).
  it.live("Stop closes an MCP-over-ACP call stalled on its SSE response", () =>
    Effect.gen(function* () {
      const responseStarted = yield* Deferred.make<void>();
      const responseClosed = yield* Deferred.make<void>();
      const server = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<NodeHttp.Server>((resolve) => {
              const srv = NodeHttp.createServer((_req, res) => {
                res.on("close", () => Deferred.doneUnsafe(responseClosed, Effect.void));
                res.writeHead(200, {
                  "content-type": "text/event-stream",
                  "cache-control": "no-cache",
                });
                res.write(": stalled\n\n");
                Deferred.doneUnsafe(responseStarted, Effect.void);
              });
              srv.listen(0, "127.0.0.1", () => resolve(srv));
            }),
        ),
        (srv) =>
          Effect.promise(
            () =>
              new Promise<void>((resolve) => {
                srv.closeAllConnections();
                srv.close(() => resolve());
              }),
          ),
      );
      const address = server.address();
      if (address === null || typeof address === "string") return assert.fail("expected address");
      const instanceId = ProviderInstanceId.make("acp-test-mcp-stop");
      const threadId = ThreadId.make("thread-acp-mcp-stop");
      yield* setMcpSession({
        id: "mcp-stop",
        threadId,
        instanceId,
        endpoint: `http://127.0.0.1:${address.port}/mcp`,
        browserToolsAvailable: false,
      });
      const acp = yield* openAcpHarness({
        instanceId,
        threadId,
        runtime: {
          onPrompt: Effect.fn("sseStop.onPrompt")(function* (_p, _o, ctrl) {
            const conn = yield* ctrl.mcpConnect({ serverId: "t3-code" });
            yield* ctrl
              .mcpMessage({
                connectionId: conn.connectionId,
                method: "tools/call",
                params: { name: "sleep", arguments: {} },
              })
              .pipe(Effect.forkDetach);
            return yield* Effect.never;
          }),
        },
      });
      const t1 = yield* acp.thread.startTurn("stall on mcp");
      yield* Deferred.await(responseStarted);
      yield* t1.interrupt();
      yield* Deferred.await(responseClosed);
      assert.equal((yield* t1.awaitTerminal()).status, "interrupted");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      label: "preserves Antigravity CommandLine in ID-only approval and grants terminal execution",
      runtimeMode: "approval-required" as const,
      antigravity: true,
      tool: u.tc("tracked-tool-call", "Run command", "execute", "in_progress", {
        rawInput: { CommandLine: "git status --short\nprintf '%s\\n' approval-probe" },
      }),
      reqToolCall: { toolCallId: "tracked-tool-call" },
      subject: undefined,
      decision: "accept" as const,
      expectedPrompt: "git status --short\nprintf '%s\\n' approval-probe",
      granted: true,
    },
    {
      label: "does not grant execution to an approved mode switch",
      runtimeMode: "approval-required" as const,
      antigravity: false,
      tool: u.tc("tracked-tool-call", "Run command", "execute", "in_progress", {
        rawInput: { command: "git status" },
      }),
      reqToolCall: { toolCallId: "tracked-tool-call", kind: "switch_mode" as const },
      subject: undefined,
      decision: "accept" as const,
      expectedPrompt: "git status",
      granted: false,
    },
    {
      label: "asks for a command-subject permission after a tracked edit under auto-accept-edits",
      runtimeMode: "auto-accept-edits" as const,
      antigravity: false,
      tool: u.tc("tracked-tool-call", "Edit file", "edit", "in_progress", {
        rawInput: { path: "src/app.ts" },
      }),
      reqToolCall: { toolCallId: "tracked-tool-call" },
      subject: { type: "command" as const, command: "rm -rf /tmp/probe", cwd: process.cwd() },
      decision: "decline" as const,
      expectedPrompt: "rm -rf /tmp/probe",
      granted: undefined,
    },
  ])(
    "$label",
    ({ runtimeMode, antigravity, tool, reqToolCall, subject, decision, expectedPrompt, granted }) =>
      Effect.gen(function* () {
        const acp = yield* openAcpHarness({
          runtimeMode,
          clientTerminals: {},
          flavor: antigravity
            ? {
                approvalPresentation: antigravityApprovalPresentation,
                normalizeToolCall: normalizeAntigravityToolCall,
              }
            : {},
          runtime: {
            onPrompt: (_p, _o, ctrl) =>
              ctrl.emitSessionUpdate(tool).pipe(Effect.andThen(Effect.never)),
          },
        });
        const t1 = yield* acp.thread.startTurn("go");
        yield* acp.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.nativeItemRef?.nativeId === "tracked-tool-call",
        );
        const permFiber = yield* acp
          .controller()
          .requestPermission({
            sessionId: SESSION_ID,
            ...(subject ? { subject } : {}),
            toolCall: reqToolCall,
            options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
          })
          .pipe(Effect.forkScoped);
        const approvalEvt = yield* acp.harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "approval_request",
        );
        if (approvalEvt.turnItem.type !== "approval_request")
          return assert.fail("expected approval");
        yield* t1.respond({ requestId: approvalEvt.turnItem.requestId, decision });
        yield* Fiber.join(permFiber);
        assert.deepEqual(
          [approvalEvt.turnItem.prompt, approvalEvt.turnItem.requestKind],
          [expectedPrompt, "command"],
        );
        if (granted !== undefined) {
          const termExit = yield* acp
            .controller()
            .createTerminal({ sessionId: SESSION_ID, command: process.execPath, args: ["-e", ""] })
            .pipe(Effect.exit);
          assert.equal(Exit.isSuccess(termExit), granted);
        }
        yield* t1.interrupt();
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "auto-accepts workspace edits and asks on outside, cross-folder, or undecodable updates",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "t3-acp-edit-cwd-" });
        const elsewhere = yield* fs.makeTempDirectoryScoped({ prefix: "t3-acp-edit-out-" });
        const inside = path.join(workspace, "src", "a.ts");
        const outside = path.join(elsewhere, "b.ts");
        const options = [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" as const },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" as const },
        ];
        const acp = yield* openAcpHarness({
          cwd: workspace,
          runtimeMode: "auto-accept-edits",
          clientTerminals: {},
          runtime: { onPrompt: () => Effect.never },
        });
        const t1 = yield* acp.thread.startTurn("edit");
        yield* t1.awaitStarted();
        const requestEdit = (toolCallId: string, target?: string) =>
          acp.controller().requestPermission({
            sessionId: SESSION_ID,
            toolCall: {
              toolCallId,
              title: "Edit file",
              kind: "edit",
              ...(target ? { locations: [{ path: target }] } : {}),
            },
            options,
          });
        const declineAsk = Effect.fn("declineAsk")(function* (id: string, target?: string) {
          const fiber = yield* requestEdit(id, target).pipe(Effect.forkScoped);
          const req = yield* t1.awaitRequest((r) => r.status === "pending" && r.id.includes(id));
          yield* t1.respond({ requestId: req.id, decision: "decline" });
          assert.deepEqual((yield* Fiber.join(fiber)).outcome, {
            outcome: "selected",
            optionId: "reject-once",
          });
        });

        assert.deepEqual((yield* requestEdit("edit-inside", inside)).outcome, {
          outcome: "selected",
          optionId: "allow-once",
        });
        yield* declineAsk("edit-outside", outside);

        yield* emit(
          acp.controller(),
          u.tc("edit-replaced", "Edit file", "edit", "pending", { locations: [{ path: outside }] }),
          u.tcu("edit-replaced", { locations: [{ path: inside }] }),
        );
        yield* declineAsk("edit-replaced");

        yield* emit(
          acp.controller(),
          u.tc("edit-chunk", "Edit file", "edit", "pending", { locations: [{ path: inside }] }),
          {
            sessionUpdate: "tool_call_content_chunk",
            toolCallId: "edit-chunk",
            content: { type: "diff", changes: [{ operation: "modify", path: outside }] },
          } as EffectAcpSchema.SessionUpdate,
        );
        yield* declineAsk("edit-chunk");

        yield* acp.controller().emitSessionUpdate(
          u.tcu("edit-unread", {
            title: "Edit file",
            kind: "edit",
            status: "pending",
            locations: [{ path: inside }],
          }),
        );
        yield* acp.controller().emitUndecodableNotification("session/update", {
          sessionId: SESSION_ID,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "edit-unread",
            locations: [{ path: 7 }],
          },
        });
        yield* declineAsk("edit-unread");
        yield* t1.interrupt();
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("replaces the ACP session and clears conversation state on rollback", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-test-rollback-session");
      const rollbackThreadId = ThreadId.make("thread-acp-rollback-session-target");
      yield* setMcpSession({
        id: "rollback-target",
        threadId: rollbackThreadId,
        instanceId,
        endpoint: "http://127.0.0.1:43124/mcp",
        token: "Bearer rollback-target-token",
        browserToolsAvailable: false,
      });
      const promptGate = yield* Deferred.make<void>();
      let sessionEventCount = 0;
      const acp = yield* openAcpHarness({
        instanceId,
        flavor: { onSessionEvent: () => Effect.sync(() => void (sessionEventCount += 1)) },
        runtime: (index) => ({
          onPrompt: Effect.fn("rollback.onPrompt")(function* (_p, _o, ctrl) {
            if (index === 0) yield* Deferred.await(promptGate);
            yield* ctrl.emitAvailableCommands([]);
            yield* ctrl.emitText("done");
            return END_TURN;
          }),
        }),
      });
      assert.isTrue(acp.harness.session.providerSession.capabilities.threads.canRollbackThread);
      const t1 = yield* acp.thread.startTurn("turn 1");
      yield* t1.awaitStarted();
      const activeRollback = yield* acp.harness.session
        .rollbackThread({
          providerThread: acp.thread.currentProviderThread(),
          providerThreadTurns: [],
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("checkpoint-acp-active-rollback"),
            appRunOrdinal: 0,
          },
        })
        .pipe(Effect.result);
      assert.equal(activeRollback._tag, "Failure");
      if (activeRollback._tag === "Failure")
        assert.include(String(activeRollback.failure.cause), "while turn");
      yield* Deferred.succeed(promptGate, undefined);
      yield* t1.awaitTerminal();

      const rolledBack = yield* acp.harness.session.rollbackThread({
        providerThread: { ...acp.thread.currentProviderThread(), appThreadId: rollbackThreadId },
        providerThreadTurns: [],
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("checkpoint-acp-rollback-session"),
          appRunOrdinal: 0,
        },
      });
      assert.isNull(rolledBack.providerThread.nativeThreadRef);
      assert.deepEqual(
        (yield* acp.harness.session.readThreadSnapshot({
          providerThread: rolledBack.providerThread,
        })).messages,
        [],
      );
      const eventsBeforeSecond = sessionEventCount;
      yield* acp.harness.session.startTurn(
        yield* acp.turnInputFor(rolledBack.providerThread, "turn 2", 2, rollbackThreadId),
      );
      assert.equal(
        acp.runtimeInputs[1]?.processEnvironment?.T3_ACP_MCP_AUTHORIZATION,
        "Bearer rollback-target-token",
      );
      assert.equal(
        acp.runtimeInputs[1]?.processEnvironment?.T3CODE_THREAD_ID,
        "thread-acp-rollback-session-target",
      );
      assert.equal(
        acp.runtimeInputs[1]?.processEnvironment?.T3CODE_LISTENER_OWNER,
        encodeURIComponent(acp.harness.session.providerSessionId),
      );
      const mcp = acp.runtimeInputs[1]?.mcpServers?.[0];
      assert.equal(
        (mcp !== undefined && "env" in mcp && Array.isArray(mcp.env) ? mcp.env : undefined)?.find(
          (v) => v.name === "T3_ACP_MCP_AUTHORIZATION",
        )?.value,
        "Bearer rollback-target-token",
      );
      assert.equal(
        (yield* acp.harness.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 2)).status,
        "completed",
      );
      yield* Effect.yieldNow;
      assert.isAbove(sessionEventCount, eventsBeforeSecond);
      assert.include(promptText(acp.controller().prompts().at(-1)), "<runtime_info>");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps the running agent process on a conversation rollback in the same thread", () =>
    Effect.gen(function* () {
      const acp = yield* openAcpHarness();
      const rolledBack = yield* acp.harness.session.rollbackThread({
        providerThread: acp.thread.currentProviderThread(),
        providerThreadTurns: [],
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("checkpoint-acp-rollback-keeps-process"),
          appRunOrdinal: 0,
        },
      });
      yield* acp.harness.session.ensureThread({
        threadId: acp.threadId,
        modelSelection: acp.modelSelection,
        runtimePolicy: acp.runtimePolicy,
        existingProviderThread: { ...rolledBack.providerThread, nativeThreadRef: null },
        forceNewNativeThread: true,
      });
      assert.equal(acp.closedRuntimes(), 0);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("closes the ACP runtime when the agent never answers session/close", () =>
    Effect.gen(function* () {
      const closeCalled = yield* Deferred.make<void>();
      let runtimeClosed = false;
      const instanceId = ProviderInstanceId.make("acp-unanswered-close");
      const adapter = yield* makeAcpAdapter({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilities,
          makeRuntime: (input) =>
            Effect.gen(function* () {
              const fake = yield* makeFakeAcpRuntime({
                sessionId: SESSION_ID,
                initializeResult: acpInit(),
                configOptions: DEFAULT_CONFIG_OPTIONS(),
                onCloseSession: () =>
                  Deferred.succeed(closeCalled, undefined).pipe(Effect.andThen(Effect.never)),
              });
              yield* Effect.addFinalizer(() =>
                Effect.sync(() => void (runtimeClosed = true)).pipe(
                  Effect.andThen(fake.controller.close()),
                ),
              );
              return fake.attach(input);
            }),
        },
      });
      const sessionScope = yield* Scope.make();
      yield* adapter
        .openSession({
          threadId: ThreadId.make("thread-acp-unanswered-close"),
          providerSessionId: ProviderSessionId.make("provider-session-acp-unanswered-close"),
          modelSelection: { instanceId, model: "default" },
          runtimePolicy: ProviderAdapter.ProviderAdapterRuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          }),
        })
        .pipe(Effect.provideService(Scope.Scope, sessionScope));
      const closing = yield* Scope.close(sessionScope, Exit.void).pipe(Effect.forkDetach);
      yield* Deferred.await(closeCalled);
      yield* TestClock.adjust("10 seconds");
      yield* Fiber.join(closing);
      assert.isTrue(runtimeClosed);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("drains native ACP cancellation before admitting the next prompt", () =>
    Effect.gen(function* () {
      const cancelRequested = yield* Deferred.make<void>();
      const releaseCancel = yield* Deferred.make<void>();
      let promptCount = 0;
      const acp = yield* openAcpHarness({
        flavor: {
          extractSubagentUpdate: (tool) =>
            tool.toolCallId === "native-failed-tool"
              ? {
                  nativeTaskId: tool.toolCallId,
                  childSessionId: null,
                  prompt: "Run a command",
                  title: null,
                  model: null,
                  status: tool.status === "failed" ? "failed" : "running",
                  result: tool.status === "failed" ? "Permission denied" : null,
                  suppressNormalTool: tool.status !== "failed",
                }
              : undefined,
          isCancelledToolCall: Schema.is(
            Schema.Struct({
              update: Schema.Struct({
                toolCallId: Schema.Literals(["native-cancel-tool", "native-unseen-cancel-tool"]),
              }),
            }),
          ),
        },
        runtime: {
          onCancel: Effect.fn("nativeCancel.onCancel")(function* (ctrl) {
            yield* Deferred.succeed(cancelRequested, undefined);
            yield* ctrl.emitSessionUpdate(u.thought("native-cancel-received"));
          }),
          onPrompt: Effect.fn("nativeCancel.onPrompt")(function* (_p, _o, ctrl) {
            if (++promptCount > 1) return END_TURN;
            yield* emit(
              ctrl,
              u.tcu("native-cancel-tool", {
                title: "Long command",
                kind: "execute",
                status: "in_progress",
              }),
              u.tcu("native-failed-tool", {
                title: "Failing command",
                kind: "execute",
                status: "in_progress",
              }),
            );
            yield* Deferred.await(cancelRequested);
            yield* Deferred.await(releaseCancel);
            const textContent = (text: string) => [
              { type: "content", content: { type: "text", text } },
            ];
            yield* emit(
              ctrl,
              u.tcu("native-failed-tool", {
                status: "failed",
                content: textContent("Permission denied"),
              }),
              u.tcu("native-cancel-tool", { status: "failed", content: textContent("Cancelled.") }),
              u.tcu("native-unseen-cancel-tool", {
                title: "Cancelled command",
                kind: "execute",
                status: "failed",
                content: textContent("Cancelled."),
              }),
              u.tcu("native-cancel-tool", { content: textContent("Cancelled. exit 130") }),
            );
            return { stopReason: "cancelled" as const };
          }),
        },
      });
      const t1 = yield* acp.thread.startTurn("turn 1");
      yield* acp.harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.nativeItemRef?.nativeId === "native-cancel-tool",
      );
      const interrupt = yield* t1.interrupt().pipe(Effect.forkScoped);
      yield* Deferred.await(cancelRequested);
      yield* Deferred.succeed(releaseCancel, undefined);
      yield* Fiber.join(interrupt);
      assert.equal((yield* t1.awaitTerminal()).status, "interrupted");

      const items = acp.harness.turnItems(t1);
      const lastByNative = (id: string) => items.findLast((i) => i.nativeItemRef?.nativeId === id);
      const cmd = lastByNative("native-cancel-tool");
      assert.equal(lastByNative("native-unseen-cancel-tool")?.status, "interrupted");
      assert.equal(cmd?.status, "interrupted");
      assert.include(cmd?.type === "command_execution" ? cmd.output : "", "exit 130");
      const failure = lastByNative("native-failed-tool");
      assert.equal(failure?.status, "failed");
      assert.include(
        failure?.type === "command_execution" ? failure.output : "",
        "Permission denied",
      );
      assert.equal(items.findLast((i) => i.type === "subagent")?.status, "failed");
      assert.equal((yield* acp.thread.turn("turn 2")).terminal.status, "completed");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "wires form elicitations across accept, cancel, decline, and full-access MCP auto-approve",
    () =>
      Effect.gen(function* () {
        const runForm = Effect.fn("runForm")(function* (
          requestedSchema: FormSchema,
          opts: {
            readonly runtimeMode?: RuntimeMode;
            readonly meta?: EffectAcpSchema.CreateElicitationRequest["_meta"];
            readonly answer?: (
              q: ReadonlyArray<OrchestrationV2UserInputQuestion>,
            ) => ProviderUserInputAnswers | undefined;
          } = {},
        ) {
          let response: EffectAcpSchema.CreateElicitationResponse | undefined;
          const acp = yield* openAcpHarness({
            runtimeMode: opts.runtimeMode ?? "approval-required",
            runtime: {
              onPrompt: Effect.fn("form.onPrompt")(function* (_p, _o, ctrl) {
                response = yield* ctrl.requestElicitation({
                  sessionId: SESSION_ID,
                  message: "Approve this request?",
                  mode: "form",
                  requestedSchema,
                  ...(opts.meta ? { _meta: opts.meta } : {}),
                });
                return END_TURN;
              }),
            },
          });
          const t1 = yield* acp.thread.startTurn("go");
          const first = yield* acp.harness.awaitEvent(
            (
              e,
            ): e is
              | Extract<typeof e, { type: "turn.terminal" }>
              | (Extract<typeof e, { type: "turn_item.updated" }> & {
                  readonly turnItem: Extract<
                    Extract<typeof e, { type: "turn_item.updated" }>["turnItem"],
                    { type: "user_input_request" }
                  >;
                }) =>
              e.type === "turn.terminal" ||
              (e.type === "turn_item.updated" && e.turnItem.type === "user_input_request"),
          );
          if (first.type === "turn_item.updated" && first.turnItem.type === "user_input_request") {
            const answers = opts.answer?.(first.turnItem.questions);
            yield* t1.respond({
              requestId: first.turnItem.requestId,
              ...(answers ? { answers } : {}),
            });
            yield* t1.awaitTerminal();
          }
          return { response, requests: acp.eventsOf("runtime_request.updated") };
        });

        const schema: FormSchema = {
          type: "object",
          properties: {
            color: { type: "string", enum: ["red", "green"] },
            count: { type: "integer" },
            confirm: { type: "boolean" },
          },
          required: ["color", "count", "confirm"],
        };
        assert.deepStrictEqual(
          (yield* runForm(schema, {
            answer: (q) => ({
              color: q[0]?.options[1]?.value ?? "",
              count: "3",
              confirm: q[2]?.options[1]?.value ?? "",
            }),
          })).response,
          { action: "accept", content: { color: "green", count: 3, confirm: false } },
        );
        assert.deepStrictEqual(
          (yield* runForm(schema, {
            answer: () => ({ color: "green", count: "two", confirm: "false" }),
          })).response,
          { action: "cancel" },
        );
        assert.deepStrictEqual((yield* runForm(schema, { answer: () => undefined })).response, {
          action: "cancel",
        });
        assert.deepStrictEqual(
          (yield* runForm({
            type: "object",
            properties: { files: { type: "array", items: { type: "_upload" as never } } },
          })).response,
          { action: "decline" },
        );
        const auto = yield* runForm(
          { type: "object", properties: { approved: { type: "boolean" } } },
          { runtimeMode: "full-access", meta: { codex_approval_kind: "mcp_tool_call" } },
        );
        assert.isEmpty(auto.requests);
        assert.equal(auto.response?.action, "accept");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("retains finalized ACP prompts until every wire call settles", () =>
    Effect.gen(function* () {
      const prompts =
        yield* Queue.unbounded<
          Deferred.Deferred<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>
        >();
      const callbacks = yield* Queue.unbounded<void>();
      let reportForegroundWork: AcpAdapterExtensionContext["reportForegroundWork"] | undefined;
      const acp = yield* openAcpHarness({
        runtimeMode: "approval-required",
        flavor: {
          registerExtensions: (ctx) =>
            Effect.sync(() => void (reportForegroundWork = ctx.reportForegroundWork)),
        },
        testHooks: {
          afterPromptCallback: () => Queue.offer(callbacks, undefined).pipe(Effect.asVoid),
        },
        runtime: {
          onPrompt: Effect.fn("wireRetain.onPrompt")(function* () {
            const d = yield* Deferred.make<
              EffectAcpSchema.PromptResponse,
              EffectAcpErrors.AcpError
            >();
            yield* Queue.offer(prompts, d);
            return yield* Deferred.await(d);
          }),
        },
      });
      const pendingWork = acp.harness.session.hasPendingBackgroundWork!;
      assert.isFalse(yield* pendingWork);
      const t1 = yield* acp.thread.startTurn("turn 1");
      const firstPrompt = yield* Queue.take(prompts);
      yield* reportForegroundWork!({ sessionId: SESSION_ID, state: "running" });
      // The open turn's own prompt is foreground work; counting it blocks an in-turn worktree handoff.
      assert.isFalse(yield* pendingWork);
      // An unanswered approval still holds the session: releasing it would cancel the approval.
      const approval = yield* acp
        .controller()
        .requestPermission({
          sessionId: SESSION_ID,
          toolCall: { toolCallId: "root-command", title: "Run tests", kind: "execute" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        })
        .pipe(Effect.forkScoped);
      const request = yield* t1.awaitRequest((r) => r.status === "pending");
      assert.isTrue(yield* pendingWork);
      yield* t1.respond({ requestId: request.id, decision: "accept" });
      yield* Fiber.join(approval);
      assert.isFalse(yield* pendingWork);
      yield* reportForegroundWork!({ sessionId: SESSION_ID, state: "idle" });
      assert.equal((yield* t1.awaitTerminal()).status, "completed");
      assert.isTrue(yield* pendingWork);
      assert.isTrue(
        yield* acp.harness.session.hasPendingBackgroundWorkForThread!(
          acp.thread.currentProviderThread(),
          { includeSubagents: true },
        ),
      );

      const t2 = yield* acp.thread.startTurn("turn 2");
      yield* Deferred.fail(
        yield* Queue.take(prompts),
        acpRequestError({ code: -32603, message: "Prompt rejected" }),
      );
      assert.equal((yield* t2.awaitTerminal()).status, "failed");
      assert.isTrue(yield* pendingWork);

      yield* Deferred.succeed(firstPrompt, END_TURN);
      yield* Queue.take(callbacks);
      assert.isFalse(yield* pendingWork);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("session/load replay does not leave post-settle background work pending", () =>
    Effect.gen(function* () {
      const acp = yield* openAcpHarness({
        continuation: true,
        flavor: { enablePostSettleContinuation: true },
      });
      assert.isFalse(yield* acp.harness.session.hasPendingBackgroundWork!);
      yield* acp
        .controller()
        .emitSessionUpdate(u.msg("old reply from history"), SESSION_ID, { isReplay: true });
      yield* acp.controller().emitSessionUpdate(
        u.tc("replayed-tool-1", "run_command", "execute", "completed", {
          rawInput: { command: "echo old" },
        }),
        SESSION_ID,
        { isReplay: true },
      );
      yield* Effect.yieldNow;
      assert.isFalse(yield* acp.harness.session.hasPendingBackgroundWork!);
      assert.deepEqual(
        (yield* acp.harness.session.readThreadSnapshot({
          providerThread: acp.thread.currentProviderThread(),
        })).messages.map((m) => m.text),
        ["old reply from history"],
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("projects completed-root carryover eagerly and drain cannot resurrect it", () =>
    Effect.gen(function* () {
      const childSessionId = "019f44a6-4820-7402-925d-bc862ee711dd";
      let phase: "spawn" | "complete" = "spawn";
      const acp = yield* openAcpHarness({
        continuation: true,
        flavor: {
          enablePostSettleContinuation: true,
          extractSubagentUpdate: makeBgSubagentExtractor(() => phase, childSessionId),
        },
        runtime: {
          onPrompt: (_p, _o, ctrl) =>
            ctrl
              .emitSessionUpdate(
                u.tc("tool-call-generic-1", "spawn_subagent", "other", "completed", {
                  rawInput: { description: "background subagent", prompt: "background subagent" },
                }),
              )
              .pipe(Effect.as(END_TURN)),
        },
      });
      const pendingWork = acp.harness.session.hasPendingBackgroundWork!;
      const t1 = yield* acp.thread.startTurn("turn 1");
      yield* Effect.yieldNow;
      yield* TestClock.adjust("1 second");
      assert.equal((yield* t1.awaitTerminal()).status, "completed");
      assert.isTrue(yield* pendingWork);

      const beforeCount = acp.eventsOf("turn_item.updated").length;
      yield* acp.controller().emitSessionUpdate(
        u.tc("tool-call-generic-1", "spawn_subagent", "other", "completed", {
          rawInput: {
            description: "background subagent",
            prompt: "background subagent",
            subagent_type: "general-purpose",
          },
          rawOutput: {
            type: "Text",
            text: `Subagent started in background.\nsubagent_id: ${childSessionId}`,
          },
        }),
      );
      phase = "complete";
      yield* acp.controller().emitSessionUpdate(
        u.done("tool-call-generic-1", {
          title: "background subagent",
          kind: "other",
          rawOutput: { content: "SUB_DONE" },
        }),
        childSessionId,
      );
      yield* Effect.yieldNow;
      const eager = acp
        .eventsOf("turn_item.updated")
        .slice(beforeCount)
        .filter((e) => e.turnItem.type === "subagent");
      assert.equal(eager.filter((e) => e.turnItem.status === "completed").length, 1);
      assert.equal(eager.filter((e) => e.turnItem.status === "running").length, 0);
      assert.lengthOf(acp.offers, 1);
      assert.isTrue(yield* pendingWork);

      const lineagesBefore = acp.eventsOf("app_thread.created").length;
      const t2 = yield* acp.thread.startTurn("Background task completed.", acp.continuation);
      yield* Effect.yieldNow;
      assert.equal(acp.eventsOf("app_thread.created").length, lineagesBefore);
      assert.isEmpty(acp.eventsOf("subagent.updated").filter((e) => e.subagent.runId === t2.runId));
      assert.isEmpty(
        acp.eventsOf("turn_item.updated").filter((e) => e.turnItem.runId === t2.runId),
      );
      assert.isFalse(yield* pendingWork);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      label:
        "preserveRuntimeOnSettledInterrupt keeps the process alive and carries subagents through a settled steering interrupt",
      preserve: true,
    },
    {
      label:
        "direct Stop on a deferred subagent hold terminalizes the subagent and does not carry it forward",
      preserve: false,
    },
  ])("$label", ({ preserve }) =>
    Effect.gen(function* () {
      let phase: "spawn" | "complete" = "spawn";
      const promptSettled = yield* Deferred.make<void>();
      const acp = yield* openAcpHarness({
        testHooks: {
          afterPromptSettledWithBackgroundWork: () =>
            Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
        },
        flavor: {
          deferFinalizeForBackgroundWork: true,
          restartRuntimeAfterInterrupt: true,
          preserveRuntimeOnSettledInterrupt: preserve,
          extractSubagentUpdate: makeBgSubagentExtractor(() => phase),
        },
        runtime: {
          onPrompt: (_p, _o, ctrl) =>
            ctrl
              .emitSessionUpdate(
                u.tc("tool-call-generic-1", "spawn_subagent", "other", "completed", {
                  rawInput: {},
                }),
              )
              .pipe(Effect.as(END_TURN)),
        },
      });
      const t1 = yield* acp.thread.startTurn("turn 1");
      yield* Deferred.await(promptSettled);
      yield* t1.interrupt(preserve ? undefined : { requestRuntimeRestart: true });
      if (preserve) assert.equal(acp.controller().cancels(), 0);
      assert.equal((yield* t1.awaitTerminal()).status, "interrupted");
      const subItem = acp.harness.turnItems(t1).findLast((i) => i.type === "subagent");
      assert.isDefined(subItem);
      if (!preserve) assert.equal(subItem?.status, "interrupted");

      phase = "complete";
      const t2 = yield* acp.thread.turn("turn 2");
      assert.equal(t2.terminal.status, "completed");
      if (preserve) {
        assert.equal(
          acp.eventsOf("turn_item.updated").findLast((e) => e.turnItem.id === subItem!.id)?.turnItem
            .status,
          "completed",
        );
        assert.equal(acp.spawnCount(), 1);
      } else {
        assert.isFalse(
          acp.harness
            .turnItems(t2.turn)
            .some((i) => i.type === "subagent" && i.status === "completed"),
        );
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps a buffered continuation current when a user turn starts before dispatch", () =>
    Effect.gen(function* () {
      const userPromptStarted = yield* Deferred.make<void>();
      const releaseUserPrompt = yield* Deferred.make<void>();
      const bufferedText = "BUFFERED_WAKE_QUEUED_AFTER_USER";
      let promptOrdinal = 0;
      const acp = yield* openAcpHarness({
        continuation: true,
        flavor: { deferFinalizeForBackgroundWork: true, enablePostSettleContinuation: true },
        runtime: {
          onPrompt: Effect.fn("bufferedCont.onPrompt")(function* () {
            if (++promptOrdinal === 2) {
              yield* Deferred.succeed(userPromptStarted, undefined);
              yield* Deferred.await(releaseUserPrompt);
            }
            return END_TURN;
          }),
        },
      });
      const pendingWork = acp.harness.session.hasPendingBackgroundWork!;
      assert.equal((yield* acp.thread.turn("turn 1")).terminal.status, "completed");
      yield* acp.controller().emitSessionUpdate(u.msg(bufferedText));
      assert.lengthOf(acp.offers, 1);

      const t2 = yield* acp.thread.startTurn("User turn won the continuation dispatch race.");
      yield* Deferred.await(userPromptStarted);
      let dispatched = false;
      const outcome = yield* acp.offers[0]!.dispatchIfCurrent!(
        Effect.sync(() => void (dispatched = true)),
      );
      assert.isTrue(Option.isSome(outcome));
      assert.isTrue(dispatched);
      yield* Deferred.succeed(releaseUserPrompt, undefined);
      assert.equal((yield* t2.awaitTerminal()).status, "completed");
      assert.isTrue(yield* pendingWork);

      const t3 = yield* acp.thread.startTurn("Background task completed.", acp.continuation);
      yield* TestClock.adjust("3 seconds");
      assert.equal((yield* t3.awaitTerminal()).status, "completed");
      assert.isTrue(
        acp
          .eventsOf("message.updated")
          .some((e) => e.message.role === "assistant" && e.message.text.includes(bufferedText)),
      );
      assert.isFalse(yield* pendingWork);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["joined", "abandoned"] as const)(
    "a stalled Stop holds the next turn when its caller %s",
    (mode) =>
      Effect.gen(function* () {
        const cancelStarted = yield* Deferred.make<void>();
        const releaseCancel = yield* Deferred.make<void>();
        const promptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        let promptCount = 0;
        let resumeCalls = 0;
        const onReopen = (id: string) => {
          resumeCalls += 1;
          return Effect.succeed(acpStartResult(id));
        };
        const acp = yield* openAcpHarness({
          flavor: { restartRuntimeAfterInterrupt: true },
          runtime: (index) => ({
            sessionId: `mock-session-${index + 1}`,
            onCancel: () =>
              Deferred.succeed(cancelStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseCancel)),
                Effect.uninterruptible,
              ),
            onLoadSession: onReopen,
            onResumeSession: onReopen,
            onPrompt: () =>
              promptCount++ === 0 ? Deferred.await(promptGate) : Effect.succeed(END_TURN),
          }),
        });
        const t1 = yield* acp.thread.startTurn("turn 1");
        yield* t1.awaitStarted();
        const interruptFiber = yield* t1
          .interrupt({ requestRuntimeRestart: true })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(cancelStarted);

        if (mode === "abandoned") yield* Fiber.interrupt(interruptFiber);
        yield* Deferred.succeed(promptGate, { stopReason: "cancelled" });
        assert.equal((yield* t1.awaitTerminal()).status, "interrupted");
        // Runs turn 2 inside the fork until it suspends: at the barrier, or finished without one.
        const startFiber = yield* acp.thread
          .startTurn("turn 2")
          .pipe(Effect.forkScoped({ startImmediately: true }));
        const startedDuringStop = startFiber.pollUnsafe() !== undefined;
        const spawnsDuringStop = acp.spawnCount();
        yield* Deferred.succeed(releaseCancel, undefined);
        assert.isFalse(startedDuringStop);
        assert.equal(spawnsDuringStop, 1);
        if (mode === "joined") yield* Fiber.join(interruptFiber);
        assert.equal((yield* (yield* Fiber.join(startFiber)).awaitTerminal()).status, "completed");
        if (mode === "joined") {
          assert.equal(acp.spawnCount(), 2);
          assert.equal(resumeCalls, 1);
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "[#65641] runs a grouped command the session advertises as typed, and holds context back only then",
    () =>
      Effect.gen(function* () {
        const prompts: Array<string> = [];
        const open = Effect.fnUntraced(function* (advertised: string) {
          const acp = yield* openAcpHarness({
            runtime: () => ({
              onPrompt: (payload) =>
                Effect.sync(() => {
                  prompts.push(promptText(payload));
                  return END_TURN;
                }),
            }),
          });
          yield* acp.controller().emitSessionUpdate({
            sessionUpdate: "available_commands_update",
            availableCommands: [{ name: advertised, description: "A command" }],
          });
          return acp;
        });
        const withContext = "Earlier history\n\nUser message:\n/git/hello WORLD";
        const send = Effect.fnUntraced(function* (advertised: string) {
          const steps: Array<string> = [];
          const acp = yield* open(advertised);
          yield* acp.thread.turn(withContext, {
            onPromptOffer: Effect.sync(() => void steps.push("context")),
            bareCommand: {
              text: "/git/hello WORLD",
              onSend: Effect.sync(() => void steps.push("bare")),
            },
          });
          return {
            steps,
            deferred: acp.harness.eventsOf("provider_turn.updated").at(-1)?.providerTurn
              .contextDeferred,
          };
        });

        assert.deepEqual(yield* send("git/hello"), { steps: ["bare"], deferred: true });
        assert.equal(prompts.at(-1), "/git/hello WORLD");

        assert.deepEqual(yield* send("git/other"), { steps: ["context"], deferred: undefined });
        assert.include(prompts.at(-1), `<user_request>\n${withContext}\n</user_request>`);

        // With nothing pending, the first prompt of a session is not wrapped in instructions either.
        yield* (yield* open("git/hello")).thread.turn("/git/hello ALONE");
        assert.equal(prompts.at(-1), "/git/hello ALONE");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "delivers MCP appContext once per session, skips slash commands, and resends after unsuccessful turns, compaction, or runtime restart",
    () =>
      Effect.gen(function* () {
        let cancelCalled: Deferred.Deferred<void> | undefined;
        const prompts: Array<string> = [];
        const queued: Array<
          | { readonly _tag: "immediate"; readonly response: EffectAcpSchema.PromptResponse }
          | {
              readonly _tag: "gated";
              readonly started: Deferred.Deferred<void>;
              readonly gate: Deferred.Deferred<EffectAcpSchema.PromptResponse>;
            }
        > = [];
        const acp = yield* openAcpHarness({
          flavor: { restartRuntimeAfterInterrupt: true },
          runtime: () => ({
            onCancel: () =>
              cancelCalled
                ? Deferred.succeed(cancelCalled, undefined).pipe(Effect.asVoid)
                : Effect.void,
            onPrompt: Effect.fn("appCtx.onPrompt")(function* (payload) {
              prompts.push(promptText(payload));
              const next = queued.shift();
              if (!next) return END_TURN;
              if (next._tag === "immediate") return next.response;
              yield* Deferred.succeed(next.started, undefined);
              return yield* Deferred.await(next.gate);
            }),
          }),
        });
        const noteSetAt = "2026-11-23T14:02:17.000Z";
        const tag = (note: string) =>
          `<external_mcp_app_item-1 updated_at="${noteSetAt}">${note}</external_mcp_app_item-1>`;
        const ctx = (note: string) => [{ key: "mcp_app_item-1", text: note, updatedAt: noteSetAt }];
        const runTurn = Effect.fn("appCtx.turn")(function* (
          text: string,
          note: string,
          response?: EffectAcpSchema.PromptResponse,
        ) {
          if (response) queued.push({ _tag: "immediate", response });
          const { terminal } = yield* acp.thread.turn(text, { appContext: ctx(note) });
          return { prompt: prompts.at(-1) ?? "", status: terminal.status };
        });
        const runInterrupted = Effect.fn("appCtx.int")(function* (
          text: string,
          note: string,
          restart: boolean,
          stopReason: "end_turn" | "cancelled",
        ) {
          const started = yield* Deferred.make<void>();
          const gate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
          cancelCalled = yield* Deferred.make<void>();
          queued.push({ _tag: "gated", started, gate });
          const turn = yield* acp.thread.startTurn(text, { appContext: ctx(note) });
          yield* Deferred.await(started);
          const prompt = prompts.at(-1) ?? "";
          const intFiber = yield* turn
            .interrupt(restart ? { requestRuntimeRestart: true } : undefined)
            .pipe(Effect.forkScoped);
          yield* Deferred.await(cancelCalled);
          yield* Deferred.succeed(gate, { stopReason });
          yield* Fiber.join(intFiber);
          yield* turn.awaitTerminal();
          return prompt;
        });

        assert.include(
          (yield* runTurn("Refused", "Created Jira issue PROJ-42", { stopReason: "refusal" }))
            .prompt,
          tag("Created Jira issue PROJ-42"),
        );
        assert.include(
          yield* runInterrupted("Interrupted", "Created Jira issue PROJ-42", false, "end_turn"),
          tag("Created Jira issue PROJ-42"),
        );
        const slash = yield* runTurn("  /repro-skill", "Created Jira issue PROJ-42");
        assert.equal(slash.status, "completed");
        assert.notInclude(slash.prompt, "external_mcp_app_item-1");

        assert.include(
          (yield* runTurn("  /tmp/build.log shows a failure.", "Created Jira issue PROJ-42"))
            .prompt,
          tag("Created Jira issue PROJ-42"),
        );
        assert.notInclude(
          (yield* runTurn("Follow up", "Created Jira issue PROJ-42")).prompt,
          "external_mcp_app_item-1",
        );
        assert.include(
          (yield* runTurn("Updated", "Updated Jira issue PROJ-43")).prompt,
          tag("Updated Jira issue PROJ-43"),
        );
        assert.notInclude(
          (yield* runTurn("Second follow up", "Updated Jira issue PROJ-43")).prompt,
          "external_mcp_app_item-1",
        );

        yield* acp.controller().emitSessionUpdate(u.compact("compact-app-context", "completed"));
        assert.include(
          (yield* runTurn("After compaction", "Updated Jira issue PROJ-43")).prompt,
          tag("Updated Jira issue PROJ-43"),
        );
        assert.notInclude(
          (yield* runTurn("Already resent", "Updated Jira issue PROJ-43")).prompt,
          "external_mcp_app_item-1",
        );

        yield* runInterrupted("Trigger restart", "Updated Jira issue PROJ-43", true, "cancelled");
        const postRestart = yield* runTurn("After restart", "Updated Jira issue PROJ-43");
        assert.isAbove(acp.spawnCount(), 1);
        assert.include(postRestart.prompt, tag("Updated Jira issue PROJ-43"));
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("converts M4A into a PCM16 WAV before sending an ACP audio block", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const host = yield* ProviderHost.ProviderHost;
      const acp = yield* openAcpHarness({
        runtime: {
          initializeResult: acpInit({ agentCapabilities: { promptCapabilities: { audio: true } } }),
        },
      });
      const bytes = Buffer.alloc(64);
      bytes.write("ftypM4A ", 4);
      const file = {
        type: "file",
        id: "aac",
        name: "voice.m4a",
        mimeType: "audio/mp4",
        sizeBytes: bytes.length,
      } as const;
      const path = host.resolveAttachmentPath(file);
      if (path === null) return assert.fail("expected a recording path");
      yield* fs.writeFile(path, bytes);
      yield* acp.thread.turn("Listen", { attachments: [file] });
      const block = acp
        .controller()
        .prompts()[0]
        ?.prompt.find((item) => item.type === "audio");
      assert.equal(block?.mimeType, "audio/wav");
      const wav = Buffer.from(block!.data, "base64");
      assert.equal(wav.toString("ascii", 0, 4), "RIFF");
      assert.equal(wav.toString("ascii", 8, 12), "WAVE");
      assert.equal(wav.readUInt32LE(24), 16000);
      assert.deepEqual([...wav.subarray(44)], [42, 0]);
    }).pipe(
      Effect.provideService(SpawnExecutableResolution, (command) =>
        command === "ffmpeg" ? "/ffmpeg" : undefined,
      ),
      Effect.provideService(
        ChildProcessSpawner.ChildProcessSpawner,
        ChildProcessSpawner.make(() =>
          Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              exitStatus: Effect.succeed({ _tag: "Exited", code: ChildProcessSpawner.ExitCode(0) }),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.make(Uint8Array.of(42, 0)),
              stderr: Stream.empty,
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          ),
        ),
      ),
      Effect.provide(layerTest),
    ),
  );

  it.effect.each([false, true])("negotiates WAV audio separately from images (%s)", (audio) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const host = yield* ProviderHost.ProviderHost;
      const acp = yield* openAcpHarness({
        runtime: {
          initializeResult: acpInit({ agentCapabilities: { promptCapabilities: { audio } } }),
        },
      });
      const screenshot = {
        type: "image",
        id: "screenshot-1",
        name: "screenshot.png",
        mimeType: "image/png",
        sizeBytes: 8,
      } as const;
      const screenshotPath = host.resolveAttachmentPath(screenshot);
      if (screenshotPath === null) return assert.fail("expected screenshot path");
      yield* fs.writeFile(
        screenshotPath,
        Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
      );
      const bytes = Buffer.from(
        "524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000000",
        "hex",
      );
      const recording = {
        type: "file",
        id: "recording",
        name: "voice.wav",
        mimeType: "audio/wav",
        sizeBytes: bytes.length,
      } as const;
      const recordingPath = host.resolveAttachmentPath(recording);
      if (recordingPath === null) return assert.fail("expected a recording path");
      yield* fs.writeFile(recordingPath, bytes);
      const mislabeled = { ...recording, id: "mislabeled", name: "other.wav" };
      const mislabeledPath = host.resolveAttachmentPath(mislabeled);
      if (mislabeledPath === null) return assert.fail("expected a mislabeled file path");
      yield* fs.writeFile(mislabeledPath, Buffer.alloc(bytes.length));
      // A WAV full of padding must leave the entire inline budget for the recording.
      const padding = Buffer.alloc(10 * 1024 * 1024);
      padding.write("RIFF");
      padding.writeUInt32LE(padding.length - 8, 4);
      padding.write("WAVEJUNK", 8);
      padding.writeUInt32LE(padding.length - 20, 16);
      const empty = { ...recording, id: "no-audio", name: "empty.wav", sizeBytes: padding.length };
      const emptyPath = host.resolveAttachmentPath(empty);
      if (emptyPath === null) return assert.fail("expected an empty WAV path");
      yield* fs.writeFile(emptyPath, padding);
      assert.equal(
        (yield* acp.thread.turn("What is in this screenshot?", {
          attachments: [screenshot, mislabeled, empty, recording],
        })).terminal.status,
        "completed",
      );
      const blocks = acp.controller().prompts()[0]?.prompt ?? [];
      assert.deepEqual(
        blocks.filter((block) => block.type !== "text"),
        audio ? [{ type: "audio", mimeType: "audio/wav", data: bytes.toString("base64") }] : [],
      );
      if (audio) {
        const index = blocks.findIndex((block) => block.type === "audio");
        assert.deepEqual(blocks[index - 1], {
          type: "text",
          text: `[Audio from ${recordingPath}]`,
        });
      }
      const text = blocks
        .flatMap((block) => (block.type === "text" ? [block.text] : []))
        .join("\n");
      assert.include(text, `[Attached image "screenshot.png" is saved at: ${screenshotPath}]`);
      assert.include(text, `[Attached file "voice.wav" is saved at: ${recordingPath}]`);
      assert.include(text, `[Attached file "empty.wav" is saved at: ${emptyPath}]`);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["refused", "stopped", "superseded"] as const)(
    "marks a prompt steer with the flavor's _meta and handles %s outcome",
    (outcome) =>
      Effect.gen(function* () {
        const sent: Array<{ readonly text: string; readonly meta: unknown }> = [];
        const firstStarted = yield* Deferred.make<void>();
        const firstGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const steerSent = yield* Deferred.make<void>();
        const releaseSteer = yield* Deferred.make<void>();
        const acp = yield* openAcpHarness({
          flavor: { steersWithPrompt: () => true, steerPromptMeta: { agent: { steer: true } } },
          runtime: {
            onPrompt: Effect.fn("steerMeta.onPrompt")(function* (payload, _o, ctrl) {
              sent.push({ text: promptText(payload), meta: payload._meta });
              if (sent.length === 1) {
                yield* Deferred.succeed(firstStarted, undefined);
                return yield* Deferred.await(firstGate);
              }
              if (payload._meta !== undefined) {
                yield* Deferred.succeed(steerSent, undefined);
                yield* Deferred.await(releaseSteer);
                if (outcome === "superseded") {
                  yield* Deferred.succeed(firstGate, { stopReason: "cancelled" });
                  yield* ctrl.emitSessionUpdate(u.msg("after the steer", "reply"));
                  return END_TURN;
                }
                yield* Deferred.succeed(firstGate, {
                  stopReason: outcome === "stopped" ? "cancelled" : "end_turn",
                });
                return yield* acpRequestError({
                  code: -32600,
                  message: "No active turn to steer",
                  method: "session/prompt",
                });
              }
              return END_TURN;
            }),
          },
        });
        assert.isTrue(
          acp.harness.session.providerSession.capabilities.turns.supportsActiveSteering,
        );
        const t1 = yield* acp.thread.startTurn("Start");
        yield* Deferred.await(firstStarted);
        yield* t1.steer("Also say PINEAPPLE");
        yield* Deferred.await(steerSent);
        const stop = outcome === "stopped" ? yield* Effect.forkChild(t1.interrupt()) : undefined;
        if (stop) yield* Effect.yieldNow;
        yield* Deferred.succeed(releaseSteer, undefined);
        const terminal = yield* t1.awaitTerminal();
        if (stop) yield* Fiber.join(stop);
        assert.equal(terminal.status, outcome === "stopped" ? "interrupted" : "completed");
        if (outcome === "superseded")
          assert.isTrue(
            acp.eventsOf("message.updated").some((e) => e.message.text.includes("after the steer")),
          );
        assert.deepEqual(
          sent.slice(1).map((p) => [p.text, p.meta]),
          [
            ["Also say PINEAPPLE", { agent: { steer: true } }],
            ...(outcome === "refused" ? [["Also say PINEAPPLE", undefined]] : []),
          ],
        );
        // Declined, not failed: the server then runs the late message as its own turn.
        const late = yield* t1.steer("Too late").pipe(Effect.flip);
        assert.equal(late._tag, "ProviderAdapterSteerDeclinedError");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "delivers changed appContext on native flavor.steering and preserves undelivered notes on failure",
    () =>
      Effect.gen(function* () {
        const prompts: Array<string> = [];
        const steeredTexts: Array<string> = [];
        const steerOutcomes: Array<
          | { readonly _tag: "accept" }
          | { readonly _tag: "fail" }
          | {
              readonly _tag: "waitId";
              readonly steerId: string;
              readonly sent: Deferred.Deferred<void>;
            }
        > = [];
        const promptGates: Array<{
          readonly started: Deferred.Deferred<void>;
          readonly gate: Deferred.Deferred<EffectAcpSchema.PromptResponse>;
        }> = [];
        const queueGate = () =>
          Effect.gen(function* () {
            const entry = {
              started: yield* Deferred.make<void>(),
              gate: yield* Deferred.make<EffectAcpSchema.PromptResponse>(),
            };
            promptGates.push(entry);
            return entry;
          });
        const acp = yield* openAcpHarness({
          flavor: {
            capabilities: {
              ...AcpProviderCapabilities,
              turns: { ...AcpProviderCapabilities.turns, supportsActiveSteering: true },
            },
            steering: {
              send: (_r, _s, text) =>
                Effect.gen(function* () {
                  steeredTexts.push(text);
                  const outcome = steerOutcomes.shift() ?? { _tag: "accept" as const };
                  if (outcome._tag === "fail")
                    return yield* acpRequestError({
                      code: -32603,
                      message: "Steering rejected",
                      method: "_test/steer",
                    });
                  if (outcome._tag === "waitId") {
                    yield* Deferred.succeed(outcome.sent, undefined);
                    return outcome.steerId;
                  }
                  return undefined;
                }),
              injectedSteerId: (n) =>
                n.update.sessionUpdate === "session_info_update"
                  ? (n.update._meta as { readonly injectedSteerId?: string } | undefined)
                      ?.injectedSteerId
                  : undefined,
            },
          },
          runtime: {
            onPrompt: Effect.fn("nativeSteerAppCtx.onPrompt")(function* (payload) {
              prompts.push(promptText(payload));
              const next = promptGates.shift();
              if (!next) return END_TURN;
              yield* Deferred.succeed(next.started, undefined);
              return yield* Deferred.await(next.gate);
            }),
          },
        });
        const tag = (note: string) => `<external_mcp_app_item-1>${note}</external_mcp_app_item-1>`;
        const ctx = (note: string) => [{ key: "mcp_app_item-1", text: note }];

        const g1 = yield* queueGate();
        const t1 = yield* acp.thread.startTurn("Start native turn 1", {
          appContext: ctx("Note A"),
        });
        yield* Deferred.await(g1.started);
        assert.include(prompts.at(-1) ?? "", tag("Note A"));

        yield* t1.steer("Keep working", { appContext: ctx("Note A") });
        assert.equal(steeredTexts.at(-1), "Keep working");
        yield* t1.steer("/status", { appContext: ctx("Note B") });
        assert.equal(steeredTexts.at(-1), "/status");

        steerOutcomes.push({ _tag: "fail" });
        assert.isTrue(
          Exit.isFailure(yield* Effect.exit(t1.steer("Failed", { appContext: ctx("Note B") }))),
        );
        assert.include(steeredTexts.at(-1) ?? "", tag("Note B"));
        yield* t1.steer("/src/other.ts too", { appContext: ctx("Note B") });
        assert.include(steeredTexts.at(-1) ?? "", tag("Note B"));
        yield* t1.steer("After Note B", { appContext: ctx("Note B") });
        assert.equal(steeredTexts.at(-1), "After Note B");
        yield* Deferred.succeed(g1.gate, END_TURN);
        yield* t1.awaitTerminal();

        const g2 = yield* queueGate();
        const t2 = yield* acp.thread.startTurn("Start native turn 2", {
          appContext: ctx("Note B"),
        });
        yield* Deferred.await(g2.started);
        assert.notInclude(prompts.at(-1) ?? "", "external_mcp_app_item-1");
        const droppedSent = yield* Deferred.make<void>();
        steerOutcomes.push({ _tag: "waitId", steerId: "steer-dropped-1", sent: droppedSent });
        const droppedFiber = yield* t2
          .steer("Dropped steer", { appContext: ctx("Note C") })
          .pipe(Effect.exit, Effect.forkScoped);
        yield* Deferred.await(droppedSent);
        yield* Deferred.succeed(g2.gate, END_TURN);
        assert.isTrue(Exit.isFailure(yield* Fiber.join(droppedFiber)));
        yield* t2.awaitTerminal();

        const g3 = yield* queueGate();
        const t3 = yield* acp.thread.startTurn("Start native turn 3", {
          appContext: ctx("Note C"),
        });
        yield* Deferred.await(g3.started);
        assert.include(prompts.at(-1) ?? "", tag("Note C"));
        const injectedSent = yield* Deferred.make<void>();
        steerOutcomes.push({ _tag: "waitId", steerId: "steer-injected-1", sent: injectedSent });
        const injectedFiber = yield* t3
          .steer("Injected steer", { appContext: ctx("Note D") })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(injectedSent);
        yield* acp.controller().emitSessionUpdate({
          sessionUpdate: "session_info_update",
          _meta: { injectedSteerId: "steer-injected-1" },
        });
        yield* Fiber.join(injectedFiber);
        assert.include(steeredTexts.at(-1) ?? "", tag("Note D"));
        yield* Deferred.succeed(g3.gate, END_TURN);
        yield* t3.awaitTerminal();

        yield* acp.thread.turn("Start native turn 4", { appContext: ctx("Note D") });
        assert.notInclude(prompts.at(-1) ?? "", "external_mcp_app_item-1");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("applies each load's context usage once, whichever call activated the session", () =>
    Effect.gen(function* () {
      const loads: Array<string> = [];
      const {
        runtime,
        threadId,
        instanceId,
        runtimePolicy,
        selection,
        providerThread,
        untilTerminal,
      } = yield* openContextUsageRuntime({
        name: "load-once",
        initialNativeThreadId: "persisted-session",
        contextUsageFromSession: ({ session }) => {
          loads.push(session.sessionId);
          return {
            usedTokens: session.sessionId === "persisted-session" ? 100 : 200,
            maxTokens: 1_000,
          };
        },
      });
      const otherThread = withNativeSession(providerThread, "other-session");

      const resumed = yield* runtime.resumeThread({
        providerThread,
        modelSelection: selection("small"),
        runtimePolicy,
      });
      assert.deepEqual(resumed.contextUsage, { usedTokens: 100, maxTokens: 1_000 });
      const resumedAgain = yield* runtime.resumeThread({
        providerThread,
        modelSelection: selection("small"),
        runtimePolicy,
      });
      assert.deepEqual(resumedAgain.contextUsage, { usedTokens: 100, maxTokens: 1_000 });
      assert.deepEqual(loads, ["persisted-session"]);

      yield* runtime.resumeThread({
        providerThread: otherThread,
        modelSelection: selection("small"),
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread: {
            ...providerThread,
            contextUsage: { usedTokens: 999, maxTokens: 1_000 },
          },
          instanceId,
          runtimePolicy,
          now,
          ordinal: 1,
          modelSelection: selection("small"),
        }),
      );
      const events = yield* untilTerminal();
      assert.deepEqual(activeContextUsage(events), { usedTokens: 100, maxTokens: 1_000 });
      assert.deepEqual(loads, ["persisted-session", "other-session", "persisted-session"]);

      yield* runtime.readThreadSnapshot({ providerThread: otherThread });
      assert.lengthOf(loads, 3, "a snapshot has no model to read its load against");
      const resumedAfterSnapshot = yield* runtime.resumeThread({
        providerThread: otherThread,
        modelSelection: selection("small"),
        runtimePolicy,
      });
      assert.deepEqual(resumedAfterSnapshot.contextUsage, { usedTokens: 200, maxTokens: 1_000 });
      assert.lengthOf(loads, 4);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("does not read another session's replayed usage against the active model", () =>
    Effect.gen(function* () {
      const contextWindow = (selection: ModelSelection) =>
        selection.model === "small" ? 1_000 : 2_000;
      const {
        runtime,
        threadId,
        instanceId,
        runtimePolicy,
        selection,
        providerThread,
        update,
        untilTerminal,
      } = yield* openContextUsageRuntime({
        name: "replay",
        contextUsageFromSession: ({ selection }) => ({
          usedTokens: 100,
          maxTokens: contextWindow(selection),
        }),
        contextUsageFromSessionUpdate: ({ selection, notification }) =>
          notification.update.sessionUpdate === "session_info_update" &&
          notification.update._meta?.usage === true
            ? { usedTokens: 500, maxTokens: contextWindow(selection) }
            : undefined,
        replayOnActivation: { sessionUpdate: "session_info_update", _meta: { usage: true } },
      });
      const sessionId = providerThread.nativeThreadRef?.nativeId ?? "";

      yield* runtime.resumeThread({
        providerThread: withNativeSession(providerThread, "large-session"),
        modelSelection: selection("large"),
        runtimePolicy,
      });
      const resumed = yield* runtime.resumeThread({
        providerThread,
        modelSelection: selection("small"),
        runtimePolicy,
      });
      assert.deepEqual(resumed.contextUsage, { usedTokens: 100, maxTokens: 1_000 });

      // Once this session is active, its own reading uses its own model.
      yield* update({
        sessionId,
        update: { sessionUpdate: "session_info_update", _meta: { usage: true } },
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread: resumed,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 1,
          modelSelection: selection("small"),
        }),
      );
      const usages = (yield* untilTerminal()).flatMap((event) =>
        event.type === "provider_thread.updated" &&
        event.providerThread.nativeThreadRef?.nativeId === sessionId &&
        event.providerThread.contextUsage != null
          ? [event.providerThread.contextUsage]
          : [],
      );
      assert.deepEqual(usages[0], { usedTokens: 500, maxTokens: 1_000 });
      assert.isEmpty(usages.filter((usage) => usage.maxTokens !== 1_000));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps a load's unknown usage from coming back through later updates", () =>
    Effect.gen(function* () {
      const {
        runtime,
        threadId,
        instanceId,
        runtimePolicy,
        selection,
        providerThread,
        contextUsageAfterRename,
        untilTerminal,
      } = yield* openContextUsageRuntime({
        name: "null-load",
        contextUsageFromSession: () => null,
      });
      const sessionId = providerThread.nativeThreadRef?.nativeId ?? "";
      const reading = { usedTokens: 900, maxTokens: 1_000 };
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread: { ...providerThread, contextUsage: reading },
          instanceId,
          runtimePolicy,
          now,
          ordinal: 1,
          modelSelection: selection("small"),
        }),
      );
      assert.deepEqual(activeContextUsage(yield* untilTerminal()), reading);

      yield* runtime.resumeThread({
        providerThread: withNativeSession(providerThread, "other-session"),
        modelSelection: selection("small"),
        runtimePolicy,
      });
      const resumed = yield* runtime.resumeThread({
        providerThread: { ...providerThread, contextUsage: reading },
        modelSelection: selection("small"),
        runtimePolicy,
      });
      assert.isNull(resumed.contextUsage);

      assert.isNull(yield* contextUsageAfterRename(sessionId));

      yield* runtime.resumeThread({
        providerThread: withNativeSession(providerThread, "other-session"),
        modelSelection: selection("small"),
        runtimePolicy,
      });
      const later = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread: { ...providerThread, contextUsage: reading },
          instanceId,
          runtimePolicy,
          now: later,
          ordinal: 2,
          modelSelection: selection("small"),
        }),
      );
      assert.isNull(activeContextUsage(yield* untilTerminal()));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps the saved reading when a load reports nothing", () =>
    Effect.gen(function* () {
      const {
        runtime,
        threadId,
        instanceId,
        runtimePolicy,
        selection,
        providerThread,
        update,
        contextUsageAfterRename,
        untilTerminal,
      } = yield* openContextUsageRuntime({
        name: "silent-load",
        contextUsageFromSession: () => undefined,
      });
      const sessionId = "saved-session";
      const savedThread = withNativeSession(providerThread, sessionId);
      const saved = { usedTokens: 900, maxTokens: 1_000 };
      const resume = (thread: OrchestrationV2ProviderThread) =>
        runtime.resumeThread({
          providerThread: thread,
          modelSelection: selection("small"),
          runtimePolicy,
        });

      yield* resume(savedThread);
      yield* update({
        sessionId,
        update: { sessionUpdate: "usage_update", used: 900, size: 1_000 },
      });
      yield* resume(providerThread);
      const resumed = yield* resume({ ...savedThread, contextUsage: saved });
      assert.deepEqual(resumed.contextUsage, saved);

      yield* resume(providerThread);
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread: savedThread,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 1,
          modelSelection: selection("small"),
        }),
      );
      assert.deepEqual(activeContextUsage(yield* untilTerminal()), saved);

      yield* resume(providerThread);
      yield* resume({ ...savedThread, contextUsage: saved });
      assert.deepEqual(yield* contextUsageAfterRename(sessionId), saved);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("drops a reading measured under another model when the selection changes", () =>
    Effect.gen(function* () {
      const contextWindow = (model: string) => (model === "small" ? 1_000 : 2_000);
      const {
        runtime,
        threadId,
        instanceId,
        runtimePolicy,
        selection,
        providerThread,
        update,
        contextUsageAfterRename,
        takeThrough,
        untilTerminal,
      } = yield* openContextUsageRuntime({
        name: "model-change",
        contextUsageFromSession: () => undefined,
        contextUsageFromSessionUpdate: ({ selection, notification }) =>
          notification.update.sessionUpdate !== "session_info_update" ||
          typeof notification.update._meta?.usage !== "boolean"
            ? undefined
            : notification.update._meta.usage
              ? {
                  usedTokens: 500,
                  maxTokens: contextWindow(selection.model),
                  compactsAutomatically: true,
                  autoCompactThreshold: contextWindow(selection.model) * 0.8,
                }
              : null,
      });
      const sessionId = providerThread.nativeThreadRef?.nativeId ?? "";
      const otherThread = withNativeSession(providerThread, "other-session");
      const drainReading = (usedTokens: number) =>
        takeThrough(
          (event) =>
            event.type === "provider_thread.updated" &&
            event.providerThread.contextUsage?.usedTokens === usedTokens,
        ).pipe(Effect.asVoid);
      const liveUsage = (id: string, usage: boolean) =>
        update({
          sessionId: id,
          update: { sessionUpdate: "session_info_update", _meta: { usage } },
        });
      const reading = liveUsage(sessionId, true).pipe(Effect.andThen(drainReading(500)));
      const usageUpdate = (id: string, used: number, size: number) =>
        update({ sessionId: id, update: { sessionUpdate: "usage_update", used, size } });
      const resume = (thread: OrchestrationV2ProviderThread, model: string) =>
        runtime.resumeThread({
          providerThread: thread,
          modelSelection: selection(model),
          runtimePolicy,
        });
      const turnOn = (
        model: string,
        ordinal: number,
        thread: OrchestrationV2ProviderThread = providerThread,
      ) =>
        DateTime.now.pipe(
          Effect.flatMap((now) =>
            runtime.startTurn(
              makeTurnInput({
                threadId,
                providerThread: thread,
                instanceId,
                runtimePolicy,
                now,
                ordinal,
                modelSelection: selection(model),
              }),
            ),
          ),
          Effect.andThen(untilTerminal()),
        );
      const threadUsages = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterEvent>) =>
        events.flatMap((event) =>
          event.type === "provider_thread.updated" ? [event.providerThread.contextUsage] : [],
        );

      // Under "small", then a load that names no model, then a turn on "large".
      yield* reading;
      yield* resume(otherThread, "small");
      const afterLoad = threadUsages(yield* turnOn("large", 1));
      assert.isNotEmpty(afterLoad);
      assert.isEmpty(afterLoad.filter((usage) => usage != null));

      // The same model change through resume, which also clears the remembered thread.
      yield* reading;
      yield* resume(otherThread, "large");
      const resumed = yield* resume(providerThread, "small");
      assert.isNull(resumed.contextUsage);
      assert.isNull(yield* contextUsageAfterRename(sessionId));

      // No load at all: the model changes on the active session.
      yield* reading;
      const switched = threadUsages(yield* turnOn("large", 2));
      assert.isNotEmpty(switched);
      assert.isEmpty(switched.filter((usage) => usage != null));

      // A first usage_update reading has no earlier record, but still belongs to its model.
      const usageThread = withNativeSession(providerThread, "usage-session");
      yield* resume(usageThread, "small");
      yield* usageUpdate("usage-session", 700, 1_000);
      const afterFirstReading = threadUsages(yield* turnOn("large", 3, usageThread));
      assert.isNotEmpty(afterFirstReading);
      assert.isEmpty(afterFirstReading.filter((usage) => usage != null));

      // Clearing leaves the record on "large", but the next reading is measured under "small".
      yield* liveUsage("usage-session", true);
      yield* drainReading(500);
      yield* liveUsage("usage-session", false);
      yield* resume(otherThread, "small");
      yield* resume(usageThread, "small");
      yield* usageUpdate("usage-session", 300, 1_000);
      yield* drainReading(300);
      const afterNewerReading = threadUsages(yield* turnOn("small", 4, usageThread));
      assert.deepEqual(afterNewerReading[0], { usedTokens: 300, maxTokens: 1_000 });

      // Another session is active, so the old "small" record can't vouch for this reading.
      yield* resume(otherThread, "small");
      yield* usageUpdate("usage-session", 400, 1_000);
      yield* drainReading(400);
      const afterUnattributed = threadUsages(yield* turnOn("small", 5, usageThread));
      assert.isNotEmpty(afterUnattributed);
      assert.isEmpty(afterUnattributed.filter((usage) => usage != null));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("publishes a live reading that arrives while a turn is starting", () =>
    Effect.gen(function* () {
      let settled = false;
      let liveReading: Fiber.Fiber<void> | undefined;
      const {
        runtime,
        threadId,
        instanceId,
        runtimePolicy,
        selection,
        providerThread,
        update,
        untilTerminal,
      } = yield* openContextUsageRuntime({
        name: "turn-start-reading",
        initialNativeThreadId: "persisted-session",
        contextUsageFromSession: () => {
          settled = true;
          return { usedTokens: 100, maxTokens: 1_000 };
        },
        contextUsageFromSessionUpdate: ({ notification }) =>
          notification.update.sessionUpdate === "session_info_update" &&
          notification.update._meta?.usage === true
            ? { usedTokens: 500, maxTokens: 1_000 }
            : undefined,
      });
      const services = yield* Effect.context<never>();
      const startingThread: OrchestrationV2ProviderThread = {
        ...providerThread,
        get nativeMetadata() {
          if (settled && liveReading === undefined) {
            // oxlint-disable-next-line t3code/no-manual-effect-runtime-in-tests -- Turn start reads this between settling usage and publishing, where nothing yields; only a synchronous fork lands there.
            liveReading = Effect.runForkWith(services)(
              update({
                sessionId: "persisted-session",
                update: { sessionUpdate: "session_info_update", _meta: { usage: true } },
              }).pipe(Effect.orDie),
            );
          }
          return null;
        },
      };
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread: startingThread,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 1,
          modelSelection: selection("small"),
        }),
      );
      const events = yield* untilTerminal();
      assert.isDefined(liveReading);
      yield* Fiber.join(liveReading!);
      const usages = events.flatMap((event) =>
        event.type === "provider_thread.updated" ? [event.providerThread.contextUsage] : [],
      );
      assert.deepEqual(usages.at(-1), { usedTokens: 500, maxTokens: 1_000 });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "keeps a live clear that arrives before the load settles, across later resumes and turns",
    () =>
      Effect.gen(function* () {
        const {
          runtime,
          threadId,
          instanceId,
          runtimePolicy,
          selection,
          providerThread,
          update,
          untilTerminal,
        } = yield* openContextUsageRuntime({
          name: "live-clear-before-settle",
          initialNativeThreadId: "persisted-session",
          contextUsageFromSession: () => ({ usedTokens: 100, maxTokens: 1_000 }),
          contextUsageFromSessionUpdate: ({ notification }) =>
            notification.update.sessionUpdate === "session_info_update" &&
            notification.update._meta?.clear === true
              ? null
              : undefined,
        });
        yield* update({
          sessionId: "persisted-session",
          update: { sessionUpdate: "session_info_update", _meta: { clear: true } },
        });
        const staleThread = {
          ...providerThread,
          contextUsage: { usedTokens: 50, maxTokens: 1_000 },
        };
        const resume = () =>
          runtime.resumeThread({
            providerThread: staleThread,
            modelSelection: selection("small"),
            runtimePolicy,
          });
        assert.isNull((yield* resume()).contextUsage);
        assert.isNull((yield* resume()).contextUsage);
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread: staleThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 1,
            modelSelection: selection("small"),
          }),
        );
        assert.isNull(activeContextUsage(yield* untilTerminal()));
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps a cleared reading when a later load of the session reports nothing", () =>
    Effect.gen(function* () {
      const { runtime, runtimePolicy, selection, providerThread, update } =
        yield* openContextUsageRuntime({
          name: "clear-then-silent-load",
          contextUsageFromSession: () => undefined,
          contextUsageFromSessionUpdate: ({ notification }) =>
            notification.update.sessionUpdate === "session_info_update" &&
            notification.update._meta?.clear === true
              ? null
              : undefined,
        });
      const sessionId = "cleared-session";
      const clearedThread = withNativeSession(providerThread, sessionId);
      const resume = (thread: OrchestrationV2ProviderThread) =>
        runtime.resumeThread({
          providerThread: thread,
          modelSelection: selection("small"),
          runtimePolicy,
        });

      yield* resume(clearedThread);
      yield* update({
        sessionId,
        update: { sessionUpdate: "session_info_update", _meta: { clear: true } },
      });
      yield* resume(withNativeSession(providerThread, "other-session"));
      const resumed = yield* resume({
        ...clearedThread,
        contextUsage: { usedTokens: 900, maxTokens: 1_000 },
      });
      assert.isNull(resumed.contextUsage);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "lets a newer usage update outrank an earlier live reading before the load settles",
    () =>
      Effect.gen(function* () {
        const { runtime, runtimePolicy, selection, providerThread, update } =
          yield* openContextUsageRuntime({
            name: "usage-after-live-before-settle",
            initialNativeThreadId: "persisted-session",
            contextUsageFromSession: () => ({ usedTokens: 100, maxTokens: 1_000 }),
            contextUsageFromSessionUpdate: ({ notification }) =>
              notification.update.sessionUpdate === "session_info_update" &&
              notification.update._meta?.clear === true
                ? null
                : undefined,
          });
        yield* update({
          sessionId: "persisted-session",
          update: { sessionUpdate: "session_info_update", _meta: { clear: true } },
        });
        yield* update({
          sessionId: "persisted-session",
          update: { sessionUpdate: "usage_update", used: 700, size: 1_000 },
        });
        const resumed = yield* runtime.resumeThread({
          providerThread,
          modelSelection: selection("small"),
          runtimePolicy,
        });
        assert.deepEqual(resumed.contextUsage, { usedTokens: 700, maxTokens: 1_000 });
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("looks up each stdio MCP command once per session open, not for terminal env", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-mcp-paths");
      const threadId = ThreadId.make("thread-acp-mcp-paths");
      const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
      yield* mcpSessions.set({
        environmentId: EnvironmentId.make("env-acp-mcp-paths"),
        threadId,
        providerSessionId: "mcp-session-acp-mcp-paths",
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer paths-token",
        browserToolsAvailable: true,
        tools: {
          servers: [
            {
              name: McpServerName.make("srv-1"),
              transport: { type: "stdio", command: "srv1-bin", args: [], env: [] },
            },
            {
              name: McpServerName.make("srv-missing"),
              transport: { type: "stdio", command: "missing-bin", args: [], env: [] },
            },
          ],
          disabledSkills: [],
          fingerprint: "two-stdio-servers",
        },
      });
      let lookups = 0;
      const opened = yield* openAcpHarness({
        instanceId,
        threadId,
        clientTerminals: {},
      }).pipe(
        Effect.provideService(SpawnExecutableResolution, (command) => {
          lookups += 1;
          return command === "missing-bin" ? undefined : `/resolved/${command}`;
        }),
      );

      assert.equal(lookups, 2);
      assert.deepEqual(
        opened.runtimeInputs[0]?.mcpServers?.flatMap((server) =>
          "command" in server && server.name !== "t3-code" ? [server.command] : [],
        ),
        ["/resolved/srv1-bin", "missing-bin"],
      );
      const controller = opened.controller();
      const terminal = yield* controller.createTerminal({
        sessionId: SESSION_ID,
        command: process.execPath,
        args: [
          "-e",
          "process.stdout.write(`${process.env.T3CODE_THREAD_ID}|${process.env.T3_ACP_MCP_AUTHORIZATION}`)",
        ],
      });
      yield* controller.terminalWaitForExit({
        sessionId: SESSION_ID,
        terminalId: terminal.terminalId,
      });
      assert.equal(
        (yield* controller.terminalOutput({
          sessionId: SESSION_ID,
          terminalId: terminal.terminalId,
        })).output,
        `${threadId}|Bearer paths-token`,
      );
    }).pipe(Effect.provide(layerTest)),
  );
});
