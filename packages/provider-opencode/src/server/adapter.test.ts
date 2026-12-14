// oxlint-disable-next-line effecttsgo/node-builtin-import -- Exercise HTTP authentication with the real SDK.
import * as NodeHttp from "node:http";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as OpenCodeServerLedger from "./OpenCodeServerLedger.ts";
import { assert, describe, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import type { OpencodeClient, ToolPart } from "@opencode-ai/sdk/v2";
import { toolOutputImages } from "@t3tools/shared/toolOutput";
import {
  CheckpointId,
  EnvironmentId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  MessageId,
  ThreadId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type ProviderOptionSelection,
} from "@t3tools/contracts";
import { OpenCodeSettings } from "../settings.ts";
import * as Effect from "effect/Effect";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as Fiber from "effect/Fiber";
import * as Ref from "effect/Ref";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import type * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  EMPTY_MCP_PROVIDER_SESSION_TOOLS,
  type McpProviderSessionTools,
} from "@t3tools/provider-core/server/mcpSession";

import {
  advanceOpenCodePromptAdmission,
  openCodeBoundaryAfterProviderTurn,
  openCodeChildPermissionRules,
  openCodePermissionRules,
  makeOpenCodeProtocolLogger,
  makeOpenCodeAdapterV2,
  OPENCODE_PROVIDER,
} from "./adapter.ts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

const encodeUnknownJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeOpenCodeSettings = Schema.decodeEffect(OpenCodeSettings);
const OPEN_CODE_TEST_SETTINGS = Schema.decodeSync(OpenCodeSettings)({
  serverUrl: "http://test.invalid",
});

function promiseGate<A>() {
  let resolve!: (value: A) => void;
  const promise = new Promise<A>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function asyncEventStream() {
  const values: Array<{ value: unknown; handled: ReturnType<typeof promiseGate<void>> }> = [];
  const waiters: Array<(value: IteratorResult<unknown>) => void> = [];
  let previousHandled: ReturnType<typeof promiseGate<void>> | undefined;
  let closed = false;
  return {
    close() {
      closed = true;
      for (const waiter of waiters.splice(0)) waiter({ done: true, value: undefined });
    },
    push(value: unknown) {
      const handled = promiseGate<void>();
      const waiter = waiters.shift();
      if (waiter) {
        previousHandled = handled;
        waiter({ done: false, value });
      } else values.push({ value, handled });
      return handled.promise;
    },
    stream: {
      [Symbol.asyncIterator]() {
        return {
          next: () => {
            previousHandled?.resolve();
            if (closed) return Promise.resolve({ done: true as const, value: undefined });
            const entry = values.shift();
            if (entry !== undefined) {
              previousHandled = entry.handled;
              return Promise.resolve({ done: false as const, value: entry.value });
            }
            return new Promise<IteratorResult<unknown>>((resolve) => waiters.push(resolve));
          },
        };
      },
    },
  };
}

const OPENCODE_TEST_SETTINGS = Schema.decodeSync(OpenCodeSettings)({});

const layerSession = Layer.merge(IdAllocator.layer, McpProviderSessions.layer).pipe(
  Layer.provide(NodeCrypto.layerSecureRandom),
);

function runtimePolicy(
  runtimeMode: ProviderAdapter.ProviderAdapterV2RuntimePolicy["runtimeMode"],
  override: Partial<ProviderAdapter.ProviderAdapterV2RuntimePolicy> = {},
): ProviderAdapter.ProviderAdapterV2RuntimePolicy {
  return ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode,
    interactionMode: "default",
    cwd: null,
    ...override,
  });
}

function permissionAction(rules: ReturnType<typeof openCodePermissionRules>, permission: string) {
  return rules.findLast((rule) => rule.permission === "*" || rule.permission === permission)
    ?.action;
}

function skillAction(rules: ReturnType<typeof openCodePermissionRules>, skill: string) {
  return rules.findLast(
    (rule) =>
      (rule.permission === "*" || rule.permission === "skill") &&
      (rule.pattern === "*" || rule.pattern === skill),
  )?.action;
}

const setUserTools = Effect.fn("setUserTools")(function* (
  threadId: ThreadId,
  tools: Partial<McpProviderSessionTools>,
) {
  const sessions = yield* McpProviderSessions.McpProviderSessions;
  yield* sessions.set({
    environmentId: EnvironmentId.make("environment-opencode-test"),
    threadId,
    providerSessionId: `mcp-${threadId}`,
    providerInstanceId: ProviderInstanceId.make("opencode-test"),
    endpoint: "http://t3.invalid/mcp",
    authorizationHeader: "Bearer test",
    browserToolsAvailable: false,
    tools: { ...EMPTY_MCP_PROVIDER_SESSION_TOOLS, ...tools },
  });
});

function providerTurn(input: {
  readonly id: string;
  readonly ordinal: number;
  readonly nativeId: string | null;
}): OrchestrationV2ProviderTurn {
  return {
    id: ProviderTurnId.make(input.id),
    providerThreadId: ProviderThreadId.make("provider-thread:opencode-test"),
    nodeId: NodeId.make(`node:${input.id}`),
    runAttemptId: null,
    nativeTurnRef:
      input.nativeId === null
        ? null
        : { driver: OPENCODE_PROVIDER, nativeId: input.nativeId, strength: "weak" },
    ordinal: input.ordinal,
    status: "completed",
    startedAt: null,
    completedAt: null,
  };
}

// Turns reach orchestration only as `provider_turn.updated` events, so tests read them there.
function trackProviderTurns(
  runtime: Pick<ProviderAdapter.ProviderAdapterV2SessionRuntime, "events">,
) {
  const turns = new Map<string, OrchestrationV2ProviderTurn>();
  const events = runtime.events.pipe(
    Stream.tap((event) =>
      Effect.sync(() => {
        if (event.type === "provider_turn.updated") {
          turns.set(event.providerTurn.id, event.providerTurn);
        }
      }),
    ),
  );
  const awaitTurns = Effect.fnUntraced(function* (
    predicate: (turns: ReadonlyArray<OrchestrationV2ProviderTurn>) => boolean,
  ) {
    const seen = () => [...turns.values()];
    if (!predicate(seen())) {
      yield* events.pipe(
        Stream.takeUntil(() => predicate(seen())),
        Stream.runDrain,
      );
    }
    return seen();
  });
  const awaitLatestTurn = (
    predicate: (turn: OrchestrationV2ProviderTurn) => boolean = () => true,
  ) =>
    awaitTurns((seen) => seen.length > 0 && predicate(seen.at(-1)!)).pipe(
      Effect.map((seen) => seen.at(-1)!),
    );
  return { events, awaitTurns, awaitLatestTurn };
}

const makeOpenCodeRuntimeHarness = Effect.fn("makeOpenCodeRuntimeHarness")(function* (
  suffix: string,
  nativeSessionId: string,
  client: object,
  host: Partial<ProviderHost.ProviderHost["Service"]> = {},
  turnSettings: {
    readonly model?: string;
    readonly exitCode?: Effect.Effect<number>;
    readonly options?: ReadonlyArray<ProviderOptionSelection>;
    readonly interactionMode?: ProviderAdapter.ProviderAdapterV2RuntimePolicy["interactionMode"];
    readonly external?: boolean;
    readonly attachments?: ProviderAdapter.ProviderAdapterV2TurnInput["message"]["attachments"];
    readonly backgroundCompaction?: boolean | Effect.Effect<boolean>;
  } = {},
) {
  const instanceId = ProviderInstanceId.make(`opencode-${suffix}`);
  const threadId = ThreadId.make(`thread-opencode-${suffix}`);
  const modelSelection = {
    instanceId,
    model: turnSettings.model ?? "anthropic/claude-sonnet",
    options: turnSettings.options ?? [],
  };
  const policy = runtimePolicy("full-access", {
    cwd: "/workspace",
    interactionMode: turnSettings.interactionMode ?? "default",
  });
  const adapter = yield* makeOpenCodeAdapterV2({
    instanceId,
    settings: OPEN_CODE_TEST_SETTINGS,
    environment: {},
  }).pipe(
    Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
      connectToOpenCodeServer: () =>
        Effect.succeed({
          url: "http://test.invalid",
          version: "1.14.19",
          external: turnSettings.external ?? turnSettings.exitCode === undefined,
          exitCode: turnSettings.exitCode ?? null,
        }),
      createOpenCodeSdkClient: () => client,
    } as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"]),
    Effect.provideService(ProviderHost.ProviderHost, {
      paths: { cwd: "/workspace" },
      resolveAttachmentPath: () => null,
      compatibility: () => Effect.undefined,
      ...host,
    } as unknown as ProviderHost.ProviderHost["Service"]),
    Effect.provide(NodeServices.layer),
  );
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make(`session-opencode-${suffix}`),
    modelSelection,
    runtimePolicy: policy,
    backgroundCompaction: Effect.isEffect(turnSettings.backgroundCompaction)
      ? turnSettings.backgroundCompaction
      : Effect.succeed(turnSettings.backgroundCompaction ?? false),
  });
  const providerThread = yield* runtime.ensureThread({
    threadId,
    modelSelection,
    runtimePolicy: policy,
  });
  const now = yield* DateTime.now;
  const startTurn = (
    text = "hello",
    startProviderThread: OrchestrationV2ProviderThread = providerThread,
    turnPolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy = policy,
    resume = false,
    turnKey = suffix,
    continuation?: { model?: string },
  ) =>
    runtime.startTurn({
      appThread: {
        id: threadId,
        projectId: ProjectId.make(`project-opencode-${suffix}`),
        title: suffix,
        providerInstanceId: modelSelection.instanceId,
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: policy.interactionMode,
        branch: null,
        worktreePath: null,
        activeProviderThreadId: providerThread.id,
        lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
        forkedFrom: null,
        createdBy: "user",
        creationSource: "web",
        createdAt: now,
        updatedAt: now,
        archivedAt: null,
        settledOverride: null,
        settledAt: null,
        lastVisitedAt: null,
        deletedAt: null,
      },
      threadId,
      runId: RunId.make(`run-opencode-${turnKey}`),
      runOrdinal: 1,
      providerTurnOrdinal: 1,
      attemptId: RunAttemptId.make(`attempt-opencode-${turnKey}`),
      rootNodeId: NodeId.make(`node-opencode-${turnKey}`),
      providerThread: startProviderThread,
      ...(resume ? { resume: true as const } : {}),
      message: {
        createdBy: continuation === undefined ? "user" : "agent",
        creationSource: continuation === undefined ? "web" : "provider",
        messageId: MessageId.make(`message-opencode-${turnKey}`),
        text,
        attachments: turnSettings.attachments ?? [],
      },
      modelSelection: { ...modelSelection, model: continuation?.model ?? modelSelection.model },
      runtimePolicy: turnPolicy,
    });
  return {
    ...trackProviderTurns(runtime),
    modelSelection,
    nativeSessionId,
    now,
    policy,
    providerThread,
    runId: RunId.make(`run-opencode-${suffix}`),
    runtime,
    startTurn,
    threadId,
  };
});

const NATIVE_MODEL = { providerID: "anthropic", modelID: "claude-sonnet" };

function nativeUser(id: string, text: string, model = NATIVE_MODEL) {
  return {
    info: { id, role: "user", time: { created: 1 }, agent: "build", model },
    parts: [{ type: "text", text }],
  };
}

function nativeAssistant(
  id: string,
  parts: ReadonlyArray<Record<string, unknown>>,
  info: Record<string, unknown> = {},
) {
  return { info: { id, role: "assistant", time: { created: 1, completed: 2 }, ...info }, parts };
}

function compactedCopy(prefix: string, copied: number, keptFrom?: number) {
  return [
    ...BACKGROUND_COMPACTION_SOURCE.slice(0, copied).map(({ info, parts }, index) => ({
      info: { ...info, id: `${prefix}-${index}` },
      parts,
    })),
    {
      info: { id: `${prefix}-compaction`, role: "user", time: { created: 3 }, agent: "build" },
      parts: [
        {
          type: "compaction",
          auto: false,
          ...(keptFrom === undefined ? {} : { tail_start_id: `${prefix}-${keptFrom}` }),
        },
      ],
    },
    nativeAssistant(`${prefix}-summary`, [{ type: "text", text: "summary" }], {
      summary: true,
      finish: "stop",
      tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
    }),
  ];
}

// Source with a completed step at msg-4; what follows it is the tail.
const BACKGROUND_COMPACTION_SOURCE = [
  nativeUser("msg-1", "remember the code"),
  nativeAssistant("msg-2", [
    { type: "text", text: "ok" },
    { type: "file", mime: "image/png", url: "data:image/png;base64,AAAA" },
  ]),
  nativeUser("msg-3", "run the tests"),
  nativeAssistant("msg-4", [{ type: "text", text: "running them" }]),
];

const makeBackgroundCompactionHarness = Effect.fn("makeBackgroundCompactionHarness")(function* (
  suffix: string,
  fixture: {
    readonly source: ReadonlyArray<unknown>;
    readonly copy: ReadonlyArray<unknown>;
    readonly sourceRevert?: boolean;
    readonly copyHasChild?: boolean;
    readonly duringTurn?: boolean;
    readonly onPrompt?: (
      events: ReturnType<typeof asyncEventStream>,
      part: { text: string; metadata?: unknown },
    ) => Promise<unknown>;
    readonly limit?: { readonly context: number; readonly output: number } | null;
  },
) {
  const sourceId = `bg-${suffix}`;
  const copyId = `bg-${suffix}-copy`;
  const calls = {
    fork: [] as Array<unknown>,
    summarize: [] as Array<unknown>,
    prompt: [] as Array<{ readonly sessionID: string; readonly [key: string]: unknown }>,
    promptAsync: [] as Array<{ readonly sessionID: string }>,
    abort: 0,
  };
  const sessions = new Map<string, ReadonlyArray<unknown>>([
    [sourceId, fixture.duringTurn ? fixture.source : BACKGROUND_COMPACTION_SOURCE],
    [copyId, fixture.copy.slice(0, -2)],
  ]);
  const nativeEvents = asyncEventStream();
  const harness = yield* makeOpenCodeRuntimeHarness(
    suffix,
    sourceId,
    {
      event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
      config: { get: async () => ({ data: {} }) },
      provider: {
        list: async () => ({
          data: {
            all: [
              {
                id: NATIVE_MODEL.providerID,
                models: {
                  [NATIVE_MODEL.modelID]: {
                    limit:
                      fixture.limit === null
                        ? undefined
                        : (fixture.limit ?? { context: 200_000, output: 32_000 }),
                  },
                },
              },
            ],
          },
        }),
      },
      session: {
        create: async () => ({ data: { id: sourceId, time: { created: 1, updated: 1 } } }),
        get: async ({ sessionID }: { sessionID: string }) => ({
          data: {
            id: sessionID,
            time: { created: 1, updated: 1 },
            ...(sessionID === sourceId && calls.summarize.length > 0 && fixture.sourceRevert
              ? { revert: { messageID: "msg-3" } }
              : {}),
          },
        }),
        update: async () => ({ data: {} }),
        messages: async ({ sessionID }: { sessionID: string }) => ({
          data: sessions.get(sessionID) ?? [],
        }),
        // The first fork is the compaction copy; later ones copy what precedes messageID.
        fork: async (input: { readonly sessionID: string; readonly messageID?: string }) => {
          calls.fork.push(input);
          if (calls.summarize.length === 0) {
            return { data: { id: copyId, time: { created: 1, updated: 1 } } };
          }
          const id = `${sourceId}-fork-${calls.fork.length}`;
          const messages = (sessions.get(input.sessionID) ?? []) as ReadonlyArray<{
            readonly info: { readonly id: string };
          }>;
          const end = messages.findIndex((message) => message.info.id === input.messageID);
          const retained = end < 0 ? messages : messages.slice(0, end);
          sessions.set(
            id,
            retained.map((message, i) => ({
              ...message,
              info: { ...message.info, id: `${id}-msg-${i}` },
            })),
          );
          return { data: { id, time: { created: 1, updated: 1 } } };
        },
        delete: async ({ sessionID }: { sessionID: string }) => ({
          data: sessions.delete(sessionID),
        }),
        summarize: async (input: unknown) => {
          calls.summarize.push(input);
          sessions.set(copyId, fixture.copy);
          return { data: true };
        },
        prompt: async (input: {
          readonly sessionID: string;
          readonly messageID: string;
          readonly parts: ReadonlyArray<{ text: string; metadata?: unknown }>;
        }) => {
          calls.prompt.push(input);
          await fixture.onPrompt?.(nativeEvents, input.parts[0]!);
          sessions.set(input.sessionID, [
            ...(sessions.get(input.sessionID) ?? []),
            {
              info: { id: input.messageID, role: "user", time: { created: 4 } },
              parts: input.parts,
            },
          ]);
          return { data: {} };
        },
        promptAsync: async (input: { readonly sessionID: string }) => {
          calls.promptAsync.push(input);
          return { data: true };
        },
        abort: async () => {
          calls.abort += 1;
          return { data: true };
        },
        children: async ({ sessionID }: { sessionID: string }) => ({
          data: sessionID === copyId && fixture.copyHasChild ? [{ id: "child" }] : [],
        }),
      },
    },
    {},
    { backgroundCompaction: true },
  );

  if (fixture.duringTurn) yield* harness.startTurn("run the tests");
  const prepared = yield* harness.runtime.prepareCompaction!({
    providerThread: harness.providerThread,
    modelSelection: harness.modelSelection,
  });
  sessions.set(sourceId, fixture.source);
  if (!fixture.duringTurn) calls.fork.length = 0;
  return { ...harness, calls, copyId, nativeEvents, prepared, sessions, sourceId };
});

describe("OpenCodeAdapterV2", () => {
  it.effect.each([
    ["empty", "prompt"],
    ["unsupported", "command"],
    ["supported", "command"],
    ["unknown", "prompt"],
    ["failure", "prompt"],
    ["unset", "prompt"],
    ["unset", "resume"],
  ] as const)("normalizes reasoning variants for %s inventory at %s dispatch", ([kind, request]) =>
    Effect.gen(function* () {
      const suffix = `variant-${kind}-${request}`;
      const nativeEvents = asyncEventStream();
      const inputs: Array<Record<string, unknown>> = [];
      let inventoryCalls = 0;
      const receive = async (input: Record<string, unknown>) => {
        inputs.push(input);
        return { data: true };
      };
      const harness = yield* makeOpenCodeRuntimeHarness(
        suffix,
        suffix,
        {
          event: {
            subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
              options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
              return { stream: nativeEvents.stream };
            },
          },
          provider: {
            list: async () => {
              inventoryCalls++;
              if (kind === "failure") throw new Error("inventory unavailable");
              return {
                data: {
                  all: [
                    {
                      id: "opencode",
                      models:
                        kind === "unknown"
                          ? {}
                          : {
                              "big-pickle": {
                                id: "big-pickle",
                                variants:
                                  kind === "supported"
                                    ? { medium: {} }
                                    : kind === "unsupported"
                                      ? { high: {} }
                                      : {},
                              },
                            },
                    },
                  ],
                },
              };
            },
          },
          command: { list: async () => ({ data: [{ name: "review" }] }) },
          session: {
            create: async () => ({ data: { id: suffix, time: { created: 1, updated: 1 } } }),
            promptAsync: receive,
            command: receive,
          },
        },
        {},
        {
          model: "opencode/big-pickle",
          options: [
            ...(kind === "unset" ? [] : [{ id: "variant", value: "medium" }]),
            { id: "agent", value: "plan" },
          ],
        },
      );
      yield* harness.startTurn(
        request === "command" ? "/review staged changes" : request === "resume" ? "" : "hello",
        harness.providerThread,
        harness.policy,
        request === "resume",
      );
      assert.equal(inputs.length, 1);
      const payload = inputs[0]!;
      assert.equal(payload.agent, "plan");
      if (request === "resume") assert.deepEqual(payload.parts, []);
      if (kind === "supported" || kind === "unknown" || kind === "failure") {
        assert.equal(payload.variant, "medium");
      } else {
        assert.equal(Object.hasOwn(payload, "variant"), false);
      }
      if (kind === "unset") assert.equal(inventoryCalls, 0);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    {
      message: "provider says no",
      statusCode: 503,
      responseBody: "<title>Unavailable</title>",
      expected: "provider says no",
    },
    {
      message: "<none>",
      statusCode: 503,
      responseBody: "<title>https://user:secret@example.com/error?token=secret</title>",
      expected: "https://example.com/error (HTTP 503).",
    },
  ])("reports readable and sanitized session and turn failures: $expected", (sample) =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const harness = yield* makeOpenCodeRuntimeHarness("provider-error", "root", {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          promptAsync: async () => ({ data: true }),
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
      });
      yield* harness.startTurn();
      const received = yield* harness.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.error",
          properties: { sessionID: "root", error: { name: "APIError", data: sample } },
        }),
      );
      const events = yield* Fiber.join(received);
      const session = events.findLast((event) => event.type === "provider_session.updated");
      const terminal = events.findLast((event) => event.type === "turn.terminal");
      // Cue wraps the provider's words in its plain-language sentence.
      const expected = `OpenCode reported an error: ${sample.expected.replace(/^./u, (first) => first.toLowerCase()).replace(/\.$/u, "")}. Send the message again.`;
      assert.strictEqual(session?.providerSession.lastError, expected);
      assert.strictEqual(terminal?.failure?.message, expected);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps the first line's indentation of a multi-line prompt", () =>
    Effect.gen(function* () {
      const fragment = '    if ready:\n        print("go")';
      const sent: unknown[] = [];
      const harness = yield* makeOpenCodeRuntimeHarness("prompt-indentation", "root", {
        event: { subscribe: async () => ({ stream: asyncEventStream().stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          promptAsync: async (input: { parts: unknown }) => {
            sent.push(input.parts);
            return { data: true };
          },
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
      });
      yield* harness.startTurn(`\n${fragment}\n`);
      assert.deepEqual(sent, [[{ type: "text", text: fragment }]]);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("classifies APIError 429 as a usage limit", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const harness = yield* makeOpenCodeRuntimeHarness("usage-limit", "root", {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          promptAsync: async () => ({ data: true }),
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
      });
      yield* harness.startTurn();
      const received = yield* harness.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.error",
          properties: {
            sessionID: "root",
            error: {
              name: "APIError",
              data: {
                message: "Provider rejected request",
                statusCode: 429,
                isRetryable: true,
              },
            },
          },
        }),
      );
      const terminal = (yield* Fiber.join(received)).find(
        (event) => event.type === "turn.terminal",
      );
      assert.equal(terminal?.status, "failed");
      assert.equal(terminal?.failure?.class, "usage_limit");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each(["busy", "output"] as const)(
    "shows OpenCode's retry while it waits, and settles it on the next %s",
    (recovery) =>
      Effect.gen(function* () {
        const nativeEvents = asyncEventStream();
        let promptId = "";
        const harness = yield* makeOpenCodeRuntimeHarness("retry", "root", {
          event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
          session: {
            create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            promptAsync: async (input: { messageID: string }) => {
              promptId = input.messageID;
              return { data: true };
            },
            abort: async () => ({ data: true }),
            children: async () => ({ data: [] }),
          },
        });
        yield* harness.startTurn();
        const received = yield* harness.runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        const push = (event: unknown) => Effect.promise(() => nativeEvents.push(event));
        yield* push({
          type: "message.updated",
          properties: {
            sessionID: "root",
            info: { id: promptId, role: "user", time: { created: 1 } },
          },
        });
        yield* push({
          type: "session.status",
          properties: { sessionID: "root", status: { type: "busy" } },
        });
        yield* push({
          type: "session.status",
          properties: {
            sessionID: "root",
            status: {
              type: "retry",
              attempt: 2,
              message: "Provider is overloaded",
              next: now + 4_000,
            },
          },
        });
        if (recovery === "busy")
          yield* push({
            type: "session.status",
            properties: { sessionID: "root", status: { type: "busy" } },
          });
        const answer = {
          id: "msg_answer",
          sessionID: "root",
          role: "assistant",
          parentID: promptId,
          time: { created: 2 },
        };
        yield* push({ type: "message.updated", properties: { sessionID: "root", info: answer } });
        yield* push({
          type: "message.part.updated",
          properties: {
            sessionID: "root",
            part: {
              id: "prt_answer",
              sessionID: "root",
              messageID: "msg_answer",
              type: "text",
              text: "Recovered answer",
              time: { start: 2 },
            },
          },
        });
        yield* push({
          type: "message.updated",
          properties: {
            sessionID: "root",
            info: { ...answer, time: { created: 2, completed: 3 } },
          },
        });
        yield* push({
          type: "session.status",
          properties: { sessionID: "root", status: { type: "idle" } },
        });

        const events = Array.from(yield* Fiber.join(received));
        const retries = events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "error"
            ? [event.turnItem]
            : [],
        );
        assert.deepEqual(
          retries.map((item) => item.status),
          ["running", "completed"],
        );
        // The row settles once OpenCode works again, not when the turn ends.
        const settledAt = events.findIndex(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "error" &&
            event.turnItem.status === "completed",
        );
        const answeredAt = events.findIndex(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
        );
        assert.isAbove(answeredAt, -1);
        assert.isBelow(settledAt, answeredAt);
        assert.deepEqual(retries[0]?.retry, { attempt: 2, maxAttempts: null, retryDelayMs: 4_000 });
        assert.equal(retries[0]?.failure.message, "Provider is overloaded.");
        assert.equal(events.find((event) => event.type === "turn.terminal")?.status, "completed");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("ends the turn with a usage limit when OpenCode's free limit is reached", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const aborted: string[] = [];
      let promptId = "";
      const harness = yield* makeOpenCodeRuntimeHarness("free-limit", "root", {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          promptAsync: async (input: { messageID: string }) => {
            promptId = input.messageID;
            return { data: true };
          },
          abort: async (input: { sessionID: string }) => {
            aborted.push(input.sessionID);
            await nativeEvents.push({
              type: "session.status",
              properties: { sessionID: "root", status: { type: "idle" } },
            });
            return { data: true };
          },
          children: async () => ({ data: [] }),
        },
      });
      yield* harness.startTurn();
      const received = yield* harness.runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const next = DateTime.toEpochMillis(yield* DateTime.now) + 10 * 60 * 60 * 1_000;
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.updated",
          properties: {
            sessionID: "root",
            info: { id: promptId, role: "user", time: { created: 1 } },
          },
        }),
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.status",
          properties: {
            sessionID: "root",
            status: {
              type: "retry",
              attempt: 1,
              message: "Free usage exceeded, subscribe to Go",
              action: {
                reason: "free_tier_limit",
                provider: "opencode",
                title: "Free limit reached",
                message: "Subscribe to OpenCode Go to keep going.",
                label: "Subscribe",
                link: "https://opencode.ai/go",
              },
              next,
            },
          },
        }),
      );

      const terminal = Array.from(yield* Fiber.join(received)).find(
        (event) => event.type === "turn.terminal",
      );
      // OpenCode would otherwise retry hours later, unasked.
      assert.deepEqual(aborted, ["root"]);
      assert.equal(terminal?.status, "failed");
      assert.equal(terminal?.failure?.class, "usage_limit");
      assert.equal(terminal?.failure?.resetAt, DateTime.formatIso(DateTime.makeUnsafe(next)));
      assert.equal(
        terminal?.failure?.message,
        "OpenCode's free limit is reached. Switch to another provider to keep working now, or upgrade at https://opencode.ai/go.",
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("applies a changed runtime policy to the session on resume and turn start", () =>
    Effect.gen(function* () {
      const updates: Array<{ sessionID: string; permission: unknown }> = [];
      const fullAccess = runtimePolicy("full-access", { cwd: "/workspace" });
      const supervised = runtimePolicy("approval-required", { cwd: "/workspace" });
      const harness = yield* makeOpenCodeRuntimeHarness("policy-change", "root", {
        event: { subscribe: async () => ({ stream: asyncEventStream().stream }) },
        session: {
          create: async (input: { permission: unknown }) => ({
            data: {
              id: "root",
              permission: input.permission,
              time: { created: 1, updated: 1 },
            },
          }),
          get: async () => ({
            data: {
              id: "root",
              directory: "/workspace",
              permission: openCodePermissionRules(fullAccess),
              time: { created: 1, updated: 1 },
            },
          }),
          update: async (input: { sessionID: string; permission: unknown }) => {
            updates.push(input);
            return { data: { id: input.sessionID, time: { created: 1, updated: 2 } } };
          },
          promptAsync: async () => ({ data: true }),
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
      });

      yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        runtimePolicy: fullAccess,
      });
      assert.deepStrictEqual(updates, []);

      yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        runtimePolicy: supervised,
      });
      assert.deepStrictEqual(updates, [
        { sessionID: "root", permission: openCodePermissionRules(supervised) },
      ]);

      yield* harness.startTurn("hello", harness.providerThread, fullAccess);
      assert.deepStrictEqual(updates.slice(1), [
        { sessionID: "root", permission: openCodePermissionRules(fullAccess) },
      ]);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("prompts a session bound to the thread's cwd after a worktree handoff", () =>
    Effect.gen(function* () {
      // OpenCode 1.x runs a session in the directory it was created in and publishes its
      // events on that directory's /event stream, not the one the adapter subscribed to.
      const directories = new Map<string, string>();
      const prompted: string[] = [];
      let created = 0;
      const harness = yield* makeOpenCodeRuntimeHarness("worktree-handoff", "root", {
        event: { subscribe: async () => ({ stream: asyncEventStream().stream }) },
        session: {
          create: async () => {
            // The first session predates the handoff and lives in the repository root.
            const id = created++ === 0 ? "root" : `ses_worktree_${created}`;
            directories.set(id, id === "root" ? "/repo" : "/workspace");
            return {
              data: { id, directory: directories.get(id), time: { created: 1, updated: 1 } },
            };
          },
          get: async ({ sessionID }: { sessionID: string }) => ({
            data: {
              id: sessionID,
              directory: directories.get(sessionID),
              time: { created: 1, updated: 1 },
            },
          }),
          update: async (input: { sessionID: string }) => ({
            data: { id: input.sessionID, time: { created: 1, updated: 2 } },
          }),
          promptAsync: async ({ sessionID }: { sessionID: string }) => {
            prompted.push(sessionID);
            return { data: true };
          },
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
        path: { get: async () => ({ data: { directory: "/workspace" } }) },
        client: {
          post: async (input: {
            url: string;
            body: { sessionID: string; destination: { directory: string } };
          }) => {
            assert.equal(input.url, "/experimental/control-plane/move-session");
            directories.set(input.body.sessionID, input.body.destination.directory);
            return { data: undefined };
          },
        },
      });
      assert.equal(directories.get("root"), "/repo");

      const resumed = yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        runtimePolicy: harness.policy,
      });
      yield* harness.startTurn("continue in the worktree", resumed);

      assert.equal(prompted.length, 1);
      assert.equal(directories.get(prompted[0]!), harness.policy.cwd);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("resumes a child written before the marker within a raised policy", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const push = (event: unknown) => Effect.promise(() => nativeEvents.push(event));
      const fullAccess = runtimePolicy("full-access", { cwd: "/workspace" });
      const supervised = runtimePolicy("approval-required", { cwd: "/workspace" });
      const root = "ses_legacy_root";
      const child = "ses_legacy_child";
      const taskDeny = { permission: "task", pattern: "*", action: "deny" as const };
      // Written by a T3 without the marker while the thread was supervised; then T3 restarted.
      const nativePermissions = new Map<string, ReturnType<typeof openCodePermissionRules>>([
        [child, [...openCodePermissionRules(supervised), taskDeny]],
      ]);
      const harness = yield* makeOpenCodeRuntimeHarness("legacy-child", root, {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: root, time: { created: 1, updated: 1 } } }),
          get: async ({ sessionID }: { sessionID: string }) => ({
            data: {
              id: sessionID,
              directory: "/workspace",
              ...(sessionID === child ? { parentID: root } : {}),
              permission: nativePermissions.get(sessionID),
              time: { created: 1, updated: 1 },
            },
          }),
          // OpenCode appends the rules of an update to the session's stored rules.
          update: async (input: {
            sessionID: string;
            permission: ReturnType<typeof openCodePermissionRules>;
          }) => {
            nativePermissions.set(input.sessionID, [
              ...(nativePermissions.get(input.sessionID) ?? []),
              ...input.permission,
            ]);
            return { data: { id: input.sessionID, time: { created: 1, updated: 2 } } };
          },
          promptAsync: async () => ({ data: true }),
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
      });

      yield* harness.startTurn("hello", harness.providerThread, fullAccess);
      yield* push({
        type: "message.part.updated",
        properties: {
          sessionID: root,
          part: {
            id: "prt_task_resume",
            sessionID: root,
            messageID: "msg_root_assistant",
            type: "tool",
            tool: "task",
            callID: "call_task_resume",
            state: {
              status: "running",
              input: {
                description: "Explore",
                prompt: "continue",
                subagent_type: "general",
                task_id: child,
              },
              title: "Explore",
              metadata: { parentSessionId: root, sessionId: child },
              time: { start: 3 },
            },
          },
        },
      });
      yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        runtimePolicy: fullAccess,
      });
      const rules = nativePermissions.get(child)!;
      assert.equal(permissionAction(rules, "read"), "allow");
      assert.equal(permissionAction(rules, "bash"), "allow");
      assert.equal(permissionAction(rules, "task"), "deny");

      yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        runtimePolicy: supervised,
      });
      assert.equal(permissionAction(nativePermissions.get(child)!, "bash"), "ask");
      assert.equal(permissionAction(nativePermissions.get(child)!, "task"), "deny");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("applies a changed runtime policy to existing subagent sessions", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const push = (event: unknown) => Effect.promise(() => nativeEvents.push(event));
      const updates: Array<{
        sessionID: string;
        permission: ReturnType<typeof openCodePermissionRules>;
      }> = [];
      const fullAccess = runtimePolicy("full-access", { cwd: "/workspace" });
      const supervised = runtimePolicy("approval-required", { cwd: "/workspace" });
      const root = "ses_root";
      const child = "ses_child";
      const taskDeny = { permission: "task", pattern: "*", action: "deny" as const };
      // OpenCode copies the parent's denies, the skill switch among them, into a new child.
      const skillDeny = { permission: "skill", pattern: "grill-me", action: "deny" as const };
      const nativePermissions = new Map<string, (typeof updates)[number]["permission"]>([
        [root, openCodePermissionRules(fullAccess)],
        [child, [skillDeny, taskDeny]],
      ]);
      let failNextChildUpdate = false;
      const harness = yield* makeOpenCodeRuntimeHarness("child-policy-change", root, {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: root, time: { created: 1, updated: 1 } } }),
          get: async ({ sessionID }: { sessionID: string }) => ({
            data: {
              id: sessionID,
              directory: "/workspace",
              ...(sessionID === child ? { parentID: root } : {}),
              permission: nativePermissions.get(sessionID),
              time: { created: 1, updated: 1 },
            },
          }),
          update: async (input: (typeof updates)[number]) => {
            if (input.sessionID === child && failNextChildUpdate) {
              failNextChildUpdate = false;
              throw new Error("child update failed");
            }
            updates.push(input);
            nativePermissions.set(input.sessionID, input.permission);
            return { data: { id: input.sessionID, time: { created: 1, updated: 2 } } };
          },
          promptAsync: async () => ({ data: true }),
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
      });
      yield* setUserTools(harness.threadId, { disabledSkills: ["grill-me"] });

      yield* harness.startTurn("hello", harness.providerThread, fullAccess);
      yield* push({
        type: "message.part.updated",
        properties: {
          sessionID: root,
          part: {
            id: "prt_task",
            sessionID: root,
            messageID: "msg_root_assistant",
            type: "tool",
            tool: "task",
            callID: "call_task",
            state: {
              status: "running",
              input: { description: "Explore", prompt: "look around", subagent_type: "general" },
              title: "Explore",
              metadata: { parentSessionId: root, sessionId: child },
              time: { start: 3 },
            },
          },
        },
      });
      const childUpdates = () => updates.filter((update) => update.sessionID === child);
      assert.equal(permissionAction(childUpdates().at(-1)!.permission, "bash"), "allow");

      yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        runtimePolicy: supervised,
      });
      const childRules = childUpdates().at(-1)!.permission;
      assert.equal(childUpdates().length, 2);
      assert.equal(permissionAction(childRules, "bash"), "ask");
      assert.equal(permissionAction(childRules, "task"), "deny");
      assert.deepStrictEqual(
        childRules,
        openCodeChildPermissionRules(openCodePermissionRules(supervised, ["grill-me"]), [taskDeny]),
      );

      yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        runtimePolicy: fullAccess,
      });
      assert.equal(permissionAction(nativePermissions.get(child)!, "bash"), "allow");
      assert.equal(skillAction(nativePermissions.get(child)!, "grill-me"), "deny");

      failNextChildUpdate = true;
      const failed = yield* Effect.exit(
        harness.runtime.resumeThread({
          providerThread: harness.providerThread,
          runtimePolicy: supervised,
        }),
      );
      assert.isTrue(Exit.isFailure(failed));
      yield* harness.runtime.resumeThread({
        providerThread: harness.providerThread,
        runtimePolicy: supervised,
      });
      assert.equal(permissionAction(nativePermissions.get(child)!, "bash"), "ask");
      assert.equal(permissionAction(nativePermissions.get(child)!, "task"), "deny");
      assert.equal(skillAction(nativePermissions.get(child)!, "grill-me"), "deny");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("adds the user's MCP servers only to an OpenCode server T3 started", () =>
    Effect.gen(function* () {
      const register = Effect.fn("register")(function* (suffix: string, owned: boolean) {
        const added: string[] = [];
        yield* setUserTools(ThreadId.make(`thread-opencode-${suffix}`), {
          servers: [
            {
              name: "reports",
              transport: { type: "stdio", command: "reports-mcp", args: [], env: [] },
            },
          ],
        });
        yield* makeOpenCodeRuntimeHarness(
          suffix,
          "root",
          {
            event: { subscribe: async () => ({ stream: asyncEventStream().stream }) },
            session: {
              create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            },
            mcp: {
              add: async ({ name }: { name: string }) => {
                added.push(name);
                return { data: { [name]: { status: "connected" } } };
              },
            },
          },
          {},
          owned ? { exitCode: Effect.never } : {},
        );
        return added;
      });
      assert.deepEqual(yield* register("user-mcp-owned", true), ["t3-code", "reports"]);
      // Another thread in the same directory would reach a server added to a shared one.
      assert.deepEqual(yield* register("user-mcp-external", false), []);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each(["completed", "failed", "unavailable"] as const)(
    "normalizes OpenCode step usage for %s turns",
    (ending) =>
      Effect.gen(function* () {
        const nativeEvents = asyncEventStream();
        let promptId = "";
        const harness = yield* makeOpenCodeRuntimeHarness(`usage-${ending}`, "root", {
          event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
          provider: {
            list: async () => ({
              data: {
                all: [
                  {
                    id: "anthropic",
                    models: { "claude-sonnet": { limit: { context: 200_000, output: 8_000 } } },
                  },
                ],
              },
            }),
          },
          session: {
            create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            promptAsync: async (input: { messageID: string }) => {
              promptId = input.messageID;
              return { data: true };
            },
            abort: async () => ({ data: true }),
            children: async () => ({ data: [] }),
          },
        });
        yield* harness.startTurn();
        const received = yield* harness.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "message.updated",
            properties: {
              sessionID: "root",
              info: { id: promptId, role: "user", time: { created: 1 } },
            },
          }),
        );
        const step = (id: string, messageID = "assistant") => ({
          type: "message.part.updated",
          properties: {
            part: {
              type: "step-finish",
              id,
              sessionID: "root",
              messageID,
              reason: "stop",
              cost: 0.01,
              tokens: { input: 10, output: 5, reasoning: 2, cache: { read: 3, write: 4 } },
            },
          },
        });
        if (ending !== "unavailable") {
          yield* Effect.promise(() => nativeEvents.push(step("one")));
          yield* Effect.promise(() =>
            nativeEvents.push({
              type: "message.updated",
              properties: {
                sessionID: "root",
                info: {
                  id: "assistant",
                  role: "assistant",
                  time: { created: 1 },
                  parentID: promptId,
                },
              },
            }),
          );
          yield* Effect.promise(() => nativeEvents.push(step("one")));
          yield* Effect.promise(() => nativeEvents.push(step("two")));
          yield* Effect.promise(() =>
            nativeEvents.push({
              type: "message.part.removed",
              properties: { sessionID: "root", messageID: "assistant", partID: "one" },
            }),
          );
          yield* Effect.promise(() =>
            nativeEvents.push({
              type: "message.updated",
              properties: {
                sessionID: "root",
                info: {
                  id: "old-assistant",
                  role: "assistant",
                  time: { created: 1 },
                  parentID: "old-prompt",
                },
              },
            }),
          );
          yield* Effect.promise(() => nativeEvents.push(step("old", "old-assistant")));
        }
        if (ending === "failed") {
          yield* Effect.promise(() =>
            nativeEvents.push({
              type: "session.error",
              properties: {
                sessionID: "root",
                error: { name: "UnknownError", data: { message: "failed" } },
              },
            }),
          );
        } else {
          yield* Effect.promise(() =>
            nativeEvents.push({
              type: "session.status",
              properties: { sessionID: "root", status: { type: "busy" } },
            }),
          );
          yield* Effect.promise(() =>
            nativeEvents.push({
              type: "session.status",
              properties: { sessionID: "root", status: { type: "idle" } },
            }),
          );
        }
        const events = yield* Fiber.join(received);
        const completed = events.findLast((event) => event.type === "provider_turn.updated");
        assert.deepEqual(
          completed?.providerTurn.turnTokenUsage,
          ending === "unavailable"
            ? { usageStatus: "unavailable", usageScope: "main_agent", hasSubagents: false }
            : {
                usageStatus: ending === "completed" ? "complete" : "partial",
                usageScope: "main_agent",
                inputTokens: 34,
                cachedInputTokens: 6,
                cacheCreationTokens: 8,
                outputTokens: 14,
                reasoningTokens: 4,
                hasSubagents: false,
              },
        );
        // The thread's context window reads tokenUsage: the last step's context fill.
        if (ending === "completed") {
          assert.equal(completed?.providerTurn.tokenUsage?.usedTokens, 22);
          assert.equal(completed?.providerTurn.tokenUsage?.maxTokens, 200_000);
        }
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("stores no running usage once background compaction is off at the turn's end", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      let promptId = "";
      const enabled = yield* Ref.make(true);
      const harness = yield* makeOpenCodeRuntimeHarness(
        "usage-running",
        "root",
        {
          event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
          provider: {
            list: async () => ({
              data: {
                all: [
                  {
                    id: "anthropic",
                    models: { "claude-sonnet": { limit: { context: 200_000, output: 8_000 } } },
                  },
                ],
              },
            }),
          },
          session: {
            create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            promptAsync: async (input: { messageID: string }) => {
              promptId = input.messageID;
              return { data: true };
            },
            abort: async () => ({ data: true }),
            children: async () => ({ data: [] }),
          },
        },
        {},
        { backgroundCompaction: Ref.get(enabled) },
      );
      yield* harness.startTurn();
      const received = yield* harness.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const push = (event: unknown) => Effect.promise(() => nativeEvents.push(event));
      yield* push({
        type: "message.updated",
        properties: {
          sessionID: "root",
          info: { id: promptId, role: "user", time: { created: 1 } },
        },
      });
      yield* push({
        type: "message.updated",
        properties: {
          sessionID: "root",
          info: { id: "assistant", role: "assistant", time: { created: 1 }, parentID: promptId },
        },
      });
      yield* push({
        type: "message.part.updated",
        properties: {
          part: {
            type: "step-finish",
            id: "one",
            sessionID: "root",
            messageID: "assistant",
            reason: "stop",
            cost: 0.01,
            tokens: { input: 150_000, output: 5, reasoning: 0, cache: { read: 0, write: 0 } },
          },
        },
      });
      // OpenCode compacts mid-turn, then the setting is turned off before the turn ends.
      yield* push({ type: "session.compacted", properties: { sessionID: "root" } });
      yield* Ref.set(enabled, false);
      yield* push({
        type: "session.status",
        properties: { sessionID: "root", status: { type: "busy" } },
      });
      yield* push({
        type: "session.status",
        properties: { sessionID: "root", status: { type: "idle" } },
      });
      const events = yield* Fiber.join(received);
      assert.isTrue(
        events.some(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.status === "running" &&
            event.providerTurn.tokenUsage !== undefined,
        ),
      );
      const completed = events.findLast((event) => event.type === "provider_turn.updated");
      assert.equal(completed?.providerTurn.status, "completed");
      assert.isUndefined(completed?.providerTurn.tokenUsage);
    }).pipe(Effect.provide(layerSession)),
  );

  // OpenCode 1.18.18 reports a context overflow as session.error, then auto-compacts and continues.
  it.effect("keeps a turn running through a context overflow that OpenCode auto-compacts", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      let promptId = "";
      const harness = yield* makeOpenCodeRuntimeHarness("context-overflow", "root", {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          promptAsync: async (input: { messageID: string }) => {
            promptId = input.messageID;
            return { data: true };
          },
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
      });
      yield* harness.startTurn();
      const received = yield* harness.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const status = (type: "busy" | "idle") => ({
        type: "session.status",
        properties: { sessionID: "root", status: { type } },
      });
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.updated",
          properties: {
            sessionID: "root",
            info: { id: promptId, role: "user", time: { created: 1 } },
          },
        }),
      );
      yield* Effect.promise(() => nativeEvents.push(status("busy")));
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.error",
          properties: {
            sessionID: "root",
            error: {
              name: "ContextOverflowError",
              data: {
                message:
                  "This model's maximum context length is 131070 tokens. However, your messages resulted in 140049 tokens.",
              },
            },
          },
        }),
      );
      yield* Effect.promise(() =>
        nativeEvents.push({ type: "session.compacted", properties: { sessionID: "root" } }),
      );
      yield* Effect.promise(() => nativeEvents.push(status("busy")));
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.part.updated",
          properties: {
            sessionID: "root",
            part: {
              id: "post-compaction-text",
              sessionID: "root",
              messageID: "post-compaction-assistant",
              type: "text",
              text: "Post-compaction step",
              time: { start: 2 },
            },
          },
        }),
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.updated",
          properties: {
            sessionID: "root",
            info: {
              id: "post-compaction-assistant",
              sessionID: "root",
              role: "assistant",
              time: { created: 2, completed: 3 },
              parentID: promptId,
            },
          },
        }),
      );
      yield* Effect.promise(() => nativeEvents.push(status("idle")));

      const events = Array.from(yield* Fiber.join(received));
      const terminal = events.find((event) => event.type === "turn.terminal");
      assert.equal(terminal?.status, "completed");
      assert.isTrue(
        events.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text === "Post-compaction step",
        ),
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("preserves native multi-select and custom-answer flags through a live reply", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      let delivered: unknown;
      const harness = yield* makeOpenCodeRuntimeHarness("question-flags", "root", {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          promptAsync: async () => ({ data: true }),
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
        question: {
          reply: async (input: unknown) => {
            delivered = input;
            return { data: true };
          },
        },
      });
      yield* harness.startTurn();
      const received = yield* harness.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "runtime_request.updated" ||
            (event.type === "turn_item.updated" && event.turnItem.type === "user_input_request"),
        ),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "question.asked",
          properties: {
            id: "question",
            sessionID: "root",
            questions: [
              {
                header: "Drinks",
                question: "Which drinks?",
                multiple: true,
                custom: false,
                options: [
                  { label: "Tea", description: "Hot" },
                  { label: "Water", description: "Cold" },
                ],
              },
            ],
          },
        }),
      );
      const events = yield* Fiber.join(received);
      assert.deepEqual(
        events.map((event) => event.type),
        ["turn_item.updated", "runtime_request.updated"],
      );
      const item = events.find((event) => event.type === "turn_item.updated");
      const request = events.find((event) => event.type === "runtime_request.updated");
      assert.equal(item?.type, "turn_item.updated");
      if (
        item?.type !== "turn_item.updated" ||
        item.turnItem.type !== "user_input_request" ||
        request?.type !== "runtime_request.updated"
      )
        throw new Error("Native question missing");
      assert.equal(item.turnItem.questions[0]?.multiSelect, true);
      assert.equal(item.turnItem.questions[0]?.allowCustomAnswer, false);
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: request.runtimeRequest.id,
        answers: { "question-0-drinks": ["Tea", "Water"] },
      });
      assert.deepInclude(delivered, { answers: [["Tea", "Water"]] });
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each(["full-access", "approval-required"] as const)(
    "answers OpenCode's doom-loop ask, which skips session rules, only when approvals are off (%s)",
    (runtimeMode) =>
      Effect.gen(function* () {
        const nativeEvents = asyncEventStream();
        const replies: Array<unknown> = [];
        const bothReplied = promiseGate<void>();
        const harness = yield* makeOpenCodeRuntimeHarness(`doom-loop-${runtimeMode}`, "root", {
          event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
          session: {
            create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            get: async (input: { sessionID: string }) => ({
              data: { id: input.sessionID, parentID: "root" },
            }),
            update: async () => ({ data: { id: "root" } }),
            promptAsync: async () => ({ data: true }),
            abort: async () => ({ data: true }),
            children: async () => ({ data: [] }),
          },
          permission: {
            reply: async (input: unknown) => {
              if (replies.push(input) === 2) bothReplied.resolve();
              return { data: true };
            },
          },
        });
        yield* harness.startTurn(
          "hello",
          undefined,
          runtimePolicy(runtimeMode, { cwd: "/workspace" }),
        );
        const surfaced = yield* harness.runtime.events.pipe(
          Stream.filter((event) => event.type === "runtime_request.updated"),
          Stream.take(1),
          Stream.runCollect,
          Effect.forkScoped,
        );
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "permission.asked",
            properties: {
              id: "per_doom",
              sessionID: "root",
              permission: "doom_loop",
              patterns: ["t3-code_task_status"],
              always: ["t3-code_task_status"],
              metadata: {},
            },
          }),
        );
        if (runtimeMode === "full-access") {
          // A task child's ask belongs to the root turn's policy.
          yield* Effect.promise(() =>
            nativeEvents.push({
              type: "permission.asked",
              properties: {
                id: "per_child_doom",
                sessionID: "ses_child",
                permission: "doom_loop",
                patterns: ["read"],
                always: ["read"],
                metadata: {},
              },
            }),
          );
        }
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "question.asked",
            properties: {
              id: "question",
              sessionID: "root",
              questions: [{ header: "Next", question: "Next?", options: [] }],
            },
          }),
        );
        const [request] = yield* Fiber.join(surfaced);
        if (request?.type !== "runtime_request.updated") throw new Error("Request missing");
        if (runtimeMode === "full-access") {
          yield* Effect.promise(() => bothReplied.promise);
          // Once, not always: OpenCode keeps "always" grants for every session of the server.
          assert.deepEqual(replies, [
            { requestID: "per_doom", reply: "once" },
            { requestID: "per_child_doom", reply: "once" },
          ]);
          assert.equal(request.runtimeRequest.kind, "user_input", "the guard never surfaces");
          return;
        }
        // Supervised keeps the guard: a person is there to approve another identical call.
        assert.equal(request.runtimeRequest.kind, "command");
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  const DECLINED = "Continue without it, or ask the user how to proceed.";
  it.effect.each([
    ["decline", "Use rg instead", false, [{ reply: "reject", message: "Use rg instead" }]],
    ["decline", undefined, false, [{ reply: "reject", message: DECLINED }]],
    ["cancel", undefined, false, [{ reply: "reject" }]],
    // OpenCode's reject also drops the session's other pending asks; only the target is answered.
    ["decline", "Use rg instead", true, [{ reply: "reject", message: "Use rg instead" }]],
    ["decline", undefined, true, [{ reply: "reject", message: DECLINED }]],
    ["cancel", undefined, true, [{ reply: "reject" }]],
  ] as const)(
    "a %s with feedback %s (pending sibling: %s) reaches the model as OpenCode's rejection message",
    ([decision, feedback, sibling, expected]) =>
      Effect.gen(function* () {
        const nativeEvents = asyncEventStream();
        const replies: Array<unknown> = [];
        const pendingAsks = new Set<string>();
        const harness = yield* makeOpenCodeRuntimeHarness(
          `decline-${decision}-${feedback === undefined ? "plain" : "feedback"}-${sibling}`,
          "root",
          {
            event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
            session: {
              create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
              update: async () => ({ data: { id: "root" } }),
              promptAsync: async () => ({ data: true }),
              abort: async () => ({ data: true }),
              children: async () => ({ data: [] }),
            },
            permission: {
              // Like OpenCode 1.x: an unknown id is NotFound, and a reject drops every pending ask
              // of the session.
              reply: async (input: { requestID: string; reply: string }) => {
                if (!pendingAsks.has(input.requestID)) {
                  throw new Error(`PermissionNotFoundError: ${input.requestID}`);
                }
                replies.push(input);
                if (input.reply === "reject") pendingAsks.clear();
                else pendingAsks.delete(input.requestID);
                return { data: true };
              },
            },
          },
        );
        yield* harness.startTurn(
          "hello",
          undefined,
          runtimePolicy("approval-required", { cwd: "/workspace" }),
        );
        const surfaced = yield* harness.runtime.events.pipe(
          Stream.filter((event) => event.type === "runtime_request.updated"),
          Stream.take(sibling ? 2 : 1),
          Stream.runCollect,
          Effect.forkScoped,
        );
        const ask = (id: string, command: string) =>
          Effect.promise(() => {
            pendingAsks.add(id);
            return nativeEvents.push({
              type: "permission.asked",
              properties: {
                id,
                sessionID: "root",
                permission: "bash",
                patterns: [command],
                always: ["rm *"],
                metadata: {},
              },
            });
          });
        yield* ask("per_bash", "rm -rf build");
        if (sibling) yield* ask("per_sibling", "rm -rf dist");
        const [request] = yield* Fiber.join(surfaced);
        if (request?.type !== "runtime_request.updated") throw new Error("Approval missing");
        assert.deepInclude(request.runtimeRequest.responseCapability, {
          type: "live",
          supportsFeedback: true,
        });
        yield* harness.runtime.respondToRuntimeRequest({
          requestId: request.runtimeRequest.id,
          decision,
          ...(feedback === undefined ? {} : { feedback }),
        });
        assert.deepEqual(
          replies,
          expected.map((reply) => ({ requestID: "per_bash", ...reply })),
        );
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect("a declined doom-loop guard stops the run and leaves a redirect for the next run", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const replies: Array<unknown> = [];
      const prompts: Array<unknown> = [];
      const harness = yield* makeOpenCodeRuntimeHarness("doom-loop-decline", "root", {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          update: async () => ({ data: { id: "root" } }),
          promptAsync: async (input: unknown) => {
            prompts.push(input);
            return { data: true };
          },
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
        permission: {
          reply: async (input: unknown) => {
            replies.push(input);
            return { data: true };
          },
        },
      });
      yield* harness.startTurn(
        "hello",
        undefined,
        runtimePolicy("approval-required", { cwd: "/workspace" }),
      );
      const surfaced = yield* harness.runtime.events.pipe(
        Stream.filter((event) => event.type === "runtime_request.updated"),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "permission.asked",
          properties: {
            id: "per_doom",
            sessionID: "root",
            permission: "doom_loop",
            patterns: ["t3-code_task_status"],
            always: ["t3-code_task_status"],
            metadata: {},
          },
        }),
      );
      const [request] = yield* Fiber.join(surfaced);
      if (request?.type !== "runtime_request.updated") throw new Error("Approval missing");
      // OpenCode ends the run on any doom-loop rejection, so a message there never reaches the model.
      assert.notProperty(request.runtimeRequest.responseCapability, "supportsFeedback");
      yield* harness.runtime.respondToRuntimeRequest({
        requestId: request.runtimeRequest.id,
        decision: "decline",
      });
      assert.deepEqual(replies, [{ requestID: "per_doom", reply: "reject" }]);
      const providerTurnId = request.runtimeRequest.providerTurnId;
      if (providerTurnId === null) throw new Error("Approval has no turn");
      const steer = yield* harness.runtime
        .steerTurn({
          threadId: harness.threadId,
          runId: harness.runId,
          providerThread: harness.providerThread,
          providerTurnId,
          message: {
            messageId: MessageId.make("message-opencode-redirect"),
            text: "Stop polling and write the report",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        })
        .pipe(Effect.flip);
      assert.equal(steer._tag, "ProviderAdapterSteerDeclinedError");
      assert.equal(prompts.length, 1, "the redirect is not sent into the stopping run");
      const terminal = yield* harness.runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.error",
          properties: {
            sessionID: "root",
            error: {
              name: "UnknownError",
              data: { message: "The user rejected permission to use this specific tool call." },
            },
          },
        }),
      );
      const [ended] = yield* Fiber.join(terminal);
      assert.deepInclude(ended, { status: "interrupted", failure: null });
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect(
    "preserves tool lifecycle, approval kinds, and late assistant text without cached tool payloads",
    () =>
      Effect.gen(function* () {
        const nativeEvents = asyncEventStream();
        const nativeSessionId = "native-opencode-tool-lifecycle";
        const harness = yield* makeOpenCodeRuntimeHarness("tool-lifecycle", nativeSessionId, {
          event: {
            subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
              options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
              return { stream: nativeEvents.stream };
            },
          },
          session: {
            create: async () => ({
              data: { id: nativeSessionId, time: { created: 1, updated: 1 } },
            }),
            promptAsync: async () => ({ data: true }),
          },
        });
        yield* harness.startTurn();
        const received = yield* harness.events.pipe(
          Stream.takeUntil(
            (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
          ),
          Stream.runCollect,
          Effect.forkScoped,
        );
        const states = [
          { status: "pending", input: { command: "pwd" }, raw: "" },
          {
            status: "running",
            input: { command: "pwd" },
            title: "Working directory",
            time: { start: 1 },
          },
          {
            status: "completed",
            input: { command: "pwd" },
            output: "/repo\n",
            title: "Working directory",
            metadata: {},
            time: { start: 1, end: 2 },
          },
          {
            status: "error",
            input: { command: "pwd" },
            error: "Command failed",
            time: { start: 3, end: 4 },
          },
          {
            status: "error",
            input: { command: "sleep 60" },
            error: "Interrupted",
            metadata: { interrupted: true },
            time: { start: 5, end: 6 },
          },
          // OpenCode 1.3 reports a stopped tool only through this message.
          {
            status: "error",
            input: { command: "sleep 90" },
            error: "Tool execution aborted",
            time: { start: 6, end: 7 },
          },
        ] satisfies ReadonlyArray<ToolPart["state"]>;
        for (const state of states) {
          const callID =
            state.status === "error" ? `call-ended-${state.time.start}` : "call-working";
          yield* Effect.promise(() =>
            nativeEvents.push({
              type: "message.part.updated",
              properties: {
                sessionID: nativeSessionId,
                part: {
                  id: `part-${callID}`,
                  sessionID: nativeSessionId,
                  messageID: "late-assistant",
                  type: "tool",
                  callID,
                  tool: "bash",
                  state,
                },
              },
            }),
          );
        }
        for (const error of ["Task cancelled", "Task failed"]) {
          yield* Effect.promise(() =>
            nativeEvents.push({
              type: "message.part.updated",
              properties: {
                sessionID: nativeSessionId,
                part: {
                  id: `part-${error}`,
                  sessionID: nativeSessionId,
                  messageID: "late-assistant",
                  type: "tool",
                  callID: `call-${error}`,
                  tool: "task",
                  state: {
                    status: "error",
                    input: {
                      description: "Sleep task",
                      prompt: "sleep 120",
                      subagent_type: "general",
                    },
                    error,
                    time: { start: 7, end: 8 },
                  },
                },
              },
            }),
          );
        }
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "message.part.updated",
            properties: {
              sessionID: nativeSessionId,
              part: {
                id: "part-exit",
                sessionID: nativeSessionId,
                messageID: "late-assistant",
                type: "tool",
                callID: "call-exit",
                tool: "bash",
                state: {
                  status: "completed",
                  input: { command: "vp test" },
                  output: "1 failed\n",
                  title: "Run tests",
                  metadata: { output: "1 failed\n", exit: 1, truncated: false },
                  time: { start: 4, end: 5 },
                },
              },
            },
          }),
        );
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "message.part.updated",
            properties: {
              sessionID: nativeSessionId,
              part: {
                id: "part-read",
                sessionID: nativeSessionId,
                messageID: "late-assistant",
                type: "tool",
                callID: "call-read",
                tool: "read",
                state: { status: "pending", input: { filePath: "/outside/file" }, raw: "" },
              },
            },
          }),
        );
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "permission.asked",
            properties: {
              id: "read-permission",
              sessionID: nativeSessionId,
              permission: "external_directory",
              patterns: ["/outside/*"],
              always: [],
              metadata: {},
              tool: { messageID: "late-assistant", callID: "call-read" },
            },
          }),
        );
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "message.part.updated",
            properties: {
              sessionID: nativeSessionId,
              part: {
                id: "part-text",
                sessionID: nativeSessionId,
                messageID: "late-assistant",
                type: "text",
                text: "Tool results received",
                time: { start: 4 },
              },
            },
          }),
        );
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "message.updated",
            properties: {
              sessionID: nativeSessionId,
              info: {
                id: "late-assistant",
                sessionID: nativeSessionId,
                role: "assistant",
                time: { created: 1, completed: 4 },
              },
            },
          }),
        );
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "session.compacted",
            properties: { sessionID: nativeSessionId },
          }),
        );
        const events = yield* Fiber.join(received);
        const items = events.flatMap((event) =>
          event.type === "turn_item.updated" ? [event.turnItem] : [],
        );
        const commands = items.filter((item) => item.type === "command_execution");
        assert.deepEqual(
          commands.map((item) => item.status),
          ["pending", "running", "completed", "failed", "interrupted", "interrupted", "failed"],
        );
        assert.deepEqual(
          commands.map((item) => item.input),
          ["pwd", "pwd", "pwd", "pwd", "sleep 60", "sleep 90", "vp test"],
        );
        assert.equal(commands[2]?.output, "/repo\n");
        assert.equal(commands[3]?.output, "Command failed");
        assert.equal(commands[6]?.exitCode, 1);
        assert.equal(
          events
            .flatMap((event) => (event.type === "node.updated" ? [event.node] : []))
            .findLast((node) => node.id === commands[6]?.nodeId)?.status,
          "failed",
        );
        assert.deepEqual(
          items.filter((item) => item.type === "subagent").map((item) => item.status),
          ["interrupted", "failed"],
        );
        assert.deepEqual(
          events.flatMap((event) =>
            event.type === "subagent.updated" ? [event.subagent.status] : [],
          ),
          ["interrupted", "failed"],
        );
        assert.isTrue(
          events.some(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.kind === "file-read",
          ),
        );
        const assistant = items.filter((item) => item.type === "assistant_message");
        assert.equal(assistant.at(-1)?.text, "Tool results received");
        assert.equal(assistant.at(-1)?.status, "completed");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    { state: "active", end: null },
    { state: "settled", end: "stop" },
    { state: "settled", end: "stop-before-busy" },
    { state: "settled", end: "stop-before-busy-timeout" },
    { state: "settled", end: "foreground-before-status-idle" },
    { state: "settled", end: "foreground-before-session-idle" },
    { state: "settled", end: "foreground-before-error" },
    { state: "settled", end: "stop-before-idle" },
    { state: "settled", end: "stop-before-error" },
    { state: "settled", end: "foreground-error" },
    { state: "settled", end: "foreground-overflow" },
    { state: "settled", end: "catalog-live" },
    { state: "settled", end: "catalog-replay" },
    { state: "settled", end: "retry-registration" },
    { state: "settled", end: "held-requests" },
    { state: "settled", end: "compact-takeover" },
    { state: "settled", end: "no-wake-continuation" },
    { state: "settled", end: "idle-during-abort-failure" },
    { state: "settled", end: "overflow-during-abort-failure" },
    { state: "settled", end: "foreground-before-busy" },
    { state: "settled", end: "foreground-before-busy-timeout" },
    { state: "settled", end: "cancelled" },
    { state: "settled", end: "stop-failure" },
    { state: "settled", end: "cancelled-failure" },
    { state: "settled", end: "stop-busy-failure" },
    { state: "settled", end: "cancelled-busy-failure" },
    { state: "settled", end: "foreground" },
    { state: "settled", end: "foreground-buffered" },
    { state: "settled", end: "foreground-buffered-error" },
    { state: "settled", end: "foreground-stop" },
    { state: "settled", end: "foreground-eof" },
    { state: "settled", end: "invalid-continuation" },
    { state: "settled", end: "policy-failure" },
    { state: "settled", end: "closed" },
    { state: "settled", end: "owned-exit" },
    { state: "settled", end: "failed-stream" },
    { state: "settled", end: "sequential" },
    { state: "settled", end: "sequential-buffered" },
    { state: "settled", end: "foreground-second-busy" },
    { state: "settled", end: "foreground-second-saved" },
    { state: "settled", end: "foreground-reemitted" },
    { state: "settled", end: "idle-only" },
    { state: "settled", end: "error-only" },
    { state: "settled", end: "routing-stalled" },
    { state: "settled", end: "replay-continuation-timeout" },
    { state: "settled", end: "replay-foreground-timeout" },
  ] as const)(
    "routes the OpenCode 1.19.5 root background prompt while $state, ending by $end",
    ({ state, end }) =>
      Effect.gen(function* () {
        const nativeEvents = asyncEventStream();
        const push = (event: unknown) => Effect.promise(() => nativeEvents.push(event));
        const root = "ses_root";
        const promptIds: Array<string> = [];
        const aborted: Array<string> = [];
        const nativeExit = yield* Deferred.make<number>();
        const routeStarted = promiseGate<void>();
        const routeFinished = promiseGate<void>();
        const abortStarted = promiseGate<void>();
        const abortFinished = promiseGate<void>();
        let aborting = false;
        let submittedWhileAborting = false;
        const replies: unknown[] = [];
        let summaries = 0;
        const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
        const sessionScope = yield* Scope.make();
        yield* Effect.addFinalizer(() => Scope.close(sessionScope, Exit.void));
        const harness = yield* makeOpenCodeRuntimeHarness(
          "root-background-wake",
          root,
          {
            event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
            permission: {
              reply: async (input: unknown) => {
                replies.push(input);
                return { data: true };
              },
            },
            question: {
              reply: async (input: unknown) => {
                replies.push(input);
                return { data: true };
              },
            },
            provider: {
              list: async () => {
                routeStarted.resolve();
                await routeFinished.promise;
                return { data: { all: [] } };
              },
            },
            session: {
              create: async () => ({ data: { id: root, time: { created: 1, updated: 1 } } }),
              get: async (input: { sessionID: string }) => {
                if (input.sessionID === "ses_unrelated" || input.sessionID === "ses_replay_child") {
                  routeStarted.resolve();
                  await routeFinished.promise;
                }
                return {
                  data: {
                    id: input.sessionID,
                    ...(input.sessionID === "ses_held_child" ? { parentID: root } : {}),
                    time: { created: 1, updated: 1 },
                  },
                };
              },
              summarize: async () => {
                summaries++;
                return { data: true };
              },
              promptAsync: async (input: { messageID: string }) => {
                submittedWhileAborting ||= aborting;
                promptIds.push(input.messageID);
                return { data: true };
              },
              messages: async () => ({ data: [] }),
              children: async (input: { sessionID: string }) => ({
                data: input.sessionID === root ? [{ id: "ses_descendant" }] : [],
              }),
              update: async () => {
                if (end === "policy-failure") throw new Error("permission update failed");
                return { data: { id: root } };
              },
              abort: async (input: { sessionID: string }) => {
                aborted.push(input.sessionID);
                if (
                  input.sessionID === root &&
                  (end === "stop" ||
                    end === "cancelled" ||
                    end === "stop-failure" ||
                    end === "cancelled-failure" ||
                    end === "stop-busy-failure" ||
                    end === "cancelled-busy-failure" ||
                    end === "idle-during-abort-failure" ||
                    end === "overflow-during-abort-failure")
                ) {
                  aborting = true;
                  abortStarted.resolve();
                  await abortFinished.promise;
                  aborting = false;
                  if (end?.endsWith("failure")) throw new Error("root abort failed");
                }
                return { data: true };
              },
            },
          },
          {},
          end === "owned-exit" ? { exitCode: Deferred.await(nativeExit) } : {},
        ).pipe(
          Effect.provideService(Scope.Scope, sessionScope),
          Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
            offer: (offer) =>
              Effect.sync(() => {
                offers.push(offer);
              }),
            take: Effect.never,
          }),
        );
        const user = (id: string) => ({
          type: "message.updated",
          properties: {
            sessionID: root,
            info: { id, sessionID: root, role: "user", time: { created: 1 } },
          },
        });
        const status = (type: "busy" | "idle") => ({
          type: "session.status",
          properties: { sessionID: root, status: { type } },
        });
        const assistant = (completed: boolean) => ({
          type: "message.updated",
          properties: {
            sessionID: root,
            info: {
              id: "msg_wake_assistant",
              sessionID: root,
              role: "assistant",
              parentID: "msg_background_result",
              time: completed ? { created: 2, completed: 3 } : { created: 2 },
            },
          },
        });
        const awaitTerminal = harness.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.take(1),
          Stream.runDrain,
        );
        yield* harness.startTurn();
        yield* push(user(promptIds[0]!));
        yield* push(status("busy"));
        if (state === "settled") {
          yield* push(status("idle"));
          yield* awaitTerminal;
        }
        assert.equal(offers.length, 0, "foreground admission must not offer a continuation");
        const before = yield* harness.awaitTurns((turns) => turns.length > 0);
        assert.equal(before.length, 1);
        assert.equal(before[0]?.status, state === "settled" ? "completed" : "running");

        // Pinned task.ts injects a synthetic root prompt; prompt.ts saves it before starting its loop.
        yield* push(user("msg_background_result"));
        yield* push({
          type: "message.part.updated",
          properties: {
            sessionID: root,
            time: 2,
            part: {
              id: "prt_result",
              sessionID: root,
              messageID: "msg_background_result",
              type: "text",
              synthetic: true,
              text: '<task id="ses_child" state="completed">\n<summary>Background task completed: Sleep and reply</summary>\n<task_result>\nCHILD_OK\n</task_result>\n</task>',
            },
          },
        });
        const nativeError = (name = "UnknownError") => ({
          type: "session.error",
          properties: { sessionID: root, error: { name, data: { message: "wake failed" } } },
        });
        if (
          end === "foreground-before-status-idle" ||
          end === "foreground-before-session-idle" ||
          end === "foreground-before-error" ||
          end === "stop-before-idle" ||
          end === "stop-before-error"
        ) {
          const stopping = end.startsWith("stop");
          const starting = yield* (
            stopping
              ? harness.runtime.interruptTurn({
                  providerThread: harness.providerThread,
                  providerTurnId: ProviderTurnId.make("provider-turn:settled"),
                  requestRuntimeRestart: true,
                })
              : harness.startTurn("follow up")
          ).pipe(Effect.exit, Effect.forkScoped);
          yield* TestClock.adjust(0);
          yield* push(
            end.endsWith("error")
              ? nativeError()
              : end.endsWith("status-idle")
                ? status("idle")
                : { type: "session.idle", properties: { sessionID: root } },
          );
          // A missing admission signal used to poison the session at this deadline.
          yield* TestClock.adjust("10 seconds");
          assert.isTrue(Exit.isSuccess(yield* Fiber.join(starting)));
          assert.equal(promptIds.length, stopping ? 1 : 2);
          return;
        }
        if (end === "foreground-before-busy" || end === "foreground-before-busy-timeout") {
          let returned = false;
          const starting = yield* harness.startTurn("follow up").pipe(
            Effect.exit,
            Effect.tap(() =>
              Effect.sync(() => {
                returned = true;
              }),
            ),
            Effect.forkScoped,
          );
          yield* TestClock.adjust(0);
          assert.equal(promptIds.length, 1, "foreground waits for native registration");
          if (end === "foreground-before-busy") {
            yield* push(status("busy"));
            assert.equal(promptIds.length, 1, "foreground cannot join a registering wake");
            yield* push(status("idle"));
            assert.isTrue(Exit.isSuccess(yield* Fiber.join(starting)));
            assert.equal(promptIds.length, 2);
          } else {
            // A noReply prompt saves a user message and never reports busy or idle.
            yield* TestClock.adjust("10 seconds");
            assert.isTrue(
              returned,
              "a lone reemitted user message cannot block foreground forever",
            );
            assert.isTrue(Exit.isSuccess(yield* Fiber.join(starting)));
            assert.equal(promptIds.length, 2, "the foreground prompt submits normally");
          }
          return;
        }
        if (end === "stop-before-busy-timeout") {
          const stopping = yield* harness.runtime
            .interruptTurn({
              providerThread: harness.providerThread,
              providerTurnId: ProviderTurnId.make("provider-turn:settled"),
              requestRuntimeRestart: true,
            })
            .pipe(Effect.exit, Effect.forkScoped);
          yield* TestClock.adjust("10 seconds");
          assert.isTrue(Exit.isSuccess(yield* Fiber.join(stopping)));
          assert.deepEqual(
            aborted,
            [root, "ses_descendant"],
            "uncertain registration still attempts native cleanup",
          );
          assert.isFalse(yield* harness.runtime.hasPendingBackgroundWork!);
          yield* harness.startTurn("after uncertain cancellation");
          assert.equal(promptIds.length, 2, "a never-run saved message does not break the session");
          return;
        }
        if (end === "stop-before-busy") {
          const stopping = yield* harness.runtime
            .interruptTurn({
              providerThread: harness.providerThread,
              providerTurnId: ProviderTurnId.make("provider-turn:settled"),
              requestRuntimeRestart: true,
            })
            .pipe(Effect.forkScoped);
          yield* TestClock.adjust(0);
          assert.deepEqual(aborted, [], "abort waits for native prompt registration");
          yield* push(status("busy"));
          yield* Fiber.join(stopping);
          assert.deepEqual(aborted, [root, "ses_descendant"]);
          assert.equal(offers.length, 0, "a stopped registering prompt must not offer a wake");
          assert.isFalse(yield* harness.runtime.hasPendingBackgroundWork!);
          return;
        }
        if (end === "idle-only" || end === "error-only") {
          yield* push(
            end === "idle-only"
              ? { type: "session.idle", properties: { sessionID: root } }
              : {
                  type: "session.error",
                  properties: {
                    sessionID: root,
                    error: { name: "UnknownError", data: { message: "failed before busy" } },
                  },
                },
          );
          assert.isFalse(yield* harness.runtime.hasPendingBackgroundWork!);
          yield* push(status("busy"));
          assert.equal(offers.length, 0, "a terminal-only update cannot offer a wake");
          return;
        }
        yield* push(
          end === "retry-registration"
            ? {
                type: "session.status",
                properties: {
                  sessionID: root,
                  status: { type: "retry", attempt: 1, message: "retry", next: 100 },
                },
              }
            : status("busy"),
        );
        if (end === "retry-registration") {
          yield* push(status("busy"));
          yield* push(status("busy"));
        }
        if (end === "foreground-error" || end === "foreground-overflow") {
          const starting = yield* harness.startTurn("follow up").pipe(Effect.forkScoped);
          yield* TestClock.adjust(0);
          yield* push(
            nativeError(end === "foreground-overflow" ? "ContextOverflowError" : "UnknownError"),
          );
          yield* push(status("idle"));
          yield* Fiber.join(starting);
          assert.equal(promptIds.length, 1, "failed waiting foreground cannot submit");
          yield* harness.awaitLatestTurn((turn) => turn.status === "failed");
          return;
        }
        if (end === "catalog-live" || end === "catalog-replay") {
          yield* push(assistant(false));
          yield* push({
            type: "message.part.updated",
            properties: {
              part: {
                type: "step-finish",
                id: "step-wake",
                sessionID: root,
                messageID: "msg_wake_assistant",
                reason: "stop",
                cost: 0,
                tokens: { input: 1, output: 1, reasoning: 0, cache: { read: 0, write: 0 } },
              },
            },
          });
          if (end === "catalog-replay") yield* push(status("idle"));
          const starting = yield* harness
            .startTurn("", undefined, undefined, false, "catalog", {})
            .pipe(Effect.exit, Effect.forkScoped);
          if (end === "catalog-live") yield* Fiber.join(starting);
          const idle =
            end === "catalog-live" ? yield* push(status("idle")).pipe(Effect.forkScoped) : null;
          yield* Effect.promise(() => routeStarted.promise);
          yield* TestClock.adjust("10 seconds");
          if (idle !== null) yield* Fiber.join(idle);
          else yield* Fiber.join(starting);
          const events = yield* harness.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          );
          assert.equal(events.find((event) => event.type === "turn.terminal")?.status, "completed");
          const turn = yield* harness.awaitLatestTurn((turn) => turn.completedAt !== null);
          assert.equal(turn.status, "completed");
          return;
        }
        assert.equal(offers.length, state === "settled" ? 1 : 0, "only a settled root needs a run");
        if (end === "no-wake-continuation") {
          yield* offers[0]!.onRunEndedWithoutStarting!();
          yield* harness.startTurn("", undefined, undefined, false, "no-wake", {});
          yield* awaitTerminal;
          const turn = yield* harness.awaitLatestTurn((turn) => turn.completedAt !== null);
          assert.equal(turn.status, "completed");
          assert.equal(promptIds.length, 1);
          return;
        }
        if (end === "compact-takeover") {
          const starting = yield* harness.startTurn("/compact").pipe(Effect.forkScoped);
          yield* TestClock.adjust(0);
          assert.equal(summaries, 0);
          yield* push(status("idle"));
          yield* Fiber.join(starting);
          yield* awaitTerminal;
          assert.equal(summaries, 1);
          assert.equal(promptIds.length, 1);
          return;
        }
        if (end === "idle-during-abort-failure" || end === "overflow-during-abort-failure") {
          const stopping = yield* harness.runtime
            .interruptTurn({
              providerThread: harness.providerThread,
              providerTurnId: ProviderTurnId.make("provider-turn:settled"),
              requestRuntimeRestart: true,
            })
            .pipe(Effect.exit, Effect.forkScoped);
          yield* Effect.promise(() => abortStarted.promise);
          // OpenCode stays busy and auto-compacts after an overflow, so it proves nothing stopped.
          yield* push(
            end === "idle-during-abort-failure"
              ? status("idle")
              : nativeError("ContextOverflowError"),
          );
          abortFinished.resolve();
          assert.isTrue(Exit.isFailure(yield* Fiber.join(stopping)));
          const next = yield* harness.startTurn("after native idle").pipe(Effect.exit);
          assert.equal(Exit.isSuccess(next), end === "idle-during-abort-failure");
          assert.equal(promptIds.length, end === "idle-during-abort-failure" ? 2 : 1);
          return;
        }
        if (end === "held-requests") {
          yield* push({
            type: "session.created",
            properties: {
              info: { id: "ses_held_child", parentID: root, time: { created: 1, updated: 1 } },
            },
          });
          yield* push({
            type: "message.part.updated",
            properties: {
              part: {
                id: "held-task",
                sessionID: root,
                messageID: "msg_wake_assistant",
                type: "tool",
                callID: "held-call",
                tool: "task",
                state: {
                  status: "completed",
                  input: { description: "Child", prompt: "Work", subagent_type: "general" },
                  output: "launched",
                  title: "Child",
                  metadata: { sessionId: "ses_held_child", background: true },
                  time: { start: 1, end: 2 },
                },
              },
            },
          });
          yield* push({
            type: "message.updated",
            properties: {
              sessionID: "ses_held_child",
              info: {
                id: "held-child-user",
                sessionID: "ses_held_child",
                role: "user",
                time: { created: 1 },
              },
            },
          });
          yield* push({
            type: "message.updated",
            properties: {
              sessionID: "ses_held_child",
              info: {
                id: "held-child-message",
                sessionID: "ses_held_child",
                role: "assistant",
                parentID: "held-child-user",
                time: { created: 2 },
              },
            },
          });
          yield* push({
            type: "message.part.updated",
            properties: {
              part: {
                id: "held-child-text",
                sessionID: "ses_held_child",
                messageID: "held-child-message",
                type: "text",
                text: "HELD_CHILD_OK",
                time: { start: 2, end: 3 },
              },
            },
          });
          yield* push({
            type: "message.part.updated",
            properties: {
              part: {
                id: "held-text",
                sessionID: root,
                messageID: "msg_wake_assistant",
                type: "text",
                text: "HELD",
                time: { start: 2 },
              },
            },
          });
          yield* push({
            type: "message.part.delta",
            properties: {
              sessionID: root,
              messageID: "msg_wake_assistant",
              partID: "held-text",
              field: "text",
              delta: "_DELTA",
            },
          });
          yield* push({
            type: "todo.updated",
            properties: {
              sessionID: root,
              todos: [{ content: "Wake task", status: "in_progress", priority: "high" }],
            },
          });
          yield* push({ type: "session.compacted", properties: { sessionID: root } });
          yield* push({
            type: "permission.asked",
            properties: {
              id: "wake-permission",
              sessionID: root,
              permission: "external_directory",
              patterns: ["/outside/*"],
              always: [],
              metadata: {},
            },
          });
          yield* push({
            type: "question.asked",
            properties: {
              id: "wake-question",
              sessionID: root,
              questions: [
                {
                  header: "Drinks",
                  question: "Which drink?",
                  options: [{ label: "Tea", description: "Hot" }],
                },
              ],
            },
          });
          const beforeAdmission = yield* harness.runtime.readThreadSnapshot({
            providerThread: harness.providerThread,
          });
          assert.equal(beforeAdmission.runtimeRequests.length, 0);
          yield* harness.startTurn("", undefined, undefined, false, "held", {});
          const events = yield* harness.events.pipe(
            Stream.takeUntil(
              (event) =>
                event.type === "runtime_request.updated" &&
                event.runtimeRequest.kind === "user_input",
            ),
            Stream.runCollect,
          );
          assert.isTrue(
            events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "assistant_message" &&
                event.turnItem.text === "HELD_CHILD_OK",
            ),
          );
          assert.isTrue(
            events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "assistant_message" &&
                event.turnItem.text === "HELD_DELTA",
            ),
          );
          assert.isTrue(events.some((event) => event.type === "plan.updated"));
          assert.isTrue(
            events.some(
              (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
            ),
          );
          for (const event of events) {
            if (event.type !== "runtime_request.updated") continue;
            yield* harness.runtime.respondToRuntimeRequest(
              event.runtimeRequest.kind === "user_input"
                ? { requestId: event.runtimeRequest.id, answers: { "question-0-drinks": ["Tea"] } }
                : { requestId: event.runtimeRequest.id, decision: "accept" },
            );
          }
          assert.equal(replies.length, 2);
          yield* push(status("idle"));
          yield* awaitTerminal;
          assert.equal(promptIds.length, 1);
          return;
        }
        if (end === "retry-registration") {
          assert.equal(offers.length, 1);
          yield* push(status("idle"));
          yield* harness.startTurn("", undefined, undefined, false, "retry-wake", {});
          yield* awaitTerminal;
          assert.equal(promptIds.length, 1);
          return;
        }
        if (end === "invalid-continuation" || end === "policy-failure") {
          const failed = yield* harness
            .startTurn(
              "",
              undefined,
              end === "policy-failure"
                ? runtimePolicy("approval-required", { cwd: "/workspace" })
                : undefined,
              false,
              "continuation",
              { model: end === "invalid-continuation" ? "invalid" : "anthropic/claude-sonnet" },
            )
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(failed));
          assert.isFalse(yield* harness.runtime.hasPendingBackgroundWork!);
          assert.deepEqual(aborted, [root, "ses_descendant"]);
          assert.isTrue(
            Option.isNone(yield* offers[0]!.dispatchIfCurrent!(Effect.succeed("stale"))),
          );
          return;
        }
        if (end === "stop-busy-failure" || end === "cancelled-busy-failure") {
          const stopping = yield* (
            end === "stop-busy-failure"
              ? harness.runtime.interruptTurn({
                  providerThread: harness.providerThread,
                  providerTurnId: ProviderTurnId.make("provider-turn:settled"),
                  requestRuntimeRestart: true,
                })
              : offers[0]!.onRunEndedWithoutStarting!()
          ).pipe(Effect.exit, Effect.forkScoped);
          yield* Effect.promise(() => abortStarted.promise);
          abortFinished.resolve();
          const stopped = yield* Fiber.join(stopping);
          assert.equal(Exit.isFailure(stopped), end === "stop-busy-failure");
          const replacement = yield* harness
            .startTurn("replacement", undefined, undefined, false, "replacement")
            .pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(replacement), "uncertain native work requires reconnect");
          assert.equal(promptIds.length, 1, "replacement cannot join the surviving native loop");
          assert.deepEqual(aborted, [root, "ses_descendant"]);
          const events = yield* harness.events.pipe(
            Stream.takeUntil(
              (event) =>
                event.type === "provider_session.updated" &&
                event.providerSession.status === "error",
            ),
            Stream.runCollect,
          );
          assert.isTrue(
            events.some(
              (event) =>
                event.type === "provider_session.updated" &&
                event.providerSession.status === "error" &&
                event.providerSession.lastError?.includes("reconnect"),
            ),
          );
          assert.isFalse(yield* harness.runtime.hasPendingBackgroundWork!);
          return;
        }
        if (end === "replay-continuation-timeout" || end === "replay-foreground-timeout") {
          yield* push({
            type: "message.part.updated",
            properties: {
              sessionID: root,
              part: {
                id: "prt_replay_task",
                sessionID: root,
                messageID: "msg_wake_assistant",
                type: "tool",
                tool: "task",
                callID: "call_replay_task",
                state: {
                  status: "running",
                  input: { description: "Child", prompt: "Continue", subagent_type: "general" },
                  title: "Child",
                  metadata: { sessionId: "ses_replay_child", background: true },
                  time: { start: 3 },
                },
              },
            },
          });
          const starting = yield* harness
            .startTurn(
              end === "replay-foreground-timeout" ? "follow up" : "",
              undefined,
              undefined,
              false,
              "replay",
              end === "replay-continuation-timeout" ? {} : undefined,
            )
            .pipe(Effect.exit, Effect.forkScoped);
          yield* Effect.promise(() => routeStarted.promise);
          yield* TestClock.adjust("10 seconds");
          assert.isTrue(Exit.isFailure(yield* Fiber.join(starting)));
          // The installed turn must be finalized.
          yield* harness.awaitLatestTurn((turn) => turn.status === "failed");
          assert.deepEqual(aborted, [root, "ses_descendant"]);
          const replacement = yield* harness.startTurn("replacement").pipe(Effect.exit);
          assert.isTrue(Exit.isFailure(replacement), "incomplete replay requires reconnect");
          assert.equal(promptIds.length, 1, "failed replay cannot submit a foreground prompt");
          const events = yield* harness.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          );
          assert.isTrue(
            events.some(
              (event) =>
                event.type === "provider_session.updated" &&
                event.providerSession.status === "error" &&
                event.providerSession.lastError?.includes("reconnect"),
            ),
          );
          assert.isTrue(
            events.some(
              (event) =>
                event.type === "turn.terminal" &&
                event.status === "failed" &&
                event.threadDisposition === "broken",
            ),
          );
          routeFinished.resolve();
          yield* offers[0]!.onRunEndedWithoutStarting!();
          assert.deepEqual(
            aborted,
            [root, "ses_descendant"],
            "stale callbacks cannot repeat cleanup",
          );
          return;
        }
        if (end === "routing-stalled") {
          const routing = yield* push({
            type: "question.asked",
            properties: {
              id: "question_unrelated",
              sessionID: "ses_unrelated",
              questions: [
                {
                  header: "Choice",
                  question: "Choose",
                  options: [{ label: "Yes", description: "Continue" }],
                },
              ],
            },
          }).pipe(Effect.forkScoped);
          yield* Effect.promise(() => routeStarted.promise);
          const stopping = yield* offers[0]!.onRunEndedWithoutStarting!().pipe(Effect.forkScoped);
          yield* TestClock.adjust(0);
          const cleanedBeforeRoutingCompleted = [...aborted];
          let foregroundReturned = false;
          const foreground = yield* harness
            .startTurn("after Stop", undefined, undefined, false, "after-stop")
            .pipe(
              Effect.exit,
              Effect.ensuring(
                Effect.sync(() => {
                  foregroundReturned = true;
                }),
              ),
              Effect.forkScoped,
            );
          yield* TestClock.adjust("10 seconds");
          assert.isFalse(foregroundReturned, "foreground installation waits for routing");
          routeFinished.resolve();
          yield* Fiber.join(stopping);
          yield* Fiber.join(routing);
          assert.isTrue(Exit.isSuccess(yield* Fiber.join(foreground)));
          assert.deepEqual(
            cleanedBeforeRoutingCompleted,
            [root, "ses_descendant"],
            "Stop bypasses stalled event I/O",
          );
          assert.equal(
            promptIds.length,
            2,
            "slow routing delays events without breaking the session",
          );
          assert.isFalse(yield* harness.runtime.hasPendingBackgroundWork!);
          return;
        }
        if (end === "owned-exit" || end === "failed-stream") {
          if (end === "owned-exit") yield* Deferred.succeed(nativeExit, 1);
          else nativeEvents.close();
          yield* harness.events.pipe(
            Stream.filter(
              (event) =>
                event.type === "provider_session.updated" &&
                event.providerSession.status === "error",
            ),
            Stream.take(1),
            Stream.runDrain,
          );
          // The session ends, so the next turn opens a fresh OpenCode server.
          const ended = yield* harness.runtime.events.pipe(
            Stream.runDrain,
            Effect.as(true),
            Effect.timeoutOrElse({ duration: "1 second", orElse: () => Effect.succeed(false) }),
            Effect.forkChild,
          );
          yield* TestClock.adjust("1 second");
          assert.isTrue(yield* Fiber.join(ended), "the session's events end with the server");
          const restart = yield* harness.startTurn("again").pipe(Effect.flip);
          assert.instanceOf(restart.cause, ProviderAdapter.ProviderAdapterProtocolError);
          assert.equal(
            restart.cause.detail,
            "OpenCode's server stopped; it starts again with your next message",
          );
          assert.isFalse(yield* harness.runtime.hasPendingBackgroundWork!);
          yield* offers[0]!.onRunEndedWithoutStarting!();
          assert.deepEqual(aborted, [], "failed-session callbacks cannot abort a replacement");
          assert.isTrue(
            Option.isNone(yield* offers[0]!.dispatchIfCurrent!(Effect.succeed("stale"))),
          );
          return;
        }
        if (end === "closed") {
          yield* Scope.close(sessionScope, Exit.void);
          const replacementEvents = asyncEventStream();
          const replacementAborts: string[] = [];
          const replacementOffers: ProviderContinuationRequests.ProviderContinuationRequest[] = [];
          const replacement = yield* makeOpenCodeRuntimeHarness(
            "replacement-root",
            "ses_replacement",
            {
              event: { subscribe: async () => ({ stream: replacementEvents.stream }) },
              session: {
                create: async () => ({
                  data: { id: "ses_replacement", time: { created: 1, updated: 1 } },
                }),
                get: async () => ({
                  data: { id: root, directory: "/workspace", time: { created: 1, updated: 1 } },
                }),
                messages: async () => ({
                  data: [
                    {
                      info: {
                        id: "msg_background_result",
                        sessionID: root,
                        role: "user",
                        time: { created: 1 },
                      },
                      parts: [],
                    },
                  ],
                }),
                update: async () => ({ data: { id: root } }),
                promptAsync: async () => ({ data: true }),
                children: async () => ({ data: [] }),
                abort: async (input: { sessionID: string }) => {
                  replacementAborts.push(input.sessionID);
                  return { data: true };
                },
              },
            },
          ).pipe(
            Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
              offer: (offer) =>
                Effect.sync(() => {
                  replacementOffers.push(offer);
                }),
              take: Effect.never,
            }),
          );
          const resumed = yield* replacement.runtime.resumeThread({
            providerThread: harness.providerThread,
          });
          yield* replacement.startTurn("replacement", resumed);
          yield* Effect.promise(() => replacementEvents.push(user("msg_background_result")));
          yield* Effect.promise(() => replacementEvents.push(status("busy")));
          assert.equal(
            replacementOffers.length,
            0,
            "old root frames cannot offer during replacement work",
          );
          const beforeCallback = [...aborted];
          yield* offers[0]!.onRunEndedWithoutStarting!();
          assert.deepEqual(
            aborted,
            beforeCallback,
            "a closed session callback cannot abort replacement work",
          );
          assert.isFalse(yield* harness.runtime.hasPendingBackgroundWork!);
          assert.deepEqual(
            replacementAborts,
            [],
            "old callbacks cannot abort the installed runtime",
          );
          const replacementTurn = yield* replacement.awaitLatestTurn();
          assert.equal(replacementTurn.status, "running");
          return;
        }
        const foreground =
          end === "foreground" || end === "foreground-stop" || end === "foreground-eof"
            ? yield* harness
                .startTurn("follow up", undefined, undefined, false, "next")
                .pipe(Effect.forkScoped)
            : null;
        if (foreground !== null) {
          yield* TestClock.adjust(0);
          assert.equal(promptIds.length, 1, "foreground prompt waits for the old native loop");
        }
        yield* push(assistant(false));
        yield* push({
          type: "message.part.updated",
          properties: {
            sessionID: root,
            time: 2,
            part: {
              id: "prt_wake",
              sessionID: root,
              messageID: "msg_wake_assistant",
              type: "text",
              text: "WAKE_OK",
              time: { start: 2, end: 3 },
            },
          },
        });
        yield* push(assistant(true));
        if (end === "foreground-stop" || end === "foreground-eof") {
          if (end === "foreground-eof") nativeEvents.close();
          else {
            const turn = yield* harness.awaitLatestTurn((turn) => turn.status === "running");
            yield* harness.runtime.interruptTurn({
              providerThread: harness.providerThread,
              providerTurnId: turn.id,
              requestRuntimeRestart: true,
            });
          }
          if (foreground !== null) yield* Fiber.join(foreground);
          assert.equal(
            promptIds.length,
            1,
            "cancelled or failed waiting foreground must never submit",
          );
          return;
        }
        if (end === "foreground-buffered-error") yield* push(nativeError());
        yield* push(status("idle"));
        yield* push({ type: "session.idle", properties: { sessionID: root } });
        if (foreground !== null) yield* Fiber.join(foreground);
        if (end === "foreground-reemitted") {
          yield* push(user("msg_background_result"));
          yield* harness.startTurn("follow up", undefined, undefined, false, "next");
          assert.equal(promptIds.length, 2, "a re-sent saved message is not a later execution");
          return;
        }
        if (end === "foreground-second-busy" || end === "foreground-second-saved") {
          yield* push(user("msg_second_background_result"));
          // A saved user message registers before OpenCode reports busy.
          if (end === "foreground-second-busy") yield* push(status("busy"));
          const starting = yield* harness
            .startTurn("follow up", undefined, undefined, false, "next")
            .pipe(Effect.forkScoped);
          yield* TestClock.adjust(0);
          assert.equal(promptIds.length, 1, "foreground waits for the later buffered execution");
          if (end === "foreground-second-saved") {
            yield* push(status("busy"));
            yield* push({
              type: "message.updated",
              properties: {
                sessionID: root,
                info: {
                  id: "msg_second_wake_assistant",
                  sessionID: root,
                  role: "assistant",
                  parentID: "msg_second_background_result",
                  time: { created: 4, completed: 5 },
                },
              },
            });
            assert.equal(promptIds.length, 1, "the later execution's reply cannot release it");
          }
          yield* push(status("idle"));
          yield* Fiber.join(starting);
          assert.equal(promptIds.length, 2);
          if (end === "foreground-second-saved") {
            yield* push({ type: "session.idle", properties: { sessionID: root } });
            // An earlier reply cannot admit the foreground prompt.
            yield* harness.awaitLatestTurn((turn) => turn.status === "running");
          }
          return;
        }
        if (end === "sequential" || end === "sequential-buffered") {
          const secondResult = Effect.gen(function* () {
            yield* push(user("msg_second_background_result"));
            yield* push(status("busy"));
            yield* push({
              type: "message.part.updated",
              properties: {
                sessionID: root,
                time: 4,
                part: {
                  id: "prt_second_wake",
                  sessionID: root,
                  messageID: "msg_second_wake_assistant",
                  type: "text",
                  text: "SECOND_WAKE_OK",
                  time: { start: 4, end: 5 },
                },
              },
            });
            yield* push(status("idle"));
          });
          // Both results can settle before the first continuation is admitted.
          if (end === "sequential-buffered") yield* secondResult;
          yield* harness.startTurn("", undefined, undefined, false, "wake-one", {});
          yield* awaitTerminal;
          if (end === "sequential") yield* secondResult;
          assert.equal(offers.length, 2, "completed sequential wakes each offer once");
          yield* harness.startTurn("", undefined, undefined, false, "wake-two", {});
          const events = yield* harness.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          );
          const terminal = events.find((event) => event.type === "turn.terminal");
          assert.isTrue(
            events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "assistant_message" &&
                event.turnItem.text === "SECOND_WAKE_OK" &&
                event.turnItem.providerTurnId === terminal?.providerTurnId,
            ),
          );
          assert.equal(promptIds.length, 1, "continuations never submit another prompt");
          const turns = yield* harness.awaitTurns(
            (turns) => turns.length === 3 && turns.every((turn) => turn.completedAt !== null),
          );
          assert.deepEqual(
            turns.map((turn) => turn.status),
            ["completed", "completed", "completed"],
          );
          return;
        }
        if (
          end === "foreground-buffered" ||
          end === "foreground-buffered-error" ||
          end === "foreground"
        ) {
          if (end === "foreground-buffered" || end === "foreground-buffered-error")
            yield* harness.startTurn("follow up", undefined, undefined, false, "next");
          assert.equal(promptIds.length, 2, "the foreground prompt is submitted");
          yield* harness.awaitLatestTurn((turn) => turn.status === "running");
          yield* push(user(promptIds[1]!));
          yield* push({
            type: "message.part.updated",
            properties: {
              sessionID: root,
              time: 4,
              part: {
                id: "prt_foreground",
                sessionID: root,
                messageID: "msg_foreground_assistant",
                type: "text",
                text: "FOREGROUND_OK",
                time: { start: 4, end: 5 },
              },
            },
          });
          yield* push({
            type: "message.updated",
            properties: {
              sessionID: root,
              info: {
                id: "msg_foreground_assistant",
                sessionID: root,
                role: "assistant",
                parentID: promptIds[1]!,
                time: { created: 4, completed: 5 },
              },
            },
          });
          yield* push(status("idle"));
        }
        if (
          end === "foreground" ||
          end === "foreground-buffered" ||
          end === "foreground-buffered-error"
        ) {
          const events = yield* harness.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          );
          const terminal = Array.from(events).find((event) => event.type === "turn.terminal");
          assert.equal(terminal?.status, "completed");
          assert.isTrue(
            Array.from(events).some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "assistant_message" &&
                event.turnItem.providerTurnId === terminal?.providerTurnId &&
                event.turnItem.text === "WAKE_OK",
            ),
            "the foreground turn carries the wake's output",
          );
          assert.isTrue(
            Array.from(events).some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "assistant_message" &&
                event.turnItem.providerTurnId === terminal?.providerTurnId &&
                event.turnItem.text === "FOREGROUND_OK",
            ),
            "the foreground prompt retains its own output",
          );
        } else {
          yield* push(user("msg_background_result"));
          yield* push(status("idle"));
          yield* push({ type: "session.idle", properties: { sessionID: root } });
        }
        assert.equal(
          offers.length,
          state === "settled" ? 1 : 0,
          "duplicate message and idle events must not offer twice",
        );
        const offer = offers[0];
        if (offer?.dispatchIfCurrent === undefined) return;
        if (
          end === "stop" ||
          end === "cancelled" ||
          end === "stop-failure" ||
          end === "cancelled-failure"
        ) {
          const stopping = yield* (
            end === "stop" || end === "stop-failure"
              ? harness.runtime.interruptTurn({
                  providerThread: harness.providerThread,
                  providerTurnId: ProviderTurnId.make("provider-turn:settled"),
                  requestRuntimeRestart: true,
                })
              : offer.onRunEndedWithoutStarting!()
          ).pipe(Effect.exit, Effect.forkScoped);
          yield* Effect.promise(() => abortStarted.promise);
          const replacement = yield* harness
            .startTurn("replacement", undefined, undefined, false, "replacement")
            .pipe(Effect.exit, Effect.forkScoped);
          const submittedDuringAbort = yield* TestClock.adjust(0).pipe(
            Effect.andThen(Effect.sync(() => promptIds.length)),
            Effect.ensuring(Effect.sync(() => abortFinished.resolve())),
          );
          const stopped = yield* Fiber.join(stopping);
          assert.equal(Exit.isFailure(stopped), end === "stop-failure");
          assert.isTrue(Exit.isSuccess(yield* Fiber.join(replacement)));
          assert.isFalse(submittedWhileAborting, "old abort cannot target replacement work");
          assert.equal(submittedDuringAbort, 1, "replacement waits for native cleanup");
        }
        assert.deepEqual(
          aborted,
          end === "foreground" ||
            end === "foreground-buffered" ||
            end === "foreground-buffered-error"
            ? []
            : [root, "ses_descendant"],
          "an unadmitted wake cleans up its root and descendants",
        );
        const dispatched = yield* offer.dispatchIfCurrent(Effect.succeed("run"));
        assert.isTrue(Option.isNone(dispatched), "an ended or taken wake must not start a run");
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("an MCP tool approval names the tool and its arguments, not the wildcard", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const harness = yield* makeOpenCodeRuntimeHarness("mcp-approval", "root", {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          promptAsync: async () => ({ data: true }),
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
      });
      yield* harness.startTurn();
      const received = yield* harness.runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
        ),
        Stream.take(2),
        Stream.runCollect,
        Effect.forkScoped,
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.part.updated",
          properties: {
            sessionID: "root",
            part: {
              id: "mcp-part",
              sessionID: "root",
              messageID: "assistant",
              type: "tool",
              callID: "mcp-call",
              tool: "t3-code_task_get",
              state: {
                status: "pending",
                input: {},
                raw: "",
              },
            },
          },
        }),
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "permission.asked",
          properties: {
            id: "request",
            sessionID: "root",
            permission: "t3-code_task_get",
            patterns: ["*"],
            always: ["*"],
            metadata: {},
            tool: { messageID: "assistant", callID: "mcp-call" },
          },
        }),
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.part.updated",
          properties: {
            sessionID: "root",
            part: {
              id: "mcp-part",
              sessionID: "root",
              messageID: "assistant",
              type: "tool",
              callID: "mcp-call",
              tool: "t3-code_task_get",
              state: {
                status: "running",
                input: { id: "task-1" },
                title: "task_get",
                metadata: {},
                time: { start: 1 },
              },
            },
          },
        }),
      );
      const [asked, refreshed] = yield* Fiber.join(received);
      const prompt = (event: typeof asked) =>
        event?.type === "turn_item.updated" && event.turnItem.type === "approval_request"
          ? event.turnItem.prompt
          : undefined;
      // OpenCode asks before the part carries its arguments; the waiting card gains them.
      assert.strictEqual(prompt(asked), "t3-code_task_get");
      assert.strictEqual(prompt(refreshed), "t3-code_task_get\nid: task-1");
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect.each([true, false])(
    "sends the orchestration block in the system prompt only when wanted (%s)",
    (orchestrationInstructions) =>
      Effect.gen(function* () {
        const suffix = `orchestration-${orchestrationInstructions}`;
        const threadId = ThreadId.make(`thread-opencode-${suffix}`);
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("environment-opencode"),
          threadId,
          providerSessionId: `mcp-session-${suffix}`,
          providerInstanceId: ProviderInstanceId.make(`opencode-${suffix}`),
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer secret-opencode-token",
          browserToolsAvailable: true,
          orchestrationInstructions,
        });
        yield* Effect.addFinalizer(() => mcpSessions.clear(threadId));
        const prompted = promiseGate<{ readonly system?: string }>();
        let mcpAdded = false;
        const harness = yield* makeOpenCodeRuntimeHarness(
          suffix,
          "root",
          {
            event: { subscribe: async () => ({ stream: asyncEventStream().stream }) },
            mcp: {
              add: async () => {
                mcpAdded = true;
                return { data: {} };
              },
            },
            session: {
              create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
              promptAsync: async (input: { readonly system?: string }) => {
                prompted.resolve(input);
                return { data: true };
              },
              abort: async () => ({ data: true }),
              children: async () => ({ data: [] }),
            },
          },
          {},
          { external: false },
        );
        yield* harness.startTurn();
        const { system } = yield* Effect.promise(() => prompted.promise);

        assert.isTrue(mcpAdded);
        assert.include(system ?? "", "<runtime_info>");
        if (orchestrationInstructions) assert.include(system ?? "", "Cue orchestration");
        else assert.notInclude(system ?? "", "Cue orchestration");
      }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  // OpenCode 1.18.32 background tasks complete at launch; children stay busy after root settlement.
  // Event order from a live 1.19.5 run: the child reports busy only after the launch completes.
  it.effect.each([
    { case: "finishes", ending: "idle", outcome: "completed" },
    { case: "never starts and the thread is stopped", ending: "stop", outcome: "interrupted" },
  ])("keeps a background task's subagent running until its child $case", ({ ending, outcome }) =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const push = (event: unknown) => Effect.promise(() => nativeEvents.push(event));
      const root = "ses_root";
      const child = "ses_child";
      let promptId = "";
      const aborted: Array<string> = [];
      const harness = yield* makeOpenCodeRuntimeHarness("background-child", root, {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: root, time: { created: 1, updated: 1 } } }),
          get: async () => ({
            data: { id: child, parentID: root, permission: [], time: { created: 2, updated: 2 } },
          }),
          update: async () => ({ data: { id: child, parentID: root } }),
          promptAsync: async (input: { messageID: string }) => {
            promptId = input.messageID;
            return { data: true };
          },
          abort: async (input: { sessionID: string }) => {
            aborted.push(input.sessionID);
            if (ending === "stop-failure" && input.sessionID === root)
              throw new Error("root abort failed");
            return { data: true };
          },
          children: async (input: { sessionID: string }) => ({
            data: input.sessionID === root ? [{ id: child }] : [],
          }),
        },
      });
      const hasPendingBackgroundWork = harness.runtime.hasPendingBackgroundWork;
      if (hasPendingBackgroundWork === undefined) {
        return yield* Effect.die("OpenCode runtime must expose hasPendingBackgroundWork.");
      }
      yield* harness.startTurn();
      const received = yield* harness.events.pipe(
        Stream.takeUntil(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.status !== "running",
        ),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const taskPart = (status: "running" | "completed") => ({
        type: "message.part.updated",
        properties: {
          sessionID: root,
          part: {
            id: "prt_task",
            sessionID: root,
            messageID: "msg_root_assistant",
            type: "tool",
            tool: "task",
            callID: "call_task",
            state: {
              status,
              input: {
                description: "Background sleep task",
                prompt: "sleep",
                subagent_type: "general",
              },
              title: "Background sleep task",
              metadata: { parentSessionId: root, sessionId: child, background: true },
              time: { start: 3, ...(status === "completed" ? { end: 3 } : {}) },
              ...(status === "completed" ? { output: "Background task started" } : {}),
            },
          },
        },
      });
      const status = (sessionID: string, type: "busy" | "idle") => ({
        type: "session.status",
        properties: { sessionID, status: { type } },
      });

      yield* push({
        type: "message.updated",
        properties: {
          sessionID: root,
          info: { id: promptId, sessionID: root, role: "user", time: { created: 1 } },
        },
      });
      yield* push(status(root, "busy"));
      yield* push({
        type: "session.created",
        properties: {
          sessionID: child,
          info: { id: child, parentID: root, time: { created: 2, updated: 2 } },
        },
      });
      yield* push(taskPart("running"));
      const starts = ending !== "stop" && ending !== "stop-failure" && ending !== "error";
      if (starts) {
        yield* push({
          type: "message.updated",
          properties: {
            sessionID: child,
            info: { id: "msg_child_prompt", sessionID: child, role: "user", time: { created: 2 } },
          },
        });
      }
      yield* push(taskPart("completed"));
      if (starts) yield* push(status(child, "busy"));
      yield* push(status(root, "idle"));
      assert.equal(yield* hasPendingBackgroundWork, starts, "a running child pins idle release");

      if (ending === "stop" || ending === "stop-failure") {
        if (ending === "stop-failure") {
          yield* push({
            type: "message.updated",
            properties: {
              sessionID: root,
              info: { id: "msg_wake", sessionID: root, role: "user", time: { created: 4 } },
            },
          });
          yield* push(status(root, "busy"));
        }
        const stopped = yield* harness.runtime
          .interruptTurn({
            providerThread: harness.providerThread,
            providerTurnId: ProviderTurnId.make("provider-turn:settled"),
            requestRuntimeRestart: true,
          })
          .pipe(Effect.exit);
        assert.equal(Exit.isFailure(stopped), ending === "stop-failure");
        assert.include(aborted, child, "root abort failure must not skip native child cleanup");
      } else {
        if (ending !== "idle") {
          yield* push({
            type: "session.error",
            properties: {
              sessionID: child,
              error:
                ending === "abort"
                  ? { name: "MessageAbortedError", data: {} }
                  : { name: "UnknownError", data: { message: "model unavailable" } },
            },
          });
        }
        yield* push(status(child, "idle"));
        yield* push({ type: "session.idle", properties: { sessionID: child } });
      }
      assert.isFalse(yield* hasPendingBackgroundWork, "an idle child must not pin idle release");
      assert.deepEqual(
        (yield* Fiber.join(received)).flatMap((event) =>
          event.type === "subagent.updated"
            ? [`subagent ${event.subagent.status}`]
            : event.type === "turn.terminal"
              ? [`root turn ${event.status}`]
              : [],
        ),
        ["subagent running", "subagent running", "root turn completed", `subagent ${outcome}`],
      );
    }).pipe(Effect.provide(layerSession)),
  );

  // After a restart the adapter no longer holds the child, so its earlier turns come from OpenCode.
  it.effect.each([
    { case: "in memory", restarted: false },
    { case: "after a restart", restarted: true },
  ])("appends a resumed task child's turn after its earlier turns ($case)", ({ restarted }) =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const push = (event: unknown) => Effect.promise(() => nativeEvents.push(event));
      const root = "ses_root";
      const child = "ses_child";
      let promptId = "";
      const harness = yield* makeOpenCodeRuntimeHarness("resumed-child", root, {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: root, time: { created: 1, updated: 1 } } }),
          get: async () => ({
            data: { id: child, parentID: root, permission: [], time: { created: 2, updated: 2 } },
          }),
          update: async () => ({ data: { id: child, parentID: root } }),
          promptAsync: async (input: { messageID: string }) => {
            promptId = input.messageID;
            return { data: true };
          },
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
          // OpenCode may have stored the resume prompt before its event reaches the adapter.
          messages: async () => ({
            data: [
              { info: { id: "msg_child_first", role: "user" }, parts: [] },
              { info: { id: "msg_child_resume", role: "user" }, parts: [] },
            ],
          }),
        },
      });
      yield* harness.startTurn();
      const childTurns = yield* harness.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "provider_turn.updated" &&
            event.providerTurn.status === "running" &&
            event.providerTurn.providerThreadId.includes(child),
        ),
        Stream.take(restarted ? 1 : 2),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const taskPart = (partId: string, status: "running" | "completed", taskId?: string) => ({
        type: "message.part.updated",
        properties: {
          sessionID: root,
          part: {
            id: partId,
            sessionID: root,
            messageID: "msg_root_assistant",
            type: "tool",
            tool: "task",
            callID: `call_${partId}`,
            state: {
              status,
              input: {
                description: "Explore",
                prompt: "look around",
                subagent_type: "general",
                ...(taskId === undefined ? {} : { task_id: taskId }),
              },
              title: "Explore",
              metadata: { parentSessionId: root, sessionId: child },
              time: { start: 3, ...(status === "completed" ? { end: 4 } : {}) },
              ...(status === "completed" ? { output: "done" } : {}),
            },
          },
        },
      });
      const childPrompt = (id: string, created: number) => ({
        type: "message.updated",
        properties: {
          sessionID: child,
          info: { id, sessionID: child, role: "user", time: { created } },
        },
      });
      const status = (sessionID: string, type: "busy" | "idle") => ({
        type: "session.status",
        properties: { sessionID, status: { type } },
      });

      yield* push({
        type: "message.updated",
        properties: {
          sessionID: root,
          info: { id: promptId, sessionID: root, role: "user", time: { created: 1 } },
        },
      });
      yield* push(status(root, "busy"));
      if (!restarted) {
        yield* push(taskPart("prt_task_first", "running"));
        yield* push(childPrompt("msg_child_first", 3));
        yield* push(status(child, "busy"));
        yield* push(status(child, "idle"));
        yield* push({ type: "session.idle", properties: { sessionID: child } });
        yield* push(taskPart("prt_task_first", "completed"));
      }
      // The lead resumes the same child session by passing its task_id.
      yield* push(taskPart("prt_task_resume", "running", child));
      yield* push(childPrompt("msg_child_resume", 5));
      yield* push(status(child, "busy"));

      const turns = Array.from(yield* Fiber.join(childTurns)).flatMap((event) =>
        event.type === "provider_turn.updated" ? [event.providerTurn] : [],
      );
      assert.equal(new Set(turns.map((turn) => turn.providerThreadId)).size, 1);
      assert.deepEqual(
        turns.map((turn) => turn.ordinal),
        restarted ? [2] : [1, 2],
      );
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect("projects OpenCode read output and search titles from native tool calls", () =>
    Effect.gen(function* () {
      const directoryOutput =
        "<path>/workspace/src</path>\n<type>directory</type>\n<entries>\nenv.ts\nlib/\n\n(2 entries)\n</entries>";
      const fileOutput =
        "<path>/workspace/src/env.ts</path>\n<type>file</type>\n<content>\n1: hello\n2: </content> literal\n3: world\n</content>";
      const fileWithInstructions =
        "<path>/workspace/src/env.ts</path>\n<type>file</type>\n<content>1: hello\n\n(End of file - total 1 lines)\n</content>\n\n<system-reminder>\nProject instructions\n</system-reminder>";
      const missingPath = directoryOutput.slice(directoryOutput.indexOf("<type>"));
      const missingClose = fileOutput.slice(0, fileOutput.lastIndexOf("\n</content>"));
      const nativeEvents = asyncEventStream();
      const nativeSessionId = "native-opencode-search";
      const harness = yield* makeOpenCodeRuntimeHarness("search-projection", nativeSessionId, {
        event: {
          subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
            options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
            return { stream: nativeEvents.stream };
          },
        },
        mcp: { status: async () => ({ data: {} }) },
        session: {
          create: async () => ({
            data: { id: nativeSessionId, time: { created: 1, updated: 1 } },
          }),
          promptAsync: async () => ({ data: true }),
        },
      });
      yield* harness.startTurn();
      const received = yield* harness.events.pipe(
        Stream.takeUntil(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
        ),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const toolCalls = [
        ["read", { filePath: "src/env.ts" }, "---\nfile body"],
        ["read", { filePath: "/workspace/src" }, directoryOutput],
        ["read", { filePath: "/workspace/src/env.ts" }, fileOutput],
        ["read", { filePath: "/workspace/src/env.ts" }, fileWithInstructions],
        ["read", { filePath: "/workspace/src" }, missingPath],
        ["read", { filePath: "/workspace/src/env.ts" }, missingClose],
        ["custom_read", { filePath: "/workspace/src" }, directoryOutput],
        ["grep", { pattern: "TODO", path: "apps/web" }, "---\nfile body"],
        ["websearch", { query: "OpenCode documentation" }, "---\nfile body"],
        ["glob", { pattern: "missing", path: "apps/web" }, ""],
        ["codesearch", {}, " \n\t"],
      ] as const;
      for (const [index, [tool, input, output]] of toolCalls.entries()) {
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "message.part.updated",
            properties: {
              sessionID: nativeSessionId,
              part: {
                id: `part-${index}`,
                sessionID: nativeSessionId,
                messageID: "assistant-search",
                type: "tool",
                callID: `call-${index}`,
                tool,
                state: {
                  status: "completed",
                  input,
                  output,
                  title: tool,
                  metadata: {},
                  time: { start: 1, end: 2 },
                },
              },
            },
          }),
        );
      }
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.compacted",
          properties: { sessionID: nativeSessionId },
        }),
      );
      const items = (yield* Fiber.join(received)).flatMap((event) =>
        event.type === "turn_item.updated" ? [event.turnItem] : [],
      );
      const reads = items.filter((item) => item.type === "dynamic_tool");
      assert.equal(reads[0]?.title, "Read src/env.ts");
      assert.deepEqual(
        reads.map((item) => ({ toolName: item.toolName, output: item.output })),
        [
          { toolName: "read", output: "---\nfile body" },
          { toolName: "read", output: "env.ts\nlib/\n\n(2 entries)" },
          { toolName: "read", output: "1: hello\n2: </content> literal\n3: world" },
          {
            toolName: "read",
            output:
              "1: hello\n\n(End of file - total 1 lines)\n\n<system-reminder>\nProject instructions\n</system-reminder>",
          },
          { toolName: "read", output: missingPath },
          { toolName: "read", output: missingClose },
          { toolName: "custom_read", output: directoryOutput },
        ],
      );
      const grep = items.find((item) => item.type === "file_search");
      assert.equal(grep?.title, "Searched TODO in web");
      assert.equal(grep?.type === "file_search" ? grep.pattern : null, "TODO");
      assert.deepEqual(grep?.type === "file_search" ? grep.results : null, [
        { fileName: "apps/web", preview: "---\nfile body" },
      ]);
      const webSearch = items.find((item) => item.type === "web_search");
      assert.deepEqual(webSearch?.type === "web_search" ? webSearch.patterns : null, [
        "OpenCode documentation",
      ]);
      assert.deepEqual(webSearch?.type === "web_search" ? webSearch.results : null, [
        { snippet: "---\nfile body" },
      ]);
      const emptyFileSearch = items.find(
        (item) => item.type === "file_search" && item.pattern === "missing",
      );
      assert.ok(emptyFileSearch?.type === "file_search");
      assert.equal(emptyFileSearch.results, undefined);
      const emptyWebSearch = items.find(
        (item) => item.type === "web_search" && item.patterns === undefined,
      );
      assert.ok(emptyWebSearch?.type === "web_search");
      assert.equal(emptyWebSearch.results, undefined);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("presents OpenCode MCP calls without treating remote tools as local edits", () =>
    Effect.gen(function* () {
      const output =
        "<path>/workspace/src</path>\n<type>directory</type>\n<entries>\nenv.ts\nlib/\n\n(2 entries)\n</entries>";
      const nativeEvents = asyncEventStream();
      const nativeSessionId = "native-opencode-mcp";
      let statusReads = 0;
      const harness = yield* makeOpenCodeRuntimeHarness("mcp-presentation", nativeSessionId, {
        event: {
          subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
            options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
            return { stream: nativeEvents.stream };
          },
        },
        session: {
          create: async () => ({ data: { id: nativeSessionId, time: { created: 1, updated: 1 } } }),
          promptAsync: async () => ({ data: true }),
        },
        mcp: {
          status: async () => {
            statusReads++;
            return {
              data: {
                "my.server_with_underscores": { status: "connected" },
                ambiguous: { status: "connected" },
                ambiguous_server: { status: "connected" },
                code: { status: "connected" },
                apply: { status: "connected" },
              },
            };
          },
        },
      });
      yield* harness.startTurn();
      const received = yield* harness.events.pipe(
        Stream.takeUntil(
          (event) => event.type === "turn_item.updated" && event.turnItem.type === "compaction",
        ),
        Stream.runCollect,
        Effect.forkScoped,
      );
      for (const status of ["running", "completed", "error"] as const) {
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "message.part.updated",
            properties: {
              sessionID: nativeSessionId,
              part: {
                id: "mcp-part",
                sessionID: nativeSessionId,
                messageID: "mcp-assistant",
                type: "tool",
                callID: "mcp-call",
                tool: "my_server_with_underscores_edit_document",
                state: {
                  status,
                  input: { document: "remote-doc" },
                  title: "Edit remote document",
                  metadata: {},
                  output,
                  attachments: [
                    {
                      type: "file",
                      mime: "image/png",
                      url: "data:image/png;base64,iVBORw0KGgo=",
                    },
                  ],
                  error: "failed",
                  time: { start: 1, end: 2 },
                },
              },
            },
          }),
        );
      }
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.part.updated",
          properties: {
            sessionID: nativeSessionId,
            part: {
              id: "ambiguous-part",
              sessionID: nativeSessionId,
              messageID: "mcp-assistant",
              type: "tool",
              callID: "ambiguous-call",
              tool: "ambiguous_server_edit_document",
              state: {
                status: "completed",
                input: {},
                title: "Ambiguous tool",
                metadata: {},
                output: "",
                time: { start: 1, end: 2 },
              },
            },
          },
        }),
      );
      for (const tool of ["code_search", "apply_patch"]) {
        yield* Effect.promise(() =>
          nativeEvents.push({
            type: "message.part.updated",
            properties: {
              sessionID: nativeSessionId,
              part: {
                id: `native-${tool}`,
                sessionID: nativeSessionId,
                messageID: "mcp-assistant",
                type: "tool",
                callID: `native-${tool}`,
                tool,
                state: {
                  status: "completed",
                  input: { query: "needle", filePath: "local.ts" },
                  title: `Native ${tool}`,
                  metadata: {},
                  output: "done",
                  time: { start: 1, end: 2 },
                },
              },
            },
          }),
        );
      }
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.compacted",
          properties: { sessionID: nativeSessionId },
        }),
      );
      const allItems = (yield* Fiber.join(received)).flatMap((event) =>
        event.type === "turn_item.updated" ? [event.turnItem] : [],
      );
      assert.equal(
        allItems.find((item) => item.title === "Native code_search")?.type,
        "web_search",
      );
      assert.equal(
        allItems.find((item) => item.title === "Native apply_patch")?.type,
        "file_change",
      );
      const items = allItems.filter((item) => item.type === "dynamic_tool");
      assert.deepEqual(
        items.slice(0, 3).map((item) => item.status),
        ["running", "completed", "failed"],
      );
      assert.deepEqual(
        items.slice(0, 3).map((item) => item.title),
        ["Edit remote document", "Edit remote document", "edit document"],
      );
      for (const item of items.slice(0, 3)) {
        assert.deepEqual(item.toolSource, {
          key: "mcp:my.server_with_underscores",
          name: "my.server with underscores",
          kind: "integration",
        });
        assert.deepEqual(item.input, { document: "remote-doc" });
      }
      assert.deepEqual(toolOutputImages(items[1]?.output), [
        { mimeType: "image/png", data: "iVBORw0KGgo=" },
      ]);
      assert.equal(items[3]?.toolName, "ambiguous_server_edit_document");
      assert.isUndefined(items[3]?.toolSource);
      assert.equal(statusReads, 1);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("admits a native command on its user receipt before generation completes", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const release = promiseGate<void>();
      const calls = yield* Queue.unbounded<{
        messageID: string;
        command: string;
        arguments: string;
        model: string;
        parts: ReadonlyArray<{ type: string; filename: string }>;
      }>();
      let promptCalls = 0;
      const sessionId = "native-command";
      const harness = yield* makeOpenCodeRuntimeHarness(
        "native-command",
        sessionId,
        {
          event: {
            subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
              options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
              return { stream: nativeEvents.stream };
            },
          },
          command: { list: async () => ({ data: [{ name: "git/review" }] }) },
          session: {
            create: async () => ({ data: { id: sessionId, time: { created: 1, updated: 1 } } }),
            command: async (input: {
              messageID: string;
              command: string;
              arguments: string;
              model: string;
              parts: ReadonlyArray<{ type: string; filename: string }>;
            }) => {
              Queue.offerUnsafe(calls, input);
              await release.promise;
              return { data: true };
            },
            promptAsync: async () => {
              promptCalls++;
              return { data: true };
            },
          },
        },
        { resolveAttachmentPath: () => "/workspace/review-notes.txt" },
        {
          attachments: [
            {
              type: "file",
              id: "notes",
              name: "review-notes.txt",
              mimeType: "text/plain",
              sizeBytes: 24,
            },
          ],
        },
      );
      const start = yield* harness.startTurn("/git/review staged changes").pipe(Effect.forkScoped);
      const call = yield* Queue.take(calls);
      assert.equal(call.command, "git/review");
      assert.equal(call.arguments, "staged changes");
      assert.equal(call.model, "anthropic/claude-sonnet");
      assert.deepEqual(
        call.parts.map((part) => part.filename),
        ["review-notes.txt"],
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.updated",
          properties: {
            sessionID: sessionId,
            info: {
              id: call.messageID,
              sessionID: sessionId,
              role: "user",
              time: { created: DateTime.toEpochMillis(harness.now) },
            },
          },
        }),
      );
      yield* Fiber.join(start);
      assert.equal(promptCalls, 0);
      release.resolve();
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps an admitted native command running when its HTTP request times out", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const commandCalled = promiseGate<string>();
      let rejectCommand!: (cause: unknown) => void;
      const commandResponse = new Promise<never>((_, reject) => {
        rejectCommand = reject;
      });
      const sessionId = "native-command-timeout";
      const harness = yield* makeOpenCodeRuntimeHarness("native-command-timeout", sessionId, {
        event: {
          subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
            options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
            return { stream: nativeEvents.stream };
          },
        },
        command: { list: async () => ({ data: [{ name: "review" }] }) },
        session: {
          create: async () => ({ data: { id: sessionId, time: { created: 1, updated: 1 } } }),
          command: (input: { messageID: string }) => {
            commandCalled.resolve(input.messageID);
            return commandResponse;
          },
        },
      });
      const start = yield* harness.startTurn("/review staged changes").pipe(Effect.forkScoped);
      const messageID = yield* Effect.promise(() => commandCalled.promise);
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.updated",
          properties: {
            sessionID: sessionId,
            info: {
              id: messageID,
              sessionID: sessionId,
              role: "user",
              time: { created: DateTime.toEpochMillis(harness.now) },
            },
          },
        }),
      );
      yield* Fiber.join(start);
      const terminal = yield* harness.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.take(1),
        Stream.runCollect,
        Effect.forkScoped,
      );

      // Node's fetch gives up on a command still running in OpenCode after 300 s.
      rejectCommand(
        new TypeError("fetch failed", {
          cause: Object.assign(new Error("Headers Timeout Error"), {
            name: "HeadersTimeoutError",
            code: "UND_ERR_HEADERS_TIMEOUT",
          }),
        }),
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.status",
          properties: { sessionID: sessionId, status: { type: "busy" } },
        }),
      );
      yield* Effect.promise(() =>
        nativeEvents.push({ type: "session.idle", properties: { sessionID: sessionId } }),
      );

      const [event] = yield* Fiber.join(terminal);
      assert.equal(
        event?.type === "turn.terminal" ? event.status : undefined,
        "completed",
        "a command admitted by its user receipt must not fail when its HTTP request times out",
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("compacts with the native summarize API and emits a completed compaction", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const summarizeCalls: Array<unknown> = [];
      let promptCalls = 0;
      const harness = yield* makeOpenCodeRuntimeHarness("compact", "native-opencode-compact", {
        event: {
          subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
            options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
            return { stream: nativeEvents.stream };
          },
        },
        session: {
          create: async () => ({
            data: { id: "native-opencode-compact", time: { created: 1, updated: 1 } },
          }),
          summarize: async (input: unknown) => {
            summarizeCalls.push(input);
            return { data: true };
          },
          promptAsync: async () => {
            promptCalls += 1;
            return { data: true };
          },
        },
      });
      yield* harness.startTurn("/compact");
      const events = yield* harness.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      assert.deepEqual(summarizeCalls, [
        {
          sessionID: "native-opencode-compact",
          providerID: "anthropic",
          modelID: "claude-sonnet",
          auto: false,
        },
      ]);
      assert.equal(promptCalls, 0);
      assert.equal(
        events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "compaction" &&
            event.turnItem.status === "completed",
        ).length,
        1,
      );
      assert.isTrue(
        events.some((event) => event.type === "turn.terminal" && event.status === "completed"),
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("prepares a background compaction on a fork while the turn keeps running", () =>
    Effect.gen(function* () {
      const harness = yield* makeBackgroundCompactionHarness("prepare", {
        source: [
          ...BACKGROUND_COMPACTION_SOURCE,
          { info: { id: "msg-5", role: "assistant", time: { created: 3 } }, parts: [] },
        ],
        copy: compactedCopy("copy", 4),
        duringTurn: true,
      });
      assert.equal(harness.prepared.nativeThreadId, harness.copyId);
      assert.deepEqual(harness.calls.fork, [{ sessionID: harness.sourceId, messageID: "msg-5" }]);
      assert.deepEqual(harness.calls.summarize, [
        { sessionID: harness.copyId, ...NATIVE_MODEL, auto: false },
      ]);
      assert.equal(harness.calls.abort, 0);
      assert.deepEqual(
        harness.calls.promptAsync.map((call) => call.sessionID),
        [harness.sourceId],
      );
      const again = yield* harness.startTurn("again").pipe(Effect.flip);
      assert.propertyVal(again.cause, "reason", "previous_turn_active");

      const continued = [...harness.sessions.get(harness.copyId)!, nativeUser("msg-7", "keep me")];
      harness.sessions.set(harness.copyId, continued);
      yield* harness.runtime.discardPreparedCompaction!(harness.prepared);
      assert.deepEqual(harness.sessions.get(harness.copyId), continued);

      const edited = yield* makeBackgroundCompactionHarness("edited-at-creation", {
        source: BACKGROUND_COMPACTION_SOURCE,
        copy: compactedCopy("copy", 4).with(0, nativeUser("copy-0", "edited")),
      }).pipe(Effect.flip);
      assert.propertyVal(edited, "detail", "OpenCode's copy does not match the cut");

      const empty = yield* makeBackgroundCompactionHarness("empty-summary", {
        source: BACKGROUND_COMPACTION_SOURCE,
        copy: [
          ...compactedCopy("copy", 4).slice(0, -1),
          nativeAssistant("summary", [], { summary: true, finish: "stop" }),
        ],
      }).pipe(Effect.flip);
      assert.propertyVal(empty, "detail", "OpenCode did not compact the copy");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("moves the thread to the compacted copy with the work done since the cut", () =>
    Effect.gen(function* () {
      const harness = yield* makeBackgroundCompactionHarness("apply", {
        source: [
          ...BACKGROUND_COMPACTION_SOURCE,
          nativeAssistant("msg-5", [
            {
              type: "tool",
              tool: "bash",
              callID: "call-1",
              state: {
                status: "completed",
                input: { command: "echo TAIL" },
                output: "TAIL-OUTPUT",
                title: "echo",
                metadata: {},
                time: { start: 1, end: 2 },
              },
            },
          ]),
          nativeAssistant("msg-6", [{ type: "text", text: "The tests print TAIL-OUTPUT." }]),
        ],
        copy: compactedCopy("copy", 4),
      });

      const moved = yield* harness.runtime.applyPreparedCompaction!({
        providerThread: harness.providerThread,
        prepared: harness.prepared,
        modelSelection: harness.modelSelection,
      });

      assert.equal(moved?.id, harness.providerThread.id);
      assert.equal(moved?.nativeThreadRef?.nativeId, harness.copyId);
      assert.equal(harness.calls.prompt.length, 1);
      const [tail] = harness.calls.prompt;
      assert.deepInclude(tail, {
        sessionID: harness.copyId,
        model: NATIVE_MODEL,
        agent: "build",
        noReply: true,
      });
      const [part] = (tail?.["parts"] ?? []) as ReadonlyArray<{
        synthetic?: boolean;
        text: string;
        metadata?: unknown;
      }>;
      assert.isTrue(part?.synthetic);
      assert.include(part?.text ?? "", 'Assistant called bash with {"command":"echo TAIL"}');
      assert.include(part?.text ?? "", "bash returned: TAIL-OUTPUT");
      assert.include(part?.text ?? "", "Assistant: The tests print TAIL-OUTPUT.");
      assert.notInclude(part?.text ?? "", "running them");

      // A late status from the original session must not switch the thread back.
      for (const sessionID of [harness.sourceId, harness.copyId]) {
        yield* Effect.promise(() =>
          harness.nativeEvents.push({
            type: "session.status",
            properties: { sessionID, status: { type: "busy" } },
          }),
        );
      }
      const active = yield* harness.events.pipe(
        Stream.filter((event) => event.type === "provider_thread.updated"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.equal(active.providerThread.nativeThreadRef?.nativeId, harness.copyId);

      // Turns from before the switch name the source's messages; it still holds them uncompacted.
      const turns = [
        providerTurn({ id: "turn-1", ordinal: 1, nativeId: "msg-1" }),
        providerTurn({ id: "turn-2", ordinal: 2, nativeId: "msg-3" }),
      ];
      const original = harness.sessions.get(harness.sourceId)!;
      harness.sessions.set(harness.sourceId, [...original, nativeUser("later", "more work")]);
      const rewound = yield* harness.runtime.rollbackThread({
        providerThread: moved!,
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("bg-rewind"),
          appRunOrdinal: 1,
          providerTurn: turns[0]!,
        },
        providerThreadTurns: turns,
      });
      const forked = yield* harness.runtime.forkThread({
        sourceProviderThread: moved!,
        sourceProviderTurns: turns,
        providerTurnId: turns[0]!.id,
        targetThreadId: ThreadId.make("thread-opencode-bg-fork"),
      });
      assert.equal(rewound.providerThread.nativeThreadRef?.nativeId, `${harness.sourceId}-fork-1`);
      assert.equal(forked.nativeThreadRef?.nativeId, `${harness.sourceId}-fork-2`);
      const lost = yield* harness.runtime
        .forkThread({
          sourceProviderThread: moved!,
          sourceProviderTurns: [
            ...turns,
            providerTurn({ id: "turn-3", ordinal: 3, nativeId: "msg-gone" }),
          ],
          providerTurnId: turns[1]!.id,
          targetThreadId: ThreadId.make("thread-opencode-bg-lost"),
        })
        .pipe(Effect.flip);
      assert.equal(lost._tag, "ProviderAdapterForkThreadError");
      assert.deepEqual(harness.calls.fork, [
        { sessionID: harness.sourceId, messageID: "msg-3" },
        { sessionID: harness.sourceId, messageID: "msg-3" },
      ]);

      harness.sessions.set(harness.sourceId, original.with(0, nativeUser("msg-1", "edited")));
      const stale = yield* harness.runtime
        .forkThread({
          sourceProviderThread: moved!,
          sourceProviderTurns: turns,
          providerTurnId: turns[0]!.id,
          targetThreadId: ThreadId.make("thread-opencode-bg-edited"),
        })
        .pipe(Effect.flip);
      assert.equal(stale._tag, "ProviderAdapterForkThreadError");
      harness.sessions.set(harness.sourceId, original);

      // Nine switches later the first source still holds the turn's boundary.
      let head = harness.copyId;
      for (let switches = 2; switches <= 9; switches += 1) {
        const next = `${harness.copyId}-${switches}`;
        const messages = harness.sessions.get(head)!;
        const snapshot = yield* Digest.Digest.use((digest) =>
          digest.digestHex(Digest.sha256, new TextEncoder().encode(encodeUnknownJson(messages))),
        ).pipe(Effect.provide(Digest.layerWebCrypto));
        const source = { id: head, count: messages.length, snapshot };
        harness.sessions.set(next, [
          {
            info: { id: `${next}-tail`, role: "user", time: { created: 5 } },
            parts: [
              {
                type: "text",
                text: "since",
                synthetic: true,
                metadata: { t3CompactedFrom: source },
              },
            ],
          },
        ]);
        head = next;
      }
      yield* harness.runtime.forkThread({
        sourceProviderThread: {
          ...moved!,
          nativeThreadRef: { ...moved!.nativeThreadRef!, nativeId: head },
        },
        sourceProviderTurns: turns,
        providerTurnId: turns[0]!.id,
        targetThreadId: ThreadId.make("thread-opencode-bg-deep"),
      });
      assert.deepEqual(harness.calls.fork.at(-1), {
        sessionID: harness.sourceId,
        messageID: "msg-3",
      });

      yield* harness.startTurn("next", moved!);
      assert.deepEqual(
        harness.calls.promptAsync.map((call) => call.sessionID),
        [harness.copyId],
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("forgets an applied copy that turn start did not commit", () =>
    Effect.gen(function* () {
      const harness = yield* makeBackgroundCompactionHarness("uncommitted", {
        source: BACKGROUND_COMPACTION_SOURCE,
        copy: compactedCopy("copy", 4),
      });
      const moved = yield* harness.runtime.applyPreparedCompaction!({
        providerThread: harness.providerThread,
        prepared: harness.prepared,
        modelSelection: harness.modelSelection,
      });
      assert.equal(moved?.nativeThreadRef?.nativeId, harness.copyId);
      assert.isDefined(yield* harness.runtime.compactionThreshold!(harness.copyId));

      yield* harness.runtime.discardPreparedCompaction!(harness.prepared);

      assert.isFalse(harness.sessions.has(harness.copyId));
      assert.isUndefined(yield* harness.runtime.compactionThreshold!(harness.copyId));
      yield* harness.startTurn("next");
      assert.deepEqual(
        harness.calls.promptAsync.map((call) => call.sessionID),
        [harness.sourceId],
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    "gains a message",
    "rewrites a message",
    "rewinds",
    "rewrites the tail",
    "drops the metadata",
  ] as const)(
    "keeps the source when a client or plugin %s while the copy is being written",
    (change) =>
      Effect.gen(function* () {
        const tailMessage = nativeAssistant("msg-5", [{ type: "text", text: "first answer" }]);
        const source = [...BACKGROUND_COMPACTION_SOURCE, tailMessage];
        let changeSession = () => {};
        const fixture = {
          source,
          copy: compactedCopy("copy", 4),
          sourceRevert: false,
          onPrompt: async (_events: unknown, part: { text: string; metadata?: unknown }) => {
            if (change === "rewrites the tail") part.text = "edited";
            else if (change === "drops the metadata") delete part.metadata;
            else changeSession();
          },
        };
        const harness = yield* makeBackgroundCompactionHarness(
          `late-${change.replaceAll(" ", "-")}`,
          fixture,
        );
        changeSession = () => {
          if (change === "rewinds") fixture.sourceRevert = true;
          else
            harness.sessions.set(
              harness.sourceId,
              change === "gains a message"
                ? [...source, nativeUser("msg-6", "one more thing")]
                : [
                    ...BACKGROUND_COMPACTION_SOURCE,
                    { ...tailMessage, parts: [{ type: "text", text: "rewritten answer" }] },
                  ],
            );
        };

        const moved = yield* harness.runtime.applyPreparedCompaction!({
          providerThread: harness.providerThread,
          prepared: harness.prepared,
          modelSelection: harness.modelSelection,
        });

        assert.equal(harness.calls.prompt.length, 1);
        assert.isNull(moved);
      }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps the source when its work arrives while the copy is being written", () =>
    Effect.gen(function* () {
      const harness = yield* makeBackgroundCompactionHarness("late-wake", {
        source: BACKGROUND_COMPACTION_SOURCE,
        copy: compactedCopy("copy", 4),
        onPrompt: (events) =>
          events.push({
            type: "message.updated",
            properties: {
              sessionID: "bg-late-wake",
              info: {
                id: "msg-late",
                sessionID: "bg-late-wake",
                role: "user",
                time: { created: 5 },
              },
            },
          }),
      });

      const moved = yield* harness.runtime.applyPreparedCompaction!({
        providerThread: harness.providerThread,
        prepared: harness.prepared,
        modelSelection: harness.modelSelection,
      });

      assert.isNull(moved);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    ["the source has a pending revert", { sourceRevert: true }],
    ["the cut is gone from the source", { source: BACKGROUND_COMPACTION_SOURCE.slice(0, 3) }],
    [
      "an earlier message was edited in place",
      { source: BACKGROUND_COMPACTION_SOURCE.with(2, nativeUser("msg-3", "cancel the tests")) },
    ],
    [
      "the tail contains an attachment",
      {
        source: [
          ...BACKGROUND_COMPACTION_SOURCE,
          nativeAssistant("msg-5", [
            { type: "file", mime: "image/png", url: "data:image/png;base64,AAAA" },
          ]),
        ],
      },
    ],
    [
      "the source compacted itself",
      { source: [...BACKGROUND_COMPACTION_SOURCE, ...compactedCopy("source", 0)] },
    ],
    [
      "the thread changed model since the cut",
      {
        source: [
          ...BACKGROUND_COMPACTION_SOURCE,
          nativeUser("msg-5", "go on", { providerID: "anthropic", modelID: "claude-opus" }),
        ],
      },
    ],
    [
      "the copy was edited",
      { changedCopy: compactedCopy("copy", 4).with(0, nativeUser("copy-0", "edited")) },
    ],
    ["a turn runs on the source", { startTurn: true }],
    ["the copy has a child session", { copyHasChild: true }],
    ["the copy keeps an attachment", { copy: compactedCopy("copy", 4, 0) }],
    // The summary and empty tail fit under 45 tokens. The retained turns do not.
    [
      "the copy's kept turns leave no room",
      { copy: compactedCopy("copy", 4, 2), limit: { context: 55, output: 10 } },
    ],
    ["OpenCode cannot say where it compacts", { limit: null }],
  ] as const)("keeps the source when %s", ([, override]) =>
    Effect.gen(function* () {
      const harness = yield* makeBackgroundCompactionHarness("stale", {
        source: "source" in override ? override.source : BACKGROUND_COMPACTION_SOURCE,
        copy: "copy" in override ? override.copy : compactedCopy("copy", 4),
        sourceRevert: "sourceRevert" in override,
        copyHasChild: "copyHasChild" in override,
        ...("limit" in override ? { limit: override.limit } : {}),
      });
      if ("changedCopy" in override) harness.sessions.set(harness.copyId, override.changedCopy);
      if ("startTurn" in override) yield* harness.startTurn("still working");

      const moved = yield* harness.runtime.applyPreparedCompaction!({
        providerThread: harness.providerThread,
        prepared: harness.prepared,
        modelSelection: harness.modelSelection,
      });

      if ("copyHasChild" in override) {
        yield* harness.runtime.discardPreparedCompaction!(harness.prepared);
        assert.isTrue(harness.sessions.has(harness.copyId));
      }
      assert.isNull(moved);
      assert.deepEqual(harness.calls.prompt, []);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("ends a turn on the provider thread it started on", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const harness = yield* makeOpenCodeRuntimeHarness(
        "forked-row",
        "native-opencode-forked-row",
        {
          event: {
            subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
              options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
              return { stream: nativeEvents.stream };
            },
          },
          session: {
            create: async () => ({
              data: { id: "native-opencode-forked-row", time: { created: 1, updated: 1 } },
            }),
            summarize: async () => ({ data: true }),
          },
        },
      );
      const forkedRow = {
        ...harness.providerThread,
        id: ProviderThreadId.make("provider-thread:opencode-test:forked-run-row"),
      };
      yield* harness.startTurn("/compact", forkedRow);
      const terminal = yield* harness.events.pipe(
        Stream.filter(
          (event): event is Extract<typeof event, { type: "turn.terminal" }> =>
            event.type === "turn.terminal",
        ),
        Stream.runHead,
      );
      assert.equal(Option.getOrUndefined(terminal)?.providerThreadId, forkedRow.id);
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("does not restore messages beyond OpenCode's persisted revert boundary", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const nativeSessionId = "native-opencode-reverted-snapshot";
      const messages = [
        {
          info: {
            id: "user-kept",
            sessionID: nativeSessionId,
            role: "user",
            time: { created: 1 },
          },
          parts: [{ type: "text", text: "keep this prompt" }],
        },
        {
          info: {
            id: "assistant-kept",
            sessionID: nativeSessionId,
            role: "assistant",
            time: { created: 2, completed: 3 },
          },
          parts: [{ type: "text", text: "keep this answer" }],
        },
        {
          info: {
            id: "user-reverted",
            sessionID: nativeSessionId,
            role: "user",
            time: { created: 4 },
          },
          parts: [{ type: "text", text: "remove this prompt" }],
        },
        {
          info: {
            id: "assistant-reverted",
            sessionID: nativeSessionId,
            role: "assistant",
            time: { created: 5, completed: 6 },
          },
          parts: [{ type: "text", text: "remove this answer" }],
        },
      ];
      const harness = yield* makeOpenCodeRuntimeHarness("reverted-snapshot", nativeSessionId, {
        event: {
          subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
            options.signal?.addEventListener("abort", () => nativeEvents.close(), {
              once: true,
            });
            return { stream: nativeEvents.stream };
          },
        },
        session: {
          create: async () => ({
            data: { id: nativeSessionId, time: { created: 1, updated: 1 } },
          }),
          get: async () => ({
            data: {
              id: nativeSessionId,
              time: { created: 1, updated: 6 },
              revert: { messageID: "user-reverted" },
            },
          }),
          messages: async () => ({ data: messages }),
        },
      });

      const snapshot = yield* harness.runtime.readThreadSnapshot({
        providerThread: harness.providerThread,
      });

      assert.deepEqual(
        snapshot.messages.map((message) => message.text),
        ["keep this prompt", "keep this answer"],
      );
      const providerPayload = snapshot.providerPayload as ReadonlyArray<{
        readonly info: { readonly id: string };
      }>;
      assert.deepEqual(
        providerPayload.map((entry) => entry.info.id),
        ["user-kept", "assistant-kept"],
      );
      assert.equal(snapshot.providerThread.nativeConversationHeadRef?.nativeId, "user-kept");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("steers with the turn's agent, reasoning variant and system instructions", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const promptInputs: Array<{ agent?: string; variant?: string; system?: string }> = [];
      const harness = yield* makeOpenCodeRuntimeHarness(
        "steer-agent",
        "root",
        {
          event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
          session: {
            create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            get: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
            messages: async () => ({ data: [] }),
            promptAsync: async (input: { agent?: string; variant?: string; system?: string }) => {
              promptInputs.push(input);
              return { data: true };
            },
            abort: async () => ({ data: true }),
            children: async () => ({ data: [] }),
          },
        },
        {},
        { options: [{ id: "variant", value: "high" }], interactionMode: "plan" },
      );
      yield* harness.startTurn();
      const turn = yield* harness.awaitLatestTurn();
      yield* harness.runtime.steerTurn({
        threadId: harness.threadId,
        runId: harness.runId,
        providerThread: harness.providerThread,
        providerTurnId: turn.id,
        message: {
          messageId: MessageId.make("message-opencode-steer-agent"),
          text: "also cover the README",
          attachments: [],
          createdBy: "user",
          creationSource: "web",
        },
      });

      const [start, steer] = promptInputs;
      assert.equal(start?.agent, "plan");
      assert.equal(start?.variant, "high");
      assert.include(start?.system ?? "", "OpenCode");
      assert.deepEqual(
        { agent: steer?.agent, variant: steer?.variant, system: steer?.system },
        { agent: start?.agent, variant: start?.variant, system: start?.system },
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("keeps a newly admitted prompt alive across stale idle and delayed busy evidence", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const prompt = promiseGate<void>();
      const promptStarted = promiseGate<void>();
      const steerPrompt = promiseGate<void>();
      const steerPromptStarted = promiseGate<void>();
      const stopPromptStarted = promiseGate<void>();
      const statusCalled = promiseGate<void>();
      const steerStatusCalled = promiseGate<void>();
      const abortCalled = promiseGate<void>();
      let status: "idle" | "busy" = "busy";
      let promptCalls = 0;
      let statusCalls = 0;
      const promptInputs: Array<{ readonly messageID?: string }> = [];
      const client = {
        event: {
          subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
            options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
            return { stream: nativeEvents.stream };
          },
        },
        session: {
          create: async () => ({
            data: { id: "native-opencode-race", time: { created: 1, updated: 1 } },
          }),
          get: async () => ({
            data: { id: "native-opencode-race", time: { created: 1, updated: 1 } },
          }),
          promptAsync: async (
            input: { readonly messageID?: string },
            options?: { readonly signal?: AbortSignal },
          ) => {
            promptInputs.push(input);
            promptCalls += 1;
            if (promptCalls === 1) {
              promptStarted.resolve();
              await prompt.promise;
            } else if (promptCalls === 2) {
              steerPromptStarted.resolve();
              await steerPrompt.promise;
            } else {
              stopPromptStarted.resolve();
              await new Promise<void>((_resolve, reject) =>
                options?.signal?.addEventListener("abort", () => reject(options.signal!.reason), {
                  once: true,
                }),
              );
            }
            return { data: true };
          },
          status: async () => ({
            data: (() => {
              statusCalls += 1;
              if (statusCalls === 1) statusCalled.resolve();
              else steerStatusCalled.resolve();
              return { "native-opencode-race": { type: status } };
            })(),
          }),
          messages: async () => ({ data: [] }),
          children: async () => ({ data: [] }),
          abort: async () => {
            abortCalled.resolve();
            return { data: true };
          },
        },
        mcp: { add: async () => ({ data: true }) },
      };
      const adapter = yield* makeOpenCodeAdapterV2({
        instanceId: ProviderInstanceId.make("opencode-test"),
        settings: OPEN_CODE_TEST_SETTINGS,
        environment: {},
      }).pipe(
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
          connectToOpenCodeServer: () =>
            Effect.succeed({ url: "http://test.invalid", external: true }),
          createOpenCodeSdkClient: () => client,
        } as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"]),
        Effect.provideService(ProviderHost.ProviderHost, {
          paths: { cwd: "/workspace" },
          resolveAttachmentPath: () => null,
          compatibility: () => Effect.undefined,
        } as unknown as ProviderHost.ProviderHost["Service"]),
        Effect.provide(NodeServices.layer),
      );
      const threadId = ThreadId.make("thread-opencode-admission-race");
      const providerSessionId = ProviderSessionId.make("session-opencode-admission-race");
      const modelSelection = {
        instanceId: ProviderInstanceId.make("opencode-test"),
        model: "anthropic/claude-sonnet",
        options: [],
      };
      const policy = runtimePolicy("full-access", { cwd: "/workspace" });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy: policy,
      });
      const tracked = trackProviderTurns(runtime);
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: policy,
      });
      const now = yield* DateTime.now;
      const attemptId = RunAttemptId.make("attempt-opencode-admission-race");
      const runId = RunId.make("run-opencode-admission-race");
      const start = yield* runtime
        .startTurn({
          appThread: {
            id: threadId,
            projectId: ProjectId.make("project-opencode-admission-race"),
            title: "race",
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: providerThread.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          threadId,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId,
          rootNodeId: NodeId.make("node-opencode-admission-race"),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("message-opencode-admission-race"),
            text: "hello",
            attachments: [],
          },
          modelSelection,
          runtimePolicy: policy,
        })
        .pipe(Effect.forkScoped);

      yield* Effect.promise(() => promptStarted.promise);
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.status",
          properties: { sessionID: "native-opencode-race", status: { type: "idle" } },
        }),
      );
      prompt.resolve();
      yield* Fiber.join(start);
      assert.match(promptInputs[0]?.messageID ?? "", /^msg_[0-9a-f]{12}[0-9A-Za-z]{28}$/);
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.status",
          properties: { sessionID: "native-opencode-race", status: { type: "busy" } },
        }),
      );
      status = "busy";
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.updated",
          properties: {
            sessionID: "native-opencode-race",
            info: {
              id: "stale-user-message",
              sessionID: "native-opencode-race",
              role: "user",
              time: { created: DateTime.toEpochMillis(now) },
            },
          },
        }),
      );
      assert.equal(statusCalls, 0, "an unrelated user message must not release prompt admission");
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.status",
          properties: { sessionID: "native-opencode-race", status: { type: "idle" } },
        }),
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.updated",
          properties: {
            sessionID: "native-opencode-race",
            info: {
              id: promptInputs[0]!.messageID!,
              sessionID: "native-opencode-race",
              role: "user",
              time: { created: DateTime.toEpochMillis(now) },
            },
          },
        }),
      );

      yield* Effect.promise(() => statusCalled.promise);

      const activeTurn = yield* tracked.awaitLatestTurn();
      assert.equal(activeTurn.status, "running");
      const steer = yield* runtime
        .steerTurn({
          threadId,
          runId,
          providerThread,
          providerTurnId: activeTurn.id,
          message: {
            messageId: MessageId.make("message-opencode-steer-race"),
            text: "follow up",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        })
        .pipe(Effect.forkScoped);
      yield* Effect.promise(() => steerPromptStarted.promise);
      assert.notEqual(promptInputs[1]?.messageID, promptInputs[0]?.messageID);
      steerPrompt.resolve();
      yield* Fiber.join(steer);
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.status",
          properties: { sessionID: "native-opencode-race", status: { type: "busy" } },
        }),
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.updated",
          properties: {
            sessionID: "native-opencode-race",
            info: {
              id: promptInputs[0]!.messageID!,
              sessionID: "native-opencode-race",
              role: "user",
              time: { created: DateTime.toEpochMillis(now) },
            },
          },
        }),
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.status",
          properties: { sessionID: "native-opencode-race", status: { type: "idle" } },
        }),
      );
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.updated",
          properties: {
            sessionID: "native-opencode-race",
            info: {
              id: promptInputs[1]!.messageID!,
              sessionID: "native-opencode-race",
              role: "user",
              time: { created: DateTime.toEpochMillis(now) },
            },
          },
        }),
      );
      yield* Effect.promise(() => steerStatusCalled.promise);
      const pendingSteer = yield* runtime
        .steerTurn({
          threadId,
          runId,
          providerThread,
          providerTurnId: activeTurn.id,
          message: {
            messageId: MessageId.make("message-opencode-stop-pending"),
            text: "pending when stopped",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Effect.promise(() => stopPromptStarted.promise);
      const interrupt = yield* runtime
        .interruptTurn({ providerThread, providerTurnId: activeTurn.id })
        .pipe(Effect.forkScoped);
      yield* Effect.promise(() => abortCalled.promise);
      yield* Fiber.join(interrupt);
      assert.isTrue(Exit.isFailure(yield* Fiber.join(pendingSteer)));
      const promptWhileStopping = yield* Effect.exit(
        runtime.steerTurn({
          threadId,
          runId,
          providerThread,
          providerTurnId: activeTurn.id,
          message: {
            messageId: MessageId.make("message-opencode-after-stop"),
            text: "must not pass the pending stop",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        }),
      );
      assert.isTrue(Exit.isFailure(promptWhileStopping));
      assert.equal(promptCalls, 3);
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.status",
          properties: { sessionID: "native-opencode-race", status: { type: "idle" } },
        }),
      );
      const interrupted = yield* tracked.awaitLatestTurn((turn) => turn.completedAt !== null);
      assert.equal(interrupted.status, "interrupted");
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect.each([
    "during",
    "idle-during-status",
    "busy-during-status",
    "after-refused-connection",
  ] as const)("completes the turn when the session goes idle %s a rejected steer", (idleTiming) =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const sessionId = `native-steer-rejected-${idleTiming}`;
      const idle = {
        type: "session.status",
        properties: { sessionID: sessionId, status: { type: "idle" } },
      };
      const promptIds: Array<string> = [];
      const terminal = yield* Deferred.make<void>();
      const statusRead = promiseGate<void>();
      const statusRechecked = promiseGate<void>();
      let statusCalls = 0;
      const harness = yield* makeOpenCodeRuntimeHarness(`steer-rejected-${idleTiming}`, sessionId, {
        event: { subscribe: async () => ({ stream: nativeEvents.stream }) },
        session: {
          create: async () => ({ data: { id: sessionId, time: { created: 1, updated: 1 } } }),
          get: async () => ({ data: { id: sessionId, time: { created: 1, updated: 1 } } }),
          messages: async () => ({ data: [] }),
          status: async () => {
            statusCalls++;
            statusRead.resolve();
            if (idleTiming === "busy-during-status") {
              if (statusCalls === 1) {
                await nativeEvents.push({
                  type: "session.status",
                  properties: { sessionID: sessionId, status: { type: "busy" } },
                });
                return { data: { [sessionId]: { type: "idle" } } };
              }
              statusRechecked.resolve();
              return { data: { [sessionId]: { type: statusCalls === 2 ? "busy" : "idle" } } };
            }
            if (idleTiming === "idle-during-status" && statusCalls === 1) {
              await nativeEvents.push(idle);
              return { data: { [sessionId]: { type: "busy" } } };
            }
            return {
              data: {
                [sessionId]: { type: idleTiming === "after-refused-connection" ? "busy" : "idle" },
              },
            };
          },
          promptAsync: async (input: { messageID: string }) => {
            promptIds.push(input.messageID);
            if (promptIds.length === 1) return { data: true };
            if (idleTiming === "during") await nativeEvents.push(idle);
            if (idleTiming === "after-refused-connection") {
              throw new TypeError("fetch failed", {
                cause: Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" }),
              });
            }
            // The SDK wraps an HTTP error reply in an Error with its status on `cause`.
            throw new Error("steer rejected", { cause: { body: "steer rejected", status: 503 } });
          },
          abort: async () => ({ data: true }),
          children: async () => ({ data: [] }),
        },
      });
      yield* harness.startTurn();
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "message.updated",
          properties: {
            sessionID: sessionId,
            info: {
              id: promptIds[0],
              sessionID: sessionId,
              role: "user",
              time: { created: DateTime.toEpochMillis(harness.now) },
            },
          },
        }),
      );
      const running = yield* harness.awaitLatestTurn();
      yield* harness.events.pipe(
        Stream.tap((event) =>
          event.type === "turn.terminal" ? Deferred.succeed(terminal, undefined) : Effect.void,
        ),
        Stream.runDrain,
        Effect.forkScoped,
      );
      const steer = yield* Effect.exit(
        harness.runtime.steerTurn({
          threadId: harness.threadId,
          runId: harness.runId,
          providerThread: harness.providerThread,
          providerTurnId: running.id,
          message: {
            messageId: MessageId.make(`message-steer-rejected-${idleTiming}`),
            text: "also cover the README",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
        }),
      );
      assert.isTrue(Exit.isFailure(steer));
      yield* Effect.promise(() => statusRead.promise);
      if (idleTiming === "busy-during-status") {
        const outcome = yield* Effect.raceFirst(
          Effect.promise(() => statusRechecked.promise).pipe(Effect.as("rechecked")),
          Deferred.await(terminal).pipe(Effect.as("completed")),
        );
        assert.equal(outcome, "rechecked");
        const active = yield* harness.awaitLatestTurn();
        assert.equal(active.status, "running");
        yield* Effect.promise(() => nativeEvents.push(idle));
      }
      if (idleTiming === "after-refused-connection") {
        const active = yield* harness.awaitLatestTurn();
        assert.equal(active.status, "running");
        yield* Effect.promise(() => nativeEvents.push(idle));
      }
      yield* Deferred.await(terminal);
      if (idleTiming !== "busy-during-status") {
        assert.equal(statusCalls, idleTiming === "idle-during-status" ? 2 : 1);
      }

      const settled = yield* harness.awaitLatestTurn((turn) => turn.completedAt !== null);
      assert.equal(settled.status, "completed");
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect.each(["preparing", "submitted"])("stops a pending prompt (%s)", (stage) =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const promptStarted = promiseGate<void>();
      const abortCalled = promiseGate<void>();
      let abortCalls = 0;
      let promptCalls = 0;
      const client = {
        command: {
          list: async (_input: unknown, options?: { readonly signal?: AbortSignal }) => {
            promptStarted.resolve();
            await new Promise<void>((resolve) => {
              const signal = options?.signal;
              if (signal?.aborted) resolve();
              else signal?.addEventListener("abort", () => resolve(), { once: true });
            });
            return { data: [] };
          },
        },
        event: {
          subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
            options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
            return { stream: nativeEvents.stream };
          },
        },
        session: {
          create: async () => ({
            data: { id: "native-opencode-initial-stop", time: { created: 1, updated: 1 } },
          }),
          get: async () => ({
            data: { id: "native-opencode-initial-stop", time: { created: 1, updated: 1 } },
          }),
          promptAsync: async (_input: unknown, options?: { readonly signal?: AbortSignal }) => {
            promptCalls += 1;
            promptStarted.resolve();
            await new Promise<void>((_resolve, reject) => {
              const signal = options?.signal;
              if (signal?.aborted) {
                reject(signal.reason);
                return;
              }
              signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
            });
            return { data: true };
          },
          status: async () => ({
            data: { "native-opencode-initial-stop": { type: "idle" as const } },
          }),
          message: async () => ({
            response: { status: 404 },
            error: { name: "NotFoundError" },
          }),
          children: async () => ({ data: [] }),
          abort: async () => {
            abortCalls += 1;
            abortCalled.resolve();
            return { data: true };
          },
        },
        mcp: { add: async () => ({ data: true }) },
      };
      const adapter = yield* makeOpenCodeAdapterV2({
        instanceId: ProviderInstanceId.make("opencode-initial-stop-test"),
        settings: OPEN_CODE_TEST_SETTINGS,
        environment: {},
      }).pipe(
        Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
          connectToOpenCodeServer: () =>
            Effect.succeed({ url: "http://test.invalid", external: true }),
          createOpenCodeSdkClient: () => client,
        } as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"]),
        Effect.provideService(ProviderHost.ProviderHost, {
          paths: { cwd: "/workspace" },
          resolveAttachmentPath: () => null,
          compatibility: () => Effect.undefined,
        } as unknown as ProviderHost.ProviderHost["Service"]),
        Effect.provide(NodeServices.layer),
      );
      const threadId = ThreadId.make("thread-opencode-initial-stop");
      const providerSessionId = ProviderSessionId.make("session-opencode-initial-stop");
      const modelSelection = {
        instanceId: ProviderInstanceId.make("opencode-initial-stop-test"),
        model: "anthropic/claude-sonnet",
        options: [],
      };
      const policy = runtimePolicy("full-access", { cwd: "/workspace" });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId,
        modelSelection,
        runtimePolicy: policy,
      });
      const tracked = trackProviderTurns(runtime);
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: policy,
      });
      const terminalEvents = yield* tracked.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const now = yield* DateTime.now;
      const start = yield* runtime
        .startTurn({
          appThread: {
            id: threadId,
            projectId: ProjectId.make("project-opencode-initial-stop"),
            title: "initial stop",
            providerInstanceId: modelSelection.instanceId,
            modelSelection,
            runtimeMode: "full-access",
            interactionMode: "default",
            branch: null,
            worktreePath: null,
            activeProviderThreadId: providerThread.id,
            lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
            forkedFrom: null,
            createdBy: "user",
            creationSource: "web",
            createdAt: now,
            updatedAt: now,
            archivedAt: null,
            settledOverride: null,
            settledAt: null,
            lastVisitedAt: null,
            deletedAt: null,
          },
          threadId,
          runId: RunId.make("run-opencode-initial-stop"),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("attempt-opencode-initial-stop"),
          rootNodeId: NodeId.make("node-opencode-initial-stop"),
          providerThread,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("message-opencode-initial-stop"),
            text: stage === "preparing" ? "/hello" : "hello",
            attachments: [],
          },
          modelSelection,
          runtimePolicy: policy,
        })
        .pipe(Effect.forkScoped);

      yield* Effect.promise(() => promptStarted.promise);
      const activeTurn = yield* tracked.awaitLatestTurn();
      const interrupt = yield* runtime
        .interruptTurn({ providerThread, providerTurnId: activeTurn.id })
        .pipe(Effect.forkScoped);

      yield* Effect.promise(() => abortCalled.promise);
      yield* Fiber.join(start);
      yield* Fiber.join(interrupt);
      yield* Effect.promise(() =>
        nativeEvents.push({
          type: "session.status",
          properties: {
            sessionID: "native-opencode-initial-stop",
            status: { type: "idle" },
          },
        }),
      );

      const events = Array.from(yield* Fiber.join(terminalEvents));
      const terminals = events.filter((event) => event.type === "turn.terminal");
      assert.equal(abortCalls, 1);
      assert.equal(promptCalls, stage === "preparing" ? 0 : 1);
      assert.lengthOf(terminals, 1);
      assert.equal(terminals[0]?.status, "interrupted");
      assert.equal(terminals[0]?.promptDropped, stage === "preparing" ? true : undefined);
      const finalTurn = events
        .filter((event) => event.type === "provider_turn.updated")
        .findLast((event) => event.providerTurn.status === "interrupted");
      assert.equal(finalTurn?.providerTurn.promptDropped, stage === "preparing" ? true : undefined);
      assert.isNull(terminals[0]?.failure ?? null);
      assert.isFalse(
        events.some(
          (event) =>
            (event.type === "turn.terminal" && event.status === "failed") ||
            (event.type === "provider_session.updated" && event.providerSession.status === "error"),
        ),
      );
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("reports an unanswered session abort as an interrupt timeout", () =>
    Effect.gen(function* () {
      const events = asyncEventStream();
      const abortCalled = promiseGate<void>();
      let abortCalls = 0;
      const harness = yield* makeOpenCodeRuntimeHarness("abort-timeout", "root", {
        event: {
          subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
            options.signal?.addEventListener("abort", () => events.close(), { once: true });
            return { stream: events.stream };
          },
        },
        session: {
          create: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          get: async () => ({ data: { id: "root", time: { created: 1, updated: 1 } } }),
          promptAsync: async () => ({ data: true }),
          status: async () => ({ data: { root: { type: "busy" } } }),
          messages: async () => ({ data: [] }),
          children: async () => ({ data: [] }),
          abort: async (_input: unknown, options?: { readonly signal?: AbortSignal }) => {
            // Only the Stop request hangs; session teardown still gets an answer.
            if (++abortCalls > 1) return { data: true };
            abortCalled.resolve();
            await new Promise<void>((_resolve, reject) =>
              options?.signal?.addEventListener("abort", () => reject(options.signal!.reason), {
                once: true,
              }),
            );
            return { data: true };
          },
        },
        mcp: { add: async () => ({ data: true }) },
      });
      yield* harness.startTurn();
      const turn = yield* harness.awaitLatestTurn();
      const interrupt = yield* harness.runtime
        .interruptTurn({ providerThread: harness.providerThread, providerTurnId: turn.id })
        .pipe(Effect.flip, Effect.forkScoped);
      yield* Effect.promise(() => abortCalled.promise);
      yield* TestClock.adjust("10 seconds");

      const error = yield* Fiber.join(interrupt);
      assert.strictEqual(error._tag, "ProviderAdapterInterruptTimeoutError");
      assert.deepInclude(error, {
        providerThreadId: harness.providerThread.id,
        providerTurnId: turn.id,
      });
    }).pipe(Effect.provide(layerSession), Effect.scoped),
  );

  it.effect("fails an active turn when the OpenCode event stream ends cleanly", () =>
    Effect.gen(function* () {
      const nativeEvents = asyncEventStream();
      const harness = yield* makeOpenCodeRuntimeHarness(
        "clean-event-eof",
        "native-opencode-clean-event-eof",
        {
          event: {
            subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
              options.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true });
              return { stream: nativeEvents.stream };
            },
          },
          session: {
            create: async () => ({
              data: { id: "native-opencode-clean-event-eof", time: { created: 1, updated: 1 } },
            }),
            promptAsync: async () => ({ data: true }),
          },
        },
      );
      yield* harness.startTurn();
      const terminalEvents = yield* harness.events.pipe(Stream.runCollect, Effect.forkScoped);

      nativeEvents.close();
      const received = Array.from(yield* Fiber.join(terminalEvents));
      assert.isTrue(
        received.some(
          (event) =>
            event.type === "provider_session.updated" && event.providerSession.status === "error",
        ),
      );
      const terminal = received.find((event) => event.type === "turn.terminal");
      assert.equal(terminal?.status, "failed");
      assert.equal(terminal?.failure?.class, "transport_error");
      assert.equal(terminal?.threadDisposition, "broken");
      assert.equal((yield* Effect.exit(harness.startTurn()))._tag, "Failure");
    }).pipe(Effect.provide(layerSession)),
  );

  it("releases admission when an assistant completes under a provider-assigned message id", () => {
    const admission = {
      admissionPending: true,
      admissionAccepted: false,
      admissionMessageObserved: false,
      idleDuringAdmission: true,
    };

    assert.equal(advanceOpenCodePromptAdmission(admission, "assistant-completed"), "release");
    assert.isTrue(admission.admissionAccepted);
    assert.isTrue(admission.admissionMessageObserved);
    assert.isFalse(admission.admissionPending);
  });

  it.effect("logs bounded structural protocol diagnostics without native payload values", () =>
    Effect.gen(function* () {
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const records: Array<unknown> = [];
      const nativeEventLogger: ProviderEventLoggers.EventNdjsonLogger = {
        filePath: "/tmp/provider-native.ndjson",
        write: (event) => Effect.sync(() => void records.push(event)),
        close: () => Effect.void,
      };
      const logProtocolEvent = makeOpenCodeProtocolLogger({
        nativeEventLogger,
        idAllocator,
        providerInstanceId: ProviderInstanceId.make("opencode-test"),
        providerSessionId: ProviderSessionId.make("provider-session-opencode-test"),
        threadId: ThreadId.make("thread-opencode-test"),
      });
      const secret = "secret-opencode-prompt";

      yield* logProtocolEvent({
        direction: "outgoing",
        messageKind: "request",
        method: "session.prompt",
        payload: { prompt: secret, nested: { token: secret } },
      });
      yield* logProtocolEvent({
        direction: "incoming",
        messageKind: "notification",
        method: "message.part.delta",
        payload: { type: "message.part.delta", properties: { delta: secret } },
      });

      assert.lengthOf(records, 1);
      const serialized = encodeUnknownJson(records);
      assert.notInclude(serialized, secret);
      assert.include(serialized, '"protocol":"opencode-sdk.sse"');
      assert.include(serialized, '"method":"session.prompt"');
      assert.include(serialized, '"fieldCount":2');
    }).pipe(Effect.provide(layerSession)),
  );

  it.effect("adopts the handed-over provider thread identity on session create", () =>
    Effect.gen(function* () {
      let createCount = 0;
      const createInputs: Array<unknown> = [];
      const fakeClient = {
        event: {
          subscribe: async (_input?: unknown, options?: { readonly signal?: AbortSignal }) => ({
            stream: {
              [Symbol.asyncIterator]: () => ({
                next: () =>
                  new Promise<IteratorResult<never>>((resolve) => {
                    const done = () => resolve({ done: true, value: undefined });
                    if (options?.signal?.aborted) return done();
                    options?.signal?.addEventListener("abort", done, { once: true });
                  }),
              }),
            },
          }),
        },
        session: {
          create: async (input: unknown) => {
            createCount += 1;
            createInputs.push(input);
            return { data: { id: `ses_native_${createCount}`, time: { created: 1, updated: 1 } } };
          },
        },
      } as unknown as OpencodeClient;
      const unused = (operation: string) => () => Effect.die(`${operation} is not used`);
      const runtime: OpenCodeRuntime.OpenCodeRuntime["Service"] = {
        startOpenCodeServerProcess: unused("startOpenCodeServerProcess"),
        connectToOpenCodeServer: () =>
          Effect.succeed({
            url: "test://opencode",
            version: "test",
            exitCode: null,
            external: true,
          }),
        runOpenCodeCommand: unused("runOpenCodeCommand"),
        createOpenCodeSdkClient: () => fakeClient,
        loadOpenCodeInventory: unused("loadOpenCodeInventory"),
        loadOpenCodeSkills: unused("loadOpenCodeSkills"),
      };
      const instanceId = ProviderInstanceId.make("opencode");
      const threadId = ThreadId.make("thread-opencode-adopt");
      const modelSelection = { instanceId, model: "default" };
      const adapter = yield* makeOpenCodeAdapterV2({
        instanceId,
        settings: OPENCODE_TEST_SETTINGS,
        environment: {},
      }).pipe(Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, runtime));
      const session = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-opencode-adopt"),
        modelSelection,
        runtimePolicy: runtimePolicy("full-access"),
      });
      const now = yield* DateTime.now;
      const placeholder: OrchestrationV2ProviderThread = {
        id: ProviderThreadId.make("thread:provider:opencode:native-thread:pending:run:adopt:1"),
        driver: OPENCODE_PROVIDER,
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "not_loaded",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        createdAt: now,
        updatedAt: now,
      };
      const adopted = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: runtimePolicy("full-access"),
        existingProviderThread: placeholder,
      });
      assert.equal(adopted.id, placeholder.id);
      assert.equal(adopted.nativeThreadRef?.nativeId, "ses_native_1");
      const minted = yield* session.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy: runtimePolicy("full-access"),
      });
      assert.notEqual(minted.id, placeholder.id);
      assert.equal(minted.nativeThreadRef?.nativeId, "ses_native_2");
      for (const input of createInputs) {
        assert.notProperty(input, "title");
      }
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(IdAllocator.layer, McpProviderSessions.layer, TestProviderHost.layer()).pipe(
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it("maps runtime modes to safe OpenCode permission rules", () => {
    const approvalRequired = openCodePermissionRules(runtimePolicy("approval-required"));
    assert.equal(permissionAction(approvalRequired, "read"), "allow");
    assert.equal(permissionAction(approvalRequired, "edit"), "ask");
    assert.equal(permissionAction(approvalRequired, "bash"), "ask");
    assert.equal(permissionAction(approvalRequired, "doom_loop"), "ask");
    assert.equal(permissionAction(approvalRequired, "unknown_plugin_tool"), "ask");
    assert.equal(permissionAction(approvalRequired, "question"), "allow");

    const autoAcceptEdits = openCodePermissionRules(runtimePolicy("auto-accept-edits"));
    assert.equal(permissionAction(autoAcceptEdits, "edit"), "allow");
    assert.equal(permissionAction(autoAcceptEdits, "bash"), "ask");

    const fullAccess = openCodePermissionRules(runtimePolicy("full-access"));
    assert.equal(permissionAction(fullAccess, "bash"), "allow");
    assert.equal(permissionAction(fullAccess, "edit"), "allow");
    const fullAccessRulesCopiedToTaskChildren = fullAccess.filter(
      (rule) => rule.permission === "external_directory" || rule.action === "deny",
    );
    assert.equal(
      permissionAction(fullAccessRulesCopiedToTaskChildren, "external_directory"),
      "allow",
    );

    const granularApproval = openCodePermissionRules(
      runtimePolicy("full-access", {
        approvalPolicy: { granular: { request_permissions: true } },
      }),
    );
    assert.equal(permissionAction(granularApproval, "bash"), "ask");
    assert.equal(permissionAction(granularApproval, "read"), "allow");

    const approvalRequiredWorkspaceWrite = openCodePermissionRules(
      runtimePolicy("approval-required", {
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: ["/tmp/opencode-workspace"],
          networkAccess: false,
        },
      }),
    );
    assert.equal(permissionAction(approvalRequiredWorkspaceWrite, "edit"), "ask");

    // A multi-folder thread reaches its other folders, and edits there still ask.
    const multiFolder = openCodePermissionRules(
      runtimePolicy("approval-required", {
        workspace: { folders: [], extraRoots: ["/repos/api/", "/repos/api?", "/repos/a*"] },
      }),
    );
    // A root with a glob character would also match its siblings, so it keeps asking.
    assert.deepEqual(
      multiFolder
        .filter((rule) => rule.permission === "external_directory" && rule.action === "allow")
        .map((rule) => rule.pattern),
      ["/repos/api/*"],
    );
    assert.deepInclude(multiFolder, {
      permission: "external_directory",
      pattern: "/repos/api/*",
      action: "allow",
    });
    assert.equal(permissionAction(multiFolder, "edit"), "ask");
    assert.notDeepInclude(approvalRequired, {
      permission: "external_directory",
      pattern: "/repos/api/*",
      action: "allow",
    });
  });

  it("enforces non-interactive sandbox policy through OpenCode permissions", () => {
    const readOnly = openCodePermissionRules(
      runtimePolicy("full-access", {
        approvalPolicy: "never",
        sandboxPolicy: {
          type: "readOnly",
          access: { type: "fullAccess" },
          networkAccess: false,
        },
      }),
    );
    assert.equal(permissionAction(readOnly, "read"), "allow");
    assert.equal(permissionAction(readOnly, "edit"), "deny");
    assert.equal(permissionAction(readOnly, "bash"), "deny");
    assert.equal(permissionAction(readOnly, "webfetch"), "deny");
    assert.equal(permissionAction(readOnly, "doom_loop"), "deny");
    assert.equal(permissionAction(readOnly, "unknown_plugin_tool"), "deny");
    assert.equal(permissionAction(readOnly, "external_directory"), "allow");

    const workspaceWrite = openCodePermissionRules(
      runtimePolicy("auto-accept-edits", {
        approvalPolicy: "never",
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: ["/tmp/opencode-workspace"],
          networkAccess: true,
        },
      }),
    );
    assert.equal(permissionAction(workspaceWrite, "edit"), "allow");
    assert.equal(permissionAction(workspaceWrite, "bash"), "deny");
    assert.equal(permissionAction(workspaceWrite, "webfetch"), "allow");
    assert.deepInclude(workspaceWrite, {
      permission: "external_directory",
      pattern: "/tmp/opencode-workspace/*",
      action: "allow",
    });
  });

  it("preserves OpenCode's recursion guard on task-created child sessions", () => {
    const childRules = openCodeChildPermissionRules(
      openCodePermissionRules(runtimePolicy("full-access")),
      [{ permission: "task", pattern: "*", action: "deny" }],
    );

    assert.equal(permissionAction(childRules, "read"), "allow");
    assert.equal(permissionAction(childRules, "bash"), "allow");
    assert.equal(permissionAction(childRules, "task"), "deny");

    const approvalRequiredPolicy = runtimePolicy("approval-required");
    const initialChildRules = openCodePermissionRules(approvalRequiredPolicy).filter(
      (rule) => rule.permission === "external_directory" || rule.action === "deny",
    );
    assert.equal(permissionAction(initialChildRules, "bash"), "deny");
    assert.equal(permissionAction(initialChildRules, "edit"), "deny");
    assert.equal(permissionAction(initialChildRules, "unknown_plugin_tool"), "deny");

    const childApprovalRules = openCodeChildPermissionRules(
      openCodePermissionRules(approvalRequiredPolicy),
      [...initialChildRules, { permission: "task", pattern: "*", action: "deny" }],
    );
    assert.equal(permissionAction(childApprovalRules, "bash"), "ask");
    assert.equal(permissionAction(childApprovalRules, "task"), "deny");

    const fullAccessChildRules = openCodeChildPermissionRules(
      openCodePermissionRules(runtimePolicy("full-access")),
      [{ permission: "task", pattern: "*", action: "deny" }],
    );
    const reappliedRules = openCodeChildPermissionRules(
      openCodePermissionRules(approvalRequiredPolicy),
      fullAccessChildRules,
      openCodePermissionRules(runtimePolicy("full-access")),
    );
    assert.equal(permissionAction(reappliedRules, "bash"), "ask");
    assert.equal(permissionAction(reappliedRules, "task"), "deny");
  });

  it("keeps a child's own rules from loosening the parent's policy", () => {
    const supervised = openCodePermissionRules(runtimePolicy("approval-required"));
    const readOnly = openCodePermissionRules(
      runtimePolicy("approval-required", {
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly" },
      }),
    );
    // OpenCode adds project-configured allows (experimental.primary_tools) to a new child.
    const childAllows = [
      { permission: "bash", pattern: "*", action: "allow" as const },
      { permission: "edit", pattern: "*", action: "allow" as const },
      { permission: "*", pattern: "*", action: "allow" as const },
    ];
    const taskDeny = { permission: "task", pattern: "*", action: "deny" as const };

    const supervisedChild = openCodeChildPermissionRules(supervised, [...childAllows, taskDeny]);
    assert.equal(permissionAction(supervisedChild, "bash"), "ask");
    assert.equal(permissionAction(supervisedChild, "edit"), "ask");
    assert.equal(permissionAction(supervisedChild, "unknown_plugin_tool"), "ask");
    assert.equal(permissionAction(supervisedChild, "task"), "deny");

    const readOnlyChild = openCodeChildPermissionRules(readOnly, [...childAllows, taskDeny]);
    assert.equal(permissionAction(readOnlyChild, "bash"), "deny");
    assert.equal(permissionAction(readOnlyChild, "edit"), "deny");
    assert.equal(permissionAction(readOnlyChild, "task"), "deny");
  });

  it("replaces a resumed child's earlier parent rules when the mode changes after a restart", () => {
    const fullAccess = openCodePermissionRules(runtimePolicy("full-access"));
    const supervised = openCodePermissionRules(runtimePolicy("approval-required"));
    const taskDeny = { permission: "task", pattern: "*", action: "deny" as const };

    // Read back after a restart, so the parent rules written into the child are unknown.
    const lowered = openCodeChildPermissionRules(
      supervised,
      openCodeChildPermissionRules(fullAccess, [taskDeny]),
    );
    assert.equal(permissionAction(lowered, "bash"), "ask");
    assert.equal(permissionAction(lowered, "edit"), "ask");
    assert.equal(permissionAction(lowered, "external_directory"), "ask");
    assert.equal(permissionAction(lowered, "task"), "deny");

    const raised = openCodeChildPermissionRules(
      fullAccess,
      openCodeChildPermissionRules(supervised, [taskDeny]),
    );
    assert.equal(permissionAction(raised, "read"), "allow");
    assert.equal(permissionAction(raised, "bash"), "allow");
    assert.equal(permissionAction(raised, "edit"), "allow");
    assert.equal(permissionAction(raised, "task"), "deny");
  });

  it("keeps a child written without the marker within the parent's policy", () => {
    const fullAccess = openCodePermissionRules(runtimePolicy("full-access"));
    const supervised = openCodePermissionRules(runtimePolicy("approval-required"));
    const taskDeny = { permission: "task", pattern: "*", action: "deny" as const };
    const persisted = [...fullAccess, taskDeny];

    for (const previousParentRules of [[], fullAccess]) {
      const resumed = openCodeChildPermissionRules(supervised, persisted, previousParentRules);
      assert.equal(permissionAction(resumed, "bash"), "ask");
      assert.equal(permissionAction(resumed, "external_directory"), "ask");
      assert.equal(permissionAction(resumed, "task"), "deny");
    }
  });

  it("uses the next native user message as the exclusive fork and revert boundary", () => {
    const first = providerTurn({ id: "turn:first", ordinal: 1, nativeId: "msg-user-1" });
    const synthetic = providerTurn({ id: "turn:synthetic", ordinal: 2, nativeId: null });
    const third = providerTurn({ id: "turn:third", ordinal: 3, nativeId: "msg-user-3" });

    assert.equal(
      openCodeBoundaryAfterProviderTurn([third, first, synthetic], first.id),
      "msg-user-3",
    );
    assert.isUndefined(openCodeBoundaryAfterProviderTurn([first, synthetic, third], third.id));
  });
});

it.effect.each([false, true])(
  "OpenCode rewind forks history and validates the retained boundary, invalid=%s",
  (invalid) =>
    Effect.gen(function* () {
      const events = asyncEventStream();
      const nativeSessionId = "rewind-source";
      const forkId = "rewind-fork";
      const calls: string[] = [];
      const removed = {
        info: { id: "first-user", sessionID: nativeSessionId, role: "user", time: { created: 1 } },
        parts: [],
      };
      const harness = yield* makeOpenCodeRuntimeHarness("rewind-fork", nativeSessionId, {
        event: {
          subscribe: async (_input: unknown, options: { signal?: AbortSignal }) => {
            options.signal?.addEventListener("abort", () => events.close(), { once: true });
            return { stream: events.stream };
          },
        },
        session: {
          create: async () => ({ data: { id: nativeSessionId, time: { created: 1, updated: 1 } } }),
          get: async ({ sessionID }: { sessionID: string }) => ({
            data: { id: sessionID, time: { created: 1, updated: 2 } },
          }),
          messages: async ({ sessionID }: { sessionID: string }) => ({
            data: sessionID === nativeSessionId || invalid ? [removed] : [],
          }),
          fork: async ({ sessionID, messageID }: { sessionID: string; messageID: string }) => {
            assert.equal(sessionID, nativeSessionId);
            assert.equal(messageID, "first-user");
            calls.push("fork");
            return { data: { id: forkId, time: { created: 1, updated: 2 } } };
          },
          update: async () => {
            calls.push("permissions");
            return { data: {} };
          },
          revert: async () => {
            throw new Error("Native revert would change workspace files");
          },
        },
      });
      const effect = harness.runtime.rollbackThread({
        providerThread: harness.providerThread,
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("rewind-checkpoint"),
          appRunOrdinal: 0,
        },
        providerThreadTurns: [],
      });
      if (invalid) {
        const error = yield* effect.pipe(Effect.flip);
        assert.equal(error._tag, "ProviderAdapterRollbackThreadError");
        assert.deepEqual(calls, ["fork"]);
      } else {
        const result = yield* effect;
        assert.equal(result.providerThread.nativeThreadRef?.nativeId, forkId);
        assert.equal(result.messages.length, 0);
        assert.deepEqual(calls, ["fork", "permissions"]);
      }
    }).pipe(Effect.provide(layerSession)),
);

it.live.each([true, false])("opens an authenticated OpenCode session (external=%s)", (external) =>
  Effect.gen(function* () {
    const password = external ? "settings-password" : "environment-password";
    const requests: string[] = [];
    let eventConnected!: () => void;
    const eventRequest = new Promise<void>((resolve) => {
      eventConnected = resolve;
    });
    const server = yield* Effect.acquireRelease(
      Effect.promise(
        () =>
          new Promise<ReturnType<typeof NodeHttp.createServer>>((resolve) => {
            const server = NodeHttp.createServer((request, response) => {
              if (
                request.headers.authorization !==
                `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
              ) {
                response.writeHead(401).end("Unauthorized");
                return;
              }
              const url = new URL(request.url!, "http://localhost");
              requests.push(url.pathname);
              if (url.pathname === "/event") {
                response.writeHead(200, { "Content-Type": "text/event-stream" });
                response.write(": connected\n\n");
                eventConnected();
                return;
              }
              response.writeHead(200, { "Content-Type": "application/json" });
              response.end(
                JSON.stringify(
                  url.pathname.endsWith("/children")
                    ? []
                    : url.pathname === "/session"
                      ? { id: "native-auth", time: { created: 1, updated: 1 } }
                      : { healthy: true, version: "1.14.19" },
                ),
              );
            });
            server.listen(0, "127.0.0.1", () => resolve(server));
          }),
      ),
      (server) =>
        Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              server.closeAllConnections();
              server.close(() => resolve());
            }),
        ),
    );
    const address = server.address();
    assert.isNotNull(address);
    if (!address || typeof address === "string") return;
    const url = `http://127.0.0.1:${address.port}`;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    let managedStarts = 0;
    const runtimeLayer = OpenCodeRuntime.layer.pipe(
      Layer.provide(
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            assert.isTrue(ChildProcess.isStandardCommand(command));
            if (!ChildProcess.isStandardCommand(command)) return Effect.die("Unexpected pipeline");
            assert.include(command.args, "serve");
            assert.equal(command.options.env?.OPENCODE_SERVER_PASSWORD, password);
            managedStarts += 1;
            return spawner.spawn(
              ChildProcess.make(
                process.execPath,
                [
                  "-e",
                  `console.log("server listening on " + process.argv[1]); setInterval(() => {}, 1000)`,
                  url,
                ],
                command.options,
              ),
            );
          }),
        ),
      ),
      Layer.provide(OpenCodeServerLedger.layerTest),
      Layer.provideMerge(NodeServices.layer),
    );
    const instanceId = ProviderInstanceId.make("opencode-auth");
    const adapter = yield* makeOpenCodeAdapterV2({
      instanceId,
      settings: yield* decodeOpenCodeSettings({
        serverUrl: external ? url : "",
        ...(external ? { serverPassword: password } : {}),
      }),
      environment: { OPENCODE_SERVER_PASSWORD: "environment-password" },
    }).pipe(Effect.provide(runtimeLayer));
    const session = yield* adapter.openSession({
      threadId: ThreadId.make("thread-opencode-auth"),
      providerSessionId: ProviderSessionId.make("session-opencode-auth"),
      modelSelection: { instanceId, model: "anthropic/claude-sonnet", options: [] },
      runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
    });
    yield* session.ensureThread({
      threadId: ThreadId.make("thread-opencode-auth"),
      modelSelection: { instanceId, model: "anthropic/claude-sonnet", options: [] },
      runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
    });
    assert.include(requests, "/session");
    yield* Effect.promise(() => eventRequest);
    assert.include(requests, "/event");
    assert.include(requests, "/global/health");
    assert.equal(managedStarts, external ? 0 : 1);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(TestProviderHost.layer(), IdAllocator.layer, McpProviderSessions.layer).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);
