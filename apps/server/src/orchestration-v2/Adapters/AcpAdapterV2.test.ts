import {
  extractCopilotSubagentUpdate,
  makeCopilotSubagentRouting,
  normalizeDevinSessionUpdate,
  normalizeDevinToolCall,
  extractDevinSubagentUpdate,
  makeAcpRegistryAdapterV2,
} from "@t3tools/provider-acp-registry/testing";
import { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import { AcpRegistryCatalog } from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import {
  decodeAcpReplayTranscript,
  makeAcpReplayCompletenessAssertion,
  makeAcpReplayRuntime,
} from "./AcpAdapterV2.testkit.ts";
// @effect-diagnostics nodeBuiltinImport:off
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { createAntigravityPromptSteerBoundary } from "../../provider/acp/AntigravityProtocol.ts";
import { watchAntigravityPromptOutcome } from "../../provider/acp/AntigravityTurnOutcome.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import { assert, beforeAll, describe, it } from "@effect/vitest";
import {
  CheckpointId,
  EnvironmentId,
  MessageId,
  type ModelSelection,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  ThreadId,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2TurnItem,
  type OrchestrationV2UserInputQuestion,
  type ProviderUserInputAnswers,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Latch from "effect/Latch";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ChildProcess from "effect/process/ChildProcess";
import * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpProtocol from "effect-acp/protocol";
import type * as EffectAcpSchema from "effect-acp/compat";

import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  ACP_EMPTY_OPTION_VALUE,
  ACP_LITERAL_EMPTY_OPTION_VALUE,
} from "@t3tools/provider-acp/server/sessionConfig";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { makeTurnInput } from "./AcpAdapterV2.testkit.ts";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  AcpProviderCapabilitiesV2,
  acpPerTurnPromptUsage,
  acpScopedNativeId,
  acpPostSettleWakeEvidence,
  acpToolCallDiffPatch,
  makeAcpAdapterV2,
  type AcpAdapterV2Flavor,
  type AcpAdapterV2RuntimeInput,
} from "@t3tools/provider-acp/server/adapter";

import { appendUserInputAttachmentPaths } from "../../provider/userInputAttachments.ts";

import {
  acpRegistryPromptFailure,
  registerMistralVibeAcpExtensions,
} from "@t3tools/provider-acp-registry/testing";

const DROID_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({ agentId: "factory-droid" });
const DEVIN_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({ agentId: "devin" });
const OMP_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({
  source: "local",
  commandPath: "/usr/local/bin/omp",
  commandArgs: ["acp"],
});
const DROID_LOCAL_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({
  source: "local",
  commandPath: "/opt/droid/bin/droid",
});
const OPENCODE_SETTINGS = Schema.decodeSync(AcpRegistrySettings)({
  source: "local",
  commandPath: "/usr/local/bin/opencode",
  commandArgs: ["acp"],
});

const layerHost = TestProviderHost.layer().pipe(
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const layerTest = Layer.mergeAll(
  DocumentText.layer.pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  NodeServices.layer,
  NodeCrypto.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
  layerHost,
);
// Node spends ~0.5s loading the agent scripts' TypeScript module graph on every spawn;
// a bundle built once per file starts in ~0.15s. Tests still talk to a real subprocess.
const bundledAgents = Deferred.makeUnsafe<{
  readonly mock: string;
  readonly replay: string;
  readonly compileCache: string;
}>();
const bundledMockAgentPath = Deferred.await(bundledAgents).pipe(
  Effect.map((agents) => agents.mock),
);
const bundledReplayAgentPath = Deferred.await(bundledAgents).pipe(
  Effect.map((agents) => agents.replay),
);
const bundleAgents = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const outDir = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-acp-agents-" });
  const input = {
    mock: yield* path.fromFileUrl(new URL("../../../scripts/acp-mock-agent.ts", import.meta.url)),
    replay: yield* path.fromFileUrl(
      new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
    ),
  };
  const { build } = yield* Effect.promise(() => import("vite-plus"));
  yield* Effect.promise(() =>
    build({
      configFile: false,
      logLevel: "silent",
      root: path.dirname(input.mock),
      ssr: { noExternal: true },
      build: {
        ssr: true,
        outDir,
        rollupOptions: { input, output: { format: "es", entryFileNames: "[name].mjs" } },
      },
    }),
  );
  yield* Deferred.succeed(bundledAgents, {
    mock: path.join(outDir, "mock.mjs"),
    replay: path.join(outDir, "replay.mjs"),
    compileCache: path.join(outDir, "compile-cache"),
  });
}).pipe(Effect.provide(NodeServices.layer));

const ACP_TEST_DRIVER = ProviderDriverKind.make("acp-test");
const decodeUnknownJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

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
  it("builds per-file patches from ACP hunks and recorded old/new text", () => {
    for (const operation of ["add", "delete"]) {
      const text = operation === "add" ? "@@ -0,0 +1 @@\n+content\n" : "@@ -1 +0,0 @@\n-content\n";
      assert.equal(
        acpToolCallDiffPatch([
          {
            type: "diff",
            changes: [{ operation, path: "/repo/a.ts" }],
            patch: { format: "git_patch", text },
          },
        ]),
        [
          'diff --git "a//repo/a.ts" "b//repo/a.ts"',
          operation === "add" ? "--- /dev/null" : '--- "a//repo/a.ts"',
          operation === "delete" ? "+++ /dev/null" : '+++ "b//repo/a.ts"',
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
      [
        "--- /dev/null",
        "+++ /repo/new.txt",
        "@@ -0,0 +1,1 @@",
        "+hello",
        "",
        "--- /repo/a.ts",
        "+++ /repo/a.ts",
        "@@ -1,3 +1,3 @@",
        " a",
        "-b",
        "+B",
        " c",
        "",
      ].join("\n"),
    );
    assert.equal(
      acpToolCallDiffPatch([
        {
          type: "diff",
          changes: [{ operation: "modify", path: "/repo/a.ts" }],
          patch: {
            format: "git_patch",
            text: "diff --git a/repo/a.ts b/repo/a.ts\n@@ -1 +1 @@\n-a\n+A\n",
          },
        },
        {
          type: "diff",
          changes: [{ operation: "modify", path: "/repo/b.ts" }],
          patch: {
            format: "git_patch",
            text: "diff --git a/repo/b.ts b/repo/b.ts\n@@ -1 +1 @@\n-b\n+B\n",
          },
        },
        { type: "diff", path: "/repo/c.ts", oldText: "c\n", newText: "C\n" },
      ]),
      [
        "diff --git a/repo/a.ts b/repo/a.ts",
        "@@ -1 +1 @@",
        "-a",
        "+A",
        "",
        "diff --git a/repo/b.ts b/repo/b.ts",
        "@@ -1 +1 @@",
        "-b",
        "+B",
        "",
        'diff --git "a//repo/c.ts" "b//repo/c.ts"',
        "--- /repo/c.ts",
        "+++ /repo/c.ts",
        "@@ -1,1 +1,1 @@",
        "-c",
        "+C",
        "",
      ].join("\n"),
    );
    assert.equal(
      acpToolCallDiffPatch([
        { type: "diff", path: "/repo/new.txt", oldText: null, newText: "hello\n" },
        {
          type: "diff",
          changes: [{ operation: "modify", path: "/repo/a.ts" }],
          patch: { format: "git_patch", text: "@@ -1 +1 @@\n-a\n+A\n" },
        },
      ]),
      [
        'diff --git "a//repo/new.txt" "b//repo/new.txt"',
        "--- /dev/null",
        "+++ /repo/new.txt",
        "@@ -0,0 +1,1 @@",
        "+hello",
        "",
        'diff --git "a//repo/a.ts" "b//repo/a.ts"',
        '--- "a//repo/a.ts"',
        '+++ "b//repo/a.ts"',
        "@@ -1 +1 @@",
        "-a",
        "+A",
        "",
      ].join("\n"),
    );
  });
});

function makeMockRuntime(input: {
  readonly childProcessSpawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
  readonly mockAgentPath: string;
  readonly environment?:
    | Readonly<Record<string, string>>
    | ((runtimeOrdinal: number) => Readonly<Record<string, string>>);
  readonly protocolEvents?: Queue.Queue<EffectAcpProtocol.AcpProtocolLogEvent>;
  readonly cancelBehavior?: AcpSessionRuntime.AcpSessionRuntimeOptions["cancelBehavior"];
  // Also opts into replay-idle readiness, which runtimes leave off by default.
  readonly sessionLoadReplayIdleGap?: Duration.Input;
  readonly ownDescendantProcessGroups?: boolean;
  readonly ownDetachedProcessGroup?: boolean;
  readonly processGroupPlatform?: NodeJS.Platform;
  readonly processGroupTerminationGrace?: Duration.Input;
  readonly linuxCgroupController?: AcpSessionRuntime.AcpSessionRuntimeOptions["linuxCgroupController"];
  readonly posixProcessTreeController?: AcpSessionRuntime.AcpSessionRuntimeOptions["posixProcessTreeController"];
  readonly windowsProcessTreeTerminator?: AcpSessionRuntime.AcpSessionRuntimeOptions["windowsProcessTreeTerminator"];
  readonly wrapCancel?: (
    cancel: AcpSessionRuntime.AcpSessionRuntime["Service"]["cancel"],
  ) => AcpSessionRuntime.AcpSessionRuntime["Service"]["cancel"];
  readonly wrapOutgoingResponse?: (
    onOutgoingResponse: NonNullable<AcpAdapterV2RuntimeInput["onOutgoingResponse"]>,
  ) => NonNullable<AcpAdapterV2RuntimeInput["onOutgoingResponse"]>;
  readonly wrapRuntime?: (
    runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    runtimeOrdinal: number,
  ) => AcpSessionRuntime.AcpSessionRuntime["Service"];
}): AcpAdapterV2Flavor["makeRuntime"] {
  let runtimeOrdinal = 0;
  return (runtimeInput) =>
    Effect.gen(function* () {
      runtimeOrdinal += 1;
      const protocolEvents = input.protocolEvents;
      const protocolLogging =
        protocolEvents === undefined
          ? runtimeInput.protocolLogging
          : {
              ...runtimeInput.protocolLogging,
              logIncoming: true,
              logOutgoing: true,
              logger: (event: EffectAcpProtocol.AcpProtocolLogEvent) =>
                Queue.offer(protocolEvents, event).pipe(
                  Effect.andThen(runtimeInput.protocolLogging.logger?.(event) ?? Effect.void),
                  Effect.asVoid,
                ),
            };
      const context = yield* Layer.build(
        AcpSessionRuntime.layer({
          ...runtimeInput,
          ...(input.cancelBehavior === undefined ? {} : { cancelBehavior: input.cancelBehavior }),
          ...(input.sessionLoadReplayIdleGap === undefined
            ? {}
            : {
                sessionLoadReplayIdleGap: input.sessionLoadReplayIdleGap,
                sessionLoadReplayIdleReadiness: true,
              }),
          ...(input.ownDetachedProcessGroup === undefined
            ? {}
            : { ownDetachedProcessGroup: input.ownDetachedProcessGroup }),
          ...(input.ownDescendantProcessGroups === undefined
            ? {}
            : { ownDescendantProcessGroups: input.ownDescendantProcessGroups }),
          ...(input.ownDetachedProcessGroup === true
            ? { processGroupPlatform: input.processGroupPlatform ?? "linux" }
            : {}),
          ...(input.processGroupTerminationGrace === undefined
            ? {}
            : { processGroupTerminationGrace: input.processGroupTerminationGrace }),
          ...(input.linuxCgroupController === undefined
            ? {}
            : { linuxCgroupController: input.linuxCgroupController }),
          ...(input.posixProcessTreeController === undefined
            ? {}
            : { posixProcessTreeController: input.posixProcessTreeController }),
          ...(input.windowsProcessTreeTerminator === undefined
            ? {}
            : { windowsProcessTreeTerminator: input.windowsProcessTreeTerminator }),
          protocolLogging,
          spawn: {
            command: process.execPath,
            args: [input.mockAgentPath],
            cwd: runtimeInput.cwd,
            env: {
              T3_ACP_SESSION_LIFECYCLE: "1",
              NODE_COMPILE_CACHE: (yield* Deferred.await(bundledAgents)).compileCache,
              ...(typeof input.environment === "function"
                ? input.environment(runtimeOrdinal)
                : input.environment),
            },
          },
          authMethodId: "test",
          ...(input.wrapOutgoingResponse === undefined ||
          runtimeInput.onOutgoingResponse === undefined
            ? {}
            : {
                onOutgoingResponse: input.wrapOutgoingResponse(runtimeInput.onOutgoingResponse),
              }),
        }).pipe(
          Layer.provide(
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, input.childProcessSpawner),
          ),
        ),
      );
      const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
        Effect.provide(context),
      );
      const wrapped = {
        ...runtime,
        ...(input.wrapCancel === undefined ? {} : { cancel: input.wrapCancel(runtime.cancel) }),
      };
      return input.wrapRuntime?.(wrapped, runtimeOrdinal) ?? wrapped;
    });
}

it.effect("detaches owned ACP processes on POSIX hosts but not on Windows", () =>
  Effect.gen(function* () {
    for (const [platform, expected] of [
      ["win32", false],
      ["linux", true],
    ] as const) {
      let detached: boolean | undefined;
      yield* AcpSessionRuntime.make({
        spawn: { command: "acp-agent", args: [] },
        cwd: process.cwd(),
        clientInfo: { name: "test", version: "1" },
        ownDetachedProcessGroup: true,
        processGroupPlatform: platform,
      }).pipe(
        Effect.provideService(HostProcess.Platform, platform),
        Effect.provideService(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            if (ChildProcess.isStandardCommand(command)) detached = command.options.detached;
            return Effect.die("spawn stopped by test");
          }),
        ),
        Effect.scoped,
        Effect.exit,
      );
      assert.equal(detached, expected, platform);
    }
  }).pipe(Effect.provide(layerTest)),
);

const isProviderAdapterProtocolError = Schema.is(ProviderAdapter.ProviderAdapterProtocolError);

const makePromptInactivityHarness = Effect.fnUntraced(function* (input: {
  readonly environment: (runtimeOrdinal: number) => Readonly<Record<string, string>>;
  readonly runtimeMode?: "full-access" | "approval-required";
  readonly watchPromptOutcome?: AcpAdapterV2Flavor["watchPromptOutcome"];
  readonly wrapPrompt?: (
    prompt: AcpSessionRuntime.AcpSessionRuntime["Service"]["prompt"],
  ) => AcpSessionRuntime.AcpSessionRuntime["Service"]["prompt"];
  readonly cancelled?: Deferred.Deferred<void>;
  readonly followAgentWorkState?: boolean;
  readonly sessionScope?: Scope.Scope;
}) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const natives: Array<AcpSessionRuntime.AcpSessionRuntime["Service"]> = [];
  const instanceId = ProviderInstanceId.make("acp-prompt-inactivity");
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    flavor: {
      driver: ACP_TEST_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      promptInactivityTimeout: "15 minutes",
      ...(input.watchPromptOutcome === undefined
        ? {}
        : { watchPromptOutcome: input.watchPromptOutcome }),
      ...(input.followAgentWorkState === true ? { followAgentWorkState: true } : {}),
      makeRuntime: makeMockRuntime({
        childProcessSpawner,
        mockAgentPath: yield* bundledMockAgentPath,
        environment: input.environment,
        wrapRuntime: (runtime) => {
          natives.push(runtime);
          return {
            ...runtime,
            prompt: input.wrapPrompt?.(runtime.prompt) ?? runtime.prompt,
            cancel:
              input.cancelled === undefined
                ? runtime.cancel
                : Deferred.succeed(input.cancelled, undefined).pipe(Effect.andThen(runtime.cancel)),
          };
        },
      }),
    },
    selfInvocation: yield* resolveSelfInvocation(),
    ...(input.followAgentWorkState === true
      ? { continuationRequests: { offer: () => Effect.void } }
      : {}),
  });
  const threadId = ThreadId.make("thread-acp-prompt-inactivity");
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });
  const modelSelection = { instanceId, model: "default" } as const;
  const opened = adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-acp-prompt-inactivity"),
    modelSelection,
    runtimePolicy,
  });
  const runtime = yield* input.sessionScope === undefined
    ? opened
    : opened.pipe(Effect.provideService(Scope.Scope, input.sessionScope));
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  const startTurn = (ordinal: number) =>
    DateTime.now.pipe(
      Effect.flatMap((now) =>
        runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal }),
        ),
      ),
    );
  return {
    runtime,
    natives,
    providerThread,
    startTurn,
    /** A turn still running makes the next start fail, without waiting on time. */
    nextTurnRejected: (ordinal: number) =>
      startTurn(ordinal).pipe(
        Effect.flip,
        Effect.map(
          (error) =>
            isProviderAdapterProtocolError(error.cause) &&
            error.cause.reason === "previous_turn_active",
        ),
        Effect.catchCause(() => Effect.succeed(false)),
      ),
    emitUpdate: (notification: EffectAcpSchema.SessionNotification) =>
      natives.at(-1)!.request("_test/emit-update", notification),
    terminals: (count: number) =>
      runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.take(count),
        Stream.runCollect,
        Effect.map((events) =>
          Array.from(events, (event) => {
            if (event.type !== "turn.terminal") throw new Error("Expected a turn terminal");
            return event;
          }),
        ),
      ),
  };
});

function rawProtocolMethod(event: EffectAcpProtocol.AcpProtocolLogEvent): string | undefined {
  if (event.stage !== "raw" || typeof event.payload !== "string") return undefined;
  for (const line of event.payload.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const decoded = Option.getOrUndefined(decodeUnknownJson(trimmed));
    if (typeof decoded === "object" && decoded !== null && "method" in decoded) {
      const method = (decoded as { readonly method?: unknown }).method;
      if (typeof method === "string") return method;
    }
  }
  return undefined;
}

function rawProtocolRequest(
  event: EffectAcpProtocol.AcpProtocolLogEvent,
): { readonly method?: unknown; readonly params?: unknown } | undefined {
  if (event.stage !== "raw" || typeof event.payload !== "string") return undefined;
  for (const line of event.payload.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) continue;
    const decoded = Option.getOrUndefined(decodeUnknownJson(trimmed));
    if (typeof decoded === "object" && decoded !== null && "method" in decoded) {
      return decoded;
    }
  }
  return undefined;
}

function rawProtocolRequestParam(
  event: EffectAcpProtocol.AcpProtocolLogEvent,
  key: string,
): unknown {
  const params = rawProtocolRequest(event)?.params;
  return typeof params === "object" && params !== null ? Reflect.get(params, key) : undefined;
}

function rawProtocolPromptTextBlocks(
  event: EffectAcpProtocol.AcpProtocolLogEvent,
): Array<{ type: "text"; text: string }> {
  const prompt = rawProtocolRequestParam(event, "prompt");
  if (!Array.isArray(prompt)) return [];
  return prompt.flatMap((block) =>
    typeof block === "object" &&
    block !== null &&
    Reflect.get(block, "type") === "text" &&
    typeof Reflect.get(block, "text") === "string"
      ? [{ type: "text" as const, text: Reflect.get(block, "text") as string }]
      : [],
  );
}

const pollProtocolMethods = (events: Queue.Queue<EffectAcpProtocol.AcpProtocolLogEvent>) =>
  Effect.gen(function* () {
    const methods: string[] = [];
    let polled = 0;
    let event = yield* Queue.poll(events);
    while (Option.isSome(event) && polled < 256) {
      polled += 1;
      const method = rawProtocolMethod(event.value);
      if (method !== undefined) methods.push(method);
      event = yield* Queue.poll(events);
    }
    return methods;
  });

const makeInstructionCompactionHarness = Effect.fnUntraced(function* (
  environment: Readonly<Record<string, string>>,
  prepareAttachments = false,
) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const selfInvocation = yield* resolveSelfInvocation();
  const mockAgentPath = yield* bundledMockAgentPath;
  const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
  const instanceId = ProviderInstanceId.make("acp-test-instruction-compaction");
  const threadId = ThreadId.make("thread-acp-instruction-compaction");
  yield* (yield* McpProviderSessions.McpProviderSessions).set({
    environmentId: EnvironmentId.make("environment-acp-instruction-compaction"),
    threadId,
    providerSessionId: "mcp-session-acp-instruction-compaction",
    providerInstanceId: instanceId,
    endpoint: "http://127.0.0.1:43123/mcp",
    authorizationHeader: "Bearer instruction-compaction-token",
    browserToolsAvailable: true,
  });
  type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
  let sessionUpdate: Parameters<Runtime["handleSessionUpdate"]>[0] | undefined;
  let copilotSessionEvent:
    | ((event: unknown) => Effect.Effect<void, EffectAcpErrors.AcpError>)
    | undefined;
  let duringNextPreparation: Effect.Effect<void, EffectAcpErrors.AcpError> = Effect.void;
  let nextPromptStopReason: "cancelled" | "refusal" | "error" | undefined;
  let duringNextPrompt: Effect.Effect<void, EffectAcpErrors.AcpError> = Effect.void;
  let afterNextPromptCallback: Effect.Effect<void> = Effect.void;
  let native: Runtime | undefined;
  const prepare = Effect.suspend(() => {
    const during = duringNextPreparation;
    duringNextPreparation = Effect.void;
    return during.pipe(Effect.orDie);
  });
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    flavor: {
      driver: ACP_TEST_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      supportsCompaction: true,
      rewriteUserText: (text) =>
        prepareAttachments ? Effect.succeed(text) : prepare.pipe(Effect.as(text)),
      ...(prepareAttachments
        ? {
            buildAttachmentPrompt: () => prepare.pipe(Effect.as([])),
          }
        : {}),
      registerExtensions: makeCopilotSubagentRouting().registerExtensions,
      // Routes updates tagged with a Devin subagent context to that child session.
      normalizeSessionUpdate: normalizeDevinSessionUpdate,
      makeRuntime: makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        protocolEvents,
        environment,
        wrapRuntime: (runtime) => ({
          ...runtime,
          // The captured handlers deliver frames between turns, while no prompt is in flight.
          handleSessionUpdate: (next) =>
            Effect.sync(() => {
              sessionUpdate = next;
              native = runtime;
            }).pipe(Effect.andThen(runtime.handleSessionUpdate(next))),
          handleExtNotification: (method, payload, next) =>
            Effect.sync(() => {
              if (method === "github.com/copilot/sessionEvent") {
                copilotSessionEvent = next as typeof copilotSessionEvent;
              }
            }).pipe(Effect.andThen(runtime.handleExtNotification(method, payload, next))),
          // Make compaction during prompt completion deterministic at the adapter boundary.
          prompt: (payload, options) =>
            runtime.prompt(payload, options).pipe(
              Effect.tap(() => runtime.drainEvents),
              Effect.tap(() => {
                const during = duringNextPrompt;
                duringNextPrompt = Effect.void;
                return during;
              }),
              // Grok's local cancel reports `cancelled` even when the agent never saw the prompt.
              Effect.map((result) => {
                if (nextPromptStopReason === undefined) return result;
                const stopReason = nextPromptStopReason;
                nextPromptStopReason = undefined;
                return { ...result, stopReason };
              }),
            ),
        }),
      }),
    },
    selfInvocation,
    testHooks: {
      afterPromptCallback: () => {
        const after = afterNextPromptCallback;
        afterNextPromptCallback = Effect.void;
        return after;
      },
    },
  });
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });
  const modelSelection = { instanceId, model: "default" } as const;
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-acp-instruction-compaction"),
    modelSelection,
    runtimePolicy,
  });
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  const now = yield* DateTime.now;
  let ordinal = 0;
  const sessionId = "mock-session-1";
  let lastTurnEvents: ReadonlyArray<Stream.Success<typeof runtime.events>> = [];
  return {
    lastTurnEvents: () => lastTurnEvents,
    runTurn: Effect.fnUntraced(function* (messageText: string, expectedStatus = "completed") {
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now,
          ordinal: ++ordinal,
          messageText,
        }),
      );
      lastTurnEvents = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const terminal = lastTurnEvents.at(-1);
      assert.equal(
        terminal?.type === "turn.terminal" ? terminal.status : undefined,
        expectedStatus,
      );
      while (true) {
        const event = yield* Queue.take(protocolEvents);
        if (event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt") {
          return rawProtocolPromptTextBlocks(event);
        }
      }
    }),
    idleSessionUpdate: Effect.fnUntraced(function* (update: EffectAcpSchema.SessionUpdate) {
      assert.isDefined(sessionUpdate);
      yield* sessionUpdate({ sessionId, update });
    }),
    reportNextPromptStopped: (stopReason: "cancelled" | "refusal" | "error") =>
      Effect.sync(() => {
        nextPromptStopReason = stopReason;
      }),
    exitAgentAfterNextPrompt: Effect.sync(() => {
      afterNextPromptCallback = Effect.suspend(() => {
        assert.isDefined(native);
        return native.notify("_test/exit", {});
      }).pipe(Effect.orDie);
    }),
    sessionUpdateDuringNextPrompt: (update: EffectAcpSchema.SessionUpdate) =>
      Effect.sync(() => {
        duringNextPrompt = Effect.suspend(() => {
          assert.isDefined(sessionUpdate);
          return sessionUpdate({ sessionId, update });
        });
      }),
    sessionUpdateDuringNextPreparation: (update: EffectAcpSchema.SessionUpdate) =>
      Effect.sync(() => {
        duringNextPreparation = Effect.suspend(() => {
          assert.isDefined(sessionUpdate);
          return sessionUpdate({ sessionId, update });
        });
      }),
    idleCopilotSessionEvent: Effect.fnUntraced(function* (event: {
      readonly type: string;
      readonly agentId?: string;
      readonly data: Record<string, unknown>;
    }) {
      assert.isDefined(copilotSessionEvent);
      yield* copilotSessionEvent({ sessionId, ...event });
    }),
  };
});

function assertReinjectedInstructions(
  blocks: Array<{ type: "text"; text: string }>,
  request: string,
) {
  const text = blocks[0]?.text ?? "";
  assert.include(text, "T3 Code interaction mode: Default");
  assert.include(text, "## T3 Code browser");
  assert.include(text, "T3 Code orchestration");
  assert.include(text, `<user_request>\n${request}\n</user_request>`);
  assert.include(blocks[1]?.text ?? "", "<runtime_info>");
}

const makeAdvertisedCompactionHarness = Effect.fnUntraced(function* (
  environment: Readonly<Record<string, string>>,
) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const path = yield* Path.Path;
  const selfInvocation = yield* resolveSelfInvocation();
  const mockAgentPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
  );
  const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
  // Resolves after the adapter records what the agent advertised, so the refusal is deterministic.
  const commandsPublished = yield* Deferred.make<void>();
  const instanceId = ProviderInstanceId.make("acp-test-advertised-compaction");
  const threadId = ThreadId.make("thread-acp-advertised-compaction");
  const adapter = yield* makeAcpAdapterV2({
    instanceId,
    flavor: {
      driver: ACP_TEST_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      compactViaAdvertisedCommand: true,
      onAvailableCommandsUpdate: () => Deferred.succeed(commandsPublished, undefined),
      makeRuntime: makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        protocolEvents,
        environment,
      }),
    },
    selfInvocation,
  });
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "full-access",
    interactionMode: "default",
    cwd: process.cwd(),
  });
  const modelSelection = { instanceId, model: "default" } as const;
  const runtime = yield* adapter.openSession({
    threadId,
    providerSessionId: ProviderSessionId.make("provider-session-acp-advertised-compaction"),
    modelSelection,
    runtimePolicy,
  });
  const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
  yield* Deferred.await(commandsPublished);
  const now = yield* DateTime.now;
  let ordinal = 0;
  const nextPromptTexts = () =>
    Effect.gen(function* () {
      while (true) {
        const event = yield* Queue.take(protocolEvents);
        if (event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt") {
          return rawProtocolPromptTextBlocks(event);
        }
      }
    });
  return {
    runtime,
    compact: (otherSession = false) =>
      Effect.gen(function* () {
        const compactThread = runtime.compactThread;
        assert.isDefined(compactThread, "compactThread must be wired for compactCommand");
        return yield* Effect.exit(
          compactThread!(
            makeTurnInput({
              threadId,
              providerThread: otherSession
                ? {
                    ...providerThread,
                    nativeThreadRef: {
                      driver: ACP_TEST_DRIVER,
                      nativeId: "other-session",
                      strength: "strong",
                    },
                  }
                : { ...providerThread, contextUsage: { usedTokens: 1234 } },
              instanceId,
              runtimePolicy,
              now,
              ordinal: ++ordinal,
              messageText: "Compact the conversation.",
            }),
          ),
        );
      }),
    nextPromptTexts,
  };
});

const runFormElicitation = (input: {
  readonly name: string;
  readonly requestedSchema: unknown;
  readonly answer: (
    questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  ) => ProviderUserInputAnswers | undefined;
}) =>
  Effect.gen(function* () {
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const mockAgentPath = yield* bundledMockAgentPath;
    const directory = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "t3-acp-form-elicitation-",
    });
    const responseLog = path.join(directory, "responses.jsonl");
    const instanceId = ProviderInstanceId.make(`acp-test-form-${input.name}`);
    const adapter = yield* makeAcpAdapterV2({
      instanceId,
      flavor: {
        driver: ACP_TEST_DRIVER,
        capabilities: AcpProviderCapabilitiesV2,
        makeRuntime: makeMockRuntime({
          childProcessSpawner,
          mockAgentPath,
          environment: {
            T3_ACP_EMIT_ELICITATION: "1",
            T3_ACP_ELICITATION_SCHEMA: JSON.stringify(input.requestedSchema),
            T3_ACP_ELICITATION_RESPONSE_LOG_PATH: responseLog,
          },
        }),
      },
      selfInvocation: yield* resolveSelfInvocation(),
    });
    const threadId = ThreadId.make(`thread-acp-form-${input.name}`);
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "approval-required",
      interactionMode: "default",
      cwd: process.cwd(),
    });
    const modelSelection = { instanceId, model: "default" } as const;
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make(`provider-session-acp-form-${input.name}`),
      modelSelection,
      runtimePolicy,
    });
    const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
    yield* runtime.startTurn(
      makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        runtimePolicy,
        now: yield* DateTime.now,
      }),
    );
    const first = Option.getOrThrow(
      yield* runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "turn.terminal" ||
            (event.type === "turn_item.updated" && event.turnItem.type === "user_input_request"),
        ),
        Stream.runHead,
      ),
    );
    let questions: ReadonlyArray<OrchestrationV2UserInputQuestion> | undefined;
    if (first.type === "turn_item.updated" && first.turnItem.type === "user_input_request") {
      questions = first.turnItem.questions;
      const answers = input.answer(questions);
      yield* runtime.respondToRuntimeRequest({
        requestId: first.turnItem.requestId,
        ...(answers === undefined ? {} : { answers }),
      });
      yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );
    }
    const responses = (yield* fileSystem.readFileString(responseLog))
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => Option.getOrThrow(decodeUnknownJson(line)));
    assert.lengthOf(responses, 1);
    return { questions, response: responses[0] };
  });

/** Submits like the web and mobile clients: an option's `value`, else its label. */
const optionValues = (question: OrchestrationV2UserInputQuestion | undefined) =>
  question?.options.map((option) => option.value ?? option.label);

describe("AcpAdapterV2", () => {
  beforeAll(() => bundleAgents);

  it.live("reports per-turn usage unavailable on a continuation turn that never prompts", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-test-usage-continuation");
      const threadId = ThreadId.make("thread-acp-usage-continuation");
      let promptOrdinal = 0;
      const promptUsages = [
        { inputTokens: 60, outputTokens: 15, totalTokens: 75 },
        { inputTokens: 130, outputTokens: 30, totalTokens: 160 },
      ];
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        continuationRequests: { offer: () => Effect.void },
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          reportsPerTurnPromptUsage: true,
          enablePostSettleContinuation: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              prompt: () => {
                promptOrdinal += 1;
                const usage = promptUsages[promptOrdinal - 1];
                if (usage === undefined) return Effect.die("Unexpected prompt");
                return Effect.succeed({ stopReason: "end_turn" as const, usage });
              },
            }),
          }),
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-usage-continuation"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const completedUsage = (ordinal: number) =>
        Effect.gen(function* () {
          yield* runtime.startTurn(
            makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal }),
          );
          const events = Array.from(
            yield* runtime.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
            ),
          );
          const completed = events.find(
            (event) =>
              event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
          );
          return completed?.type === "provider_turn.updated"
            ? completed.providerTurn.turnTokenUsage
            : null;
        });
      assert.deepEqual(yield* completedUsage(1), {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 60,
        outputTokens: 15,
      });
      // Continuation attach: drains wake traffic and finalizes without ever
      // dispatching session/prompt, so it must report unavailable usage.
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 2,
          messageCreatedBy: "agent",
          messageCreationSource: "provider",
          messageText: "Background task completed.",
        }),
      );
      const continuationEvents = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const continuation = continuationEvents.find(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "completed",
      );
      assert.deepEqual(
        continuation?.type === "provider_turn.updated"
          ? continuation.providerTurn.turnTokenUsage
          : null,
        { usageScope: "main_agent", usageStatus: "unavailable", hasSubagents: false },
      );
      // The continuation must not disturb the next real prompt's sample.
      assert.deepEqual(yield* completedUsage(3), {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 130,
        outputTokens: 30,
      });
      assert.equal(promptOrdinal, 2, "continuation turn must not dispatch session/prompt");
    }).pipe(Effect.provide(layerTest)),
  );
  it.live("fails an end_turn the outcome check rejects and restarts before the next turn", () =>
    Effect.gen(function* () {
      const checking = yield* Deferred.make<void>();
      const releaseCheck = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const instanceId = ProviderInstanceId.make("acp-test-prompt-outcome");
      const threadId = ThreadId.make("thread-acp-prompt-outcome");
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
      // The runtime ordinal of each prompt, and the session each check watched.
      const promptRuntimes: Array<number> = [];
      const promptTexts: Array<string> = [];
      const watchedSessions: Array<string> = [];
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          watchPromptOutcome: (sessionId) =>
            Effect.sync(() => {
              watchedSessions.push(sessionId);
              const outcome =
                watchedSessions.length === 1
                  ? { failure: quota, threadDisposition: "reusable" as const }
                  : watchedSessions.length >= 3
                    ? { failure: poisoned, threadDisposition: "broken" as const }
                    : undefined;
              const interrupted = watchedSessions.length === 4;
              return () =>
                interrupted
                  ? Deferred.succeed(checking, undefined).pipe(
                      Effect.andThen(Deferred.await(releaseCheck)),
                      Effect.as(outcome),
                    )
                  : Effect.succeed(outcome);
            }),
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            wrapRuntime: (runtime, runtimeOrdinal) => ({
              ...runtime,
              cancel: Deferred.succeed(cancelled, undefined).pipe(Effect.asVoid),
              prompt: (payload) =>
                Effect.sync(() => {
                  promptRuntimes.push(runtimeOrdinal);
                  promptTexts.push(
                    payload.prompt
                      .flatMap((block) => (block.type === "text" ? [block.text] : []))
                      .join("\n"),
                  );
                  return { stopReason: "end_turn" as const };
                }),
            }),
          }),
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-prompt-outcome"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const runTurn = (ordinal: number) =>
        Effect.gen(function* () {
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal,
            }),
          );
          return Array.from(
            yield* runtime.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
            ),
          );
        });

      const failed = (yield* runTurn(1)).at(-1);
      if (failed?.type !== "turn.terminal" || failed.status !== "failed") {
        return assert.fail("expected a failed terminal");
      }
      assert.deepEqual(failed.failure, quota);
      const completed = (yield* runTurn(2)).at(-1);
      assert.equal(completed?.type === "turn.terminal" ? completed.status : null, "completed");
      assert.deepEqual(promptRuntimes, [1, 2], "the next turn runs on a fresh runtime");
      // The fresh runtime has no record of what reached the agent, so it sends T3's notes again.
      assert.include(promptTexts[1] ?? "", "<runtime_info>");
      assert.include(promptTexts[1] ?? "", "T3 Code interaction mode: Default");
      assert.equal(watchedSessions.length, 2);
      assert.equal(watchedSessions[0], watchedSessions[1]);

      // Poisoned native history marks the thread broken; its persisted error row is never resumed.
      const poisonedEvents = yield* runTurn(3);
      const broken = poisonedEvents.at(-1);
      if (broken?.type !== "turn.terminal" || broken.status !== "failed") {
        return assert.fail("expected a failed terminal");
      }
      assert.deepEqual(broken.failure, poisoned);
      assert.equal(broken.threadDisposition, "broken");
      const brokenThread = poisonedEvents.findLast(
        (event) => event.type === "provider_thread.updated",
      );
      assert.equal(
        brokenThread?.type === "provider_thread.updated"
          ? brokenThread.providerThread.status
          : null,
        "error",
      );
      const resumed = yield* Effect.result(
        runtime.resumeThread({
          threadId,
          providerThread: { ...providerThread, status: "error" },
          modelSelection,
          runtimePolicy,
        }),
      );
      assert.equal(
        resumed._tag === "Failure" ? resumed.failure._tag : null,
        "ProviderAdapterResumeThreadError",
      );

      const turn = yield* Effect.forkChild(runTurn(4));
      yield* Deferred.await(checking);
      const stop = yield* Effect.forkChild(
        runtime.interruptTurn({
          providerThread,
          providerTurnId: idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, `${watchedSessions[3]}:turn:4`),
          }),
        }),
      );
      yield* Deferred.await(cancelled);
      yield* Deferred.succeed(releaseCheck, undefined);
      const interruptedEvents = yield* Fiber.join(turn);
      yield* Fiber.join(stop);
      const interrupted = interruptedEvents.at(-1);
      assert.equal(
        interrupted?.type === "turn.terminal" ? interrupted.status : null,
        "interrupted",
      );
      assert.equal(
        interrupted?.type === "turn.terminal" ? interrupted.threadDisposition : null,
        "broken",
      );
    }).pipe(Effect.provide(layerTest)),
  );
  it.live("resends a resumable outcome failure's prompt once before failing the turn", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-test-prompt-resume");
      const threadId = ThreadId.make("thread-acp-prompt-resume");
      const notFound = {
        class: "provider_error",
        message: "Requested entity was not found.",
        code: "NOT_FOUND",
        retryable: true,
      } as const;
      const promptTexts: Array<string> = [];
      // Checks 1, 3 and 4 fail: turn 1 resumes and completes, turn 2 fails after one resume.
      let checks = 0;
      const watchedChecks: Array<unknown> = [];
      const turnStarts: Array<unknown> = [];
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          steersWithPrompt: () => true,
          watchPromptOutcome: (_sessionId, turnStart) =>
            Effect.sync(() => {
              checks += 1;
              const isClean = checks === 2;
              const check = (
                _result: EffectAcpSchema.PromptResponse,
                checkOptions?: { readonly reportProgress?: boolean },
              ) =>
                Effect.succeed(
                  isClean
                    ? checkOptions?.reportProgress === true
                      ? ("completed" as const)
                      : undefined
                    : {
                        failure: notFound,
                        threadDisposition: "reusable" as const,
                        resumeWith: "continue",
                      },
                );
              watchedChecks.push(check);
              turnStarts.push(turnStart);
              return check;
            }),
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              prompt: (payload) =>
                Effect.sync(() => {
                  promptTexts.push(
                    payload.prompt
                      .flatMap((block) => (block.type === "text" ? [block.text] : []))
                      .join("\n"),
                  );
                  return { stopReason: "end_turn" as const };
                }),
            }),
          }),
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-prompt-resume"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const runTurn = (ordinal: number) =>
        Effect.gen(function* () {
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal,
            }),
          );
          return Array.from(
            yield* runtime.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
            ),
          );
        });
      const retryTitles = (events: ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>) =>
        events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "error" &&
          event.turnItem.retry !== undefined
            ? [event.turnItem.title]
            : [],
        );

      const resumed = yield* runTurn(1);
      const completed = resumed.at(-1);
      assert.equal(completed?.type === "turn.terminal" ? completed.status : null, "completed");
      assert.deepEqual(promptTexts.slice(1), ["continue"]);
      assert.deepEqual(retryTitles(resumed), ["Provider retry", "Provider recovered"]);

      const failedEvents = yield* runTurn(2);
      const failed = failedEvents.at(-1);
      if (failed?.type !== "turn.terminal" || failed.status !== "failed") {
        return assert.fail("expected a failed terminal");
      }
      assert.deepEqual(failed.failure, notFound);
      assert.deepEqual(promptTexts.slice(3), ["continue"], "a turn resumes only once");
      // The resume reads evidence from its whole turn, and a new turn starts over.
      assert.deepEqual(turnStarts, [undefined, watchedChecks[0], undefined, watchedChecks[2]]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("pairs responses to concurrent same-method requests in request order", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-acp-fifo-" });
      const statusPath = path.join(directory, "status.json");
      const instanceId = ProviderInstanceId.make("acp-test-concurrent-prompts");
      const threadId = ThreadId.make("thread-acp-concurrent-prompts");
      const sessionId = "concurrent-session";
      const update = (sessionUpdate: Record<string, unknown>) => ({
        type: "emit_inbound",
        frame: {
          kind: "notification",
          method: "session/update",
          params: { sessionId, update: sessionUpdate },
        },
      });
      // A prompt steer is a second session/prompt while the first still runs, so two
      // same-method client requests are open at once when the first response arrives.
      const transcript = yield* decodeAcpReplayTranscript(
        {
          provider: ACP_TEST_DRIVER,
          protocol: "acp.ndjson-jsonrpc",
          version: "1",
          scenario: "concurrent-prompts",
          entries: [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: {
                  protocolVersion: 1,
                  agentCapabilities: { sessionCapabilities: { close: {} } },
                  authMethods: [],
                },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/new", result: { sessionId } },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            update({ sessionUpdate: "session_info_update", title: "before steer" }),
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            // In request order this cancelled response settles the original prompt, which
            // the steer already superseded. Mis-paired onto the steer, it would end the
            // turn as cancelled instead.
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/prompt",
                result: { stopReason: "cancelled" },
              },
            },
            update({
              sessionUpdate: "agent_message_chunk",
              messageId: "reply",
              content: { type: "text", text: "after the steer" },
            }),
            update({ sessionUpdate: "session_info_update", title: "steer output" }),
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/prompt",
                result: { stopReason: "end_turn" },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/close", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: { kind: "response", method: "session/close", result: {} },
            },
          ],
        } as never,
        ACP_TEST_DRIVER,
      );
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          steersWithPrompt: () => true,
          makeRuntime: makeAcpReplayRuntime({
            transcript,
            statusPath,
            scriptPath: yield* bundledReplayAgentPath,
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            fileSystem,
          }),
          assertComplete: makeAcpReplayCompletenessAssertion(fileSystem, statusPath, transcript),
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: directory,
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-concurrent-prompts"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const until = (predicate: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
        Effect.gen(function* () {
          const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
          while (true) {
            const event = yield* Queue.take(events);
            seen.push(event);
            if (predicate(event)) return seen;
          }
        });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 1,
        }),
      );
      const started = yield* until(
        (event) =>
          event.type === "provider_thread.updated" &&
          event.providerThread.nativeMetadata?.title === "before steer",
      );
      const running = started.findLast((event) => event.type === "provider_turn.updated");
      if (running?.type !== "provider_turn.updated") throw new Error("Missing active turn");
      yield* runtime.steerTurn({
        threadId,
        runId: RunId.make(`run:${threadId}:1`),
        providerThread,
        providerTurnId: running.providerTurn.id,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make("steer-concurrent-prompts"),
          text: "steer message",
          attachments: [],
        },
      });
      const terminalEvents = yield* until((event) => event.type === "turn.terminal");
      const terminal = terminalEvents.at(-1);
      assert.equal(terminal?.type === "turn.terminal" ? terminal.status : null, "completed");
      assert.isTrue(
        terminalEvents.some(
          (event) =>
            event.type === "message.updated" && event.message.text.includes("after the steer"),
        ),
        "the continued turn's output lands before the steer response settles it",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live.each(["details"] as const)(
    "fails the turn on an ACP v2 idle error with %s, settles its open tool, and accepts the next prompt",
    (details) =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make(`idle-error-${details}`);
        const threadId = ThreadId.make(`thread-idle-error-${details}`);
        const childSessionId = "mock-child-session-idle-error";
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            extractBackgroundTaskId: (toolCall) =>
              toolCall.toolCallId === "tool-call-idle-error-monitor"
                ? "idle-error-monitor"
                : undefined,
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId === "tool-call-idle-error-subagent"
                ? {
                    nativeTaskId: "task-idle-error",
                    prompt: "child work",
                    title: "child work",
                    model: null,
                    status: toolCall.status === "completed" ? "completed" : "running",
                    childSessionId,
                    result: null,
                    suppressNormalTool: true,
                  }
                : undefined,
            makeRuntime: makeMockRuntime({
              childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
              mockAgentPath: yield* bundledMockAgentPath,
              environment: { T3_ACP_IDLE_ERROR: details },
            }),
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(`session-idle-error-${details}`),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const runTurn = (ordinal: number) =>
          Effect.gen(function* () {
            yield* runtime.startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                now: yield* DateTime.now,
                ordinal,
              }),
            );
            return yield* runtime.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
            );
          });

        const failedEvents = yield* runTurn(1);
        const failed = failedEvents.at(-1);
        assert.equal(failed?.type, "turn.terminal");
        if (failed?.type !== "turn.terminal" || failed.status !== "failed") {
          return assert.fail("expected a failed terminal");
        }
        assert.isTrue(
          failed.childTurnsContinue,
          "the run keeps ingesting work that outlives the failed prompt",
        );
        const lateSubagent = yield* runtime.events.pipe(
          Stream.filter(
            (event) => event.type === "subagent.updated" && event.subagent.status === "completed",
          ),
          Stream.runHead,
          Effect.timeoutOption("2 seconds"),
        );
        assert.isTrue(
          Option.isSome(lateSubagent) && Option.isSome(lateSubagent.value),
          "a subagent finishing after the failed prompt still reports to the run",
        );
        assert.deepEqual(
          failed.failure,
          details === "details"
            ? {
                class: "provider_error",
                message: "Missing Authentication header",
                code: "-32000",
                retryable: null,
              }
            : {
                class: "provider_error",
                message: "Provider turn failed.",
                code: null,
                retryable: null,
              },
        );
        const toolItems = (nativeId: string) =>
          failedEvents.flatMap((event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === nativeId
              ? [event.turnItem]
              : [],
          );
        const toolStatuses = toolItems("tool-call-idle-error-1").map((item) => item.status);
        assert.include(toolStatuses, "running");
        assert.equal(toolStatuses.at(-1), "failed");
        assert.deepEqual(
          toolItems("tool-call-idle-error-monitor").map((item) => item.status),
          ["running"],
          "a background monitor outlives the failed turn and keeps its running row",
        );
        const childItems = toolItems("task-idle-error:tool:tool-call-idle-error-child");
        assert.deepEqual(
          childItems.map((item) => item.status),
          ["running"],
          "a child-session tool keeps running in its own thread",
        );
        assert.isTrue(childItems.every((item) => item.threadId !== threadId));
        assert.isEmpty(
          toolItems("tool-call-idle-error-child"),
          "the failed turn must not reproject the child tool as a root tool",
        );

        const nextEvents = yield* runTurn(2);
        const next = nextEvents.at(-1);
        assert.equal(next?.type === "turn.terminal" ? next.status : undefined, "completed");
      }).pipe(Effect.provide(layerTest)),
  );

  // Droid 0.243.0 and OpenCode 2.1 pair each choice with an optional free-form companion field.
  const droidChoice = {
    type: "string",
    title: "Format",
    description: "Which reply format?",
    oneOf: [
      { const: "option_0", title: "JSON" },
      { const: "option_1", title: "Plain text" },
      { const: "other", title: "Other answer" },
    ],
  };
  const droidSchema = {
    type: "object",
    properties: {
      question_1: droidChoice,
      question_1_other: { type: "string" },
      question_2: { ...droidChoice, title: "Alternative" },
      question_2_other: { type: "string" },
    },
    required: ["question_1", "question_2"],
  };
  const droidQuestions = ["question_1", "question_2"].map((id, index) => ({
    id,
    header: index === 0 ? "Format" : "Alternative",
    question: "Which reply format?",
    options: [
      { label: "JSON", description: "JSON", value: "option_0" },
      { label: "Plain text", description: "Plain text", value: "option_1" },
    ],
  }));

  // OpenCode 2.1 pairs each qN choice with a qN_custom free-form companion.
  const openCodeSchema = {
    type: "object",
    properties: {
      q0: {
        type: "string",
        title: "Color preference",
        description: "Which color do you prefer?",
        oneOf: [
          { const: "red", title: "Red", description: "Choose the color red" },
          { const: "blue", title: "Blue" },
        ],
        default: "red",
      },
      q0_custom: {
        type: "string",
        title: "Color preference (other)",
        description: "Type your own answer",
        minLength: 1,
      },
    },
  };
  const openCodeQuestions = [
    {
      id: "q0",
      header: "Color preference",
      question: "Which color do you prefer?",
      options: [
        { label: "Red", description: "Choose the color red", value: "red" },
        { label: "Blue", description: "Blue", value: "blue" },
      ],
      allowCustomAnswer: true,
      required: false,
    },
  ];

  // regression: #20417 Droid answers were sent as a cancel; #23505 OMP header and question were swapped
  it.live.each([
    ...[
      { scenario: "OMP selected option", answers: { q0: "Approve" }, content: { q0: "Approve" } },
      {
        scenario: "OMP custom answer",
        answers: { q0: "Please wait" },
        content: { q0__other: "Please wait" },
      },
      // regression: #43335 a choice the schema leaves optional could not be skipped
      { scenario: "OMP skipped optional choice", answers: {}, content: {} },
    ].map((fixture) => ({
      ...fixture,
      settings: OMP_SETTINGS,
      schema: {
        type: "object",
        properties: {
          q0: {
            type: "string",
            title: "Approve this exact code-only commit?",
            description: "Safety-hook false positive",
            oneOf: [
              { const: "Approve", title: "Approve", description: "Commit the verified fix." },
              { const: "Hold", title: "Hold" },
            ],
            default: "Approve",
          },
          q0__other: { type: "string", title: "Other (type your own)" },
        },
      },
      questions: [
        {
          id: "q0",
          header: "Safety-hook false positive",
          question: "Approve this exact code-only commit?",
          options: [
            { label: "Approve", value: "Approve", description: "Commit the verified fix." },
            { label: "Hold", value: "Hold", description: "Hold" },
          ],
          required: false,
        },
      ],
      result: { action: "accept", content: fixture.content },
    })),
    {
      scenario: "OMP unrelated form uses generic mapping",
      settings: OMP_SETTINGS,
      schema: { type: "object", properties: { name: { type: "string" } } },
      questions: [
        {
          id: "name",
          header: "Question 1",
          question: "Your answer?",
          options: [],
          required: false,
        },
      ],
      answers: { name: "Ada" },
      result: { action: "accept", content: { name: "Ada" } },
    },
    {
      scenario: "preserves selected IDs and encodes custom answers",
      schema: droidSchema,
      questions: droidQuestions,
      answers: { question_1: "option_1", question_2: "Markdown" },
      result: {
        action: "accept",
        content: { question_1: "option_1", question_2: "other", question_2_other: "Markdown" },
      },
    },
    {
      scenario: "extracts the paired form for a local droid command",
      settings: DROID_LOCAL_SETTINGS,
      schema: droidSchema,
      questions: droidQuestions,
      answers: { question_1: "option_1", question_2: "Markdown" },
      result: {
        action: "accept",
        content: { question_1: "option_1", question_2: "other", question_2_other: "Markdown" },
      },
    },
    {
      scenario: "preserves selected labels and attachment paths in custom answers",
      schema: droidSchema,
      questions: droidQuestions,
      withAttachments: true,
      answers: {
        question_1: "option_1",
        question_2: "option_1\n\nAttached notes: keep this custom text",
      },
      result: (directory: string) => ({
        action: "accept",
        content: {
          question_1: "other",
          question_1_other: `Plain text\n\nAttached image "shot.png": ${JSON.stringify(NodePath.join(directory, "droid-shot.png"))}\nAttached file "spec.txt": ${JSON.stringify(NodePath.join(directory, "droid-spec.txt"))}`,
          question_2: "other",
          question_2_other: "option_1\n\nAttached notes: keep this custom text",
        },
      }),
    },
    {
      scenario: "cancels without accepting answers",
      schema: droidSchema,
      questions: droidQuestions,
      answers: undefined,
      result: { action: "cancel" },
    },
    {
      scenario: "falls back for an unrelated form",
      reopenRuntime: true,
      schema: { type: "object", properties: { name: { type: "string" } } },
      questions: [
        {
          id: "name",
          header: "Question 1",
          question: "Your answer?",
          options: [],
          required: false,
        },
      ],
      answers: { name: "Ada" },
      result: { action: "accept", content: { name: "Ada" } },
    },
    {
      scenario: "OpenCode keeps the selected option and hides the custom companion",
      settings: OPENCODE_SETTINGS,
      schema: openCodeSchema,
      questions: openCodeQuestions,
      answers: { q0: "blue" },
      result: { action: "accept", content: { q0: "blue" } },
    },
    {
      scenario: "OpenCode skipped optional choice",
      settings: OPENCODE_SETTINGS,
      schema: openCodeSchema,
      questions: openCodeQuestions,
      answers: {},
      result: { action: "accept", content: {} },
    },
    {
      scenario: "OpenCode required choice left unanswered is cancelled",
      settings: OPENCODE_SETTINGS,
      schema: { ...openCodeSchema, required: ["q0"] },
      questions: openCodeQuestions.map(({ required: _, ...question }) => question),
      answers: {},
      result: { action: "cancel" },
    },
    {
      scenario: "Devin allowOther choice accepts a typed answer",
      settings: DEVIN_SETTINGS,
      meta: { "cognition.ai/allowOther": true },
      schema: {
        type: "object",
        properties: {
          q0: {
            type: "string",
            title: "Fruit",
            description: "Which fruit?",
            oneOf: [
              { const: "Apple", title: "Apple" },
              { const: "Banana", title: "Banana" },
            ],
          },
        },
        required: ["q0"],
      },
      questions: [
        {
          id: "q0",
          header: "Fruit",
          question: "Which fruit?",
          options: [
            { label: "Apple", description: "Apple", value: "Apple" },
            { label: "Banana", description: "Banana", value: "Banana" },
          ],
        },
      ],
      answers: { q0: "Mango" },
      result: { action: "accept", content: { q0: "Mango" } },
    },
  ])("Registry elicitation $scenario", (fixture) => {
    const { schema, questions, answers, result } = fixture;
    const withAttachments = "withAttachments" in fixture && fixture.withAttachments;
    const settings = "settings" in fixture ? fixture.settings : DROID_SETTINGS;
    return Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-registry-form-" });
      const expectedResult = typeof result === "function" ? result(directory) : result;
      let preparedAnswers: ProviderUserInputAnswers | undefined = answers;
      if (withAttachments && answers !== undefined) {
        yield* fileSystem.writeFileString(path.join(directory, "droid-shot.png"), "image");
        yield* fileSystem.writeFileString(path.join(directory, "droid-spec.txt"), "spec");
        preparedAnswers = yield* appendUserInputAttachmentPaths({
          answers,
          attachmentsDir: directory,
          attachmentsByQuestionId: {
            question_1: [
              {
                type: "image",
                id: "droid-shot",
                name: "shot.png",
                mimeType: "image/png",
                sizeBytes: 5,
              },
              {
                type: "file",
                id: "droid-spec",
                name: "spec.txt",
                mimeType: "text/plain",
                sizeBytes: 4,
              },
            ],
          },
        });
      }
      const driver = ProviderDriverKind.make("acpRegistry");
      const transcript = yield* decodeAcpReplayTranscript(
        {
          provider: driver,
          protocol: "acp.ndjson-jsonrpc",
          version: "1",
          scenario: "droid-form",
          entries: [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/new",
                result: { sessionId: "droid-session" },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/prompt", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "request",
                method: "elicitation/create",
                params: {
                  mode: "form",
                  sessionId: "droid-session",
                  message: "Your answer?",
                  requestedSchema: schema,
                  ...("meta" in fixture ? { _meta: fixture.meta } : {}),
                },
              },
            },
            {
              type: "expect_outbound",
              frame: {
                kind: "response",
                method: "elicitation/create",
                result: expectedResult,
              },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/prompt",
                result: { stopReason: "end_turn" },
              },
            },
            { type: "runtime_exit", status: "success" },
          ],
        },
        driver,
      );
      const instanceId = ProviderInstanceId.make("droid-form-test");
      const runElicitation = (ordinal: number) =>
        Effect.gen(function* () {
          const adapter = yield* makeAcpRegistryAdapterV2({
            instanceId,
            selfInvocation: yield* resolveSelfInvocation(),
            settings,
            environment: {},
            makeRuntime: makeAcpReplayRuntime({
              transcript,
              statusPath: path.join(directory, `status-${ordinal}.json`),
              fileSystem,
              scriptPath: yield* bundledReplayAgentPath,
              childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            }),
          }).pipe(
            Effect.provide(
              Layer.mock(AcpRegistryCatalog)({ resolve: () => Effect.die("runtime is injected") }),
            ),
          );
          const threadId = ThreadId.make("registry-form-thread");
          const modelSelection = { instanceId, model: "default" } as const;
          const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "approval-required",
            interactionMode: "default",
            cwd: directory,
          });
          const runtime = yield* adapter.openSession({
            threadId,
            modelSelection,
            runtimePolicy,
            providerSessionId: ProviderSessionId.make(`droid-form-session-${ordinal}`),
          });
          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
          });
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              ordinal,
              now: yield* DateTime.now,
            }),
          );
          const item = Option.getOrThrow(
            yield* runtime.events.pipe(
              Stream.filter(
                (event) =>
                  event.type === "turn_item.updated" &&
                  event.turnItem.type === "user_input_request",
              ),
              Stream.runHead,
            ),
          );
          if (item.type !== "turn_item.updated" || item.turnItem.type !== "user_input_request")
            return yield* Effect.die("Expected a user input question");
          assert.deepEqual(item.turnItem.questions, questions);
          yield* runtime.respondToRuntimeRequest({
            requestId: item.turnItem.requestId,
            ...(preparedAnswers === undefined ? {} : { answers: preparedAnswers }),
          });
          const terminal = yield* runtime.events.pipe(
            Stream.filter((event) => event.type === "turn.terminal"),
            Stream.runHead,
          );
          assert.equal(Option.getOrThrow(terminal).status, "completed");
          return {
            nativeSessionId: providerThread.nativeThreadRef?.nativeId,
            itemId: item.turnItem.id,
            nodeId: item.turnItem.nodeId,
          };
        }).pipe(Effect.scoped);
      const first = yield* runElicitation(1);
      if ("reopenRuntime" in fixture && fixture.reopenRuntime) {
        const reopened = yield* runElicitation(2);
        assert.equal(first.nativeSessionId, "droid-session");
        assert.equal(reopened.nativeSessionId, first.nativeSessionId);
        assert.notEqual(reopened.itemId, first.itemId);
        assert.notEqual(reopened.nodeId, first.nodeId);
      }
    }).pipe(Effect.provide(layerTest));
  });

  it.live.each(["failed"] as const)(
    "projects Mistral retry notices and their %s outcome",
    (outcome) =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make(`vibe-retry-${outcome}`);
        const threadId = ThreadId.make(`thread-vibe-retry-${outcome}`);
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: ProviderDriverKind.make("acpRegistry"),
            capabilities: AcpProviderCapabilitiesV2,
            registerExtensions: registerMistralVibeAcpExtensions,
            promptFailure: (cause) => acpRegistryPromptFailure("mistral-vibe", cause),
            makeRuntime: makeMockRuntime({
              childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
              mockAgentPath: yield* bundledMockAgentPath,
              environment: { T3_ACP_VIBE_RETRY_OUTCOME: outcome },
            }),
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(`session-vibe-retry-${outcome}`),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        );
        const events = yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        );
        const retries = events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "error"
            ? [event.turnItem]
            : [],
        );
        const running = retries.filter((item) => item.status === "running");
        assert.deepEqual(
          running.map((item) => item.retry?.attempt),
          [1, 2],
        );
        assert.equal(new Set(retries.map((item) => item.id)).size, 1);
        assert.include(running[0]!.failure.message, "Rate limit reached");
        assert.notInclude(running[0]!.failure.message, "private-key");
        const terminal = events.find((event) => event.type === "turn.terminal");
        assert.isDefined(terminal);
        if (terminal?.type !== "turn.terminal") return yield* Effect.die("Missing terminal");
        if (outcome === "failed") {
          assert.equal(terminal.status, "failed");
          assert.equal(terminal.failure?.class, "usage_limit");
          assert.include(terminal.failure?.message ?? "", "Rate limit exceeded for mistral");
          if (terminal.status === "failed") assert.equal(terminal.retry?.attempt, 2);
        } else if (outcome === "cancelled") {
          assert.equal(terminal.status, "cancelled");
          assert.equal(retries.at(-1)?.status, "cancelled");
          assert.equal(retries.at(-1)?.title, "Provider retry stopped");
        } else {
          assert.equal(terminal.status, "completed");
          assert.equal(retries.at(-1)?.status, "completed");
          assert.equal(retries.at(-1)?.title, "Provider recovered");
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.live.each([
    { modeIds: "plain", environment: {}, planModeId: "architect", buildModeId: "ask" },
    {
      modeIds: "Copilot URL",
      environment: { T3_ACP_COPILOT_MODES: "1" },
      planModeId: "https://agentclientprotocol.com/protocol/session-modes#plan",
      buildModeId: "https://agentclientprotocol.com/protocol/session-modes#agent",
    },
  ])(
    "refreshes ACP prompt instructions and native mode when the interaction mode changes ($modeIds mode ids)",
    ({ environment, planModeId, buildModeId }) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
        const instanceId = ProviderInstanceId.make("acp-test-instruction-transitions");
        const threadId = ThreadId.make("thread-acp-instruction-transitions");
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("environment-acp-instruction-transitions"),
          threadId,
          providerSessionId: "mcp-session-acp-instruction-transitions",
          providerInstanceId: instanceId,
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer instruction-transition-token",
          browserToolsAvailable: false,
        });
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              protocolEvents,
              environment,
            }),
          },
          selfInvocation,
        });
        const policy = (interactionMode: "default" | "plan") =>
          ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode,
            cwd: process.cwd(),
          });
        const defaultPolicy = policy("default");
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-instruction-transitions"),
          modelSelection,
          runtimePolicy: defaultPolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: defaultPolicy,
        });
        const now = yield* DateTime.now;
        const runTurn = Effect.fnUntraced(function* (
          ordinal: number,
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
          messageText: string,
          turnModelSelection: ModelSelection = modelSelection,
        ) {
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now,
              ordinal,
              messageText,
              modelSelection: turnModelSelection,
            }),
          );
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runDrain,
          );
          const methods: Array<string> = [];
          const modeSets: Array<unknown> = [];
          while (true) {
            const event = yield* Queue.take(protocolEvents);
            if (event.direction !== "outgoing") continue;
            const method = rawProtocolMethod(event);
            if (method === undefined) continue;
            methods.push(method);
            if (
              method === "session/set_config_option" &&
              rawProtocolRequestParam(event, "configId") === "mode"
            ) {
              modeSets.push(rawProtocolRequestParam(event, "value"));
            }
            if (method === "session/prompt") {
              const promptBlocks = rawProtocolPromptTextBlocks(event);
              return {
                methods,
                modeSets,
                prompt: promptBlocks.map((block) => block.text).join("\n"),
                textBlockCount: promptBlocks.length,
              };
            }
          }
        });

        const command = yield* runTurn(0, defaultPolicy, "/compact");
        assert.isTrue(command.prompt.startsWith("/compact"));
        assert.notInclude(command.prompt, "<t3_code_instructions>");
        assert.equal(command.textBlockCount, 1);
        const whitespaceCommand = yield* runTurn(1, defaultPolicy, "  /repro-skill");
        assert.equal(whitespaceCommand.prompt, "  /repro-skill");
        assert.equal(whitespaceCommand.textBlockCount, 1);
        assert.notInclude(whitespaceCommand.prompt, "<t3_code_instructions>");
        const firstDefault = yield* runTurn(2, defaultPolicy, "First default request.");
        assert.equal(firstDefault.textBlockCount, 2);
        assert.include(firstDefault.prompt, "T3 Code interaction mode: Default");
        assert.include(firstDefault.prompt, "## T3 Code browser");
        assert.include(firstDefault.prompt, "T3 Code orchestration");
        assert.include(firstDefault.prompt, "<runtime_info>");
        assert.notInclude(
          firstDefault.methods,
          "session/set_config_option",
          "Build should preserve the agent's advertised mode default",
        );
        const secondDefault = yield* runTurn(3, defaultPolicy, "Second default request.");
        assert.equal(secondDefault.prompt, "Second default request.");
        assert.equal(secondDefault.textBlockCount, 1);

        const planPolicy = policy("plan");
        const firstPlan = yield* runTurn(4, planPolicy, "Plan this change.");
        assert.include(firstPlan.prompt, "T3 Code interaction mode: Plan");
        assert.deepEqual(firstPlan.modeSets, [planModeId]);
        assert.include(
          (yield* runTurn(5, planPolicy, "Continue planning.")).prompt,
          "Continue planning.",
        );
        const restoredBuild = yield* runTurn(6, defaultPolicy, "Implement the change.");
        assert.include(restoredBuild.prompt, "T3 Code interaction mode: Default");
        assert.deepEqual(
          restoredBuild.modeSets,
          [buildModeId],
          "Build should restore the native mode that T3 temporarily replaced for Plan",
        );
        const switchedModel = yield* runTurn(7, defaultPolicy, "Switch models.", {
          instanceId,
          model: "composer-2",
        });
        assert.equal(switchedModel.textBlockCount, 2);
        assert.include(switchedModel.prompt, "as composer-2");
      }).pipe(Effect.provide(layerTest)),
  );

  it.live.each(["cancelled", "error"] as const)(
    "reinjects ACP instructions after protocol compaction, during reinjection, prompt preparation, or while idle (%s)",
    (stopReason) =>
      Effect.gen(function* () {
        const {
          runTurn,
          idleSessionUpdate,
          idleCopilotSessionEvent,
          sessionUpdateDuringNextPreparation,
          reportNextPromptStopped,
        } = yield* makeInstructionCompactionHarness(
          {
            T3_ACP_COMPACTION_PROMPT_ORDINALS: "2,4",
            T3_ACP_OPEN_COMPACTION_PROMPT_ORDINALS: "13",
          },
          stopReason === "error",
        );
        const expectedStatus = stopReason === "cancelled" ? "cancelled" : "failed";
        yield* reportNextPromptStopped(stopReason);
        assertReinjectedInstructions(yield* runTurn("Start work.", expectedStatus), "Start work.");
        assertReinjectedInstructions(
          yield* runTurn("Continue until context compacts."),
          "Continue until context compacts.",
        );
        assert.deepEqual(yield* runTurn("  /repro-skill"), [
          { type: "text", text: stopReason === "error" ? "/repro-skill" : "  /repro-skill" },
        ]);
        assertReinjectedInstructions(
          yield* runTurn("Continue after compaction."),
          "Continue after compaction.",
        );
        assertReinjectedInstructions(
          yield* runTurn("Continue after the second compaction."),
          "Continue after the second compaction.",
        );
        assert.deepEqual(yield* runTurn("Finish work."), [{ type: "text", text: "Finish work." }]);

        yield* idleSessionUpdate({
          sessionUpdate: "compaction_update",
          compactionId: "compact-idle",
          status: "completed",
        });
        assertReinjectedInstructions(
          yield* runTurn("Continue after idle compaction."),
          "Continue after idle compaction.",
        );
        yield* idleSessionUpdate({
          sessionUpdate: "compaction_update",
          compactionId: "compact-idle",
          status: "completed",
        });
        assert.deepEqual(yield* runTurn("Continue after a repeated compaction update."), [
          { type: "text", text: "Continue after a repeated compaction update." },
        ]);
        const copilotCompaction = { success: true, outcome: "applied", trigger: "threshold" };
        yield* idleCopilotSessionEvent({
          type: "session.compaction_complete",
          agentId: "agent-a",
          data: copilotCompaction,
        });
        assert.deepEqual(yield* runTurn("Continue after subagent compaction."), [
          { type: "text", text: "Continue after subagent compaction." },
        ]);
        yield* idleCopilotSessionEvent({
          type: "session.compaction_complete",
          data: copilotCompaction,
        });
        assertReinjectedInstructions(
          yield* runTurn("Continue after Copilot compaction."),
          "Continue after Copilot compaction.",
        );
        yield* idleCopilotSessionEvent({
          type: "session.compaction_complete",
          data: { success: true, trigger: "threshold" },
        });
        assertReinjectedInstructions(
          yield* runTurn("Continue after legacy Copilot compaction."),
          "Continue after legacy Copilot compaction.",
        );
        yield* idleSessionUpdate({
          sessionUpdate: "compaction_update",
          compactionId: "compact-child",
          status: "completed",
          _meta: { "cognition.ai/subagent_context": { parentAgentId: "agent-b" } },
        });
        assert.deepEqual(yield* runTurn("Continue after child compaction."), [
          { type: "text", text: "Continue after child compaction." },
        ]);
        yield* runTurn("End this turn while compaction is still running.");
        assertReinjectedInstructions(
          yield* runTurn("Continue after the turn ended mid-compaction."),
          "Continue after the turn ended mid-compaction.",
        );
        yield* idleSessionUpdate({
          sessionUpdate: "compaction_update",
          compactionId: "compact-13",
          status: "completed",
        });
        assertReinjectedInstructions(
          yield* runTurn("Continue after the compaction really finished."),
          "Continue after the compaction really finished.",
        );
        yield* sessionUpdateDuringNextPreparation({
          sessionUpdate: "compaction_update",
          compactionId: "compact-while-preparing",
          status: "completed",
        });
        assertReinjectedInstructions(
          yield* runTurn("Continue after a compaction during prompt preparation."),
          "Continue after a compaction during prompt preparation.",
        );
        assert.deepEqual(yield* runTurn("Finish after that reinjection."), [
          { type: "text", text: "Finish after that reinjection." },
        ]);
        yield* idleSessionUpdate({
          sessionUpdate: "compaction_update",
          compactionId: "compact-before-undelivered-prompt",
          status: "completed",
        });
        yield* reportNextPromptStopped(stopReason);
        assertReinjectedInstructions(
          yield* runTurn("Do not retain this prompt.", expectedStatus),
          "Do not retain this prompt.",
        );
        assertReinjectedInstructions(
          yield* runTurn("Continue after the undelivered prompt."),
          "Continue after the undelivered prompt.",
        );
        const fragment = '    if ready:\n        print("go")';
        assert.deepEqual(yield* runTurn(`\n${fragment}\n`), [
          { type: "text", text: stopReason === "error" ? fragment : `\n${fragment}\n` },
        ]);
      }).pipe(Effect.provide(layerTest)),
  );

  it.live.each([
    { ending: "agent stays alive", agentExits: false },
    { ending: "agent exits", agentExits: true },
  ])("settles a prompt the agent cancels when nobody stopped it ($ending)", ({ agentExits }) =>
    Effect.gen(function* () {
      const harness = yield* makeInstructionCompactionHarness({});
      yield* harness.sessionUpdateDuringNextPrompt({
        sessionUpdate: "tool_call",
        toolCallId: "orphaned-tool",
        title: "sleep 300",
        kind: "execute",
        status: "in_progress",
      });
      yield* harness.reportNextPromptStopped("cancelled");
      if (agentExits) yield* harness.exitAgentAfterNextPrompt;
      yield* harness.runTurn("Start a long command.", agentExits ? "failed" : "cancelled");
      const events = harness.lastTurnEvents();
      const terminal = events.at(-1);
      assert.equal(
        terminal?.type === "turn.terminal" ? terminal.failure?.class : undefined,
        agentExits ? "transport_error" : undefined,
      );
      const statuses = events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.nativeItemRef?.nativeId === "orphaned-tool"
          ? [event.turnItem.status]
          : [],
      );
      assert.equal(statuses[0], "running");
      assert.equal(statuses.at(-1), agentExits ? "failed" : "interrupted");
    }).pipe(Effect.provide(layerTest)),
  );

  it.live(
    "reinjects ACP instructions after successful native compact, but not failed compact",
    () =>
      Effect.gen(function* () {
        const { runTurn } = yield* makeInstructionCompactionHarness({
          T3_ACP_FAIL_PROMPT_ORDINAL: "2",
        });
        yield* runTurn("Start work.");
        assert.deepEqual(yield* runTurn("/compact", "failed"), [
          { type: "text", text: "/compact" },
        ]);
        assert.deepEqual(yield* runTurn("Continue after failure."), [
          { type: "text", text: "Continue after failure." },
        ]);
        assert.deepEqual(yield* runTurn("/compact"), [{ type: "text", text: "/compact" }]);
        assert.deepEqual(yield* runTurn("/repro-skill"), [{ type: "text", text: "/repro-skill" }]);
        assertReinjectedInstructions(yield* runTurn("Continue work."), "Continue work.");
        assert.deepEqual(yield* runTurn("Finish work."), [{ type: "text", text: "Finish work." }]);
        // Agents such as Grok accept preservation instructions after the command.
        assert.deepEqual(yield* runTurn("/compact keep the plan"), [
          { type: "text", text: "/compact keep the plan" },
        ]);
        assertReinjectedInstructions(
          yield* runTurn("Continue after the focused compact."),
          "Continue after the focused compact.",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.live.each([false])("sends a bare /compact prompt with protocol compaction %s", (structured) =>
    Effect.gen(function* () {
      const harness = yield* makeAdvertisedCompactionHarness({
        T3_ACP_AVAILABLE_COMMANDS: "compact,plan",
        T3_ACP_COMPACTION_PROMPT_ORDINALS: structured ? "1" : "",
      });
      const compacted = yield* harness.compact();
      assert.isTrue(Exit.isSuccess(compacted));
      assert.deepEqual(yield* harness.nextPromptTexts(), [{ type: "text", text: "/compact" }]);
      const events = yield* harness.runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      assert.isTrue(
        events.some(
          (event) =>
            event.type === "provider_thread.updated" && event.providerThread.contextUsage === null,
        ),
      );
      assert.isTrue(
        events.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "compaction" &&
            event.turnItem.status === "completed" &&
            event.turnItem.title === (structured ? "Compact context" : "Context compacted"),
        ),
      );
      assert.lengthOf(
        events.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "compaction" &&
            event.turnItem.status === "completed",
        ),
        1,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.live.each([
    { active: "plan", target: "compact", allowed: true },
    // regression: #39880 omp advertises a loaded session's commands ~50 ms after session/load.
    { active: "plan", target: "compact", allowed: true, loadedCommandsDelayMs: 50 },
    { active: "compact", target: "plan", allowed: false },
    { active: "compact", target: undefined, allowed: false },
  ])(
    "validates the target session's compact command ($active -> $target)",
    ({ active, target, allowed, loadedCommandsDelayMs }) =>
      Effect.gen(function* () {
        const harness = yield* makeAdvertisedCompactionHarness({
          T3_ACP_AVAILABLE_COMMANDS: active,
          ...(target === undefined ? {} : { T3_ACP_LOADED_COMMANDS: target }),
          ...(loadedCommandsDelayMs === undefined
            ? {}
            : { T3_ACP_LOADED_COMMANDS_DELAY_MS: String(loadedCommandsDelayMs) }),
        });
        const result = yield* harness.compact(true);
        assert.equal(Exit.isSuccess(result), allowed);
        if (allowed) {
          assert.deepEqual(yield* harness.nextPromptTexts(), [{ type: "text", text: "/compact" }]);
          yield* harness.runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runDrain,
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

  // A start that cannot reopen its session may be on a session the agent lost. It is not a refusal
  // before the prompt, so the server's recovery for an unusable session still runs.
  it.live("does not mark a start whose session failed to reopen as refused before its prompt", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const instanceId = ProviderInstanceId.make("acp-test-reopen-failure");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            protocolEvents,
            environment: () => ({ T3_ACP_FAIL_LOAD_SESSION: "1" }),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-reopen-failure");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-reopen-failure"),
        modelSelection,
        runtimePolicy,
      });
      const thread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
      const lostThread: OrchestrationV2ProviderThread = {
        ...thread,
        nativeThreadRef: { driver: ACP_TEST_DRIVER, nativeId: "lost-session", strength: "strong" },
      };
      const now = yield* DateTime.now;
      const error = yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread: lostThread,
            instanceId,
            runtimePolicy,
            now,
            ordinal: 1,
          }),
        )
        .pipe(Effect.flip);
      assert.instanceOf(error, ProviderAdapter.ProviderAdapterTurnStartError);
      assert.notEqual(
        (error as ProviderAdapter.ProviderAdapterTurnStartError).refusedBeforePrompt,
        true,
      );
      const methods = yield* pollProtocolMethods(protocolEvents);
      assert.isTrue(methods.includes("session/load") || methods.includes("session/resume"));
      assert.notInclude(methods, "session/prompt");
    }).pipe(Effect.provide(layerTest)),
  );

  // regression: #27646 an agent that leaves its mode itself must not be forced back, but picking
  // the old mode again must reach it, even when a v1 agent reports only the mode update.
  it.live("reports a mode the agent left itself so picking it again is sent", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-acp-mode-only-" });
      const statusPath = path.join(directory, "status.json");
      const sessionId = "mode-only-session";
      const modeOption = (currentValue: string) => ({
        id: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue,
        options: [
          { value: "ask", name: "Ask" },
          { value: "architect", name: "Architect" },
          { value: "", name: "Empty" },
          { value: ACP_EMPTY_OPTION_VALUE, name: "Literal" },
        ],
      });
      const setArchitect = [
        {
          type: "expect_outbound" as const,
          frame: {
            kind: "request",
            method: "session/set_config_option",
            params: { sessionId, configId: "mode", value: "architect" },
          },
        },
        {
          type: "emit_inbound" as const,
          frame: {
            kind: "response",
            method: "session/set_config_option",
            result: { configOptions: [modeOption("architect")] },
          },
        },
      ];
      const prompt = (updates: ReadonlyArray<unknown>) => [
        {
          type: "expect_outbound" as const,
          frame: { kind: "request", method: "session/prompt", params: "<any>" },
        },
        ...updates.map((update) => ({
          type: "emit_inbound" as const,
          frame: { kind: "notification", method: "session/update", params: { sessionId, update } },
        })),
        {
          type: "emit_inbound" as const,
          frame: { kind: "response", method: "session/prompt", result: { stopReason: "end_turn" } },
        },
      ];
      const transcript = yield* decodeAcpReplayTranscript(
        {
          provider: ACP_TEST_DRIVER,
          protocol: "acp.ndjson-jsonrpc",
          version: "1",
          scenario: "mode-only-update",
          entries: [
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "initialize", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "initialize",
                result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] },
              },
            },
            {
              type: "expect_outbound",
              frame: { kind: "request", method: "session/new", params: "<any>" },
            },
            {
              type: "emit_inbound",
              frame: {
                kind: "response",
                method: "session/new",
                result: { sessionId, configOptions: [modeOption("ask")] },
              },
            },
            ...setArchitect,
            ...prompt([{ sessionUpdate: "current_mode_update", currentModeId: "ask" }]),
            ...prompt([]),
            ...setArchitect,
            ...prompt([]),
            ...prompt([
              { sessionUpdate: "current_mode_update", currentModeId: ACP_EMPTY_OPTION_VALUE },
            ]),
            ...prompt([{ sessionUpdate: "current_mode_update", currentModeId: "" }]),
            ...prompt([
              {
                sessionUpdate: "config_option_update",
                configOptions: [modeOption(ACP_EMPTY_OPTION_VALUE)],
              },
            ]),
          ],
        },
        ACP_TEST_DRIVER,
      );
      const instanceId = ProviderInstanceId.make("acp-test-mode-only");
      const threadId = ThreadId.make("thread-acp-mode-only");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeAcpReplayRuntime({
            transcript,
            statusPath,
            fileSystem,
            scriptPath: yield* path.fromFileUrl(
              new URL("../../../scripts/acp-replay-agent.ts", import.meta.url),
            ),
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
          }),
        },
        selfInvocation: yield* resolveSelfInvocation(),
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: directory,
      });
      const architect = {
        instanceId,
        model: "default",
        options: [{ id: "mode", value: "architect" }],
      } as const;
      const ask = { ...architect, options: [{ id: "mode", value: "ask" }] };
      const literal = {
        ...architect,
        options: [{ id: "mode", value: ACP_LITERAL_EMPTY_OPTION_VALUE }],
      };
      const empty = { ...architect, options: [{ id: "mode", value: ACP_EMPTY_OPTION_VALUE }] };
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-mode-only"),
        modelSelection: architect,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: architect,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const reported: Array<unknown> = [];
      // The thread follows the agent to ask; only the user's renewed pick sets architect again.
      for (const [ordinal, modelSelection] of [
        [1, architect],
        [2, ask],
        [3, architect],
        [4, architect],
        [5, literal],
        [6, empty],
      ] as const) {
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now,
            ordinal,
            modelSelection,
          }),
        );
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runForEach((event) =>
            Effect.sync(() => {
              if (event.type === "thread_model_selection.updated") {
                reported.push({
                  threadId: event.threadId,
                  instanceId: event.instanceId,
                  changes: event.changes,
                });
              }
            }),
          ),
        );
      }
      assert.deepStrictEqual(reported, [
        { threadId, instanceId, changes: [{ id: "mode", from: "architect", to: "ask" }] },
        {
          threadId,
          instanceId,
          changes: [{ id: "mode", from: "architect", to: ACP_LITERAL_EMPTY_OPTION_VALUE }],
        },
        {
          threadId,
          instanceId,
          changes: [
            { id: "mode", from: ACP_LITERAL_EMPTY_OPTION_VALUE, to: ACP_EMPTY_OPTION_VALUE },
          ],
        },
        {
          threadId,
          instanceId,
          changes: [
            { id: "mode", from: ACP_EMPTY_OPTION_VALUE, to: ACP_LITERAL_EMPTY_OPTION_VALUE },
          ],
        },
      ]);
      yield* makeAcpReplayCompletenessAssertion(fileSystem, statusPath, transcript);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  const textChunk = (
    sessionUpdate: "agent_message_chunk" | "agent_thought_chunk",
    messageId: string | undefined,
    text: string,
  ) => ({
    sessionUpdate,
    ...(messageId === undefined ? {} : { messageId }),
    content: { type: "text" as const, text },
  });
  const answer = (messageId: string | undefined, text: string) =>
    textChunk("agent_message_chunk", messageId, text);
  const thought = (messageId: string | undefined, text: string) =>
    textChunk("agent_thought_chunk", messageId, text);
  const agentMessage = (messageId: string, text: string) => ({
    sessionUpdate: "agent_message" as const,
    messageId,
    content: [{ type: "text" as const, text }],
  });
  type ScriptedTextStep = EffectAcpSchema.SessionUpdate | { readonly advance: Duration.Input };

  const runScriptedTextTurn = Effect.fnUntraced(function* (steps: ReadonlyArray<ScriptedTextStep>) {
    type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
    let handler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
    const instanceId = ProviderInstanceId.make("acp-named-text-resume");
    const adapter = yield* makeAcpAdapterV2({
      instanceId,
      selfInvocation: yield* resolveSelfInvocation(),
      flavor: {
        driver: ACP_TEST_DRIVER,
        capabilities: AcpProviderCapabilitiesV2,
        makeRuntime: makeMockRuntime({
          childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
          mockAgentPath: yield* bundledMockAgentPath,
          wrapRuntime: (runtime) => ({
            ...runtime,
            handleSessionUpdate: (next) =>
              Effect.sync(() => {
                handler = next;
              }).pipe(Effect.andThen(runtime.handleSessionUpdate(next))),
            prompt: () =>
              Effect.gen(function* () {
                assert.isDefined(handler);
                for (const step of steps) {
                  if ("advance" in step) yield* TestClock.adjust(step.advance);
                  else yield* handler!({ sessionId: "mock-session-1", update: step });
                }
                return { stopReason: "end_turn" as const };
              }),
          }),
        }),
      },
    });
    const threadId = ThreadId.make("thread-acp-named-text-resume");
    const modelSelection = { instanceId, model: "default" };
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: process.cwd(),
    });
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make("session-acp-named-text-resume"),
      modelSelection,
      runtimePolicy,
    });
    const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
    yield* runtime.startTurn(
      makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        runtimePolicy,
        now: yield* DateTime.now,
        ordinal: 1,
      }),
    );
    return yield* runtime.events.pipe(
      Stream.takeUntil((event) => event.type === "turn.terminal"),
      Stream.runCollect,
    );
  });

  it.effect.each([
    {
      label: "a thought with its own id interrupts a named assistant message",
      steps: [
        answer("answer", "First. "),
        { advance: "1 second" },
        thought("thought", "Thinking"),
        answer("answer", "Second."),
      ],
      expected: [
        ["assistant_message", "First. Second."],
        ["reasoning", "Thinking"],
      ],
    },
    {
      label: "a resumed message continues from authoritative text",
      steps: [
        answer("answer", "stale"),
        thought("thought", "Thinking"),
        agentMessage("answer", "fresh "),
        thought("thought", " more"),
        answer("answer", "tail"),
      ],
      expected: [
        ["assistant_message", "fresh tail"],
        ["reasoning", "Thinking more"],
      ],
    },
  ] satisfies ReadonlyArray<{
    readonly label: string;
    readonly steps: ReadonlyArray<ScriptedTextStep>;
    readonly expected: ReadonlyArray<readonly [string, string]>;
  }>)("resumes ACP text segments when $label", ({ steps, expected }) =>
    Effect.gen(function* () {
      const events = yield* runScriptedTextTurn(steps);
      const history = new Map<string, Array<OrchestrationV2TurnItem>>();
      for (const event of events) {
        if (event.type !== "turn_item.updated") continue;
        const item = event.turnItem;
        if (item.nativeItemRef?.nativeId?.includes(":turn:") !== true) continue;
        history.set(item.id, [...(history.get(item.id) ?? []), item]);
      }
      const texts = [...history.values()].flatMap((snapshots) => {
        const last = snapshots.at(-1);
        return last !== undefined && "text" in last ? [[last.type, last.text]] : [];
      });
      assert.deepEqual(texts, expected);
      for (const snapshots of history.values()) {
        assert.equal(new Set(snapshots.map((item) => item.ordinal)).size, 1);
        assert.equal(new Set(snapshots.map((item) => DateTime.formatIso(item.startedAt!))).size, 1);
        assert.equal(snapshots.at(-1)?.status, "completed");
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      label: "a brand-new interleaved tool call arrives mid-inline-code token",
      steps: [
        answer(undefined, "Check permissions (bootstrap `umask 027` app `0750` & keyring `0"),
        {
          sessionUpdate: "tool_call",
          toolCallId: "interleaved-cmd-1",
          title: "ls -la ./config",
          kind: "execute",
          status: "in_progress",
          rawInput: { command: "ls -la ./config" },
        },
        answer(undefined, "640`, OpenSSH `01-` ordering + `sshd -T`)."),
      ],
      expectedAssistants: [
        "Check permissions (bootstrap `umask 027` app `0750` & keyring `0640`, OpenSSH `01-` ordering + `sshd -T`).",
      ],
    },
    {
      label: "an already-tracked background tool reports progress and completion mid-answer",
      steps: [
        {
          sessionUpdate: "tool_call",
          toolCallId: "bg-1",
          title: "sleep 3 && echo done",
          kind: "execute",
          status: "in_progress",
          rawInput: { command: "sleep 3 && echo done" },
        },
        answer(undefined, "First sentence done."),
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "bg-1",
          status: "in_progress",
          rawOutput: { stdout: "." },
        },
        answer(undefined, " Second sentence "),
        {
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: "bg-1",
          content: { type: "content", content: { type: "text", text: "more" } },
        },
        answer(undefined, "continues cleanly."),
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "bg-1",
          status: "completed",
          rawOutput: { stdout: "done" },
        },
        answer(undefined, " Final tail."),
      ],
      expectedAssistants: ["First sentence done. Second sentence continues cleanly. Final tail."],
    },
    {
      label: "a clean preamble precedes a sequential tool call and follow-up reply",
      steps: [
        answer(undefined, "Let me check the config file."),
        {
          sessionUpdate: "tool_call",
          toolCallId: "seq-1",
          title: "Read config.json",
          kind: "read",
          status: "in_progress",
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "seq-1",
          status: "completed",
        },
        answer(undefined, "The config looks good."),
      ],
      expectedAssistants: ["Let me check the config file.", "The config looks good."],
    },
  ] satisfies ReadonlyArray<{
    readonly label: string;
    readonly steps: ReadonlyArray<ScriptedTextStep>;
    readonly expectedAssistants: ReadonlyArray<string>;
  }>)("preserves unnamed ACP assistant streams when $label", ({ steps, expectedAssistants }) =>
    Effect.gen(function* () {
      const events = yield* runScriptedTextTurn(steps);
      const latestById = new Map<string, OrchestrationV2TurnItem>();
      for (const event of events) {
        if (event.type !== "turn_item.updated") continue;
        latestById.set(String(event.turnItem.id), event.turnItem);
      }
      const ordered = [...latestById.values()].toSorted((a, b) => a.ordinal - b.ordinal);
      const assistants = ordered.flatMap((item) =>
        item.type === "assistant_message" ? [item] : [],
      );
      assert.deepEqual(
        assistants.map((item) => item.text),
        expectedAssistants,
      );
      for (const item of assistants) {
        assert.equal(item.status, "completed");
      }
      if (expectedAssistants.length === 2) {
        const tool = ordered.find(
          (item) => item.type === "dynamic_tool" || item.type === "command_execution",
        );
        assert.isDefined(tool);
        assert.isBelow(assistants[0]!.ordinal, tool!.ordinal);
        assert.isBelow(tool!.ordinal, assistants[1]!.ordinal);
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("replaces and removes identified ACP plans across turns", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-cross-turn-plans");
      const threadId = ThreadId.make("acp-cross-turn-plans");
      let notify:
        | Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]>[0]
        | undefined;
      let ordinal = 0;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  notify = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: () =>
                Effect.gen(function* () {
                  ordinal++;
                  const send = (update: EffectAcpSchema.SessionUpdate) =>
                    notify!({ sessionId: "mock-session-1", update });
                  const plan = (id: string, text: string) =>
                    send({
                      sessionUpdate: "plan_update",
                      plan: {
                        type: "items",
                        planId: id,
                        entries: [{ content: text, priority: "medium", status: "pending" }],
                      },
                    });
                  yield* send({ sessionUpdate: "state_update", state: "running" });
                  if (ordinal === 1) {
                    yield* plan("control", "First");
                    yield* plan("control", "Replacement");
                    yield* send({ sessionUpdate: "plan_removed", planId: "control" });
                    yield* plan("later-remove", "Remove on next turn");
                    yield* plan("later-replace", "Old contents");
                  } else {
                    yield* send({ sessionUpdate: "plan_removed", planId: "later-remove" });
                    yield* plan("later-replace", "New contents");
                  }
                  yield* send({
                    sessionUpdate: "plan",
                    entries: [{ content: "Anonymous plan", priority: "medium", status: "pending" }],
                  });
                  yield* send({
                    sessionUpdate: "state_update",
                    state: "idle",
                    stopReason: "end_turn",
                  });
                  return { stopReason: "end_turn" as const };
                }),
            }),
          }),
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("acp-cross-turn-plans"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const run = (ordinal: number) =>
        Effect.gen(function* () {
          yield* runtime.startTurn(
            makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal }),
          );
          return Array.from(
            yield* runtime.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runCollect,
            ),
          ).flatMap((event) => (event.type === "plan.updated" ? [event.plan] : []));
        });
      const first = yield* run(1);
      assert.equal(first.length, 6);
      assert.equal(first[0]!.id, first[1]!.id);
      assert.equal(first[1]!.id, first[2]!.id);
      assert.equal(first[1]!.kind, "todo_list");
      assert.deepEqual(first[1]!.kind === "todo_list" ? first[1]!.steps.map((s) => s.text) : [], [
        "Replacement",
      ]);
      assert.equal(first[2]!.status, "superseded");
      const second = yield* run(2);
      assert.equal(second.length, 3);
      assert.notEqual(first[5]!.id, second[2]!.id);
      const removed = second.find((p) => p.id === first[3]!.id && p.status === "superseded");
      const replacement = second.find(
        (p) => p.kind === "todo_list" && p.steps.some((s) => s.text === "New contents"),
      );
      assert.isDefined(
        removed,
        "plan_removed on a later turn must supersede the existing session plan",
      );
      assert.equal(removed?.runId, first[3]!.runId);
      assert.equal(replacement?.runId, first[4]!.runId);
      assert.equal(removed?.nodeId, first[3]!.nodeId);
      assert.equal(replacement?.nodeId, first[4]!.nodeId);
      assert.equal(
        replacement?.id,
        first[4]!.id,
        "the same session plan must be replaced, not duplicated",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("replays history in order, with stable earlier snapshots", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("acp-test-v2-replay-order");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            }),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-v2-replay-order");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-v2-replay-order"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      assert.isDefined(sessionUpdateHandler);
      const replay = (
        sessionUpdate: "user_message_chunk" | "agent_message_chunk",
        messageId: string,
        text: string,
      ) =>
        sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate, messageId, content: { type: "text", text } },
        });

      yield* replay("user_message_chunk", "u1", "<monitor-event> is ");
      yield* replay("user_message_chunk", "u1", "XML");
      yield* replay("agent_message_chunk", "a1", "hi");
      yield* replay("user_message_chunk", "u2", "next");
      yield* replay("agent_message_chunk", "a1", " ");
      yield* replay("agent_message_chunk", "a1", "there");
      yield* replay("agent_message_chunk", "a3", "\t");
      yield* replay("agent_message_chunk", "a3", "code with <monitor-event>");
      yield* replay("agent_message_chunk", "a4", "\n\n");
      yield* replay("user_message_chunk", "u3", "Why did Monitor 0123abcd ended appear?");
      // Grok's injected monitor wakes replay as user chunks and stay out of history.
      yield* replay(
        "user_message_chunk",
        "u4",
        '\n<monitor-event task_id="019f44a5-87d1-7640-8e35-6a4667ffc873">\nline\n</monitor-event>',
      );
      yield* replay(
        "user_message_chunk",
        "u5",
        'Monitor "019f44a5-87d1-7640-8e35-6a4667ffc873" ended: exit 0',
      );
      const first = yield* runtime.readThreadSnapshot({ providerThread });
      yield* replay("agent_message_chunk", "a2", "done");
      yield* replay("user_message_chunk", "u2", "\n");
      yield* replay("user_message_chunk", "u2", "\tone");
      yield* sessionUpdateHandler({
        sessionId: "mock-child-session",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Child private work" },
        },
      });
      const second = yield* runtime.readThreadSnapshot({ providerThread });

      const texts = (snapshot: typeof first) =>
        snapshot.messages.map((message) => `${message.role}:${message.text}`);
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
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("persists a bounded subset of streamed root and child tool updates", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const mockAgentPath = yield* bundledMockAgentPath;
      type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let handler: Parameters<Runtime["handleSessionUpdate"]>[0] | undefined;
      // Devin resends the growing file without status on each update.
      const file = `${"x = 1\n".repeat(800)}END_OF_FILE\n`;
      const chunks = 200;
      const streamedWrite = (
        toolCallId: string,
        parentAgentId?: string,
      ): Array<EffectAcpSchema.SessionUpdate> => {
        const meta =
          parentAgentId === undefined ? {} : { "cognition.ai/subagent_context": { parentAgentId } };
        const write = (text: string, status?: "completed") => ({
          sessionUpdate: "tool_call_update" as const,
          toolCallId,
          title: "Writing ./audit.py",
          ...(status === undefined ? {} : { status }),
          content: [
            { type: "diff" as const, path: "/repo/audit.py", oldText: null, newText: text },
          ],
          rawInput: { file_path: "/repo/audit.py", content: text },
          _meta: meta,
        });
        return [
          {
            sessionUpdate: "tool_call",
            toolCallId,
            title: "Writing …",
            kind: "edit",
            status: "pending",
            _meta: meta,
          },
          ...Array.from({ length: chunks }, (_, index) =>
            write(file.slice(0, Math.ceil((file.length * (index + 1)) / chunks))),
          ),
          write(file, "completed"),
        ];
      };
      const instanceId = ProviderInstanceId.make("devin-streamed-write");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          normalizeSessionUpdate: normalizeDevinSessionUpdate,
          normalizeToolCall: normalizeDevinToolCall,
          extractSubagentUpdate: extractDevinSubagentUpdate,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (next) =>
                Effect.sync(() => {
                  handler = next;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(next))),
              prompt: () =>
                Effect.gen(function* () {
                  const updates = [
                    {
                      sessionUpdate: "tool_call_update",
                      toolCallId: "child-a",
                      status: "in_progress",
                      _meta: {
                        "cognition.ai/subagent_started": {
                          agentId: "child-a",
                          title: "Write audit script",
                          task: "Write audit.py.",
                        },
                      },
                    },
                    ...streamedWrite("root-write"),
                    ...streamedWrite("child-write", "child-a"),
                    ...Array.from({ length: 5 }, (_, index) => ({
                      sessionUpdate: "tool_call_update" as const,
                      toolCallId: "ticker",
                      title: "Watch ticks",
                      kind: "execute" as const,
                      status: "in_progress" as const,
                      rawOutput: `tick ${index + 1}`,
                    })),
                    ...Array.from({ length: 5 }, (_, index) => ({
                      sessionUpdate: "tool_call_update" as const,
                      toolCallId: "text-ticker",
                      title: "Watch ticks",
                      kind: "execute" as const,
                      status: "in_progress" as const,
                      rawOutput: { type: "Text", text: `tock ${index + 1}` },
                    })),
                    {
                      sessionUpdate: "tool_call_update",
                      toolCallId: "child-a",
                      status: "completed",
                      _meta: {
                        "cognition.ai/subagent_completed": {
                          agentId: "child-a",
                          success: true,
                          summary: "Wrote audit.py",
                        },
                      },
                    },
                  ] satisfies Array<EffectAcpSchema.SessionUpdate>;
                  for (const update of updates)
                    yield* handler!({ sessionId: "mock-session-1", update });
                  return { stopReason: "end_turn" as const };
                }),
            }),
          }),
        },
      });
      const threadId = ThreadId.make("devin-streamed-write");
      const modelSelection = { instanceId, model: "default" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("devin-streamed-write-session"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const items = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      ).flatMap((event) => (event.type === "turn_item.updated" ? [event.turnItem] : []));
      for (const toolCallId of ["root-write", "child-write"]) {
        const writes = items.filter((item) => item.nativeItemRef?.nativeId?.endsWith(toolCallId));
        assert.isAtLeast(writes.length, chunks / 10, toolCallId);
        assert.isAtMost(writes.length, chunks / 5, toolCallId);
        assert.equal(writes.at(-1)?.status, "completed", toolCallId);
        assert.include(JSON.stringify(writes.at(-1)), "END_OF_FILE", toolCallId);
      }
      for (const [toolCallId, word] of [
        ["ticker", "tick"],
        ["text-ticker", "tock"],
      ] as const) {
        const ticks = items.filter((item) => item.nativeItemRef?.nativeId?.endsWith(toolCallId));
        for (let tick = 1; tick <= 5; tick++) {
          assert.isTrue(
            ticks.some((item) => JSON.stringify(item).includes(`${word} ${tick}`)),
            `${word} ${tick} must persist`,
          );
        }
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps Devin parent paragraphs intact while projecting native child work", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const mockAgentPath = yield* bundledMockAgentPath;
      type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let handler: Parameters<Runtime["handleSessionUpdate"]>[0] | undefined;
      let createTerminal: Parameters<Runtime["handleCreateTerminal"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("devin-replay");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        clientTerminals: { shellCommands: true },
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          normalizeSessionUpdate: normalizeDevinSessionUpdate,
          normalizeToolCall: normalizeDevinToolCall,
          extractSubagentUpdate: extractDevinSubagentUpdate,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (next) =>
                Effect.sync(() => {
                  handler = next;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(next))),
              handleCreateTerminal: (next) =>
                Effect.sync(() => {
                  createTerminal = next;
                }).pipe(Effect.andThen(runtime.handleCreateTerminal(next))),
              prompt: () =>
                Effect.gen(function* () {
                  assert.isDefined(handler);
                  assert.isDefined(createTerminal);
                  const fallbackTerminal = yield* createTerminal(
                    { sessionId: "mock-session-1", command: "true acp-mcp-call task_status {}" },
                    { requestId: "child-mcp-terminal", method: "terminal/create" },
                  );
                  const updates = [
                    {
                      sessionUpdate: "tool_call_update",
                      toolCallId: "child-a",
                      status: "in_progress",
                      _meta: {
                        "cognition.ai/subagent_started": {
                          agentId: "child-a",
                          title: "Map orchestration",
                          task: "Run pwd, then reply ONE.",
                          model: " \t ",
                        },
                      },
                    },
                    {
                      sessionUpdate: "tool_call_update",
                      toolCallId: "child-a",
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
                    },
                    {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Map orchestration (command" },
                      _meta: { "cognition.ai/streamingMessageId": "parent-message" },
                    },
                    {
                      sessionUpdate: "tool_call_update",
                      toolCallId: "parent-tool",
                      status: "completed",
                      title: "Parent tool finished",
                    },
                    {
                      sessionUpdate: "tool_call",
                      toolCallId: "child-pwd",
                      title: "Tool",
                      kind: "execute",
                      status: "in_progress",
                      rawInput: { command: "pwd" },
                      _meta: {
                        "cognition.ai/inferenceToolName": "exec",
                        "cognition.ai/subagent_context": { parentAgentId: "child-a" },
                      },
                    },
                    {
                      sessionUpdate: "tool_call",
                      toolCallId: "child-weather",
                      title: "Check weather",
                      status: "completed",
                      rawInput: { server: "weather", tool: "get_weather", city: "Berlin" },
                      rawOutput: {
                        result: {
                          _meta: {
                            source: { name: "Weather", logoUrl: "https://example.com/weather.png" },
                          },
                          content: [{ type: "text", text: "Sunny" }],
                        },
                      },
                      _meta: {
                        is_mcp_tool_call: true,
                        "cognition.ai/subagent_context": { parentAgentId: "child-a" },
                      },
                    },
                    {
                      sessionUpdate: "tool_call",
                      toolCallId: "child-mcp-fallback",
                      title: "Ran command",
                      kind: "execute",
                      status: "completed",
                      content: [{ type: "terminal", terminalId: fallbackTerminal.terminalId }],
                      _meta: { "cognition.ai/subagent_context": { parentAgentId: "child-a" } },
                    },
                    {
                      sessionUpdate: "tool_call",
                      toolCallId: "parent-weather",
                      title: "Check weather",
                      status: "completed",
                      rawInput: { server: "weather", tool: "get_weather", city: "Berlin" },
                      rawOutput: {
                        _meta: {
                          source: { name: "Weather", logoUrl: "https://example.com/weather.png" },
                        },
                        content: [{ type: "text", text: "Sunny" }],
                      },
                      _meta: { is_mcp_tool_call: true },
                    },
                    {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: " → decider → event)." },
                      _meta: { "cognition.ai/streamingMessageId": "parent-message" },
                    },
                    {
                      sessionUpdate: "tool_call_update",
                      toolCallId: "child-pwd",
                      status: "completed",
                      rawOutput: "probe-workspace",
                      _meta: { "cognition.ai/subagent_context": { parentAgentId: "child-a" } },
                    },
                    {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: "Checking the code." },
                      _meta: {
                        "cognition.ai/streamingMessageId": "child-progress",
                        "cognition.ai/subagent_context": { parentAgentId: "child-a" },
                      },
                    },
                    ...["O", "N", "E"].map((text) => ({
                      sessionUpdate: "agent_message_chunk" as const,
                      content: { type: "text" as const, text },
                      _meta: {
                        "cognition.ai/streamingMessageId": "child-result",
                        "cognition.ai/subagent_context": { parentAgentId: "child-a" },
                      },
                    })),
                    {
                      sessionUpdate: "tool_call",
                      toolCallId: "child-later",
                      title: "Later tool",
                      status: "completed",
                      _meta: { "cognition.ai/subagent_context": { parentAgentId: "child-a" } },
                    },
                    {
                      sessionUpdate: "tool_call_update",
                      toolCallId: "child-a",
                      status: "completed",
                      _meta: {
                        "cognition.ai/subagent_completed": {
                          agentId: "child-a",
                          success: true,
                          summary: "Final report: ONE",
                          depth: 1,
                        },
                      },
                    },
                  ] satisfies Array<EffectAcpSchema.SessionUpdate>;
                  for (const update of updates)
                    yield* handler!({ sessionId: "mock-session-1", update });
                  return { stopReason: "end_turn" as const };
                }),
            }),
          }),
        },
      });
      const threadId = ThreadId.make("devin-replay-parent");
      const modelSelection = { instanceId, model: "default" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("devin-replay-session"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const events = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const items = events.flatMap((event) =>
        event.type === "turn_item.updated" ? [event.turnItem] : [],
      );
      const parentMessages = items.filter(
        (item) => item.threadId === threadId && item.type === "assistant_message",
      );
      assert.equal(new Set(parentMessages.map((item) => item.id)).size, 1);
      const lastParent = parentMessages.at(-1);
      assert.equal(
        lastParent?.type === "assistant_message" ? lastParent.text : undefined,
        "Map orchestration (command → decider → event).",
      );
      const tasks = events.flatMap((event) =>
        event.type === "subagent.updated" ? [event.subagent] : [],
      );
      const task = tasks.at(-1);
      assert.isNull(tasks[0]?.model);
      const childThread = events.find(
        (event) =>
          event.type === "app_thread.created" && event.appThread.id === task?.childThreadId,
      );
      assert.equal(
        childThread?.type === "app_thread.created"
          ? childThread.appThread.modelSelection.model
          : undefined,
        modelSelection.model,
      );
      assert.equal(task?.model, "SWE-1.7 Medium");
      assert.equal(task?.status, "completed");
      assert.equal(task?.result, "Final report: ONE");
      const childMessages = new Map(
        items.flatMap((item) =>
          item.threadId === task?.childThreadId && item.type === "assistant_message"
            ? [[item.id, item.text] as const]
            : [],
        ),
      );
      assert.deepEqual([...childMessages.values()], ["Checking the code.", "ONE"]);
      assert.equal(task?.prompt, "Run pwd, then reply ONE.");
      assert.isTrue(
        items.some(
          (item) =>
            item.threadId === task?.childThreadId &&
            item.type === "dynamic_tool" &&
            item.toolName === "t3-code.task_status",
        ),
      );
      const childMcp = items.find(
        (item) =>
          item.threadId === task?.childThreadId &&
          item.type === "dynamic_tool" &&
          item.toolName === "weather.get_weather",
      );
      const parentMcp = items.find(
        (item) =>
          item.threadId === threadId &&
          item.type === "dynamic_tool" &&
          item.toolName === "weather.get_weather",
      );
      for (const item of [parentMcp, childMcp]) {
        assert.equal(item?.title, "get weather");
        assert.deepEqual(item?.toolSource, {
          key: "mcp:weather",
          name: "Weather",
          kind: "integration",
          icon: { _tag: "themed-logo", logoUrl: "https://example.com/weather.png" },
        });
        assert.deepEqual(item?.toolIcon, item?.toolSource?.icon);
      }
      assert.isTrue(
        items.some(
          (item) =>
            item.threadId === task?.childThreadId &&
            item.type === "user_message" &&
            item.text === task.prompt,
        ),
      );
      assert.isTrue(
        items.some(
          (item) =>
            item.threadId === task?.childThreadId &&
            item.type === "dynamic_tool" &&
            item.status === "completed" &&
            item.output === "probe-workspace",
        ),
      );
      const childAnswers = items.filter(
        (item) => item.threadId === task?.childThreadId && item.type === "assistant_message",
      );
      assert.equal(new Set(childAnswers.map((item) => item.ordinal)).size, 2);
      // Later chunks coalesce; the subagent's completion flushes the final text.
      assert.deepEqual(
        childAnswers.flatMap((item) =>
          item.type === "assistant_message" && item.text !== "Checking the code."
            ? [item.text]
            : [],
        ),
        ["O", "ONE"],
      );
      const parentTools = items.filter(
        (item) => item.threadId === threadId && item.type === "dynamic_tool",
      );
      assert.equal(parentTools.length, 2);
      assert.equal(parentTools[0]?.title, "Parent tool finished");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("routes interleaved Copilot subagent output into subagent threads", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const mockAgentPath = yield* bundledMockAgentPath;
      type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let handler: Parameters<Runtime["handleSessionUpdate"]>[0] | undefined;
      let sessionEvent:
        | ((event: unknown) => Effect.Effect<void, EffectAcpErrors.AcpError>)
        | undefined;
      const routing = makeCopilotSubagentRouting();
      const instanceId = ProviderInstanceId.make("copilot-replay");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          registerExtensions: routing.registerExtensions,
          normalizeSessionUpdate: routing.normalizeSessionUpdate,
          extractSubagentUpdate: extractCopilotSubagentUpdate,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (next) =>
                Effect.sync(() => {
                  handler = next;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(next))),
              handleExtNotification: (method, payload, next) =>
                Effect.sync(() => {
                  if (method === "github.com/copilot/sessionEvent") {
                    sessionEvent = next as typeof sessionEvent;
                  }
                }).pipe(Effect.andThen(runtime.handleExtNotification(method, payload, next))),
              prompt: () =>
                Effect.gen(function* () {
                  assert.isDefined(handler);
                  assert.isDefined(sessionEvent);
                  const sessionId = "mock-session-1";
                  const raw = (type: string, data: object, agentId?: string) =>
                    sessionEvent!({ sessionId, type, data, ...(agentId ? { agentId } : {}) });
                  const update = (next: EffectAcpSchema.SessionUpdate) =>
                    handler!({ sessionId, update: next });
                  // Copilot sends each chunk's raw delta just before the chunk.
                  const chunk = (text: string, task?: string) =>
                    raw("assistant.message_delta", {
                      deltaContent: text,
                      ...(task ? { parentToolCallId: task } : {}),
                    }).pipe(
                      Effect.andThen(
                        update({
                          sessionUpdate: "agent_message_chunk",
                          content: { type: "text", text },
                        }),
                      ),
                    );
                  // Copilot 1.0.114 names the subagent only by agentId, on the delta and the chunk.
                  const agentChunk = (text: string, agentId: string) =>
                    raw("assistant.message_delta", { deltaContent: text }, agentId).pipe(
                      Effect.andThen(
                        update({
                          sessionUpdate: "agent_message_chunk",
                          content: { type: "text", text },
                          _meta: { "github.com/copilot": { agentId } },
                        }),
                      ),
                    );
                  const launch = (toolCallId: string, description: string, mode: string) =>
                    update({
                      sessionUpdate: "tool_call",
                      toolCallId,
                      title: description,
                      kind: "other",
                      status: "pending",
                      rawInput: {
                        description,
                        prompt: `${description}.`,
                        agent_type: "explore",
                        mode,
                      },
                    });
                  yield* raw("assistant.turn_start", {});
                  yield* chunk("Launching ");
                  yield* launch("task-a", "Describe a.txt", "sync");
                  yield* launch("task-b", "Describe b.txt", "sync");
                  yield* launch("task-bg", "List directory", "background");
                  yield* raw("subagent.started", { toolCallId: "task-a" }, "agent-a");
                  yield* raw("subagent.started", { toolCallId: "task-b" }, "agent-b");
                  yield* raw("subagent.started", { toolCallId: "task-bg" }, "agent-bg");
                  yield* update({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "task-bg",
                    status: "completed",
                    rawOutput: { content: "Agent started in background with agent_id: agent-bg." },
                  });
                  yield* update({
                    sessionUpdate: "tool_call",
                    toolCallId: "view-a",
                    title: "Viewing a.txt",
                    kind: "read",
                    status: "completed",
                    rawInput: { path: "a.txt" },
                    _meta: { "github.com/copilot": { agentId: "agent-a" } },
                  });
                  yield* chunk("`a.txt` says", "task-a");
                  yield* agentChunk("`b.txt` has", "agent-b");
                  yield* chunk(" hello.", "task-a");
                  yield* chunk("a.txt", "task-bg");
                  yield* agentChunk(" three lines.", "agent-b");
                  for (const [task, agent, text] of [
                    ["task-a", "agent-a", "`a.txt` says hello."],
                    ["task-b", "agent-b", "`b.txt` has three lines."],
                  ] as const) {
                    yield* update({
                      sessionUpdate: "tool_call_update",
                      toolCallId: task,
                      status: "completed",
                      rawOutput: { content: text },
                    });
                    yield* raw("subagent.completed", { toolCallId: task }, agent);
                  }
                  yield* chunk("all done.");
                  // Copilot ends the root's reply here and holds the prompt for the background agent.
                  yield* raw("assistant.idle", {});
                  yield* update({
                    sessionUpdate: "tool_call",
                    toolCallId: "view-bg",
                    title: "Viewing b.txt",
                    kind: "read",
                    status: "completed",
                    rawInput: { path: "b.txt" },
                    _meta: { "github.com/copilot": { agentId: "agent-bg" } },
                  });
                  yield* update({
                    sessionUpdate: "tool_call",
                    toolCallId: "grep-bg",
                    title: "Searching b.txt",
                    kind: "search",
                    status: "in_progress",
                    rawInput: { path: "b.txt" },
                    _meta: { "github.com/copilot": { agentId: "agent-bg" } },
                  });
                  yield* agentChunk(" b.txt", "agent-bg");
                  yield* raw("subagent.completed", { toolCallId: "task-bg" }, "agent-bg");
                  return { stopReason: "end_turn" as const };
                }),
            }),
          }),
        },
      });
      const threadId = ThreadId.make("copilot-replay-parent");
      const modelSelection = { instanceId, model: "default" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("copilot-replay-session"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const events = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil(
            (event) =>
              event.type === "subagent.updated" &&
              event.subagent.nativeTaskRef?.nativeId === "task-bg" &&
              event.subagent.status === "completed",
          ),
          Stream.runCollect,
        ),
      );
      const items = events.flatMap((event) =>
        event.type === "turn_item.updated" ? [event.turnItem] : [],
      );
      const lastText = (thread: string | null | undefined) =>
        new Map(
          items.flatMap((item) =>
            item.threadId === thread && item.type === "assistant_message"
              ? [[item.id, item.text] as const]
              : [],
          ),
        );
      assert.deepEqual([...lastText(threadId).values()].join(""), "Launching all done.");
      assert.isTrue(events.some((event) => event.type === "turn.terminal"));
      const tasks = new Map(
        events.flatMap((event) =>
          event.type === "subagent.updated"
            ? [[event.subagent.nativeTaskRef?.nativeId, event.subagent] as const]
            : [],
        ),
      );
      const outputs = Object.fromEntries(
        [...tasks].map(([id, task]) => [
          id,
          [task.status, [...lastText(task.childThreadId).values()].join("")],
        ]),
      );
      assert.deepEqual(outputs, {
        "task-a": ["completed", "`a.txt` says hello."],
        "task-b": ["completed", "`b.txt` has three lines."],
        "task-bg": ["completed", "a.txt b.txt"],
      });
      for (const [task, title] of [
        ["task-a", "Read a.txt"],
        ["task-bg", "Read b.txt"],
      ] as const) {
        assert.isTrue(
          items.some(
            (item) =>
              item.threadId === tasks.get(task)?.childThreadId &&
              item.type === "dynamic_tool" &&
              item.title === title,
          ),
          title,
        );
      }
      const lateOpenTool = items.findLast(
        (item) =>
          item.threadId === tasks.get("task-bg")?.childThreadId &&
          item.type === "dynamic_tool" &&
          item.nativeItemRef?.nativeId?.endsWith(":tool:grep-bg") === true,
      );
      assert.equal(lateOpenTool?.status, "interrupted");
      assert.isFalse(
        items.some((item) => item.threadId === threadId && item.type === "dynamic_tool"),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("advertises ACP session notices and shows them as system notices", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const instanceId = ProviderInstanceId.make("acp-test-notice");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            protocolEvents,
            environment: { T3_ACP_EMIT_NOTICE: "1" },
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-notice");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-notice"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
      );
      const events = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const items = events.flatMap((event) =>
        event.type === "turn_item.updated" ? [event.turnItem] : [],
      );
      const terminal = events.at(-1);
      assert.isTrue(
        terminal?.type === "turn.terminal" && terminal.status === "completed",
        "an error notice does not fail the turn",
      );

      const initialize = Array.from(yield* Queue.takeAll(protocolEvents)).find(
        (event) => event.direction === "outgoing" && rawProtocolMethod(event) === "initialize",
      );
      assert.deepEqual(
        initialize === undefined
          ? undefined
          : Reflect.get(
              Object(rawProtocolRequestParam(initialize, "clientCapabilities")),
              "session",
            ),
        { notices: {}, compaction: {} },
      );
      const title =
        "skill discovery warning: candidate was skipped because its metadata is invalid";
      assert.deepEqual(
        items.flatMap((item) =>
          item.type === "system_notice" ? [{ message: item.message, level: item.level }] : [],
        ),
        [
          { message: title, level: "info" },
          { message: "warning notice", level: "warning" },
          { message: "error notice", level: "error" },
          { message: "_mock.custom notice", level: "info" },
        ],
        "ACP notice severities map to system notice levels",
      );
      const replies = new Map(
        items.flatMap((item) => (item.type === "assistant_message" ? [[item.id, item.text]] : [])),
      );
      assert.deepEqual(
        [...replies.values()],
        ["before the notice, after the notice"],
        "a notice neither joins the reply nor splits it",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("projects ACP v2 fidelity updates into first-class orchestration items", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("acp-test-v2-fidelity");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_V2_FIDELITY: "1" },
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            }),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-v2-fidelity");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-v2-fidelity"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 1,
        }),
      );
      const events = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );
      const plans = events.flatMap((event) => (event.type === "plan.updated" ? [event.plan] : []));
      const planA = plans.filter((plan) => plan.kind === "proposed_plan");
      const planB = plans.find((plan) => plan.kind === "todo_list");
      assert.equal(planA.length, 2);
      assert.equal(planA[0]?.id, planA[1]?.id);
      assert.equal(planA[1]?.status, "superseded");
      assert.isDefined(planB);
      assert.notEqual(planA[0]?.id, planB?.id);
      const planC = plans.find(
        (plan) =>
          plan.kind === "todo_list" && plan.steps.some((step) => step.text === "Write the fix"),
      );
      assert.ok(planC?.kind === "todo_list");
      assert.deepEqual(
        planC.steps.map((step) => ({ id: step.id, text: step.text, status: step.status })),
        [
          { id: "acp-step-1", text: "Write the fix", status: "completed" },
          { id: "acp-step-3", text: "Add a test", status: "completed" },
        ],
      );
      assert.equal(planC.status, "completed");

      const items = events.flatMap((event) =>
        event.type === "turn_item.updated" ? [event.turnItem] : [],
      );
      assert.isFalse(
        items.some((item) => item.type === "user_message" && item.text === "stale user text"),
        "the active ACP prompt echo must not create a second user message",
      );
      assert.isTrue(items.some((item) => item.type === "user_message" && item.text.length === 0));
      assert.equal(
        items.filter((item) => item.type === "assistant_message").at(-1)?.text,
        "authoritative answer",
      );
      assert.isTrue(
        items.some((item) => item.type === "reasoning" && item.text === "final thought"),
      );
      assert.deepInclude(
        items.flatMap((item) =>
          item.type === "command_execution" ? [{ input: item.input, output: item.output }] : [],
        ),
        { input: "printf proof", output: "proof" },
      );
      assert.deepInclude(
        items.flatMap((item) =>
          item.type === "command_execution" ? [{ input: item.input, output: item.output }] : [],
        ),
        { input: "cat probe.txt", output: "after\n" },
      );
      assert.isTrue(
        items.some((item) => item.title === "Action required" && item.status === "waiting"),
      );
      assert.isTrue(
        items.some(
          (item) =>
            item.type === "file_change" &&
            item.changes?.[0]?.operation === "move" &&
            item.changes[0]?.oldPath === "/workspace/old.ts",
        ),
      );
      const readItem = (nativeId: string) => {
        const item = items.findLast(
          (candidate) =>
            candidate.type === "dynamic_tool" &&
            candidate.toolName === "Read" &&
            candidate.nativeItemRef?.nativeId?.endsWith(nativeId) === true,
        );
        return item?.type === "dynamic_tool"
          ? { title: item.title, input: item.input, viewedImagePath: item.viewedImagePath }
          : null;
      };
      assert.deepEqual(readItem("structured-read"), {
        title: "Read src/env.ts",
        input: { path: "src/env.ts" },
        viewedImagePath: undefined,
      });
      assert.deepEqual(readItem("structured-image-read"), {
        title: "Read /workspace/mockup.png",
        input: { file_path: "/workspace/mockup.png", start_line: 0, end_line: 799 },
        viewedImagePath: "/workspace/mockup.png",
      });
      assert.deepEqual(readItem("structured-padded-read"), {
        title: "Read /workspace/report.txt",
        input: { file_path: "/workspace/report.txt " },
        viewedImagePath: undefined,
      });
      assert.deepEqual(readItem("structured-padded-location-read"), {
        title: "Read /workspace/report.txt",
        input: { path: "/workspace/report.txt " },
        viewedImagePath: undefined,
      });
      const search = items.find((item) => item.type === "file_search");
      assert.deepEqual(
        search?.type === "file_search" ? { title: search.title, pattern: search.pattern } : null,
        { title: "Searched TODO in web", pattern: "TODO" },
      );
      const fileSearch = (nativeId: string) => {
        const item = items.find(
          (candidate) =>
            candidate.type === "file_search" &&
            candidate.nativeItemRef?.nativeId?.endsWith(nativeId) === true,
        );
        return item?.type === "file_search"
          ? { pattern: item.pattern, results: item.results }
          : null;
      };
      assert.deepEqual(fileSearch("structured-search-explicit-location"), {
        pattern: "README.md",
        results: [{ fileName: "README.md", preview: "# Title" }],
      });
      assert.deepEqual(fileSearch("structured-search-query-only"), {
        pattern: "TODO",
        results: [{ fileName: "TODO", preview: "src/a.ts: TODO" }],
      });
      assert.deepEqual(fileSearch("structured-search-grep-output"), {
        pattern: "needle",
        results: [
          { fileName: "src/a.ts", line: 3, preview: "const needle = 1;" },
          { fileName: "src/b.ts", line: 9, preview: "needle();" },
        ],
      });
      assert.deepEqual(fileSearch("structured-search-query-no-output"), {
        pattern: "FIXME",
        results: undefined,
      });
      const webItem = (nativeId: string, status: string) => {
        const item = items.findLast(
          (candidate) =>
            candidate.type === "web_search" &&
            candidate.status === status &&
            candidate.nativeItemRef?.nativeId?.endsWith(nativeId) === true,
        );
        return item?.type === "web_search"
          ? { title: item.title, patterns: item.patterns, results: item.results }
          : null;
      };
      assert.deepEqual(webItem("grok-x-search", "running"), {
        title: "X search",
        patterns: undefined,
        results: undefined,
      });
      assert.deepEqual(webItem("grok-x-search", "completed"), {
        title: "X search: conversation_id:42",
        patterns: ["conversation_id:42"],
        results: undefined,
      });
      assert.deepEqual(webItem("grok-web-search", "completed"), {
        title: "Web search: t3 code",
        patterns: ["t3 code"],
        results: [{ url: "https://t3.codes" }, { url: "https://github.com/pingdotgg/t3code" }],
      });
      assert.deepEqual(webItem("antigravity-web-search", "completed"), {
        title: "Web search: top story on Hacker News today",
        patterns: ["top story on Hacker News today"],
        results: [
          {
            url: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/AUZIYQGYNzfz",
          },
        ],
      });
      assert.deepEqual(webItem("antigravity-run-search-web", "completed"), {
        title: "Web search: top story on Hacker News today",
        patterns: ["top story on Hacker News today"],
        results: undefined,
      });
      assert.deepEqual(webItem("antigravity-web-search-streamed", "completed"), {
        title: "Web search: streamed citations",
        patterns: ["streamed citations"],
        results: [{ url: "https://example.com/streamed_(detail)" }],
      });
      assert.deepEqual(webItem("grok-web-fetch", "completed")?.results, [
        { url: "https://t3.codes", snippet: "T3 Code page" },
      ]);
      const completedCompaction = items.find(
        (item) =>
          item.type === "compaction" &&
          item.status === "completed" &&
          item.summary === "Retained decisions.",
      );
      assert.isDefined(completedCompaction);
      assert.notProperty(completedCompaction!, "afterTokenCount");

      assert.isDefined(sessionUpdateHandler);
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_message",
          messageId: "late-authoritative-message",
          content: [{ type: "text", text: "late authoritative text" }],
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_message",
          messageId: "late-authoritative-message",
        },
      });
      const afterOmittedPatch = yield* runtime.readThreadSnapshot({ providerThread });
      assert.isTrue(
        afterOmittedPatch.messages.some((message) => message.text === "late authoritative text"),
        "omitted late message content must preserve the authoritative text",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("projects only the tail of long ACP terminal output", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const mockAgentPath = yield* bundledMockAgentPath;
      const instanceId = ProviderInstanceId.make("acp-test-long-terminal");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_TERMINAL_OUTPUT_BYTES: String(1024 * 1024) },
          }),
        },
        selfInvocation: yield* resolveSelfInvocation(),
      });
      const threadId = ThreadId.make("thread-acp-long-terminal");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-long-terminal"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
      );
      const outputs = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      ).flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "command_execution"
          ? [event.turnItem.output ?? ""]
          : [],
      );
      const fullOutput = Array.from(
        { length: (1024 * 1024) / 64 },
        (_, index) => `${String(index + 1).padStart(8, "0")} ${"x".repeat(54)}\n`,
      ).join("");

      assert.isAtLeast(outputs.length, 2);
      assert.isAtMost(Math.max(...outputs.map((output) => output.length)), 320 * 1024);
      assert.equal(outputs.at(-1), fullOutput.slice(-320 * 1024));
    }).pipe(Effect.provide(layerTest)),
  );

  it.live(
    "loads the persisted ACP session during startup without creating a throwaway session",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
        const instanceId = ProviderInstanceId.make("acp-test-eager-resume");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              protocolEvents,
            }),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-acp-eager-resume");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-eager-resume"),
          modelSelection,
          runtimePolicy,
          initialNativeThreadId: "persisted-session",
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });

        assert.equal(providerThread.nativeThreadRef?.nativeId, "persisted-session");
        assert.isNull(providerThread.nativeMetadata);
        const startupMethods = yield* pollProtocolMethods(protocolEvents);
        assert.include(startupMethods, "session/resume");
        assert.notInclude(startupMethods, "session/new");
        const loaded = yield* runtime.readThreadSnapshot({ providerThread });
        assert.deepEqual(
          loaded.messages.map((message) => `${message.role}:${message.text}`),
          ["user:replay"],
        );

        yield* runtime.resumeThread({ providerThread, modelSelection, runtimePolicy });
        assert.notInclude(yield* pollProtocolMethods(protocolEvents), "session/resume");
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now,
            ordinal: 1,
          }),
        );
        const terminal = Array.from(
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        ).find((event) => event.type === "turn.terminal");
        assert.equal(
          terminal?.providerTurnId,
          idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: "persisted-session:turn:1",
          }),
        );
      }).pipe(Effect.provide(layerTest)),
  );

  // The session manager releases an idle runtime after 2 minutes only when it can restore it.
  it.live.each([
    { restore: "session/load", agentCapabilities: { loadSession: true }, canResume: true },
    { restore: "nothing", agentCapabilities: {}, canResume: false },
  ])(
    "reports whether a restarted agent can restore its session with $restore",
    ({ agentCapabilities, canResume }) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const directory = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3code-acp-can-resume-",
        });
        const statusPath = NodePath.join(directory, "status.json");
        const sessionId = "acp-can-resume-session";
        const instanceId = ProviderInstanceId.make("acp-test-can-resume");
        const transcript = yield* decodeAcpReplayTranscript(
          {
            provider: ACP_TEST_DRIVER,
            protocol: "acp.ndjson-jsonrpc",
            version: "1",
            scenario: "can-resume-after-restart",
            entries: [
              {
                type: "expect_outbound",
                frame: { kind: "request", method: "initialize", params: "<any>" },
              },
              {
                type: "emit_inbound",
                frame: {
                  kind: "response",
                  method: "initialize",
                  result: {
                    protocolVersion: 1,
                    agentCapabilities,
                    authMethods: [],
                  },
                },
              },
              {
                type: "expect_outbound",
                frame: { kind: "request", method: "session/new", params: "<any>" },
              },
              {
                type: "emit_inbound",
                frame: { kind: "response", method: "session/new", result: { sessionId } },
              },
            ],
          } as never,
          ACP_TEST_DRIVER,
        );
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: makeAcpReplayRuntime({
              transcript,
              statusPath,
              scriptPath: yield* bundledReplayAgentPath,
              childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
              fileSystem,
            }),
          },
        });
        const runtime = yield* adapter.openSession({
          threadId: ThreadId.make("thread-acp-can-resume"),
          providerSessionId: ProviderSessionId.make("provider-session-acp-can-resume"),
          modelSelection: { instanceId, model: "default" },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: directory,
          }),
        });
        assert.strictEqual(runtime.canResumeAfterRestart, canResume);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("applies the thread's model after a late session/load that lands during open", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const adoptionHandled = yield* Deferred.make<void>();
      const adopted = yield* Deferred.make<void>();
      const publishedConfigurations: Array<ReadonlyArray<EffectAcpSchema.SessionConfigOption>> = [];
      let publications = 0;
      let acpRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"] | undefined;
      const instanceId = ProviderInstanceId.make("acp-test-late-session-load-selection");
      const threadId = ThreadId.make("thread-acp-late-session-load-selection");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          onSessionEvent: (event) =>
            event._tag === "SessionSetupAdopted"
              ? Deferred.succeed(adoptionHandled, undefined).pipe(Effect.asVoid)
              : Effect.void,
          // Holds openSession's own publication until the adapter has seen the
          // late response, so adoption overlaps session configuration.
          onSessionConfigurationUpdate: (configOptions) =>
            (publications++ === 0 ? Deferred.await(adoptionHandled) : Effect.void).pipe(
              Effect.andThen(Effect.sync(() => publishedConfigurations.push(configOptions))),
              Effect.andThen(
                configOptions.some((option) => option.category === "model")
                  ? Deferred.succeed(adopted, undefined)
                  : Effect.void,
              ),
            ),
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            protocolEvents,
            environment: {
              T3_ACP_DELAY_LOAD_SESSION_AFTER_REPLAY: "1",
              T3_ACP_LOAD_SESSION_DELAY_MS: "500",
            },
            sessionLoadReplayIdleGap: "100 millis",
            wrapRuntime: (runtime) => {
              acpRuntime = runtime;
              return runtime;
            },
          }),
        },
        selfInvocation,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "composer-2" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-late-load-selection"),
        modelSelection,
        runtimePolicy,
        initialNativeThreadId: "mock-session-1",
      });
      yield* Deferred.await(adopted).pipe(Effect.timeoutOption("5 seconds"));
      yield* acpRuntime!.drainEvents;
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* Queue.clear(protocolEvents);

      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection,
          now: yield* DateTime.now,
        }),
      );
      const methods: Array<string> = [];
      while (!methods.includes("session/prompt")) {
        const event = yield* Queue.take(protocolEvents);
        if (event.direction !== "outgoing") continue;
        const method = rawProtocolMethod(event);
        if (method !== undefined) methods.push(method);
      }

      assert.include(
        methods,
        "session/set_config_option",
        "the selected model was only applied to the provisional setup, which offered no model",
      );
      assert.isTrue(
        publishedConfigurations.at(-1)?.some((option) => option.category === "model"),
        "the provisional catalog was published over the late session/load one",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("creates a fresh ACP identity when recovering an exhausted target", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const instanceId = ProviderInstanceId.make("acp-test-exhausted-target");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            protocolEvents,
            wrapRuntime: (runtime, ordinal) => ({
              ...runtime,
              start: () =>
                runtime.start().pipe(
                  Effect.map((started) => ({
                    ...started,
                    sessionId: `mock-recovery-session-${ordinal}`,
                  })),
                ),
            }),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-exhausted-target");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-exhausted-target"),
        modelSelection,
        runtimePolicy,
      });
      const original = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread: original,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 1,
        }),
      );
      yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runDrain,
      );
      const replacement = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
        existingProviderThread: { ...original, nativeThreadRef: null },
        forceNewNativeThread: true,
      });
      assert.notEqual(replacement.nativeThreadRef?.nativeId, original.nativeThreadRef?.nativeId);
      assert.equal(replacement.id, original.id);
      assert.equal(replacement.nativeMetadata?.itemIdentityVersion, 2);
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread: replacement,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 2,
        }),
      );
      const events = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
      );
      assert.isTrue(
        events.some((event) => event.type === "turn.terminal" && event.status === "completed"),
      );
      const methods = yield* pollProtocolMethods(protocolEvents);
      assert.equal(methods.filter((method) => method === "session/new").length, 2);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("preserves new-session fallback when an eager ACP session load is stale", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const instanceId = ProviderInstanceId.make("acp-test-stale-eager-resume");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            protocolEvents,
            environment: (runtimeOrdinal) =>
              runtimeOrdinal === 1 ? { T3_ACP_FAIL_LOAD_SESSION: "1" } : {},
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-stale-eager-resume");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-stale-eager-resume"),
        modelSelection,
        runtimePolicy,
        initialNativeThreadId: "stale-session",
      });
      const replacementThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const staleThread: OrchestrationV2ProviderThread = {
        ...replacementThread,
        nativeMetadata: null,
        nativeThreadRef: {
          driver: ACP_TEST_DRIVER,
          nativeId: "stale-session",
          strength: "strong",
        },
      };

      const startupMethods = yield* pollProtocolMethods(protocolEvents);
      assert.equal(startupMethods.filter((method) => method === "session/resume").length, 1);
      assert.equal(startupMethods.filter((method) => method === "session/new").length, 1);

      const resumeError = yield* runtime
        .resumeThread({ providerThread: staleThread, modelSelection, runtimePolicy })
        .pipe(Effect.flip);
      assert.equal(resumeError._tag, "ProviderAdapterResumeThreadError");
      assert.notInclude(yield* pollProtocolMethods(protocolEvents), "session/resume");
      assert.notEqual(replacementThread.nativeThreadRef?.nativeId, "stale-session");
      const preservedReplacement = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      assert.equal(preservedReplacement.nativeMetadata?.itemIdentityVersion, 2);
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread: preservedReplacement,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 1,
        }),
      );
      const terminal = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      ).find((event) => event.type === "turn.terminal");
      assert.equal(
        terminal?.providerTurnId,
        idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(
            instanceId,
            `${preservedReplacement.nativeThreadRef?.nativeId}:turn:1`,
          ),
        }),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("replaces an unexpectedly terminated ACP runtime before the next turn", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const runtimeInputs: AcpAdapterV2RuntimeInput[] = [];
      let runtimeOrdinalSeen = 0;
      const baseMakeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        environment: (runtimeOrdinal) => {
          runtimeOrdinalSeen = runtimeOrdinal;
          return {};
        },
      });
      const instanceId = ProviderInstanceId.make("acp-test-unexpected-termination");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: (runtimeInput) =>
            Effect.sync(() => {
              runtimeInputs.push(runtimeInput);
            }).pipe(Effect.andThen(baseMakeRuntime(runtimeInput))),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-unexpected-termination");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-unexpected-termination"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      assert.equal(runtimeOrdinalSeen, 1);
      yield* runtimeInputs[0]!.onTermination!(
        new EffectAcpErrors.AcpTransportError({
          detail: "Injected unexpected writer termination",
          cause: "test",
        }),
      );
      // Clients see the next send launch an agent before the server opens its turn.
      const gone = yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "provider_session.updated"),
        Stream.take(1),
        Stream.runCollect,
      );
      assert.deepEqual(
        Array.from(gone, (event) =>
          event.type === "provider_session.updated" ? event.providerSession.startupPhase : null,
        ),
        ["launch"],
      );

      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const startup = yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.filter(
          (event) =>
            event.type === "provider_session.updated" ||
            (event.type === "provider_turn.updated" && event.providerTurn.status === "running"),
        ),
        Stream.runCollect,
      );
      assert.equal(runtimeOrdinalSeen, 2);
      assert.lengthOf(runtimeInputs, 2);
      // Loading the thread into the replacement agent is reported, and cleared before the turn runs.
      assert.deepEqual(
        Array.from(startup, (event) =>
          event.type === "provider_session.updated"
            ? (event.providerSession.startupPhase ?? null)
            : "turn running",
        ).slice(0, 3),
        ["resume", null, "turn running"],
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("fails a prompt its agent leaves silent past the inactivity timeout", () =>
    Effect.gen(function* () {
      const harness = yield* makePromptInactivityHarness({
        environment: (runtimeOrdinal) =>
          runtimeOrdinal === 1 ? { T3_ACP_HANG_PROMPT_FOREVER: "1" } : {},
      });
      const thought = (sessionId: string) => ({
        sessionId,
        update: {
          sessionUpdate: "agent_thought_chunk" as const,
          content: { type: "text" as const, text: "Still working." },
        },
      });
      yield* harness.startTurn(1);
      yield* TestClock.adjust("10 minutes");
      yield* harness.emitUpdate(thought("mock-session-1"));
      yield* TestClock.adjust("5 minutes");
      // Neither another session's progress nor this session's metadata extends this turn.
      yield* harness.emitUpdate(thought("foreign-session"));
      yield* harness.emitUpdate({
        sessionId: "mock-session-1",
        update: { sessionUpdate: "available_commands_update", availableCommands: [] },
      });
      yield* TestClock.adjust(Duration.millis(10 * 60_000 - 1));
      assert.isTrue(yield* harness.nextTurnRejected(2));

      yield* TestClock.adjust("1 millis");
      yield* harness.startTurn(2);
      const [silent, next] = yield* harness.terminals(2);
      assert.equal(silent?.status, "failed");
      assert.include(silent?.failure?.message, "15 minutes");
      assert.equal(next?.status, "completed");
      assert.lengthOf(harness.natives, 2);
    }).pipe(Effect.provide(layerTest)),
  );

  // regression: #34160 a turn failed as silent right after the computer woke from sleep
  it.effect.each([
    { label: "a timer due during sleep fires on wake", timerCountsSleep: true, asleep: "2 hours" },
  ] as const)(
    "does not count host sleep as prompt inactivity when $label",
    ({ timerCountsSleep, asleep }) =>
      Effect.gen(function* () {
        const testClock = yield* TestClock.testClockWith(Effect.succeed);
        const awake = yield* Latch.make(true);
        let wallJumpMillis = 0;
        // macOS and Windows timers count sleep and fire on the first tick after wake; on Linux
        // timers pause while the wall clock jumps.
        const hostClock: TestClock.TestClock = {
          ...testClock,
          currentTimeMillisUnsafe: () => testClock.currentTimeMillisUnsafe() + wallJumpMillis,
          currentTimeMillis: Effect.sync(
            () => testClock.currentTimeMillisUnsafe() + wallJumpMillis,
          ),
          sleep: (duration) => testClock.sleep(duration).pipe(Effect.andThen(awake.await)),
        };
        yield* Effect.gen(function* () {
          const harness = yield* makePromptInactivityHarness({
            environment: (runtimeOrdinal) =>
              runtimeOrdinal === 1 ? { T3_ACP_HANG_PROMPT_FOREVER: "1" } : {},
          });
          yield* harness.startTurn(1);
          yield* TestClock.adjust("5 minutes");
          yield* harness.emitUpdate({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "Still working." },
            },
          });
          if (timerCountsSleep) {
            yield* awake.close;
            yield* TestClock.adjust(asleep);
            yield* awake.open;
          } else {
            wallJumpMillis = Duration.toMillis(asleep);
          }
          yield* TestClock.adjust(Duration.millis(15 * 60_000 - 1));
          assert.isTrue(yield* harness.nextTurnRejected(2));

          yield* TestClock.adjust("2 minutes");
          yield* harness.startTurn(2);
          const [silent, next] = yield* harness.terminals(2);
          assert.equal(silent?.status, "failed");
          assert.equal(next?.status, "completed");
        }).pipe(Effect.provideService(Clock.Clock, hostClock));
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "holds the inactivity timeout while a tool runs and restarts it when the tool ends",
    () =>
      Effect.gen(function* () {
        const harness = yield* makePromptInactivityHarness({
          environment: (runtimeOrdinal) =>
            runtimeOrdinal === 1 ? { T3_ACP_EMIT_TRACKED_TOOL_CALL_KIND_THEN_HANG: "execute" } : {},
        });
        yield* harness.startTurn(1);
        yield* harness.runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === "tracked-tool-call",
          ),
          Stream.runHead,
        );
        yield* TestClock.adjust("1 hour");
        assert.isTrue(yield* harness.nextTurnRejected(2));

        yield* harness.emitUpdate({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tracked-tool-call",
            status: "completed",
          },
        });
        yield* TestClock.adjust(Duration.millis(15 * 60_000 - 1));
        assert.isTrue(yield* harness.nextTurnRejected(2));
        yield* TestClock.adjust("1 millis");
        yield* harness.startTurn(2);
        const [silent, next] = yield* harness.terminals(2);
        assert.equal(silent?.status, "failed");
        assert.equal(next?.status, "completed");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("delivers a follow-up the agent rejects while it is still processing", () =>
    Effect.gen(function* () {
      let promptCalls = 0;
      const rejected = yield* Deferred.make<void>();
      const harness = yield* makePromptInactivityHarness({
        environment: () => ({}),
        // pi-agent-core based agents (oh-my-pi) end a turn but keep background work running.
        wrapPrompt: (prompt) => (payload, options) => {
          promptCalls += 1;
          return promptCalls === 2
            ? Deferred.succeed(rejected, undefined).pipe(
                Effect.andThen(
                  Effect.fail(
                    EffectAcpErrors.AcpRequestError.internalError(
                      "Agent is already processing. Use steer() or followUp() to queue messages, or wait for completion.",
                    ),
                  ),
                ),
              )
            : prompt(payload, options);
        },
      });
      yield* harness.startTurn(1);
      const [first] = yield* harness.terminals(1);
      assert.equal(first?.status, "completed");

      const followUp = yield* harness.terminals(1).pipe(Effect.forkScoped);
      yield* harness.startTurn(2);
      yield* Deferred.await(rejected);
      yield* TestClock.adjust("1 minute");
      const [delivered] = yield* Fiber.join(followUp);
      assert.equal(delivered?.status, "completed");
      assert.equal(promptCalls, 3);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("holds the inactivity timeout while the agent waits on an approval", () =>
    Effect.gen(function* () {
      const harness = yield* makePromptInactivityHarness({
        environment: () => ({ T3_ACP_EMIT_TOOL_CALLS: "1" }),
        runtimeMode: "approval-required",
      });
      yield* harness.startTurn(1);
      const pending = Option.getOrThrow(
        yield* harness.runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (pending.type !== "runtime_request.updated") {
        return yield* Effect.die("Expected a pending approval");
      }
      // Only the request is left open, so it alone holds the deadline.
      yield* harness.emitUpdate({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tool-call-1",
          status: "completed",
        },
      });
      yield* TestClock.adjust("1 hour");
      assert.isTrue(yield* harness.nextTurnRejected(2));

      yield* harness.runtime.respondToRuntimeRequest({
        requestId: pending.runtimeRequest.id,
        decision: "accept",
      });
      const [approved] = yield* harness.terminals(1);
      assert.equal(approved?.status, "completed");
      assert.lengthOf(harness.natives, 1);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("fails a running prompt once when its agent process exits", () =>
    Effect.gen(function* () {
      const harness = yield* makePromptInactivityHarness({
        environment: (runtimeOrdinal) =>
          runtimeOrdinal === 1
            ? { T3_ACP_EMIT_TOOL_CALLS: "1" }
            : runtimeOrdinal === 2
              ? { T3_ACP_HANG_PROMPT_FOREVER: "1" }
              : {},
        runtimeMode: "approval-required",
      });
      yield* harness.startTurn(1);
      // The dying agent leaves an approval unanswered.
      yield* harness.runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
        ),
        Stream.runHead,
      );
      yield* harness.natives[0]!.notify("_test/exit", {});
      const [exited] = yield* harness.terminals(1);
      assert.equal(exited?.status, "failed");

      // The replacement's silent prompt still times out.
      yield* harness.startTurn(2);
      yield* TestClock.adjust("15 minutes");
      yield* harness.startTurn(3);
      const [silent, next] = yield* harness.terminals(2);
      assert.equal(silent?.status, "failed");
      assert.notEqual(silent?.providerTurnId, exited?.providerTurnId);
      assert.equal(next?.status, "completed");
      assert.lengthOf(harness.natives, 3);
    }).pipe(Effect.provide(layerTest)),
  );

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
        const harness = yield* makePromptInactivityHarness({
          followAgentWorkState,
          environment: (runtimeOrdinal) =>
            runtimeOrdinal === 1
              ? {
                  T3_ACP_EMIT_TRACKED_TOOL_CALL_KIND_THEN_HANG: "execute",
                  ...(agentExits ? {} : { T3_ACP_FAIL_PROMPT: "1" }),
                }
              : {},
        });
        yield* harness.startTurn(1);
        let exited = !agentExits;
        const events = yield* harness.runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          // The agent dies while its tool call is open.
          Stream.tap((event) =>
            exited ||
            event.type !== "turn_item.updated" ||
            event.turnItem.nativeItemRef?.nativeId !== "tracked-tool-call"
              ? Effect.void
              : Effect.sync(() => (exited = true)).pipe(
                  Effect.andThen(harness.natives[0]!.notify("_test/exit", {})),
                ),
          ),
          Stream.runCollect,
          Effect.map((collected) => Array.from(collected)),
        );
        const toolStatuses = events.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "tracked-tool-call"
            ? [event.turnItem.status]
            : [],
        );
        // regression: #37368 the tool call stayed open in the failed turn.
        assert.equal(toolStatuses.at(-1), "failed");
        const terminal = events.at(-1);
        assert.equal(terminal?.type === "turn.terminal" ? terminal.status : undefined, "failed");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("negotiates and executes optional native session forks through the ACP runtime", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let createTerminal: Parameters<RuntimeService["handleCreateTerminal"]>[0] | undefined;
      let readTerminalOutput: Parameters<RuntimeService["handleTerminalOutput"]>[0] | undefined;
      let waitForTerminalExit:
        | Parameters<RuntimeService["handleTerminalWaitForExit"]>[0]
        | undefined;
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        protocolEvents,
        wrapRuntime: (runtime) => ({
          ...runtime,
          handleCreateTerminal: (handler) =>
            Effect.sync(() => {
              createTerminal = handler;
            }).pipe(Effect.andThen(runtime.handleCreateTerminal(handler))),
          handleTerminalOutput: (handler) =>
            Effect.sync(() => {
              readTerminalOutput = handler;
            }).pipe(Effect.andThen(runtime.handleTerminalOutput(handler))),
          handleTerminalWaitForExit: (handler) =>
            Effect.sync(() => {
              waitForTerminalExit = handler;
            }).pipe(Effect.andThen(runtime.handleTerminalWaitForExit(handler))),
        }),
      });

      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime,
        },
        selfInvocation,
        clientTerminals: {},
      });
      const sourceThreadId = ThreadId.make("thread-acp-native-fork-source");
      const targetThreadId = ThreadId.make("thread-acp-native-fork-target");
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-acp-native-fork-source"),
        threadId: sourceThreadId,
        providerSessionId: "mcp-session-acp-native-fork-source",
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer source-thread-token",
        browserToolsAvailable: true,
      });
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-acp-native-fork"),
        threadId: targetThreadId,
        providerSessionId: "mcp-session-acp-native-fork",
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1:43123/mcp",
        authorizationHeader: "Bearer target-thread-token",
        browserToolsAvailable: true,
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId: sourceThreadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-native-fork"),
        modelSelection,
        runtimePolicy,
      });

      assert.isTrue(runtime.providerSession.capabilities.threads.canForkThread);
      assert.isTrue(runtime.providerSession.capabilities.threads.canReadThreadSnapshot);
      assert.isTrue(runtime.providerSession.capabilities.sessions.supportsModelSwitchInSession);
      assert.isFalse(
        runtime.providerSession.capabilities.sessions.supportsRuntimeModeSwitchInSession,
      );

      const sourceProviderThread = yield* runtime.ensureThread({
        threadId: sourceThreadId,
        modelSelection,
        runtimePolicy,
      });
      const forkedProviderThread = yield* runtime.forkThread({
        sourceProviderThread,
        targetThreadId,
      });
      const forkRequestEvent = Option.getOrThrow(
        yield* Stream.fromQueue(protocolEvents).pipe(
          Stream.filter(
            (event) =>
              event.direction === "outgoing" && rawProtocolMethod(event) === "session/fork",
          ),
          Stream.runHead,
        ),
      );
      const forkRequest = Option.getOrThrow(
        Option.fromNullishOr(rawProtocolRequest(forkRequestEvent)),
      );

      assert.equal(sourceProviderThread.nativeThreadRef?.nativeId, "mock-session-1");
      assert.equal(forkedProviderThread.nativeThreadRef?.nativeId, "mock-session-1-fork");
      assert.equal(forkedProviderThread.appThreadId, targetThreadId);
      assert.equal(forkedProviderThread.forkedFrom?.providerThreadId, sourceProviderThread.id);
      assert.deepEqual(forkRequest.params, {
        sessionId: "mock-session-1",
        cwd: process.cwd(),
        mcpServers: [
          {
            type: "stdio",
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
        ],
      });
      yield* runtime.ensureThread({
        threadId: sourceThreadId,
        modelSelection,
        runtimePolicy,
      });
      if (
        createTerminal === undefined ||
        readTerminalOutput === undefined ||
        waitForTerminalExit === undefined
      ) {
        return yield* Effect.die("ACP runtime must register terminal handlers");
      }
      const unknownTerminal = yield* createTerminal(
        {
          sessionId: "mock-child-session-without-credential-scope",
          command: process.execPath,
          args: ["-e", "process.stdout.write(process.env.T3_ACP_MCP_AUTHORIZATION ?? '')"],
        },
        { requestId: "test-unknown-terminal-create", method: "terminal/create" },
      );
      yield* waitForTerminalExit(
        {
          sessionId: "mock-child-session-without-credential-scope",
          terminalId: unknownTerminal.terminalId,
        },
        { requestId: "test-unknown-terminal-wait", method: "terminal/wait_for_exit" },
      );
      const unknownTerminalOutput = yield* readTerminalOutput(
        {
          sessionId: "mock-child-session-without-credential-scope",
          terminalId: unknownTerminal.terminalId,
        },
        { requestId: "test-unknown-terminal-output", method: "terminal/output" },
      );
      assert.equal(unknownTerminalOutput.output, "");

      const terminal = yield* createTerminal(
        {
          sessionId: "mock-session-1-fork",
          command: process.execPath,
          args: [
            "-e",
            "process.stdout.write(`${process.env.T3CODE_THREAD_ID ?? ''}\n${process.env.T3_ACP_MCP_AUTHORIZATION ?? ''}`)",
          ],
        },
        { requestId: "test-terminal-create", method: "terminal/create" },
      );
      yield* waitForTerminalExit(
        {
          sessionId: "mock-session-1-fork",
          terminalId: terminal.terminalId,
        },
        { requestId: "test-terminal-wait", method: "terminal/wait_for_exit" },
      );
      const terminalOutput = yield* readTerminalOutput(
        {
          sessionId: "mock-session-1-fork",
          terminalId: terminal.terminalId,
        },
        { requestId: "test-terminal-output", method: "terminal/output" },
      );
      assert.equal(
        terminalOutput.output,
        "thread-acp-native-fork-target\nBearer target-thread-token",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "answers fs requests method-not-found when the flavor does not opt into client fs",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const workspace = yield* fileSystem.makeTempDirectoryScoped({
          prefix: "t3-acp-no-client-fs-",
        });
        const probePath = path.join(workspace, "planted.txt");
        const probeLogPath = path.join(workspace, "fs-probe.jsonl");
        const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
        const instanceId = ProviderInstanceId.make("acp-test-no-client-fs");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              protocolEvents,
              environment: {
                T3_ACP_CLIENT_FS_PROBE_PATH: probePath,
                T3_ACP_CLIENT_FS_PROBE_LOG_PATH: probeLogPath,
              },
            }),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-acp-no-client-fs");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: workspace,
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-no-client-fs"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        );
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );

        const initialize = Option.getOrThrow(
          yield* Stream.fromQueue(protocolEvents).pipe(
            Stream.filter(
              (event) =>
                event.direction === "outgoing" && rawProtocolMethod(event) === "initialize",
            ),
            Stream.runHead,
          ),
        );
        assert.deepInclude(
          (rawProtocolRequest(initialize)?.params as { clientCapabilities?: unknown })
            ?.clientCapabilities,
          { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        );
        const outcomes = (yield* fileSystem.readFileString(probeLogPath))
          .trim()
          .split("\n")
          .map((line) => Option.getOrThrow(decodeUnknownJson(line)));
        assert.deepEqual(outcomes, [
          { method: "fs/write_text_file", errorCode: -32601 },
          { method: "fs/read_text_file", errorCode: -32601 },
        ]);
        assert.isFalse(yield* fileSystem.exists(probePath));
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("does not turn an unknown permission approval into an execute grant", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
      let createTerminal: Parameters<RuntimeService["handleCreateTerminal"]>[0] | undefined;
      let runtimeInput: AcpAdapterV2RuntimeInput | undefined;
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
        wrapRuntime: (runtime) => ({
          ...runtime,
          handleRequestPermission: (handler) =>
            Effect.sync(() => {
              requestPermission = handler;
            }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
          handleCreateTerminal: (handler) =>
            Effect.sync(() => {
              createTerminal = handler;
            }).pipe(Effect.andThen(runtime.handleCreateTerminal(handler))),
        }),
      });
      const instanceId = ProviderInstanceId.make("acp-test-unknown-permission-grant");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          interruptPromptOnCancel: true,
          makeRuntime: (input) =>
            Effect.sync(() => {
              runtimeInput = input;
            }).pipe(Effect.andThen(makeRuntime(input))),
        },
        selfInvocation,
        clientTerminals: {},
      });
      const threadId = ThreadId.make("thread-acp-unknown-permission-grant");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-unknown-permission-grant"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const turnFiber = yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        )
        .pipe(Effect.forkScoped);
      if (requestPermission === undefined || createTerminal === undefined) {
        return yield* Effect.die("ACP runtime must register permission and terminal handlers");
      }

      const permissionFiber = yield* requestPermission(
        {
          sessionId: "mock-session-1",
          toolCall: {
            toolCallId: "unknown-permission-tool",
            title: "Unknown permission kind",
          },
          options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        },
        { requestId: "unknown-permission-request", method: "session/request_permission" },
      ).pipe(Effect.forkScoped);
      const pending = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (
        pending.type !== "runtime_request.updated" ||
        pending.runtimeRequest.providerTurnId === null
      ) {
        return yield* Effect.die("Expected an unknown ACP permission request");
      }
      const responseFiber = yield* runtime
        .respondToRuntimeRequest({ requestId: pending.runtimeRequest.id, decision: "accept" })
        .pipe(Effect.forkScoped);
      assert.equal((yield* Fiber.join(permissionFiber)).outcome.outcome, "selected");
      if (runtimeInput?.onOutgoingResponse === undefined) {
        return yield* Effect.die("ACP runtime must expose native response acknowledgements");
      }
      yield* runtimeInput.onOutgoingResponse("unknown-permission-request");
      yield* Fiber.join(responseFiber);

      const terminalExit = yield* createTerminal(
        {
          sessionId: "mock-session-1",
          command: process.execPath,
          args: ["-e", "process.stdout.write('unexpected')"],
        },
        { requestId: "unknown-permission-terminal", method: "terminal/create" },
      ).pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(terminalExit));

      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: pending.runtimeRequest.providerTurnId,
      });
      yield* Fiber.join(turnFiber);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("Stop closes an MCP-over-ACP call stalled on its SSE response", () =>
    Effect.gen(function* () {
      const responseStarted = yield* Deferred.make<void>();
      const responseClosed = yield* Deferred.make<void>();
      const server = yield* Effect.acquireRelease(
        Effect.promise(
          () =>
            new Promise<NodeHttp.Server>((resolve) => {
              const server = NodeHttp.createServer((_request, response) => {
                response.on("close", () => Deferred.doneUnsafe(responseClosed, Effect.void));
                response.writeHead(200, { "content-type": "text/event-stream" });
                response.write('data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n');
                Deferred.doneUnsafe(responseStarted, Effect.void);
              });
              server.listen(0, "127.0.0.1", () => resolve(server));
            }),
        ),
        (server) =>
          Effect.sync(() => {
            server.closeAllConnections();
            server.close();
          }),
      );
      const address = server.address();
      if (address === null || typeof address === "string") {
        return yield* Effect.die("Expected a TCP address");
      }
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let mcpConnect: Parameters<RuntimeService["handleMcpConnect"]>[0] | undefined;
      let mcpMessage: Parameters<RuntimeService["handleMcpMessage"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("acp-test-stop-mcp-call");
      const threadId = ThreadId.make("thread-acp-stop-mcp-call");
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-acp-stop-mcp-call"),
        threadId,
        providerSessionId: "mcp-session-acp-stop-mcp-call",
        providerInstanceId: instanceId,
        endpoint: `http://127.0.0.1:${address.port}/mcp`,
        authorizationHeader: "Bearer stop-mcp-call-token",
        browserToolsAvailable: false,
      });
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          interruptPromptOnCancel: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleMcpConnect: (handler) =>
                Effect.sync(() => {
                  mcpConnect = handler;
                }).pipe(Effect.andThen(runtime.handleMcpConnect(handler))),
              handleMcpMessage: (handler) =>
                Effect.sync(() => {
                  mcpMessage = handler;
                }).pipe(Effect.andThen(runtime.handleMcpMessage(handler))),
            }),
          }),
        },
        selfInvocation: yield* resolveSelfInvocation(),
        clientTerminals: {},
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-stop-mcp-call"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const turnFiber = yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        )
        .pipe(Effect.forkScoped);
      if (mcpConnect === undefined || mcpMessage === undefined) {
        return yield* Effect.die("ACP runtime must register MCP-over-ACP handlers");
      }
      const { connectionId } = yield* mcpConnect(
        { serverId: "t3-code" },
        { requestId: "stop-mcp-connect", method: "mcp/connect" },
      );
      const call = yield* mcpMessage(
        { connectionId, method: "tools/call", params: { name: "task_status", arguments: {} } },
        { requestId: "stop-mcp-call", method: "mcp/message" },
      ).pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(responseStarted);

      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        }),
      });
      assert.isTrue(Exit.isFailure(yield* Fiber.join(call)));
      yield* Deferred.await(responseClosed);
      yield* Fiber.join(turnFiber);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      label: "grants an ID-only execute approval its tracked command",
      kind: "execute",
      granted: true,
    },
    {
      label: "does not grant execution to an ID-only approval of another tool",
      kind: "other",
      granted: false,
    },
    {
      label: "grants an explicit execute approval",
      kind: "execute",
      requestKind: "execute",
      granted: true,
    },
    {
      label: "does not grant execution to an approved mode switch",
      kind: "execute",
      requestKind: "switch_mode",
      granted: false,
    },
  ] as const)("$label", ({ kind, granted, ...testCase }) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
      let createTerminal: Parameters<RuntimeService["handleCreateTerminal"]>[0] | undefined;
      let runtimeInput: AcpAdapterV2RuntimeInput | undefined;
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        environment: { T3_ACP_EMIT_TRACKED_TOOL_CALL_KIND_THEN_HANG: kind },
        wrapRuntime: (runtime) => ({
          ...runtime,
          handleRequestPermission: (handler) =>
            Effect.sync(() => {
              requestPermission = handler;
            }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
          handleCreateTerminal: (handler) =>
            Effect.sync(() => {
              createTerminal = handler;
            }).pipe(Effect.andThen(runtime.handleCreateTerminal(handler))),
        }),
      });
      const instanceId = ProviderInstanceId.make("acp-test-id-only-permission");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          interruptPromptOnCancel: true,
          makeRuntime: (input) =>
            Effect.sync(() => {
              runtimeInput = input;
            }).pipe(Effect.andThen(makeRuntime(input))),
        },
        selfInvocation,
        clientTerminals: {},
      });
      const threadId = ThreadId.make("thread-acp-id-only-permission");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-id-only-permission"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const turnFiber = yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        )
        .pipe(Effect.forkScoped);
      if (requestPermission === undefined || createTerminal === undefined) {
        return yield* Effect.die("ACP runtime must register permission and terminal handlers");
      }
      yield* runtime.events.pipe(
        Stream.filter(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "tracked-tool-call",
        ),
        Stream.runHead,
      );

      const permissionFiber = yield* requestPermission(
        {
          sessionId: "mock-session-1",
          toolCall: {
            toolCallId: "tracked-tool-call",
            ...("requestKind" in testCase ? { kind: testCase.requestKind } : {}),
          },
          options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        },
        { requestId: "id-only-permission-request", method: "session/request_permission" },
      ).pipe(Effect.forkScoped);
      const approvalEvent = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "approval_request",
          ),
          Stream.runHead,
        ),
      );
      if (
        approvalEvent.type !== "turn_item.updated" ||
        approvalEvent.turnItem.type !== "approval_request" ||
        approvalEvent.turnItem.providerTurnId === null
      ) {
        return yield* Effect.die("Expected an ACP approval request");
      }
      const approval = approvalEvent.turnItem;
      const providerTurnId = approvalEvent.turnItem.providerTurnId;
      const responseFiber = yield* runtime
        .respondToRuntimeRequest({ requestId: approval.requestId, decision: "accept" })
        .pipe(Effect.forkScoped);
      assert.equal((yield* Fiber.join(permissionFiber)).outcome.outcome, "selected");
      if (runtimeInput?.onOutgoingResponse === undefined) {
        return yield* Effect.die("ACP runtime must expose native response acknowledgements");
      }
      yield* runtimeInput.onOutgoingResponse("id-only-permission-request");
      yield* Fiber.join(responseFiber);

      const terminalExit = yield* createTerminal(
        {
          sessionId: "mock-session-1",
          command: process.execPath,
          args: ["-e", ""],
        },
        { requestId: "id-only-permission-terminal", method: "terminal/create" },
      ).pipe(Effect.exit);
      assert.deepEqual(
        {
          prompt: approval.prompt,
          requestKind: approval.requestKind,
          terminalCreated: Exit.isSuccess(terminalExit),
        },
        { prompt: "git status", requestKind: "command", terminalCreated: granted },
      );

      yield* runtime.interruptTurn({ providerThread, providerTurnId });
      yield* Fiber.join(turnFiber);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      label: "answers Always allow with the agent's allow-always option",
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "allow-always", name: "Always allow", kind: "allow_always" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
      optionId: "allow-always",
    },
    {
      label: "answers Always allow with allow-once when the agent offers no allow-always option",
      options: [
        { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
      optionId: "allow-once",
    },
  ] as const)("$label", ({ options, optionId }) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
      let runtimeInput: AcpAdapterV2RuntimeInput | undefined;
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
        wrapRuntime: (runtime) => ({
          ...runtime,
          handleRequestPermission: (handler) =>
            Effect.sync(() => {
              requestPermission = handler;
            }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
        }),
      });
      const instanceId = ProviderInstanceId.make("acp-test-always-allow");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          interruptPromptOnCancel: true,
          makeRuntime: (input) =>
            Effect.sync(() => {
              runtimeInput = input;
            }).pipe(Effect.andThen(makeRuntime(input))),
        },
        selfInvocation,
        clientTerminals: {},
      });
      const threadId = ThreadId.make("thread-acp-always-allow");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-always-allow"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const turnFiber = yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        )
        .pipe(Effect.forkScoped);
      if (requestPermission === undefined) {
        return yield* Effect.die("ACP runtime must register a permission handler");
      }

      const permissionFiber = yield* requestPermission(
        {
          sessionId: "mock-session-1",
          toolCall: { toolCallId: "always-allow-tool", title: "Run tests", kind: "execute" },
          options,
        },
        { requestId: "always-allow-request", method: "session/request_permission" },
      ).pipe(Effect.forkScoped);
      const pending = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (
        pending.type !== "runtime_request.updated" ||
        pending.runtimeRequest.providerTurnId === null
      ) {
        return yield* Effect.die("Expected an ACP approval request");
      }
      const responseFiber = yield* runtime
        .respondToRuntimeRequest({
          requestId: pending.runtimeRequest.id,
          decision: "acceptForSession",
        })
        .pipe(Effect.forkScoped);
      const { outcome } = yield* Fiber.join(permissionFiber);
      if (runtimeInput?.onOutgoingResponse === undefined) {
        return yield* Effect.die("ACP runtime must expose native response acknowledgements");
      }
      yield* runtimeInput.onOutgoingResponse("always-allow-request");
      yield* Fiber.join(responseFiber);

      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: pending.runtimeRequest.providerTurnId,
      });
      yield* Fiber.join(turnFiber);
      assert.deepEqual(outcome, { outcome: "selected", optionId });
    }).pipe(Effect.provide(layerTest)),
  );

  const startAutoAcceptEditsTurn = Effect.fn(function* (
    name: string,
    agentEnvironment?: (folders: {
      readonly workspace: string;
      readonly elsewhere: string;
    }) => Readonly<Record<string, string>>,
  ) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-acp-edit-cwd-" });
    const elsewhere = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-acp-edit-out-" });
    type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
    let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
    let sessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
    let runtimeInput: AcpAdapterV2RuntimeInput | undefined;
    const makeRuntime = makeMockRuntime({
      childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
      mockAgentPath: yield* bundledMockAgentPath,
      environment: {
        T3_ACP_HANG_PROMPT_FOREVER: "1",
        ...agentEnvironment?.({ workspace, elsewhere }),
      },
      wrapRuntime: (runtime) => ({
        ...runtime,
        handleRequestPermission: (handler) =>
          Effect.sync(() => {
            requestPermission = handler;
          }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
        handleSessionUpdate: (handler) =>
          Effect.sync(() => {
            sessionUpdate = handler;
          }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
      }),
    });
    const instanceId = ProviderInstanceId.make(`acp-test-${name}`);
    const adapter = yield* makeAcpAdapterV2({
      instanceId,
      flavor: {
        driver: ACP_TEST_DRIVER,
        capabilities: AcpProviderCapabilitiesV2,
        interruptPromptOnCancel: true,
        makeRuntime: (input) =>
          Effect.sync(() => {
            runtimeInput = input;
          }).pipe(Effect.andThen(makeRuntime(input))),
      },
      selfInvocation: yield* resolveSelfInvocation(),
      clientTerminals: {},
    });
    const threadId = ThreadId.make(`thread-acp-${name}`);
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "auto-accept-edits",
      interactionMode: "default",
      cwd: workspace,
    });
    const modelSelection = { instanceId, model: "default" } as const;
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make(`provider-session-acp-${name}`),
      modelSelection,
      runtimePolicy,
    });
    const providerThread = yield* runtime.ensureThread({
      threadId,
      modelSelection,
      runtimePolicy,
    });
    const turnFiber = yield* runtime
      .startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      )
      .pipe(Effect.forkScoped);
    const acknowledge = runtimeInput?.onOutgoingResponse;
    if (
      requestPermission === undefined ||
      sessionUpdate === undefined ||
      acknowledge === undefined
    ) {
      return yield* Effect.die("ACP runtime must register its handlers");
    }
    const handleRequestPermission = requestPermission;
    const options = [
      { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
      { optionId: "reject-once", name: "Reject", kind: "reject_once" },
    ] as const;
    /** Sends an edit permission request and returns the fiber waiting on its answer. */
    const requestEdit = (
      toolCallId: string,
      request: { readonly sessionId?: string; readonly target?: string } = {},
    ) =>
      handleRequestPermission(
        {
          sessionId: request.sessionId ?? "mock-session-1",
          toolCall: {
            toolCallId,
            title: "Edit file",
            kind: "edit",
            ...(request.target === undefined ? {} : { locations: [{ path: request.target }] }),
          },
          options,
        },
        { requestId: `${toolCallId}-request`, method: "session/request_permission" },
      ).pipe(Effect.forkScoped);
    /** Declines the approval the adapter raised and ends the turn. */
    const declinePendingAndStop = Effect.fn(function* (
      requestId: string,
      fiber: Effect.Success<ReturnType<typeof requestEdit>>,
    ) {
      const pending = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (
        pending.type !== "runtime_request.updated" ||
        pending.runtimeRequest.providerTurnId === null
      ) {
        return yield* Effect.die("Expected an ACP approval request");
      }
      const responseFiber = yield* runtime
        .respondToRuntimeRequest({ requestId: pending.runtimeRequest.id, decision: "decline" })
        .pipe(Effect.forkScoped);
      const response = yield* Fiber.join(fiber);
      yield* acknowledge(requestId);
      yield* Fiber.join(responseFiber);
      assert.deepEqual(response.outcome, { outcome: "selected", optionId: "reject-once" });
      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: pending.runtimeRequest.providerTurnId,
      });
      yield* Fiber.join(turnFiber);
    });
    return {
      path,
      workspace,
      elsewhere,
      sessionUpdate,
      acknowledge,
      requestEdit,
      declinePendingAndStop,
      runtime,
      providerThread,
      turnFiber,
    };
  });

  it.effect("auto-accepts an edit inside the thread's folder and asks about one outside it", () =>
    Effect.gen(function* () {
      const turn = yield* startAutoAcceptEditsTurn("edit-folder");
      const inside = yield* turn
        .requestEdit("edit-inside", { target: turn.path.join(turn.workspace, "src", "a.ts") })
        .pipe(Effect.flatMap(Fiber.join));
      yield* turn.acknowledge("edit-inside-request");
      assert.deepEqual(inside.outcome, { outcome: "selected", optionId: "allow-once" });

      const outsideFiber = yield* turn.requestEdit("edit-outside", {
        target: turn.path.join(turn.elsewhere, "b.ts"),
      });
      yield* turn.declinePendingAndStop("edit-outside-request", outsideFiber);
    }).pipe(Effect.provide(layerTest)),
  );

  const editNamedByIdAsks = (
    name: string,
    updates: (turn: {
      readonly inside: string;
      readonly outside: string;
    }) => ReadonlyArray<Record<string, unknown>>,
  ) =>
    Effect.gen(function* () {
      const turn = yield* startAutoAcceptEditsTurn(name);
      const inside = turn.path.join(turn.workspace, "src", "a.ts");
      // The first request waits for the turn, so the tool call below lands in it.
      const first = yield* turn
        .requestEdit("edit-first", { target: inside })
        .pipe(Effect.flatMap(Fiber.join));
      yield* turn.acknowledge("edit-first-request");
      assert.deepEqual(first.outcome, { outcome: "selected", optionId: "allow-once" });
      for (const update of updates({ inside, outside: turn.path.join(turn.elsewhere, "b.ts") })) {
        yield* turn.sessionUpdate({
          sessionId: "mock-session-1",
          update: { toolCallId: "edit-tracked", ...update },
        } as EffectAcpSchema.SessionNotification);
      }
      const fiber = yield* turn.requestEdit("edit-tracked");
      yield* turn.declinePendingAndStop("edit-tracked-request", fiber);
    }).pipe(Effect.provide(layerTest));

  it.effect(
    "asks about an edit named by id whose tool call named another folder before an update",
    () =>
      editNamedByIdAsks("edit-replaced-path", ({ inside, outside }) => [
        {
          sessionUpdate: "tool_call",
          title: "Edit file",
          kind: "edit",
          status: "pending",
          locations: [{ path: outside }],
        },
        { sessionUpdate: "tool_call_update", locations: [{ path: inside }] },
      ]),
  );

  it.effect("asks about an edit named by id whose content chunk changes another folder", () =>
    editNamedByIdAsks("edit-chunk-path", ({ inside, outside }) => [
      {
        sessionUpdate: "tool_call",
        title: "Edit file",
        kind: "edit",
        status: "pending",
        locations: [{ path: inside }],
      },
      {
        sessionUpdate: "tool_call_content_chunk",
        content: { type: "diff", changes: [{ operation: "modify", path: outside }] },
      },
    ]),
  );

  it.effect("auto-accepts an edit named by id whose updates from the agent were all read", () =>
    Effect.gen(function* () {
      const turn = yield* startAutoAcceptEditsTurn("edit-read-updates", ({ workspace }) => ({
        T3_ACP_EMIT_EDIT_UPDATES_THEN_REQUEST: JSON.stringify([
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "edit-tracked",
            title: "Edit file",
            kind: "edit",
            status: "pending",
            locations: [{ path: `${workspace}/src/a.ts` }],
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "edit-tracked",
            locations: [{ path: `${workspace}/src/a.ts`, line: 3 }],
          },
        ]),
      }));
      const answerOrRequest = Option.getOrThrow(
        yield* turn.runtime.events.pipe(
          Stream.filter(
            (event) =>
              (event.type === "runtime_request.updated" &&
                event.runtimeRequest.status === "pending") ||
              (event.type === "turn_item.updated" &&
                event.turnItem.nativeItemRef?.nativeId?.includes("edit-answered:") === true),
          ),
          Stream.runHead,
        ),
      );
      if (
        answerOrRequest.type !== "turn_item.updated" ||
        answerOrRequest.turnItem.providerTurnId === null
      ) {
        return assert.fail("The edit became an approval request");
      }
      assert.include(answerOrRequest.turnItem.nativeItemRef?.nativeId, "edit-answered:allow");
      yield* turn.runtime.interruptTurn({
        providerThread: turn.providerThread,
        providerTurnId: answerOrRequest.turnItem.providerTurnId,
      });
      yield* Fiber.join(turn.turnFiber);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      update: "one location is not a path",
      later: (inside: string) => ({
        sessionUpdate: "tool_call_update",
        toolCallId: "edit-tracked",
        locations: [{ path: inside }, { path: 7 }],
      }),
    },
  ])(
    "asks about an edit named by id after an update the agent sent could not be read: $update",
    ({ later }) =>
      Effect.gen(function* () {
        // The agent process writes these to its output, so they pass through protocol decoding.
        const turn = yield* startAutoAcceptEditsTurn("edit-unread-update", ({ workspace }) => {
          const inside = `${workspace}/src/a.ts`;
          return {
            T3_ACP_EMIT_EDIT_UPDATES_THEN_REQUEST: JSON.stringify([
              {
                sessionUpdate: "tool_call_update",
                toolCallId: "edit-tracked",
                title: "Edit file",
                kind: "edit",
                status: "pending",
                locations: [{ path: inside }],
              },
              later(inside),
            ]),
          };
        });
        const answerOrRequest = Option.getOrThrow(
          yield* turn.runtime.events.pipe(
            Stream.filter(
              (event) =>
                (event.type === "runtime_request.updated" &&
                  event.runtimeRequest.status === "pending") ||
                (event.type === "turn_item.updated" &&
                  event.turnItem.nativeItemRef?.nativeId?.includes("edit-answered:") === true),
            ),
            Stream.runHead,
          ),
        );
        if (
          answerOrRequest.type !== "runtime_request.updated" ||
          answerOrRequest.runtimeRequest.providerTurnId === null
        ) {
          return assert.fail("The edit was answered without an approval request");
        }
        yield* turn.runtime.respondToRuntimeRequest({
          requestId: answerOrRequest.runtimeRequest.id,
          decision: "decline",
        });
        yield* turn.runtime.interruptTurn({
          providerThread: turn.providerThread,
          providerTurnId: answerOrRequest.runtimeRequest.providerTurnId,
        });
        yield* Fiber.join(turn.turnFiber);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("replaces the ACP session and clears conversation state on rollback", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const instanceId = ProviderInstanceId.make("acp-test-rollback-session");
      const rollbackThreadId = ThreadId.make("thread-acp-rollback-session-target");
      yield* (yield* McpProviderSessions.McpProviderSessions).set({
        environmentId: EnvironmentId.make("environment-acp-rollback-session-target"),
        threadId: rollbackThreadId,
        providerSessionId: "mcp-session-acp-rollback-session-target",
        providerInstanceId: instanceId,
        endpoint: "http://127.0.0.1:43124/mcp",
        authorizationHeader: "Bearer rollback-target-token",
        browserToolsAvailable: false,
      });
      const runtimeInputs: Array<AcpAdapterV2RuntimeInput> = [];
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const nativeRuntimes: Array<AcpSessionRuntime.AcpSessionRuntime["Service"]> = [];
      let sessionEventCount = 0;
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        protocolEvents,
        environment: { T3_ACP_PROMPT_DELAY_MS: "100" },
        wrapRuntime: (nativeRuntime) => {
          nativeRuntimes.push(nativeRuntime);
          return nativeRuntime;
        },
      });
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: (runtimeInput) =>
            Effect.sync(() => runtimeInputs.push(runtimeInput)).pipe(
              Effect.andThen(makeRuntime(runtimeInput)),
            ),
          onSessionEvent: () =>
            Effect.sync(() => {
              sessionEventCount += 1;
            }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-rollback-session");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-rollback-session"),
        modelSelection,
        runtimePolicy,
      });
      assert.isTrue(runtime.providerSession.capabilities.threads.canRollbackThread);
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const firstSessionId = providerThread.nativeThreadRef?.nativeId;
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const activeRollback = yield* runtime
        .rollbackThread({
          providerThread,
          providerThreadTurns: [],
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("checkpoint-acp-active-rollback"),
            appRunOrdinal: 0,
          },
        })
        .pipe(Effect.result);
      assert.equal(activeRollback._tag, "Failure");
      if (activeRollback._tag === "Failure") {
        assert.include(String(activeRollback.failure.cause), "while turn");
      }
      const firstProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, `${firstSessionId}:turn:1`),
      });
      while (true) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) break;
      }
      const rolledBack = yield* runtime.rollbackThread({
        providerThread: { ...providerThread, appThreadId: rollbackThreadId },
        providerThreadTurns: [],
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("checkpoint-acp-rollback-session"),
          appRunOrdinal: 0,
        },
      });
      assert.isString(rolledBack.providerThread.nativeThreadRef?.nativeId);
      assert.equal(
        runtimeInputs[1]?.processEnvironment?.T3_ACP_MCP_AUTHORIZATION,
        "Bearer rollback-target-token",
      );
      assert.equal(
        runtimeInputs[1]?.processEnvironment?.T3CODE_THREAD_ID,
        "thread-acp-rollback-session-target",
      );
      const replacementMcpServer = runtimeInputs[1]?.mcpServers[0];
      const replacementMcpEnvironment =
        replacementMcpServer !== undefined &&
        "env" in replacementMcpServer &&
        Array.isArray(replacementMcpServer.env)
          ? replacementMcpServer.env
          : undefined;
      assert.equal(
        replacementMcpEnvironment?.find((variable) => variable.name === "T3_ACP_MCP_AUTHORIZATION")
          ?.value,
        "Bearer rollback-target-token",
      );
      const snapshotAfterRollback = yield* runtime.readThreadSnapshot({
        providerThread: rolledBack.providerThread,
      });
      assert.deepEqual(snapshotAfterRollback.messages, []);
      const sessionEventsBeforeSecondTurn = sessionEventCount;

      yield* runtime.startTurn(
        makeTurnInput({
          threadId: rollbackThreadId,
          providerThread: rolledBack.providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 2,
        }),
      );
      const secondProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(
          instanceId,
          `${rolledBack.providerThread.nativeThreadRef?.nativeId}:turn:2`,
        ),
      });
      let secondStatus: string | null = null;
      while (secondStatus === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === secondProviderTurnId) {
          secondStatus = event.status;
        }
      }
      assert.equal(secondStatus, "completed");
      yield* nativeRuntimes[1]!.drainEvents;
      assert.isAbove(sessionEventCount, sessionEventsBeforeSecondTurn);
      const prompts = Array.from(yield* Queue.takeAll(protocolEvents))
        .filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
        )
        .map(rawProtocolPromptTextBlocks);
      assert.lengthOf(prompts, 2);
      // The mock agent reuses its session id, so only the rollback reset resends these notes.
      assert.include(prompts[1]?.at(-1)?.text ?? "", "<runtime_info>");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("closes the ACP runtime when the agent never answers session/close", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        protocolEvents,
        environment: { T3_ACP_HANG_CLOSE_SESSION: "1" },
      });
      let runtimeClosed = false;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: (runtimeInput) =>
            Effect.addFinalizer(() =>
              Effect.sync(() => {
                runtimeClosed = true;
              }),
            ).pipe(Effect.andThen(makeRuntime(runtimeInput))),
        },
        selfInvocation,
      });
      const sessionScope = yield* Scope.make();
      yield* adapter
        .openSession({
          threadId: ThreadId.make("thread-acp-unanswered-close"),
          providerSessionId: ProviderSessionId.make("provider-session-acp-unanswered-close"),
          modelSelection: { instanceId, model: "default" },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          }),
        })
        .pipe(Effect.provideService(Scope.Scope, sessionScope));
      const closing = yield* Scope.close(sessionScope, Exit.void).pipe(Effect.forkDetach);
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) => event.direction === "outgoing" && rawProtocolMethod(event) === "session/close",
        ),
        Stream.runHead,
      );
      yield* TestClock.adjust("10 seconds");
      const closed = yield* Fiber.await(closing).pipe(
        Effect.timeoutOption("5 seconds"),
        TestClock.withLive,
      );
      assert.isTrue(Option.isSome(closed));
      assert.isTrue(runtimeClosed);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("terminalizes an empty successful foreground Bash tool when the turn completes", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: (runtimeOrdinal) =>
              runtimeOrdinal === 1 ? { T3_ACP_EMIT_EMPTY_SUCCESSFUL_BASH_THEN_HANG: "1" } : {},
            ownDetachedProcessGroup: true,
            processGroupTerminationGrace: 0,
            protocolEvents,
          }),
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-empty-successful-bash");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-empty-successful-bash"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
      );

      const statuses: string[] = [];
      let runningStartedAt: DateTime.Utc | null = null;
      let completedStartedAt: DateTime.Utc | null = null;
      let completedAt: DateTime.Utc | null = null;
      let completedInput: string | null = null;
      let completedOutput: string | null | undefined;
      let completedExitCode: number | null | undefined;
      let runningProjectedExitCode: number | undefined = undefined;
      let terminal = false;
      while (!terminal) {
        const event = yield* Queue.take(events);
        if (
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "tool-call-empty-success-1"
        ) {
          statuses.push(event.turnItem.status);
          if (event.turnItem.status === "running") {
            runningStartedAt ??= event.turnItem.startedAt;
            if (event.turnItem.type === "command_execution") {
              runningProjectedExitCode = event.turnItem.exitCode;
            }
          }
          if (event.turnItem.status === "completed") {
            completedStartedAt = event.turnItem.startedAt;
            completedAt = event.turnItem.completedAt;
            if (event.turnItem.type === "command_execution") {
              completedInput = event.turnItem.input;
              completedOutput = event.turnItem.output;
              completedExitCode = event.turnItem.exitCode;
            }
          }
        }
        if (event.type === "turn.terminal") terminal = true;
      }

      assert.deepEqual(statuses, ["running", "completed"]);
      assert.deepEqual(completedStartedAt, runningStartedAt);
      assert.isNotNull(completedAt);
      assert.equal(completedInput, "true");
      assert.equal(completedOutput, undefined);
      assert.equal(
        runningProjectedExitCode,
        undefined,
        "mid-stream exit_code must not project until the tool is terminal",
      );
      assert.equal(completedExitCode, 0);

      yield* Queue.takeAll(protocolEvents);
      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 2 }),
        )
        .pipe(Effect.forkScoped);
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
        ),
        Stream.runHead,
      );
      const secondProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
      });
      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId: secondProviderTurnId,
        requestRuntimeRestart: true,
      });
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 3 }),
      );
      const loadAfterRestart = yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/resume",
        ),
        Stream.runHead,
      );
      assert.isTrue(Option.isSome(loadAfterRestart));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("drains native ACP cancellation before admitting the next prompt", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const native: { current?: AcpSessionRuntime.AcpSessionRuntime["Service"] } = {};
      const instanceId = ProviderInstanceId.make("acp-native-cancel");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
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
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            environment: { T3_ACP_COMPLETE_FIRST_PROMPT_ON_CANCEL: "1" },
            protocolEvents,
            cancelBehavior: "wait-for-prompt",
            wrapRuntime: (runtime) => {
              native.current = runtime;
              return runtime;
            },
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-native-cancel");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("session-acp-native-cancel"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
      );
      const started = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId === "native-cancel-tool",
          ),
          Stream.runHead,
        ),
      );
      if (
        started.type !== "turn_item.updated" ||
        started.turnItem.providerTurnId === null ||
        native.current === undefined
      ) {
        return yield* Effect.die("Expected the native cancellable command");
      }
      const providerTurnId = started.turnItem.providerTurnId;
      const interrupt = yield* runtime
        .interruptTurn({ providerThread, providerTurnId })
        .pipe(Effect.forkScoped);
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "incoming" &&
            typeof event.payload === "string" &&
            event.payload.includes("native-cancel-received"),
        ),
        Stream.runHead,
      );
      yield* native.current.request("_test/finish-cancel", {});
      yield* Fiber.join(interrupt);
      const untilTerminal = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil(
            (event) => event.type === "turn.terminal" && event.providerTurnId === providerTurnId,
          ),
          Stream.runCollect,
        ),
      );
      const terminal = untilTerminal.at(-1);
      assert.equal(terminal?.type === "turn.terminal" && terminal.status, "interrupted");
      // The agent fails the command Stop cut off, then updates its output.
      const command = untilTerminal
        .flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "native-cancel-tool"
            ? [event.turnItem]
            : [],
        )
        .at(-1);
      const unseenCommand = untilTerminal
        .flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "native-unseen-cancel-tool"
            ? [event.turnItem]
            : [],
        )
        .at(-1);
      assert.equal(unseenCommand?.status, "interrupted");
      assert.equal(command?.status, "interrupted");
      assert.include(command?.type === "command_execution" ? command.output : "", "exit 130");
      const failure = untilTerminal
        .flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "native-failed-tool"
            ? [event.turnItem]
            : [],
        )
        .at(-1);
      assert.equal(failure?.status, "failed");
      const subagent = untilTerminal
        .flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "subagent"
            ? [event.turnItem]
            : [],
        )
        .at(-1);
      assert.equal(subagent?.status, "failed");
      assert.include(
        failure?.type === "command_execution" ? failure.output : "",
        "Permission denied",
      );
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 2 }),
      );
      const nextTerminal = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) => event.type === "turn.terminal" && event.providerTurnId !== providerTurnId,
          ),
          Stream.runHead,
        ),
      );
      assert.equal(nextTerminal.type === "turn.terminal" && nextTerminal.status, "completed");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("cancels pending permission requests while interrupting an ACP turn", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const releaseCancel = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_TOOL_CALLS: "1" },
            wrapCancel: (cancel) => Deferred.await(releaseCancel).pipe(Effect.andThen(cancel)),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-cancel-permission");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-cancel-permission"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
      );

      const pendingRequest = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (
        pendingRequest.type !== "runtime_request.updated" ||
        pendingRequest.runtimeRequest.providerTurnId === null
      ) {
        return yield* Effect.die("Expected a pending ACP permission request with a provider turn");
      }

      const interruptFiber = yield* runtime
        .interruptTurn({
          providerThread,
          providerTurnId: pendingRequest.runtimeRequest.providerTurnId,
        })
        .pipe(Effect.forkScoped);

      const cancelledRequest = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" &&
              event.runtimeRequest.id === pendingRequest.runtimeRequest.id &&
              event.runtimeRequest.status === "cancelled",
          ),
          Stream.runHead,
        ),
      );
      assert.equal(cancelledRequest.type, "runtime_request.updated");
      yield* Deferred.succeed(releaseCancel, undefined);
      yield* Fiber.join(interruptFiber);
      const terminal = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        ),
      );
      assert.equal(terminal.type, "turn.terminal");
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("asks form fields with their fixed choices and answers in the declared types", () =>
    Effect.gen(function* () {
      const { questions, response } = yield* runFormElicitation({
        name: "typed",
        requestedSchema: {
          type: "object",
          properties: {
            color: { type: "string", title: "Color", enum: ["red", "green"] },
            size: {
              type: "string",
              oneOf: [
                { const: "m", title: "Medium" },
                { const: "l", title: "Large" },
              ],
            },
            tags: { type: "array", items: { type: "string", enum: ["a", "b", "c"] } },
            areas: {
              type: "array",
              items: {
                anyOf: [
                  { const: "api", title: "API", description: "Server routes" },
                  { const: "ui", title: "Interface" },
                ],
              },
            },
            confirm: { type: "boolean" },
            count: { type: "integer" },
            ratio: { type: "number" },
            limit: { type: "integer" },
            note: { type: "string", enum: null },
          },
          required: ["color", "tags", "confirm", "count"],
        },
        answer: (asked) => {
          const byId = new Map(asked.map((question) => [question.id, question]));
          return {
            color: optionValues(byId.get("color"))?.[1],
            size: optionValues(byId.get("size"))?.[1],
            tags: ["c", "a", "unknown", "a"],
            areas: optionValues(byId.get("areas"))?.toReversed(),
            confirm: optionValues(byId.get("confirm"))?.[1],
            count: "3",
            ratio: " 0.5 ",
            // Not an integer: omitted, since the field is optional.
            limit: "3.7",
            note: "hi",
            extra: "not in the form",
          };
        },
      });
      assert.deepStrictEqual(
        questions?.map((question) => ({
          id: question.id,
          labels: question.options.map((option) => option.label),
          values: optionValues(question),
          multiSelect: question.multiSelect,
          allowCustomAnswer: question.allowCustomAnswer,
        })),
        [
          {
            id: "color",
            labels: ["red", "green"],
            values: ["red", "green"],
            multiSelect: undefined,
            allowCustomAnswer: false,
          },
          {
            id: "size",
            labels: ["Medium", "Large"],
            values: ["m", "l"],
            multiSelect: undefined,
            allowCustomAnswer: false,
          },
          {
            id: "tags",
            labels: ["a", "b", "c"],
            values: ["a", "b", "c"],
            multiSelect: true,
            allowCustomAnswer: false,
          },
          {
            id: "areas",
            labels: ["API", "Interface"],
            values: ["api", "ui"],
            multiSelect: true,
            allowCustomAnswer: false,
          },
          {
            id: "confirm",
            labels: ["true", "false"],
            values: ["true", "false"],
            multiSelect: undefined,
            allowCustomAnswer: false,
          },
          ...["count", "ratio", "limit", "note"].map((id) => ({
            id,
            labels: [],
            values: [],
            multiSelect: undefined,
            allowCustomAnswer: undefined,
          })),
        ],
      );
      assert.deepStrictEqual(response, {
        action: "accept",
        content: {
          color: "green",
          size: "l",
          tags: ["c", "a"],
          areas: ["ui", "api"],
          confirm: false,
          count: 3,
          ratio: 0.5,
          note: "hi",
        },
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("cancels a form whose required answer does not fit, or that is dismissed", () =>
    Effect.gen(function* () {
      const requestedSchema = {
        type: "object",
        properties: { count: { type: "integer" }, note: { type: "string" } },
        required: ["count"],
      };
      const invalid = yield* runFormElicitation({
        name: "invalid-required",
        requestedSchema,
        answer: () => ({ count: "two", note: "hi" }),
      });
      assert.deepStrictEqual(invalid.response, { action: "cancel" });
      const dismissed = yield* runFormElicitation({
        name: "dismissed",
        requestedSchema,
        answer: () => undefined,
      });
      assert.deepStrictEqual(dismissed.response, { action: "cancel" });
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("declines a form with a field it cannot ask for, without asking", () =>
    Effect.gen(function* () {
      const { questions, response } = yield* runFormElicitation({
        name: "unsupported",
        requestedSchema: {
          type: "object",
          properties: {
            color: { type: "string", enum: ["red"] },
            files: { type: "array", items: { type: "_upload" } },
          },
        },
        answer: () => assert.fail("an unsupported form must not reach the user"),
      });
      assert.isUndefined(questions);
      assert.deepStrictEqual(response, { action: "decline" });
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("auto-approves tagged MCP elicitations under full-access policy", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const instanceId = ProviderInstanceId.make("acp-test-mcp-approval-elicitation");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_MCP_TOOL_APPROVAL_ELICITATION: "1" },
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-mcp-approval-elicitation");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-mcp-approval-elicitation"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const events = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      );

      assert.isFalse(events.some((event) => event.type === "runtime_request.updated"));
      assert.isTrue(events.some((event) => event.type === "turn.terminal"));
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("treats a second hard Stop as success when the turn is already gone", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          interruptPromptOnCancel: false,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            ownDetachedProcessGroup: true,
            processGroupTerminationGrace: 0,
            environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
            protocolEvents,
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-double-stop");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-double-stop"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime
        .startTurn(makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }))
        .pipe(Effect.forkScoped);
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
        ),
        Stream.runHead,
      );
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId,
        requestRuntimeRestart: true,
      });
      const second = yield* Effect.exit(
        runtime.interruptTurn({
          providerThread,
          providerTurnId,
          requestRuntimeRestart: true,
        }),
      );
      assert.isTrue(Exit.isSuccess(second), "duplicate hard Stop must be idempotent");
      let terminal: string | null = null;
      while (terminal === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
          terminal = event.status;
        }
      }
      assert.equal(terminal, "interrupted");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("session/load replay does not leave post-settle background work pending", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const instanceId = ProviderInstanceId.make("acp-test");
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          enablePostSettleContinuation: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            }),
          }),
        },
        continuationRequests: { offer: () => Effect.void },
      });
      const threadId = ThreadId.make("thread-acp-load-replay-background");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-load-replay-background"),
        modelSelection,
        runtimePolicy,
      });
      if (runtime.hasPendingBackgroundWork === undefined) {
        return yield* Effect.die("ACP runtime must expose hasPendingBackgroundWork.");
      }
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      assert.isFalse(yield* runtime.hasPendingBackgroundWork);
      assert.isDefined(sessionUpdateHandler, "session update handler must be wired");

      // A large session/load replays its tail after the session is active.
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        _meta: { isReplay: true },
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "old reply from history" },
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        _meta: { isReplay: true },
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "replayed-tool-1",
          title: "run_command",
          kind: "execute",
          status: "completed",
          rawInput: { command: "echo old" },
        },
      });
      yield* Effect.yieldNow;

      assert.isFalse(
        yield* runtime.hasPendingBackgroundWork,
        "replayed history must not pin background work",
      );
      const snapshot = yield* runtime.readThreadSnapshot({ providerThread });
      assert.deepEqual(
        snapshot.messages.map((message) => message.text),
        ["old reply from history"],
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    "eager completion before attach",
    "child completes during next turn baseline capture",
    "queued carried-over child output survives serialized user turn attach",
  ] as const)(
    "projects completed-root carryover eagerly and drain cannot resurrect it (%s)",
    (mode) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        const pauseEntered = yield* Deferred.make<void>();
        const pauseRelease = yield* Deferred.make<void>();
        const isBaselineCaptureRace = mode === "child completes during next turn baseline capture";
        const isQueuedChildOutputDuringAttach =
          mode === "queued carried-over child output survives serialized user turn attach";
        let watchCalls = 0;
        let promptCalls = 0;
        const instanceId = ProviderInstanceId.make("acp-test");
        const childSessionId = "019f44a6-4820-7402-925d-bc862ee711dd";
        let subagentPhase: "spawn" | "complete" = "spawn";
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            enablePostSettleContinuation: true,
            ...(isBaselineCaptureRace || isQueuedChildOutputDuringAttach
              ? {
                  watchPromptOutcome: () => {
                    const id = ++watchCalls;
                    if (isQueuedChildOutputDuringAttach && id >= 2 && id <= 4) {
                      return Effect.gen(function* () {
                        yield* sessionUpdateHandler!({
                          sessionId: "mock-session-1",
                          update: {
                            sessionUpdate: "agent_message_chunk",
                            content: { type: "text", text: `wake-opt-${id}` },
                          },
                        }).pipe(Effect.orDie);
                        return () => Effect.succeed("completed" as const);
                      });
                    }
                    if (isQueuedChildOutputDuringAttach && id === 5) {
                      // Inside serialized fallback (holding runtimeCallbackPermit), queue a
                      // carried-over child chunk while activeTurn is still null.
                      return Effect.gen(function* () {
                        yield* sessionUpdateHandler!({
                          sessionId: childSessionId,
                          update: {
                            sessionUpdate: "agent_message_chunk",
                            content: { type: "text", text: "CHILD_QUEUED_OUTPUT" },
                          },
                        }).pipe(Effect.forkDetach);
                        yield* Effect.yieldNow;
                        return () => Effect.succeed("completed" as const);
                      });
                    }
                    if (isBaselineCaptureRace && id === 2) {
                      return Deferred.succeed(pauseEntered, undefined).pipe(
                        Effect.andThen(Deferred.await(pauseRelease)),
                        Effect.as(() => Effect.succeed("completed" as const)),
                      );
                    }
                    return Effect.succeed(() => Effect.succeed("completed" as const));
                  },
                }
              : {}),
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId !== "tool-call-generic-1"
                ? undefined
                : subagentPhase === "spawn"
                  ? {
                      nativeTaskId: "task-generic-1",
                      prompt: "background subagent",
                      title: "background subagent",
                      model: null,
                      status: "running",
                      childSessionId,
                      result: null,
                    }
                  : {
                      nativeTaskId: "task-generic-1",
                      prompt: "",
                      title: null,
                      model: null,
                      status: "completed",
                      childSessionId,
                      result: "SUB_DONE",
                    },
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
              protocolEvents,
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                ...(isBaselineCaptureRace || isQueuedChildOutputDuringAttach
                  ? {
                      prompt: (payload, promptOptions) => {
                        promptCalls += 1;
                        if (promptCalls === 1) {
                          return runtime.prompt(payload, promptOptions);
                        }
                        return Effect.succeed({ stopReason: "end_turn" as const });
                      },
                    }
                  : {}),
              }),
            }),
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationRequests.push(request);
              }),
          },
        });
        const threadId = ThreadId.make(
          `thread-acp-completed-root-eager-carryover-${mode.replaceAll(" ", "-")}`,
        );
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            `provider-session-acp-completed-root-eager-carryover-${mode.replaceAll(" ", "-")}`,
          ),
          modelSelection,
          runtimePolicy,
        });
        if (runtime.hasPendingBackgroundWork === undefined) {
          return yield* Effect.die(
            "ACP runtime must expose hasPendingBackgroundWork when post-settle continuation is enabled.",
          );
        }
        const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
        );
        yield* Stream.fromQueue(protocolEvents).pipe(
          Stream.filter(
            (event) =>
              event.direction === "incoming" &&
              event.stage === "raw" &&
              typeof event.payload === "string" &&
              event.payload.includes('"stopReason"'),
          ),
          Stream.runHead,
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* TestClock.adjust("1 second");

        const firstProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        let firstTerminalStatus: string | null = null;
        while (firstTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
            firstTerminalStatus = event.status;
          }
        }
        assert.equal(firstTerminalStatus, "completed");
        assert.isTrue(yield* hasPendingBackgroundWork);
        assert.isDefined(sessionUpdateHandler, "session update handler must be wired");

        if (isQueuedChildOutputDuringAttach) {
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 2,
            }),
          );
          const turn2Id = idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
          });
          const turn2Events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
          while (true) {
            const event = yield* Queue.take(events);
            turn2Events.push(event);
            if (event.type === "turn.terminal" && event.providerTurnId === turn2Id) {
              assert.equal(event.status, "completed");
              break;
            }
          }
          assert.isTrue(
            turn2Events.some(
              (event) =>
                event.type === "message.updated" &&
                event.message.role === "assistant" &&
                event.message.text.includes("CHILD_QUEUED_OUTPUT"),
            ),
            "carried-over child assistant chunk queued during user turn attachment must be delivered",
          );
          return;
        }
        if (isBaselineCaptureRace) {
          // Start Turn 2 and complete the carried-over subagent while Turn 2's baseline read is in flight.
          const turn2Fiber = yield* runtime
            .startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                now: yield* DateTime.now,
                ordinal: 2,
              }),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(pauseEntered);
          subagentPhase = "complete";
          yield* sessionUpdateHandler!({
            sessionId: childSessionId,
            update: {
              sessionUpdate: "tool_call_update" as const,
              toolCallId: "tool-call-generic-1",
              title: "background subagent",
              kind: "other" as const,
              status: "completed" as const,
              rawOutput: { content: "SUB_DONE" },
            },
          });
          yield* Deferred.succeed(pauseRelease, undefined);
          yield* Fiber.join(turn2Fiber);
          const turn2Id = idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
          });
          const turn2Events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
          while (true) {
            const event = yield* Queue.take(events);
            turn2Events.push(event);
            if (event.type === "turn.terminal" && event.providerTurnId === turn2Id) {
              assert.equal(event.status, "completed");
              break;
            }
          }
          assert.isTrue(
            turn2Events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "subagent" &&
                event.turnItem.status === "completed",
            ),
            "carryover completion arriving during async baseline capture must still match its owner",
          );
          assert.isFalse(yield* hasPendingBackgroundWork);
          return;
        }

        // Grok reports spawn ACKs as completed tools with running subagents and non-empty prompts.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool-call-generic-1",
            title: "spawn_subagent",
            kind: "other",
            status: "completed",
            rawInput: {
              description: "background subagent",
              prompt: "background subagent",
              subagent_type: "general-purpose",
            },
            rawOutput: {
              type: "Text",
              text: [
                "Subagent started in background.",
                `subagent_id: ${childSessionId}`,
                "type: general-purpose",
                "description: background subagent",
                "",
                `Use get_command_or_subagent_output with task_ids=["${childSessionId}"] and timeout_ms to wait for results.`,
              ].join("\n"),
            },
          },
        });

        subagentPhase = "complete";
        yield* sessionUpdateHandler!({
          sessionId: childSessionId,
          update: {
            sessionUpdate: "tool_call_update" as const,
            toolCallId: "tool-call-generic-1",
            title: "background subagent",
            kind: "other" as const,
            status: "completed" as const,
            rawOutput: { content: "SUB_DONE" },
          },
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        let eagerCompletedUpdates = 0;
        let eagerRunningUpdates = 0;
        let polled = yield* Queue.poll(events);
        while (Option.isSome(polled)) {
          const event = polled.value;
          if (event.type === "turn_item.updated" && event.turnItem.type === "subagent") {
            if (event.turnItem.status === "completed") eagerCompletedUpdates += 1;
            if (event.turnItem.status === "running") eagerRunningUpdates += 1;
          }
          polled = yield* Queue.poll(events);
        }
        assert.equal(eagerCompletedUpdates, 1, "completed root must project before any attach");
        assert.equal(eagerRunningUpdates, 0);
        assert.lengthOf(continuationRequests, 1);
        assert.isTrue(yield* hasPendingBackgroundWork, "buffered spawn ACK still requires a drain");

        const continuationNow = yield* DateTime.now;
        const continuationInput = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: continuationNow,
          ordinal: 2,
          messageCreatedBy: "agent",
          messageCreationSource: "provider",
          messageText: "Background task completed.",
        });
        yield* runtime.startTurn(continuationInput);
        yield* Effect.yieldNow;
        let replayedLineages = 0;
        let replayedSubagentUpdates = 0;
        let replayedTurnItems = 0;
        polled = yield* Queue.poll(events);
        while (Option.isSome(polled)) {
          const event = polled.value;
          if (event.type === "app_thread.created") {
            replayedLineages += 1;
          }
          if (
            event.type === "subagent.updated" &&
            event.subagent.runId === continuationInput.runId
          ) {
            replayedSubagentUpdates += 1;
          }
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.runId === continuationInput.runId
          ) {
            replayedTurnItems += 1;
          }
          polled = yield* Queue.poll(events);
        }
        assert.equal(replayedLineages, 0, "buffered spawn ACK must not create a second lineage");
        assert.equal(
          replayedSubagentUpdates,
          0,
          "buffered spawn ACK must not re-open the terminal subagent",
        );
        assert.equal(
          replayedTurnItems,
          0,
          "buffered spawn ACK must not create a continuation-owned turn item",
        );
        assert.isFalse(yield* hasPendingBackgroundWork);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "preserveRuntimeOnSettledInterrupt keeps the process alive and carries subagents through a settled steering interrupt",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const instanceId = ProviderInstanceId.make("acp-test");
        let subagentPhase: "spawn" | "complete" = "spawn";
        let cancelCalled = false;
        let runtimeOrdinalSeen = 0;
        const promptSettled = yield* Deferred.make<void>();
        const adapter = yield* makeAcpAdapterV2({
          testHooks: {
            afterPromptSettledWithBackgroundWork: () =>
              Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
          },
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            deferFinalizeForBackgroundWork: true,
            restartRuntimeAfterInterrupt: true,
            restartRuntimeOnEveryInterrupt: true,
            terminateRuntimeProcessGroupOnInterrupt: true,
            preserveRuntimeOnSettledInterrupt: true,
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId !== "tool-call-generic-1"
                ? undefined
                : subagentPhase === "spawn"
                  ? {
                      nativeTaskId: "task-generic-1",
                      prompt: "background subagent",
                      title: "background subagent",
                      model: null,
                      status: "running",
                      childSessionId: null,
                      result: null,
                    }
                  : {
                      nativeTaskId: "task-generic-1",
                      prompt: "",
                      title: null,
                      model: null,
                      status: "completed",
                      childSessionId: null,
                      result: "SUB_DONE",
                    },
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: (runtimeOrdinal) => {
                runtimeOrdinalSeen = Math.max(runtimeOrdinalSeen, runtimeOrdinal);
                return { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" };
              },
              wrapCancel: (cancel) =>
                Effect.sync(() => {
                  cancelCalled = true;
                }).pipe(Effect.andThen(cancel)),
            }),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-acp-settled-soft-steer");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-settled-soft-steer"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
        );
        yield* Deferred.await(promptSettled);

        const firstProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        yield* runtime.interruptTurn({ providerThread, providerTurnId: firstProviderTurnId });
        assert.isFalse(
          cancelCalled,
          "settled soft steer must not send session/cancel (the real Grok CLI kills background subagents on cancel)",
        );

        let subagentTurnItemId: string | null = null;
        let firstTerminalStatus: string | null = null;
        while (firstTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn_item.updated" && event.turnItem.type === "subagent") {
            subagentTurnItemId = event.turnItem.id;
          }
          if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
            firstTerminalStatus = event.status;
          }
        }
        assert.equal(firstTerminalStatus, "interrupted");
        assert.notEqual(subagentTurnItemId, null);

        subagentPhase = "complete";
        const secondNow = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: secondNow,
            ordinal: 2,
          }),
        );
        const secondProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        });
        let carriedItemStatus: string | null = null;
        let secondTerminalStatus: string | null = null;
        while (secondTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.id === subagentTurnItemId
          ) {
            carriedItemStatus = event.turnItem.status;
          }
          if (event.type === "turn.terminal" && event.providerTurnId === secondProviderTurnId) {
            secondTerminalStatus = event.status;
          }
        }
        assert.equal(carriedItemStatus, "completed");
        assert.equal(secondTerminalStatus, "completed");
        assert.equal(
          runtimeOrdinalSeen,
          1,
          "settled soft steer must not respawn the ACP runtime process",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.live("preserveRuntimeOnSettledInterrupt does not soften a mid-prompt steering interrupt", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          restartRuntimeAfterInterrupt: true,
          restartRuntimeOnEveryInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          preserveRuntimeOnSettledInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
            protocolEvents,
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-unsettled-steer-stays-hard");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          "provider-session-acp-unsettled-steer-stays-hard",
        ),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
        )
        .pipe(Effect.forkScoped);
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
        ),
        Stream.runHead,
      );
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      const interruptExit = yield* runtime
        .interruptTurn({ providerThread, providerTurnId })
        .pipe(Effect.exit);
      if (Exit.isSuccess(interruptExit)) {
        assert.fail("mid-prompt steering interrupt must still take the hard teardown path");
      }
      assert.include(Cause.pretty(interruptExit.cause), "session is poisoned");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps a buffered continuation current when a user turn starts before dispatch", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      const userPromptStarted = yield* Deferred.make<void>();
      const releaseUserPrompt = yield* Deferred.make<void>();
      const bufferedAssistantText = "BUFFERED_WAKE_QUEUED_AFTER_USER";
      let promptOrdinal = 0;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          deferFinalizeForBackgroundWork: true,
          enablePostSettleContinuation: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: (payload) =>
                Effect.gen(function* () {
                  promptOrdinal += 1;
                  const currentPromptOrdinal = promptOrdinal;
                  const result = yield* runtime.prompt(payload);
                  if (currentPromptOrdinal === 2) {
                    yield* Deferred.succeed(userPromptStarted, undefined);
                    yield* Deferred.await(releaseUserPrompt);
                  }
                  return result;
                }),
            }),
          }),
        },
        selfInvocation,
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationRequests.push(request);
            }),
        },
      });
      const threadId = ThreadId.make("thread-acp-buffered-continuation-user-race");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          "provider-session-acp-buffered-continuation-user-race",
        ),
        modelSelection,
        runtimePolicy,
      });
      if (runtime.hasPendingBackgroundWork === undefined) {
        return yield* Effect.die(
          "ACP runtime must expose hasPendingBackgroundWork when post-settle continuation is enabled.",
        );
      }
      const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const firstProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      let firstTerminalStatus: string | null = null;
      while (firstTerminalStatus === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
          firstTerminalStatus = event.status;
        }
      }
      assert.equal(firstTerminalStatus, "completed");
      assert.isDefined(sessionUpdateHandler, "session update handler must be wired");

      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: bufferedAssistantText },
        },
      });
      assert.lengthOf(continuationRequests, 1);
      const continuationRequest = continuationRequests[0]!;
      assert.isDefined(continuationRequest.dispatchIfCurrent);

      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 2,
          messageText: "User turn won the continuation dispatch race.",
        }),
      );
      yield* Deferred.await(userPromptStarted);
      let continuationDispatched = false;
      const dispatchOutcome = yield* continuationRequest.dispatchIfCurrent!(
        Effect.sync(() => {
          continuationDispatched = true;
        }),
      );
      assert.isTrue(
        Option.isSome(dispatchOutcome),
        "queue_after_active dispatch must remain current while the user run is active",
      );
      assert.isTrue(continuationDispatched);
      yield* Deferred.succeed(releaseUserPrompt, undefined);

      const userProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
      });
      let userTerminalStatus: string | null = null;
      while (userTerminalStatus === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === userProviderTurnId) {
          userTerminalStatus = event.status;
        }
      }
      assert.equal(userTerminalStatus, "completed");
      assert.isTrue(
        yield* hasPendingBackgroundWork,
        "the queued continuation must retain ownership of its buffered wake traffic",
      );

      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 3,
          messageCreatedBy: "agent",
          messageCreationSource: "provider",
          messageText: "Background task completed.",
        }),
      );
      yield* TestClock.adjust("3 seconds");
      const continuationProviderTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:3"),
      });
      let continuationTerminalStatus: string | null = null;
      let bufferedTextSeen = false;
      while (continuationTerminalStatus === null) {
        const event = yield* Queue.take(events);
        if (
          event.type === "message.updated" &&
          event.message.role === "assistant" &&
          event.message.text.includes(bufferedAssistantText)
        ) {
          bufferedTextSeen = true;
        }
        if (event.type === "turn.terminal" && event.providerTurnId === continuationProviderTurnId) {
          continuationTerminalStatus = event.status;
        }
      }
      assert.equal(continuationTerminalStatus, "completed");
      assert.isTrue(bufferedTextSeen, "continuation must drain the wake buffer after the user run");
      assert.isFalse(yield* hasPendingBackgroundWork);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each(["unpolled", "polled"] as const)(
    "staggered pre-settle completion waits for native wake output when task B is %s",
    (taskB) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const promptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const capturedMutation: {
          current:
            | ((mutation: {
                readonly sessionId: string;
                readonly taskId: string;
                readonly status: "running" | "completed" | "failed";
              }) => Effect.Effect<void>)
            | null;
        } = { current: null };
        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            enablePostSettleContinuation: true,
            extractBackgroundTaskId: (toolCall) => {
              if (toolCall.toolCallId === "tool-call-monitor-a") return "task-monitor-a";
              if (toolCall.toolCallId === "tool-call-monitor-b") return "task-monitor-b";
              return undefined;
            },
            extractBackgroundToolMutation: (text) => {
              if (text.includes('Monitor "task-monitor-a" ended')) {
                return [{ taskId: "task-monitor-a", status: "completed", appendOutput: "" }];
              }
              if (text.includes('Monitor "task-monitor-b" ended')) {
                return [{ taskId: "task-monitor-b", status: "completed", appendOutput: "" }];
              }
              return [];
            },
            registerExtensions: (context) =>
              Effect.sync(() => {
                capturedMutation.current = context.applyBackgroundTaskMutation;
              }),
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
              protocolEvents,
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: () => Deferred.await(promptGate),
              }),
            }),
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationRequests.push(request);
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-staggered-midturn-keep-until-last");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-staggered-midturn-keep-until-last",
          ),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime
          .startTurn(
            makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
          )
          .pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.isDefined(sessionUpdateHandler);
        const applyMutation = capturedMutation.current;
        if (applyMutation === null) {
          return yield* Effect.die("registerExtensions must capture applyBackgroundTaskMutation");
        }

        for (const [toolCallId, title] of [
          ["tool-call-monitor-a", "Monitor: staggered A"],
          ["tool-call-monitor-b", "Monitor: staggered B"],
        ] as const) {
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId,
              title,
              kind: "execute",
              status: "pending",
              rawInput: {},
            },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: "in_progress",
            },
          });
        }
        yield* applyMutation({
          sessionId: "mock-session-1",
          taskId: "task-monitor-a",
          status: "running",
        });
        yield* applyMutation({
          sessionId: "mock-session-1",
          taskId: "task-monitor-b",
          status: "running",
        });
        yield* applyMutation({
          sessionId: "mock-session-1",
          taskId: "task-monitor-a",
          status: "completed",
        });
        assert.lengthOf(
          continuationRequests,
          0,
          "pre-settle unhandled completion must not offer while the turn is active",
        );
        if (taskB === "polled") {
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tool-call-monitor-b",
              status: "completed",
            },
          });
        }

        yield* Deferred.succeed(promptGate, { stopReason: "end_turn" });
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        let terminalStatus: string | null = null;
        while (terminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
            terminalStatus = event.status;
          }
        }
        assert.equal(terminalStatus, "completed");
        assert.lengthOf(
          continuationRequests,
          0,
          "finalize must not offer without native wake output",
        );

        if (taskB === "unpolled") {
          const bEndNotice = {
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "user_message_chunk" as const,
              content: {
                type: "text" as const,
                text: 'Monitor "task-monitor-b" ended: [monitor ended: exit 0]',
              },
            },
          };
          assert.isFalse(
            acpPostSettleWakeEvidence(bEndNotice, {
              extractBackgroundToolMutation: (text) =>
                text.includes('Monitor "task-monitor-b" ended')
                  ? [{ taskId: "task-monitor-b", status: "completed", appendOutput: "" }]
                  : [],
            }),
            "mutation-only end-notice must not count as post-settle wake evidence",
          );
          yield* sessionUpdateHandler!(bEndNotice);
          assert.lengthOf(continuationRequests, 0, "a task end notice alone cannot start a wake");
        }
        assert.isTrue(yield* runtime.hasPendingBackgroundWork!);
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Both background tasks finished." },
          },
        });
        assert.lengthOf(
          continuationRequests,
          1,
          "the native report must start exactly one continuation",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "two-turn in-turn monitors never open a wake run or retain turn-1 injected-turn ack chatter",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const promptGates: Array<Deferred.Deferred<EffectAcpSchema.PromptResponse, never>> = [];
        const promptStarted = yield* Queue.unbounded<void>();
        const capturedMutation: {
          current:
            | ((mutation: {
                readonly sessionId: string;
                readonly taskId: string;
                readonly status: "running" | "completed" | "failed";
              }) => Effect.Effect<void>)
            | null;
        } = { current: null };
        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            enablePostSettleContinuation: true,
            extractBackgroundTaskId: (toolCall) => {
              if (toolCall.toolCallId === "tool-call-monitor-1") return "task-monitor-1";
              if (toolCall.toolCallId === "tool-call-monitor-2") return "task-monitor-2";
              return undefined;
            },
            extractBackgroundToolMutation: (text) => {
              if (text.includes('Monitor "task-monitor-1" ended')) {
                return [{ taskId: "task-monitor-1", status: "completed", appendOutput: "" }];
              }
              if (text.includes('Monitor "task-monitor-2" ended')) {
                return [{ taskId: "task-monitor-2", status: "completed", appendOutput: "" }];
              }
              return [];
            },
            extractBackgroundTaskCompletion: (toolCall) => {
              if (toolCall.toolCallId === "tool-call-fetch-1") {
                return [
                  {
                    taskId: "task-monitor-1",
                    status: toolCall.status === "completed" ? "completed" : "running",
                    appendOutput: toolCall.status === "completed" ? "MONITOR_LISTING_TOKEN" : "",
                  },
                ];
              }
              if (toolCall.toolCallId === "tool-call-fetch-2") {
                return [
                  {
                    taskId: "task-monitor-2",
                    status: toolCall.status === "completed" ? "completed" : "running",
                    appendOutput: toolCall.status === "completed" ? "MONITOR_LISTING_TOKEN_2" : "",
                  },
                ];
              }
              return [];
            },
            registerExtensions: (context) =>
              Effect.sync(() => {
                capturedMutation.current = context.applyBackgroundTaskMutation;
              }),
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
              protocolEvents,
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: () =>
                  Effect.gen(function* () {
                    const gate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
                    promptGates.push(gate);
                    yield* Queue.offer(promptStarted, undefined);
                    return yield* Deferred.await(gate);
                  }),
              }),
            }),
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationRequests.push(request);
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-multiturn-in-turn-monitor-no-wake");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-multiturn-in-turn-monitor-no-wake",
          ),
          modelSelection,
          runtimePolicy,
        });
        if (runtime.hasPendingBackgroundWork === undefined) {
          return yield* Effect.die(
            "ACP runtime must expose hasPendingBackgroundWork when post-settle continuation is enabled.",
          );
        }
        const hasPendingBackgroundWork = runtime.hasPendingBackgroundWork;
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime
          .startTurn(
            makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
          )
          .pipe(Effect.forkScoped);
        yield* Queue.take(promptStarted);
        assert.isDefined(sessionUpdateHandler, "session update handler must be wired");
        const applyMutation = capturedMutation.current;
        if (applyMutation === null) {
          return yield* Effect.die("registerExtensions must capture applyBackgroundTaskMutation");
        }

        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool-call-monitor-1",
            title: "Monitor: first turn",
            kind: "execute",
            status: "pending",
            rawInput: {},
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-monitor-1",
            status: "in_progress",
          },
        });
        yield* applyMutation({
          sessionId: "mock-session-1",
          taskId: "task-monitor-1",
          status: "running",
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool-call-fetch-1",
            title: "get_command_or_subagent_output",
            kind: "other",
            status: "pending",
            rawInput: { task_id: "task-monitor-1" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-fetch-1",
            status: "completed",
            rawOutput: { output: "MONITOR_LISTING_TOKEN" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Monitor listing ready in-turn." },
          },
        });
        yield* applyMutation({
          sessionId: "mock-session-1",
          taskId: "task-monitor-1",
          status: "completed",
        });
        assert.lengthOf(continuationRequests, 0);

        yield* Deferred.succeed(promptGates[0]!, { stopReason: "end_turn" });
        const firstProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        let firstTerminal: string | null = null;
        while (firstTerminal === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
            firstTerminal = event.status;
          }
        }
        assert.equal(firstTerminal, "completed");

        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "user_message_chunk",
            content: {
              type: "text",
              text: '<monitor-event taskId="task-monitor-1">Monitor "task-monitor-1" ended</monitor-event>',
            },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: {
              type: "text",
              text: "That monitor event is the same run I already summarized.",
            },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "That monitor event is the same run I already summarized above.",
            },
          },
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        assert.lengthOf(
          continuationRequests,
          0,
          "turn-1 injected-turn acks must not open a continuation",
        );
        assert.isFalse(
          yield* hasPendingBackgroundWork,
          "turn-1 injected-turn ack chatter must not remain as wake buffer evidence",
        );

        yield* runtime
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 2,
            }),
          )
          .pipe(Effect.forkScoped);
        yield* Queue.take(promptStarted);
        if (sessionUpdateHandler === undefined || capturedMutation.current === null) {
          return yield* Effect.die("extensions and session handler must be wired for turn 2");
        }

        yield* sessionUpdateHandler({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool-call-monitor-2",
            title: "Monitor: second turn",
            kind: "execute",
            status: "pending",
            rawInput: {},
          },
        });
        yield* sessionUpdateHandler({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-monitor-2",
            status: "in_progress",
          },
        });
        yield* capturedMutation.current({
          sessionId: "mock-session-1",
          taskId: "task-monitor-2",
          status: "running",
        });
        yield* sessionUpdateHandler({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool-call-fetch-2",
            title: "get_command_or_subagent_output",
            kind: "other",
            status: "pending",
            rawInput: { task_id: "task-monitor-2" },
          },
        });
        yield* sessionUpdateHandler({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-fetch-2",
            status: "completed",
            rawOutput: { output: "MONITOR_LISTING_TOKEN_2" },
          },
        });
        yield* sessionUpdateHandler({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Second monitor listing ready in-turn." },
          },
        });
        yield* capturedMutation.current({
          sessionId: "mock-session-1",
          taskId: "task-monitor-2",
          status: "completed",
        });
        assert.lengthOf(
          continuationRequests,
          0,
          "mid-turn task_completed for an in-turn-handled monitor must not open a wake run",
        );

        yield* Deferred.succeed(promptGates[1]!, { stopReason: "end_turn" });
        const secondProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        });
        let secondTerminal: string | null = null;
        while (secondTerminal === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === secondProviderTurnId) {
            secondTerminal = event.status;
          }
        }
        assert.equal(secondTerminal, "completed");
        assert.lengthOf(
          continuationRequests,
          0,
          "no continuation must be offered across the multiturn in-turn monitor sequence",
        );
        assert.isFalse(
          yield* hasPendingBackgroundWork,
          "wake buffer must not retain turn-1 or turn-2 in-turn-handled ack residue",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("preserves a post-settle wake when hold-expiry races the wake outcome check", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const promptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const deferredArmed = yield* Deferred.make<void>();
      const wakeCheckEntered = yield* Deferred.make<void>();
      const holdCheckEntered = yield* Deferred.make<void>();
      const wakeCheckRelease = yield* Deferred.make<"completed">();
      let outcomeChecks = 0;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          enablePostSettleContinuation: true,
          deferFinalizeForBackgroundWork: true,
          hasPendingReply: () => Effect.succeed(true),
          postSettleCommandHold: {
            timeout: Duration.seconds(2),
            isCommand: (tool) => tool.toolCallId === "cmd-hold",
          },
          isProviderWakeNotification: (notification) =>
            notification.update.sessionUpdate === "agent_message_chunk",
          watchPromptOutcome: () =>
            Effect.succeed(() => {
              outcomeChecks += 1;
              if (outcomeChecks === 2) {
                return Deferred.succeed(wakeCheckEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(wakeCheckRelease)),
                );
              }
              if (outcomeChecks === 3) {
                return Deferred.succeed(holdCheckEntered, undefined).pipe(
                  Effect.as("completed" as const),
                );
              }
              return Effect.succeed("completed" as const);
            }),
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: () => Deferred.await(promptGate),
            }),
          }),
        },
        selfInvocation,
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationRequests.push(request);
            }),
        },
        testHooks: {
          onDeferredFinalizeScheduled: () =>
            Deferred.succeed(deferredArmed, undefined).pipe(Effect.asVoid),
        },
      });
      const threadId = ThreadId.make("thread-acp-wake-hold-expiry-race");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-wake-hold-expiry-race"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const awaitTerminal = (ordinal: number) =>
        Effect.gen(function* () {
          const providerTurnId = idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, `mock-session-1:turn:${ordinal}`),
          });
          const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
          while (true) {
            const event = yield* Queue.take(events);
            seen.push(event);
            if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
              return { status: event.status, events: seen };
            }
          }
        });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      if (sessionUpdateHandler === undefined) {
        return yield* Effect.die("session handler must be wired");
      }
      yield* sessionUpdateHandler({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "cmd-hold",
          title: "Long command",
          kind: "execute",
          status: "in_progress",
        },
      });
      yield* Deferred.succeed(promptGate, { stopReason: "end_turn" });
      yield* Deferred.await(deferredArmed);

      const wakeFiber = yield* sessionUpdateHandler({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "WAKE_AFTER_HOLD_EXPIRY" },
        },
      }).pipe(Effect.forkScoped);
      yield* Deferred.await(wakeCheckEntered);

      yield* TestClock.adjust("3 seconds");
      yield* Deferred.await(holdCheckEntered);
      yield* Deferred.succeed(wakeCheckRelease, "completed");
      yield* Fiber.join(wakeFiber);
      assert.equal((yield* awaitTerminal(1)).status, "completed");
      assert.lengthOf(continuationRequests, 1);

      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 2,
          messageCreatedBy: "agent",
          messageCreationSource: "provider",
          messageText: "Background task completed.",
        }),
      );
      yield* TestClock.adjust("3 seconds");
      yield* TestClock.adjust("2 minutes");
      const continued = yield* awaitTerminal(2);
      assert.equal(continued.status, "completed");
      assert.isTrue(
        continued.events.some(
          (event) =>
            event.type === "message.updated" &&
            event.message.role === "assistant" &&
            event.message.text.includes("WAKE_AFTER_HOLD_EXPIRY"),
        ),
        "continuation run must receive the buffered wake text",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("does not let an automatic outcome retry supersede a concurrent user steer", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const firstPromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const steerPromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const firstOutcomeEntered = yield* Deferred.make<void>();
      const firstOutcomeRelease = yield* Deferred.make<void>();
      const firstCallbackDone = yield* Deferred.make<void>();
      const steerWatchEntered = yield* Deferred.make<void>();
      const steerWatchRelease = yield* Deferred.make<void>();
      const promptTexts: Array<string> = [];
      let watchCalls = 0;
      const notFound = {
        class: "provider_error",
        code: "NOT_FOUND",
        message: "Requested entity was not found.",
        retryable: true,
      } as const;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          steersWithPrompt: () => true,
          watchPromptOutcome: () => {
            watchCalls += 1;
            if (watchCalls === 1) {
              return Effect.succeed(() =>
                Deferred.succeed(firstOutcomeEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(firstOutcomeRelease)),
                  Effect.as({
                    failure: notFound,
                    threadDisposition: "reusable" as const,
                    resumeWith: "continue",
                  }),
                ),
              );
            }
            if (watchCalls === 2) {
              return Deferred.succeed(steerWatchEntered, undefined).pipe(
                Effect.andThen(Deferred.await(steerWatchRelease)),
                Effect.as(() => Effect.succeed("completed" as const)),
              );
            }
            return Effect.succeed(() => Effect.succeed("completed" as const));
          },
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: (payload, promptOptions) =>
                Effect.gen(function* () {
                  const text = payload.prompt
                    .flatMap((block) => (block.type === "text" ? [block.text] : []))
                    .join("\n");
                  promptTexts.push(text);
                  if (promptOptions?.dispatched !== undefined) {
                    yield* Deferred.succeed(promptOptions.dispatched, undefined);
                  }
                  return promptTexts.length === 1
                    ? yield* Deferred.await(firstPromptGate)
                    : yield* Deferred.await(steerPromptGate);
                }),
            }),
          }),
        },
        selfInvocation,
        testHooks: {
          afterPromptCallback: () =>
            Deferred.succeed(firstCallbackDone, undefined).pipe(Effect.asVoid),
        },
      });
      const threadId = ThreadId.make("thread-acp-retry-vs-user-steer");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-retry-vs-user-steer"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          messageText: "Initial prompt",
        }),
      );
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });

      // Stream failed 404 text on prompt 1, then pause its outcome check while holding callback permit.
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "404 error message" },
        },
      });
      yield* Deferred.succeed(firstPromptGate, { stopReason: "end_turn" });
      yield* Deferred.await(firstOutcomeEntered);

      // User steer acquires transition permit and blocks behind followPrompt's callback permit.
      const steerFiber = yield* runtime
        .steerTurn({
          threadId,
          runId: RunId.make(`run:${threadId}:1`),
          providerThread,
          providerTurnId,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("msg-user-steer-wins"),
            text: "User follow-up",
            attachments: [],
          },
        })
        .pipe(Effect.forkScoped);
      yield* TestClock.adjust("50 millis");

      // Wait until settleHiddenOutcomeFailure separates the 404 text and forks the auto-retry behind
      // the user steer's transition permit before admitting the user steer.
      yield* Deferred.succeed(firstOutcomeRelease, undefined);
      yield* Deferred.await(firstCallbackDone);
      yield* Deferred.await(steerWatchEntered);
      yield* Deferred.succeed(steerWatchRelease, undefined);
      yield* Fiber.join(steerFiber);
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "User steer answer" },
        },
      });
      yield* Deferred.succeed(steerPromptGate, { stopReason: "end_turn" });

      const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      while (true) {
        const event = yield* Queue.take(events);
        seen.push(event);
        if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
          assert.equal(event.status, "completed");
          break;
        }
      }
      assert.lengthOf(promptTexts, 2);
      assert.include(promptTexts[0]!, "Initial prompt");
      assert.equal(promptTexts[1], "User follow-up");
      const finalAssistant = seen.findLast(
        (event) => event.type === "message.updated" && event.message.role === "assistant",
      );
      assert.equal(
        finalAssistant?.type === "message.updated" ? finalAssistant.message.text : null,
        "User steer answer",
        "winning user steer reply must start in a fresh segment without the failed 404 prefix",
      );
      assert.isFalse(
        seen.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            event.turnItem.text.includes("404 error message") &&
            event.turnItem.phase === "final_answer",
        ),
        "failed 404 segment must not be promoted to final_answer",
      );
      assert.isFalse(
        seen.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "error" &&
            event.turnItem.title === "Provider retry",
        ),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "serializes deferred outcome failure against a concurrently admitted user steer and approval",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
        const quotaFailure = {
          class: "usage_limit",
          code: "RESOURCE_EXHAUSTED",
          message: "Quota exhausted.",
          retryable: true,
        } as const;
        const runScenario = (kind: "steer" | "approval") =>
          Effect.gen(function* () {
            const firstPromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
            const steerPromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
            const deferredArmed = yield* Deferred.make<void>();
            const deferredCheckEntered = yield* Deferred.make<void>();
            const deferredCheckRelease = yield* Deferred.make<void>();
            const commitFailureEntered = yield* Deferred.make<void>();
            const commitFailureRelease = yield* Deferred.make<void>();
            const permissionAtPermit = yield* Deferred.make<void>();
            let outcomeChecks = 0;
            let promptCount = 0;
            let pendingReply = true;
            const continuationOffers: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
              [];
            const instanceId = ProviderInstanceId.make("acp-test");
            const adapter = yield* makeAcpAdapterV2({
              instanceId,
              flavor: {
                driver: ACP_TEST_DRIVER,
                capabilities: AcpProviderCapabilitiesV2,
                enablePostSettleContinuation: true,
                deferFinalizeForBackgroundWork: true,
                wakeOnDetachedRequest: true,
                steersWithPrompt: () => true,
                hasPendingReply: () =>
                  Effect.sync(() => {
                    const current = pendingReply;
                    pendingReply = false;
                    return current;
                  }),
                watchPromptOutcome: () => {
                  const watchIndex = ++outcomeChecks;
                  let calls = 0;
                  return Effect.succeed(() => {
                    calls += 1;
                    if (watchIndex === 1 && calls === 2) {
                      return Deferred.succeed(deferredCheckEntered, undefined).pipe(
                        Effect.andThen(Deferred.await(deferredCheckRelease)),
                        Effect.as({
                          failure: quotaFailure,
                          threadDisposition: "reusable" as const,
                        }),
                      );
                    }
                    return Effect.succeed("completed" as const);
                  });
                },
                makeRuntime: makeMockRuntime({
                  childProcessSpawner,
                  mockAgentPath,
                  environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
                  wrapRuntime: (runtime) => ({
                    ...runtime,
                    handleRequestPermission: (handler) =>
                      Effect.sync(() => {
                        requestPermission = handler;
                      }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
                    prompt: (_payload, promptOptions) =>
                      Effect.gen(function* () {
                        promptCount += 1;
                        if (promptOptions?.dispatched !== undefined) {
                          yield* Deferred.succeed(promptOptions.dispatched, undefined);
                        }
                        return promptCount === 1
                          ? yield* Deferred.await(firstPromptGate)
                          : yield* Deferred.await(steerPromptGate);
                      }),
                  }),
                }),
              },
              selfInvocation,
              continuationRequests: {
                offer: (request) =>
                  Effect.sync(() => {
                    continuationOffers.push(request);
                  }),
              },
              testHooks: {
                onDeferredFinalizeScheduled: () =>
                  Deferred.succeed(deferredArmed, undefined).pipe(Effect.asVoid),
                ...(kind === "approval"
                  ? {
                      beforeCommitHiddenOutcomeFailure: () =>
                        Deferred.succeed(commitFailureEntered, undefined).pipe(
                          Effect.andThen(Deferred.await(commitFailureRelease)),
                        ),
                      beforePermissionAdmissionPermit: () =>
                        Deferred.succeed(permissionAtPermit, undefined).pipe(Effect.asVoid),
                    }
                  : {}),
              },
            });
            const threadId = ThreadId.make(`thread-acp-deferred-fail-race-${kind}`);
            const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: process.cwd(),
            });
            const modelSelection = { instanceId, model: "default" } as const;
            const runtime = yield* adapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make(`provider-session-deferred-race-${kind}`),
              modelSelection,
              runtimePolicy,
            });
            const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
            yield* runtime.events.pipe(
              Stream.runForEach((event) => Queue.offer(events, event)),
              Effect.forkScoped,
            );
            const providerThread = yield* runtime.ensureThread({
              threadId,
              modelSelection,
              runtimePolicy,
            });
            yield* runtime.startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                now: yield* DateTime.now,
              }),
            );
            const providerTurnId = idAllocator.derive.providerTurn({
              driver: ACP_TEST_DRIVER,
              nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
            });
            yield* Deferred.succeed(firstPromptGate, { stopReason: "end_turn" });
            yield* Deferred.await(deferredArmed);

            yield* TestClock.adjust("2 minutes");
            yield* Deferred.await(deferredCheckEntered);

            if (kind === "steer") {
              yield* runtime.steerTurn({
                threadId,
                runId: RunId.make(`run:${threadId}:1`),
                providerThread,
                providerTurnId,
                message: {
                  createdBy: "user",
                  creationSource: "web",
                  messageId: MessageId.make("msg-steer-beats-deferred-fail"),
                  text: "Keep going",
                  attachments: [],
                },
              });
              yield* Deferred.succeed(deferredCheckRelease, undefined);
              yield* Deferred.succeed(steerPromptGate, { stopReason: "end_turn" });
              while (true) {
                const event = yield* Queue.take(events);
                if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
                  assert.equal(event.status, "completed");
                  return;
                }
              }
            }

            // Release the deferred 429 so commit pauses while holding callback permit BEFORE
            // requireRuntimeRestart and finalizeTurn commit any state changes.
            yield* Deferred.succeed(deferredCheckRelease, undefined);
            yield* Deferred.await(commitFailureEntered);
            if (requestPermission === undefined) {
              return yield* Effect.die("permission handler must be wired");
            }
            const permissionFiber = yield* requestPermission(
              {
                sessionId: "mock-session-1",
                toolCall: {
                  toolCallId: "call_race_approval",
                  title: "Run command",
                  kind: "execute",
                  status: "pending",
                },
                options: [
                  { optionId: "allow_once", name: "Allow", kind: "allow_once" },
                  { optionId: "reject_once", name: "Reject", kind: "reject_once" },
                ],
              },
              { requestId: "req-race-approval", method: "session/request_permission" },
            ).pipe(Effect.forkScoped);
            yield* Deferred.await(permissionAtPermit);
            yield* Effect.yieldNow;
            yield* Deferred.succeed(commitFailureRelease, undefined);
            const seenBeforeTerminal: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
            while (true) {
              const event = yield* Queue.take(events);
              seenBeforeTerminal.push(event);
              if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
                assert.equal(event.status, "failed");
                break;
              }
            }
            assert.isFalse(
              seenBeforeTerminal.some((event) => event.type === "runtime_request.updated"),
              "a native permission request must not attach to a finalizing failed turn",
            );
            const permissionResponse = yield* Fiber.join(permissionFiber);
            assert.deepEqual(permissionResponse, { outcome: { outcome: "cancelled" } });
            assert.lengthOf(
              continuationOffers,
              0,
              "a queued request must not offer an empty continuation after a restart-required failure",
            );
          });

        yield* runScenario("steer");
        yield* runScenario("approval");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    "immediate",
    "immediate pending retry",
    "retry baseline read",
    "competing user steer",
    "competing user steer aborting during stop yield",
    "cancelled competing user steer resumes retry",
    "deferred",
  ] as const)("Stop during %s outcome retry settles immediately and allows the next turn", (mode) =>
    Effect.gen(function* () {
      const isCompetingSteerAbortsDuringStopMode =
        mode === "competing user steer aborting during stop yield";
      const isCompetingSteerMode =
        mode === "competing user steer" ||
        mode === "cancelled competing user steer resumes retry" ||
        isCompetingSteerAbortsDuringStopMode;
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let requestPermissionHandler:
        | Parameters<RuntimeService["handleRequestPermission"]>[0]
        | undefined;
      const firstPromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const outcomeCheckEntered = yield* Deferred.make<void>();
      const outcomeCheckRelease = yield* Deferred.make<void>();
      const retryPrepared = yield* Deferred.make<void>();
      const retryRelease = yield* Deferred.make<void>();
      const retryWatchEntered = yield* Deferred.make<void>();
      const retryWatchRelease = yield* Deferred.make<void>();
      const cancelEntered = yield* Deferred.make<void>();
      const deferredArmed = yield* Deferred.make<void>();
      const promptTexts: Array<string> = [];
      let watchCalls = 0;
      let outcomeChecks = 0;
      let pendingReply = mode === "deferred";
      const notFound = {
        class: "provider_error",
        code: "NOT_FOUND",
        message: "Requested entity was not found.",
        retryable: true,
      } as const;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          deferFinalizeForBackgroundWork: mode === "deferred",
          steersWithPrompt: () => true,
          ...(mode === "deferred"
            ? {
                hasPendingReply: () =>
                  Effect.sync(() => {
                    const current = pendingReply;
                    pendingReply = false;
                    return current;
                  }),
              }
            : {}),
          watchPromptOutcome: () => {
            const watchIndex = ++watchCalls;
            if ((mode === "retry baseline read" || isCompetingSteerMode) && watchIndex === 2) {
              return Deferred.succeed(retryWatchEntered, undefined).pipe(
                Effect.andThen(Deferred.await(retryWatchRelease)),
                Effect.as(() => Effect.succeed("completed" as const)),
              );
            }
            let calls = 0;
            return Effect.succeed(() => {
              calls += 1;
              outcomeChecks += 1;
              const shouldFailResumably =
                mode === "deferred" ? watchIndex === 1 && calls === 2 : outcomeChecks === 1;
              if (!shouldFailResumably) return Effect.succeed("completed" as const);
              const failure = {
                failure: notFound,
                threadDisposition: "reusable" as const,
                resumeWith: "continue",
              };
              if (mode === "immediate pending retry" || mode === "retry baseline read") {
                return Effect.succeed(failure);
              }
              return Deferred.succeed(outcomeCheckEntered, undefined).pipe(
                Effect.andThen(Deferred.await(outcomeCheckRelease)),
                Effect.as(failure),
              );
            });
          },
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleRequestPermission: (handler) =>
                Effect.sync(() => {
                  requestPermissionHandler = handler;
                }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
              cancel: Deferred.succeed(cancelEntered, undefined).pipe(Effect.asVoid),
              prompt: (payload, promptOptions) =>
                Effect.gen(function* () {
                  promptTexts.push(
                    payload.prompt
                      .flatMap((block) => (block.type === "text" ? [block.text] : []))
                      .join("\n"),
                  );
                  if (promptOptions?.dispatched !== undefined) {
                    yield* Deferred.succeed(promptOptions.dispatched, undefined);
                  }
                  if (outcomeChecks === 0) {
                    return yield* Deferred.await(firstPromptGate);
                  }
                  return { stopReason: "end_turn" as const };
                }),
            }),
          }),
        },
        selfInvocation,
        testHooks: {
          onDeferredFinalizeScheduled: () =>
            Deferred.succeed(deferredArmed, undefined).pipe(Effect.asVoid),
          ...(mode === "immediate pending retry"
            ? {
                beforeOutcomeRetry: () =>
                  Deferred.succeed(retryPrepared, undefined).pipe(
                    Effect.andThen(Deferred.await(retryRelease)),
                  ),
              }
            : {}),
        },
      });
      const threadId = ThreadId.make(`thread-acp-stop-retry-${mode.replaceAll(" ", "-")}`);
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: isCompetingSteerAbortsDuringStopMode ? "approval-required" : "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          `provider-session-stop-retry-${mode.replaceAll(" ", "-")}`,
        ),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const turn1Id = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      yield* Deferred.succeed(firstPromptGate, { stopReason: "end_turn" });
      if (mode === "immediate pending retry") {
        yield* Deferred.await(retryPrepared);
        yield* runtime.interruptTurn({
          providerThread,
          providerTurnId: turn1Id,
          requestRuntimeRestart: true,
        });
        yield* Deferred.succeed(retryRelease, undefined);
      } else if (mode === "retry baseline read") {
        yield* Deferred.await(retryWatchEntered);
        // Stop must not block behind the automatic retry's watchPromptOutcome read.
        yield* runtime.interruptTurn({
          providerThread,
          providerTurnId: turn1Id,
          requestRuntimeRestart: true,
        });
        yield* Deferred.succeed(retryWatchRelease, undefined);
      } else if (isCompetingSteerMode) {
        // User steer starts preparing while Prompt 1's 404 outcome read runs.
        yield* Deferred.await(outcomeCheckEntered);
        const steerFiber = yield* runtime
          .steerTurn({
            threadId,
            runId: RunId.make(`run:${threadId}:1`),
            providerThread,
            providerTurnId: turn1Id,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-competing-user-steer"),
              text: "Competing user steer",
              attachments: [],
            },
          })
          .pipe(Effect.forkScoped);
        // Let steerFiber enter acquireUseRelease (incrementing pendingUserSteers) before releasing
        // Prompt 1's 404 check, so automatic retry yields and steerFiber enters watchPromptOutcome.
        yield* Effect.yieldNow;
        yield* Deferred.succeed(outcomeCheckRelease, undefined);
        yield* Deferred.await(retryWatchEntered);
        if (mode === "competing user steer" || isCompetingSteerAbortsDuringStopMode) {
          if (isCompetingSteerAbortsDuringStopMode) {
            // Queue a pending permission request whose cancellation inside interruptTurn releases
            // the competing steer so retryFiber wakes and clears outcomeRetryPendingSequence mid-Stop.
            const permFiber = yield* requestPermissionHandler!(
              {
                sessionId: "mock-session-1",
                toolCall: {
                  toolCallId: "perm-stop-yield",
                  title: "Allow shell command",
                  kind: "execute",
                },
                options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
              },
              { requestId: "req-stop-yield", method: "session/request_permission" },
            ).pipe(
              Effect.ensuring(Deferred.succeed(retryWatchRelease, undefined)),
              Effect.forkScoped,
            );
            // Wait until the pending request is registered before invoking Stop.
            while (true) {
              const event = yield* Queue.take(events);
              if (
                event.type === "runtime_request.updated" &&
                event.runtimeRequest.status === "pending"
              ) {
                break;
              }
            }
            yield* runtime.interruptTurn({
              providerThread,
              providerTurnId: turn1Id,
              requestRuntimeRestart: true,
            });
            yield* Fiber.await(permFiber);
            assert.isTrue(Exit.isFailure(yield* Fiber.await(steerFiber)));
          } else {
            yield* runtime.interruptTurn({
              providerThread,
              providerTurnId: turn1Id,
              requestRuntimeRestart: true,
            });
            yield* Deferred.succeed(retryWatchRelease, undefined);
            assert.isTrue(Exit.isFailure(yield* Fiber.await(steerFiber)));
          }
        } else {
          // Cancelling the competing user steer before commit must resume the automatic 404 retry.
          yield* Fiber.interrupt(steerFiber);
          yield* Deferred.succeed(retryWatchRelease, undefined);
          while (true) {
            const event = yield* Queue.take(events);
            if (event.type === "turn.terminal" && event.providerTurnId === turn1Id) {
              assert.equal(event.status, "completed");
              break;
            }
          }
          assert.isTrue(
            promptTexts.includes("continue"),
            "automatic 404 retry must resume when a competing user steer aborts before commit",
          );
          return;
        }
      } else {
        if (mode === "deferred") {
          yield* Deferred.await(deferredArmed);
          yield* TestClock.adjust("2 minutes");
        }
        yield* Deferred.await(outcomeCheckEntered);

        const stopFiber = yield* runtime
          .interruptTurn({
            providerThread,
            providerTurnId: turn1Id,
            requestRuntimeRestart: true,
          })
          .pipe(Effect.forkScoped);
        if (mode === "immediate") {
          yield* Deferred.await(cancelEntered);
        }
        yield* Deferred.succeed(outcomeCheckRelease, undefined);
        yield* Fiber.join(stopFiber);
      }

      while (true) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === turn1Id) {
          assert.equal(event.status, "interrupted");
          break;
        }
      }
      assert.isFalse(
        promptTexts.includes("continue"),
        "Stop before retry admission must not dispatch the automatic continue prompt",
      );
      // A second turn must start cleanly (no stuck previous_turn_active).
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 2,
        }),
      );
      const turn2Id = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
      });
      while (true) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === turn2Id) {
          assert.equal(event.status, "completed");
          break;
        }
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    "prompt preparation",
    "outcome baseline capture",
    "live check timeout",
    "wake failure written during snapshot",
    "wake failure written between snapshot and baseline",
    "continuous wake traffic bounds admission",
    "serialized fallback keeps sequential wake burst off user turn",
    "wake started before baseline capture stays off user turn",
    "omitted wake usage_update closes on prompt echo",
    "omitted wake usage_update closes on distinct messageId",
    "session metadata preserves open wake messageId",
    "pre-attach wake preserves mixed-kind thought and unnamed messageId",
    "late wake failure after attach does not fail clean user turn",
    "late wake SQLite commit after early wake check does not fail clean user turn",
    "late wake SQLite commit does not fail retired prompt watchdog",
    "late successful wake does not complete unanswered retired prompt watchdog",
    "late wake SQLite commit preserved across steered user turn",
    "delayed wake check bounded before next user failure",
    "delayed wake check with unavailable user baseline stays inconclusive",
    "delayed wake check with timed-out user baseline stays inconclusive",
    "successful late wake does not make user first 404 retryable",
    "successful late wake preserves non-retryable 404 when recheck fails",
    "steered continuation after clean inferred wake separates reply",
    "live reply arriving during continuation deferred carryover preserves order and open state",
    "permission response during continuation deferred carryover keeps turn open",
    "interrupted continuation startup releases waiting permission request and clears active turn",
    "pending wake usage check finishing after admission timeout",
    "steered continuation retires unsettled preserved wake check",
    "handoff budget is shared across pending wake check and outcome read",
    "async wake 502 published after pre-watch budget bounds user turn",
    "async wake failure is not overwritten by stale tentative snapshot",
    "unavailable refresh retains working watcher and preserves turn baseline",
  ] as const)("preserves a wake failure for the queued continuation (%s)", (mode) =>
    Effect.gen(function* () {
      const isPendingUsageAfterTimeoutMode =
        mode === "pending wake usage check finishing after admission timeout";
      const isSteeredPreservedContinuationMode =
        mode === "steered continuation retires unsettled preserved wake check";
      const isSharedBudgetMode =
        mode === "handoff budget is shared across pending wake check and outcome read";
      const isAsyncPublishedWake502Mode =
        mode === "async wake 502 published after pre-watch budget bounds user turn";
      const isTentativeOverwrittenMode =
        mode === "async wake failure is not overwritten by stale tentative snapshot";
      const isUnavailableRefreshRealSqliteMode =
        mode === "unavailable refresh retains working watcher and preserves turn baseline";
      const isLateWakeFailureRealSqliteMode =
        mode === "late wake failure after attach does not fail clean user turn";
      const isLateWakeCommitAfterEarlyCheckRealSqliteMode =
        mode === "late wake SQLite commit after early wake check does not fail clean user turn";
      const isLateWakeWatchdogRealSqliteMode =
        mode === "late wake SQLite commit does not fail retired prompt watchdog";
      const isLateWakeUnansweredWatchdogRealSqliteMode =
        mode === "late successful wake does not complete unanswered retired prompt watchdog";
      const isLateWakeSteeredRealSqliteMode =
        mode === "late wake SQLite commit preserved across steered user turn";
      const isDelayedWakeUserFailureRealSqliteMode =
        mode === "delayed wake check bounded before next user failure";
      const isUnavailableUpperBoundRealSqliteMode =
        mode === "delayed wake check with unavailable user baseline stays inconclusive";
      const isTimedOutUpperBoundRealSqliteMode =
        mode === "delayed wake check with timed-out user baseline stays inconclusive";
      const isSuccessfulLateWake404RealSqliteMode =
        mode === "successful late wake does not make user first 404 retryable";
      const isFailedRecheck404RealSqliteMode =
        mode === "successful late wake preserves non-retryable 404 when recheck fails";
      const isSteeredCleanInferredWakeMode =
        mode === "steered continuation after clean inferred wake separates reply";
      const isLiveReplyDuringContinuationCarryoverMode =
        mode ===
        "live reply arriving during continuation deferred carryover preserves order and open state";
      const isPermissionDuringContinuationCarryoverMode =
        mode === "permission response during continuation deferred carryover keeps turn open";
      const isInterruptedContinuationStartupMode =
        mode ===
        "interrupted continuation startup releases waiting permission request and clears active turn";
      const isContinuationCarryoverReplayMode =
        isLiveReplyDuringContinuationCarryoverMode ||
        isPermissionDuringContinuationCarryoverMode ||
        isInterruptedContinuationStartupMode;
      const isMixedKindUnnamedWakeMode =
        mode === "pre-attach wake preserves mixed-kind thought and unnamed messageId";
      const isWakeBeforeBaselineMode =
        mode === "wake started before baseline capture stays off user turn";
      const isOmittedUsagePromptEchoMode =
        mode === "omitted wake usage_update closes on prompt echo";
      const isOmittedUsageDistinctMessageIdMode =
        mode === "omitted wake usage_update closes on distinct messageId";
      const isSessionMetadataPreservesWakeIdMode =
        mode === "session metadata preserves open wake messageId";
      const isContinuousWakeTrafficMode = mode === "continuous wake traffic bounds admission";
      const isSerializedBurstMode =
        mode === "serialized fallback keeps sequential wake burst off user turn";
      const usesRealSqlite =
        isUnavailableRefreshRealSqliteMode ||
        isLateWakeFailureRealSqliteMode ||
        isLateWakeCommitAfterEarlyCheckRealSqliteMode ||
        isLateWakeWatchdogRealSqliteMode ||
        isLateWakeUnansweredWatchdogRealSqliteMode ||
        isLateWakeSteeredRealSqliteMode ||
        isDelayedWakeUserFailureRealSqliteMode ||
        isUnavailableUpperBoundRealSqliteMode ||
        isTimedOutUpperBoundRealSqliteMode ||
        isSuccessfulLateWake404RealSqliteMode ||
        isFailedRecheck404RealSqliteMode ||
        isOmittedUsagePromptEchoMode ||
        isOmittedUsageDistinctMessageIdMode ||
        isSessionMetadataPreservesWakeIdMode;
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const realProfileDir = usesRealSqlite ? yield* fs.makeTempDirectoryScoped() : undefined;
      const realSessionId = "e6aba774-5472-4277-b6ee-27b2e05570a8";
      const realDbPath =
        realProfileDir === undefined
          ? undefined
          : pathService.join(
              realProfileDir,
              "antigravity-acp",
              "conversations",
              `${realSessionId}.db`,
            );
      let realNextStepIndex = 0;
      const appendRealSteps = (steps: ReadonlyArray<readonly [number, Uint8Array]>) => {
        const database = new NodeSqlite.DatabaseSync(realDbPath!);
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB, status INTEGER DEFAULT 3)",
          );
          const insert = database.prepare(
            "INSERT INTO steps (idx, step_type, step_payload, status) VALUES (?, ?, ?, 3)",
          );
          for (const [type, payload] of steps) {
            insert.run(realNextStepIndex++, type, payload);
          }
        } finally {
          database.close();
        }
      };
      if (realProfileDir !== undefined) {
        yield* fs.makeDirectory(
          pathService.join(realProfileDir, "antigravity-acp", "conversations"),
          { recursive: true },
        );
        appendRealSteps([[15, Buffer.from("Turn 1 answer")]]);
      }
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      let requestPermissionHandler:
        | Parameters<RuntimeService["handleRequestPermission"]>[0]
        | undefined;
      const continuationOffers: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      const pauseEntered = yield* Deferred.make<void>();
      const pauseRelease = yield* Deferred.make<void>();
      const pendingUsageEntered = yield* Deferred.make<void>();
      const pendingUsageRelease = yield* Deferred.make<void>();
      const turn2PromptStarted = yield* Deferred.make<void>();
      const turn2PromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const turn2RetryPromptStarted = yield* Deferred.make<void>();
      const turn1PromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const turn1SettledWithBg = yield* Deferred.make<void>();
      const turn2SettledWithBg = yield* Deferred.make<void>();
      const earlyWakeCheckDone = yield* Deferred.make<void>();
      const carryoverDrainEntered = yield* Deferred.make<void>();
      const carryoverDrainRelease = yield* Deferred.make<void>();
      const awaitWakeReplayEntered = yield* Deferred.make<void>();
      const secondContinuationOffered = yield* Deferred.make<void>();
      const steeredPromptStarted = yield* Deferred.make<void>();
      const steeredPromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      let settledWithBgCalls = 0;
      let carryoverDrainPauses = 0;
      let late502Delivered = false;
      let secondWatchChecks = 0;
      let wakeBuffered = false;
      let wakeFailed = false;
      let watchCalls = 0;
      let firstWatchChecks = 0;
      let promptCalls = 0;
      let turn2CheckCalls = 0;
      let turn2BaselineSawWakeFailure = false;
      let remainingContinuousWakeChunks = 20;
      let delayedWakeCheckOutcome:
        | { readonly code: string | null | undefined; readonly evidenceId: number | undefined }
        | "completed"
        | "inconclusive"
        | undefined = undefined;
      let delayedWakeCheckStepBound: number | undefined = undefined;
      const badGateway = {
        class: "provider_error",
        code: "502",
        message: "Bad Gateway",
        retryable: true,
      } as const;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          enablePostSettleContinuation: true,
          deferFinalizeForBackgroundWork: true,
          ...(isLateWakeWatchdogRealSqliteMode || isLateWakeUnansweredWatchdogRealSqliteMode
            ? { promptInactivityTimeout: "1 minute" }
            : {}),
          ...(isPermissionDuringContinuationCarryoverMode || isInterruptedContinuationStartupMode
            ? { wakeOnDetachedRequest: true }
            : {}),
          preserveRuntimeOnSettledInterrupt:
            isTentativeOverwrittenMode || isContinuationCarryoverReplayMode,
          ...(isTentativeOverwrittenMode
            ? { toolOutlivesPrompt: (tool) => tool.toolCallId === "cmd-bg-tentative" }
            : {}),
          ...(isContinuationCarryoverReplayMode
            ? {
                extractSubagentUpdate: (toolCall) =>
                  toolCall.toolCallId !== "tool-child-replay"
                    ? undefined
                    : {
                        nativeTaskId: "task-child-replay",
                        prompt: "Carryover worker",
                        title: "Carryover worker",
                        model: null,
                        status:
                          toolCall.status === "completed"
                            ? ("completed" as const)
                            : ("running" as const),
                        childSessionId: "child-replay-1",
                        result: toolCall.status === "completed" ? "Worker done" : null,
                      },
                extractSubagentEndNotice: (text) =>
                  text === "CHILD_DONE:child-replay-1"
                    ? {
                        childSessionId: "child-replay-1",
                        status: "completed" as const,
                      }
                    : undefined,
                readSubagentTranscript: (readInput) => {
                  if (readInput.finalize === true && carryoverDrainPauses === 0) {
                    carryoverDrainPauses += 1;
                    return Deferred.succeed(carryoverDrainEntered, undefined).pipe(
                      Effect.andThen(Deferred.await(carryoverDrainRelease)),
                      Effect.as({ entries: [], model: undefined }),
                    );
                  }
                  return Effect.succeed({ entries: [], model: undefined });
                },
              }
            : {}),
          replyEndsWithUsageUpdate:
            isPendingUsageAfterTimeoutMode ||
            isSteeredPreservedContinuationMode ||
            isSharedBudgetMode ||
            isAsyncPublishedWake502Mode ||
            isSerializedBurstMode ||
            isTentativeOverwrittenMode ||
            isWakeBeforeBaselineMode ||
            isMixedKindUnnamedWakeMode ||
            isOmittedUsagePromptEchoMode ||
            isOmittedUsageDistinctMessageIdMode ||
            isSessionMetadataPreservesWakeIdMode ||
            isLateWakeFailureRealSqliteMode ||
            isLateWakeCommitAfterEarlyCheckRealSqliteMode ||
            isLateWakeWatchdogRealSqliteMode ||
            isLateWakeUnansweredWatchdogRealSqliteMode ||
            isLateWakeSteeredRealSqliteMode ||
            isDelayedWakeUserFailureRealSqliteMode ||
            isUnavailableUpperBoundRealSqliteMode ||
            isTimedOutUpperBoundRealSqliteMode ||
            isSuccessfulLateWake404RealSqliteMode ||
            isFailedRecheck404RealSqliteMode ||
            isSteeredCleanInferredWakeMode ||
            isContinuationCarryoverReplayMode,
          ...(isSteeredCleanInferredWakeMode ||
          isContinuationCarryoverReplayMode ||
          isLateWakeSteeredRealSqliteMode
            ? { promptSteerBoundary: createAntigravityPromptSteerBoundary }
            : {}),
          steersWithPrompt: () =>
            isUnavailableRefreshRealSqliteMode ||
            isSteeredPreservedContinuationMode ||
            isSuccessfulLateWake404RealSqliteMode ||
            isFailedRecheck404RealSqliteMode ||
            isSteeredCleanInferredWakeMode ||
            isContinuationCarryoverReplayMode ||
            isLateWakeSteeredRealSqliteMode,
          rewriteUserText: (text, turnInput) =>
            mode === "prompt preparation" && turnInput.providerTurnOrdinal === 2
              ? Deferred.succeed(pauseEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(pauseRelease)),
                  Effect.as(text),
                )
              : Effect.succeed(text),
          watchPromptOutcome: (_sessionId, turnStart) => {
            const id = ++watchCalls;
            if (
              (isLateWakeCommitAfterEarlyCheckRealSqliteMode ||
                isLateWakeWatchdogRealSqliteMode ||
                isLateWakeUnansweredWatchdogRealSqliteMode ||
                isLateWakeSteeredRealSqliteMode) &&
              id === 1
            ) {
              return watchAntigravityPromptOutcome(realProfileDir!, realSessionId, turnStart).pipe(
                Effect.map((realCheck) =>
                  Object.assign(
                    (
                      result: EffectAcpSchema.PromptResponse,
                      checkOptions?: Parameters<typeof realCheck>[1],
                    ) =>
                      realCheck(result, checkOptions).pipe(
                        Effect.tap(() =>
                          checkOptions?.stopBeforeUserInputAfter !== undefined &&
                          checkOptions?.requireUserInputUpperBound !== true
                            ? Deferred.succeed(earlyWakeCheckDone, undefined)
                            : Effect.void,
                        ),
                      ),
                    {
                      baseCheck: realCheck,
                      ...(realCheck.hasUserInputSinceBaseline === undefined
                        ? {}
                        : { hasUserInputSinceBaseline: realCheck.hasUserInputSinceBaseline }),
                    },
                  ),
                ),
              );
            }
            if (
              (isDelayedWakeUserFailureRealSqliteMode ||
                isUnavailableUpperBoundRealSqliteMode ||
                isTimedOutUpperBoundRealSqliteMode ||
                isSuccessfulLateWake404RealSqliteMode ||
                isFailedRecheck404RealSqliteMode) &&
              id === 1
            ) {
              return watchAntigravityPromptOutcome(realProfileDir!, realSessionId, turnStart).pipe(
                Effect.map((realCheck) =>
                  Object.assign(
                    (
                      result: EffectAcpSchema.PromptResponse,
                      checkOptions?: Parameters<typeof realCheck>[1],
                    ) =>
                      checkOptions?.stopBeforeUserInputAfter !== undefined
                        ? Deferred.succeed(pendingUsageEntered, undefined).pipe(
                            Effect.andThen(Deferred.await(pendingUsageRelease)),
                            Effect.andThen(
                              realCheck(result, {
                                ...checkOptions,
                                onStepBound: (idx) => {
                                  delayedWakeCheckStepBound = idx;
                                  checkOptions.onStepBound?.(idx);
                                },
                              }),
                            ),
                            Effect.tap((outcome) =>
                              Effect.sync(() => {
                                delayedWakeCheckOutcome =
                                  outcome === undefined ||
                                  outcome === "completed" ||
                                  outcome === "inconclusive"
                                    ? outcome
                                    : {
                                        code: outcome.failure.code,
                                        evidenceId: outcome.evidenceId,
                                      };
                              }),
                            ),
                          )
                        : realCheck(result, checkOptions),
                    realCheck.baselineUnavailable === true
                      ? { baselineUnavailable: true as const }
                      : {},
                  ),
                ),
              );
            }
            if (isFailedRecheck404RealSqliteMode && id === 2) {
              return watchAntigravityPromptOutcome(realProfileDir!, realSessionId, turnStart).pipe(
                Effect.map((realCheck) =>
                  Object.assign(
                    (
                      result: EffectAcpSchema.PromptResponse,
                      checkOptions?: Parameters<typeof realCheck>[1],
                    ) => {
                      turn2CheckCalls += 1;
                      return turn2CheckCalls >= 2
                        ? Effect.succeed("inconclusive" as const)
                        : realCheck(result, checkOptions);
                    },
                    {
                      baseCheck: realCheck,
                      ...(realCheck.hasUserInputSinceBaseline === undefined
                        ? {}
                        : { hasUserInputSinceBaseline: realCheck.hasUserInputSinceBaseline }),
                    },
                  ),
                ),
              );
            }
            if (isTimedOutUpperBoundRealSqliteMode && id === 2) {
              // Watcher factory stalls past Turn 2's 5s handoff budget so baseline capture returns undefined.
              return Deferred.succeed(pauseEntered, undefined).pipe(Effect.andThen(Effect.never));
            }
            if (isUnavailableUpperBoundRealSqliteMode && id === 2) {
              // SQLite is exclusively locked while Turn 2 captures its baseline -> returns typedOnly.
              return Effect.acquireUseRelease(
                Effect.sync(() => {
                  const conn = new NodeSqlite.DatabaseSync(realDbPath!);
                  conn.exec("BEGIN EXCLUSIVE");
                  return conn;
                }),
                () => watchAntigravityPromptOutcome(realProfileDir!, realSessionId, turnStart),
                (conn) =>
                  Effect.sync(() => {
                    try {
                      conn.exec("ROLLBACK");
                    } finally {
                      conn.close();
                    }
                  }),
              );
            }
            if (
              isLateWakeFailureRealSqliteMode ||
              isLateWakeCommitAfterEarlyCheckRealSqliteMode ||
              isLateWakeWatchdogRealSqliteMode ||
              isLateWakeUnansweredWatchdogRealSqliteMode ||
              isLateWakeSteeredRealSqliteMode ||
              isDelayedWakeUserFailureRealSqliteMode ||
              isUnavailableUpperBoundRealSqliteMode ||
              isTimedOutUpperBoundRealSqliteMode ||
              isSuccessfulLateWake404RealSqliteMode ||
              isFailedRecheck404RealSqliteMode ||
              isOmittedUsagePromptEchoMode ||
              isOmittedUsageDistinctMessageIdMode ||
              isSessionMetadataPreservesWakeIdMode
            ) {
              return watchAntigravityPromptOutcome(realProfileDir!, realSessionId, turnStart);
            }
            if (isUnavailableRefreshRealSqliteMode) {
              if (id === 2) {
                return watchAntigravityPromptOutcome(
                  realProfileDir!,
                  realSessionId,
                  turnStart,
                ).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      // Wake records 502 right after Turn 2 captures its initial usable baseline.
                      appendRealSteps([
                        [
                          17,
                          Buffer.concat([
                            Buffer.from([0x0a, 0x24]),
                            Buffer.from(
                              "Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad Gateway, Status: 502 Bad Gateway, Details: []",
                            ),
                          ]),
                        ],
                      ]);
                    }),
                  ),
                );
              }
              if (id === 3) {
                // SQLite is exclusively locked during refresh -> returns typedOnly (baselineUnavailable).
                return Effect.acquireUseRelease(
                  Effect.sync(() => {
                    const conn = new NodeSqlite.DatabaseSync(realDbPath!);
                    conn.exec("BEGIN EXCLUSIVE");
                    return conn;
                  }),
                  () => watchAntigravityPromptOutcome(realProfileDir!, realSessionId, turnStart),
                  (conn) =>
                    Effect.sync(() => {
                      try {
                        conn.exec("ROLLBACK");
                      } finally {
                        conn.close();
                      }
                    }),
                );
              }
              return watchAntigravityPromptOutcome(realProfileDir!, realSessionId, turnStart);
            }
            if (
              (isPendingUsageAfterTimeoutMode || isSteeredPreservedContinuationMode) &&
              id === 2
            ) {
              return Deferred.succeed(pauseEntered, undefined).pipe(Effect.andThen(Effect.never));
            }
            if (isAsyncPublishedWake502Mode && id === 3) {
              // Refresh after async wake 502 is unavailable -> adapter must retain id===2 bounded by evidenceId 5.
              return Effect.succeed(
                Object.assign(() => Effect.undefined, { baselineUnavailable: true as const }),
              );
            }
            if (mode === "outcome baseline capture" && id === 2) {
              return Deferred.succeed(pauseEntered, undefined).pipe(
                Effect.andThen(Deferred.await(pauseRelease)),
                Effect.as(() => Effect.succeed("completed" as const)),
              );
            }
            if (mode === "wake failure written between snapshot and baseline" && id === 2) {
              // Simulate SQLite recording the wake 502 after the initial snapshot read clean
              // and right before Turn 2's baseline read, with no second ACP notification.
              wakeFailed = true;
            }
            if (isSerializedBurstMode && id >= 2 && id <= 4) {
              return Effect.gen(function* () {
                yield* sessionUpdateHandler!({
                  sessionId: "mock-session-1",
                  update: {
                    sessionUpdate: "agent_message_chunk",
                    content: { type: "text", text: `wake-opt-${id}` },
                  },
                }).pipe(Effect.orDie);
                return () => Effect.succeed("completed" as const);
              });
            }
            if (isSerializedBurstMode && id === 5) {
              // Inside serialized fallback (holding runtimeCallbackPermit), deliver a sequential
              // wake burst mirroring protocol.ts:868–872 so chunk2 and usage_update queue behind chunk1.
              return Effect.gen(function* () {
                wakeFailed = true;
                yield* Effect.forEach(
                  [
                    {
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "agent_message_chunk" as const,
                        content: { type: "text" as const, text: "wake-a" },
                      },
                    },
                    {
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "agent_message_chunk" as const,
                        content: { type: "text" as const, text: "wake-b" },
                      },
                    },
                    {
                      sessionId: "mock-session-1",
                      update: { sessionUpdate: "usage_update" as const, size: 100, used: 11 },
                    },
                  ],
                  (notification) => sessionUpdateHandler!(notification),
                  { discard: true },
                ).pipe(Effect.forkDetach);
                yield* Effect.yieldNow;
                return () => Effect.succeed("completed" as const);
              });
            }
            if (isContinuousWakeTrafficMode && id >= 2) {
              return Effect.gen(function* () {
                if (remainingContinuousWakeChunks > 0) {
                  remainingContinuousWakeChunks -= 1;
                  yield* sessionUpdateHandler!({
                    sessionId: "mock-session-1",
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: `wake-${remainingContinuousWakeChunks}` },
                    },
                  }).pipe(Effect.forkDetach);
                  yield* Effect.yieldNow;
                }
                return () => Effect.succeed("completed" as const);
              });
            }
            const baselineSawWakeFailure = wakeFailed;
            if (id === 2) {
              turn2BaselineSawWakeFailure = baselineSawWakeFailure;
            }
            return Effect.succeed((_result, checkOptions) => {
              if (isTentativeOverwrittenMode) {
                if (id === 1) {
                  firstWatchChecks += 1;
                  if (firstWatchChecks === 1) {
                    return Effect.succeed("completed" as const);
                  }
                  const ignoreAtOrBefore = checkOptions?.ignoreErrorAtOrBefore;
                  if (ignoreAtOrBefore !== undefined && ignoreAtOrBefore >= 3) {
                    return Effect.undefined;
                  }
                  return Effect.succeed({
                    failure: { ...badGateway, message: "Stale tentative 502" },
                    threadDisposition: "reusable" as const,
                    evidenceId: 3,
                  });
                }
                if (id === 2) {
                  secondWatchChecks += 1;
                  if (secondWatchChecks === 1) {
                    // Stale snapshot read pauses while concurrent usage check publishes confirmed B.
                    return Deferred.succeed(pauseEntered, undefined).pipe(
                      Effect.andThen(Deferred.await(pauseRelease)),
                      Effect.as("completed" as const),
                    );
                  }
                  wakeFailed = true;
                  return Effect.succeed({
                    failure: { ...badGateway, message: "Confirmed async 502" },
                    threadDisposition: "reusable" as const,
                    evidenceId: 7,
                  });
                }
                const ignoreAtOrBefore = checkOptions?.ignoreErrorAtOrBefore;
                return Effect.succeed(
                  wakeFailed && (ignoreAtOrBefore === undefined || ignoreAtOrBefore < 7)
                    ? ({
                        failure: { ...badGateway, message: "Confirmed async 502" },
                        threadDisposition: "reusable" as const,
                        evidenceId: 7,
                      } as const)
                    : ("completed" as const),
                );
              }
              if (
                id === 1 &&
                (isPendingUsageAfterTimeoutMode || isSteeredPreservedContinuationMode)
              ) {
                firstWatchChecks += 1;
                if (firstWatchChecks === 1) {
                  return Effect.succeed("completed" as const);
                }
                return Deferred.succeed(pendingUsageEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(pendingUsageRelease)),
                  Effect.tap(() =>
                    Effect.sync(() => {
                      late502Delivered = true;
                    }),
                  ),
                  Effect.as({
                    failure: badGateway,
                    threadDisposition: "reusable" as const,
                    evidenceId: 3,
                  }),
                );
              }
              if (isSteeredPreservedContinuationMode && id === 3) {
                return Effect.succeed({
                  failure: badGateway,
                  threadDisposition: "reusable" as const,
                  evidenceId: 4,
                });
              }
              if (isAsyncPublishedWake502Mode) {
                if (id === 1) {
                  firstWatchChecks += 1;
                  if (firstWatchChecks === 1) {
                    return Effect.succeed("completed" as const);
                  }
                  if (firstWatchChecks === 2) {
                    // Pending wake check exceeds the 3.5s pre-watch reserve and publishes 502 at 4.0s
                    // via its async callback before reconcileWakeFailureAfterBaseline resumes.
                    return Deferred.succeed(pendingUsageEntered, undefined).pipe(
                      Effect.andThen(Effect.sleep("4 seconds")),
                      Effect.tap(() =>
                        Effect.sync(() => {
                          wakeFailed = true;
                        }),
                      ),
                      Effect.as({
                        failure: badGateway,
                        threadDisposition: "reusable" as const,
                        evidenceId: 5,
                      }),
                    );
                  }
                  return Effect.succeed({
                    failure: badGateway,
                    threadDisposition: "reusable" as const,
                    evidenceId: 5,
                  });
                }
                if (id === 2) {
                  const ignoreAtOrBefore = checkOptions?.ignoreErrorAtOrBefore;
                  return Effect.succeed(
                    wakeFailed && (ignoreAtOrBefore === undefined || ignoreAtOrBefore < 5)
                      ? ({
                          failure: badGateway,
                          threadDisposition: "reusable" as const,
                          evidenceId: 5,
                        } as const)
                      : ("completed" as const),
                  );
                }
              }
              if (id === 1 && isSharedBudgetMode) {
                firstWatchChecks += 1;
                if (firstWatchChecks === 1) {
                  return Effect.succeed("completed" as const);
                }
                if (firstWatchChecks === 2) {
                  // Pending usage_update check consumes 4.9s of the shared 5s handoff budget.
                  return Deferred.succeed(pendingUsageEntered, undefined).pipe(
                    Effect.andThen(Effect.sleep("4900 millis")),
                    Effect.as("completed" as const),
                  );
                }
                // Follow-up snapshot check hangs; must share the remaining 0.1s budget, not a fresh 5s.
                return Effect.never;
              }
              if (id === 2 && isSharedBudgetMode) {
                return Effect.succeed({
                  failure: badGateway,
                  threadDisposition: "reusable" as const,
                  evidenceId: 9,
                });
              }
              if (mode === "wake failure written during snapshot") {
                if (id === 1) {
                  if (!wakeBuffered) {
                    return Effect.succeed("completed" as const);
                  }
                  wakeFailed = true;
                  return Effect.succeed({
                    failure: badGateway,
                    threadDisposition: "reusable",
                    evidenceId: 3,
                  } as const);
                }
                // If Turn 2 captured its baseline before snapshotBufferedWakeFailure wrote the
                // 502, Turn 2's watcher would see the stale 502 and fail the user turn.
                return Effect.succeed(
                  !baselineSawWakeFailure && wakeFailed
                    ? ({
                        failure: badGateway,
                        threadDisposition: "reusable",
                        evidenceId: 3,
                      } as const)
                    : ("completed" as const),
                );
              }
              if (mode === "wake failure written between snapshot and baseline") {
                if (id === 1 && wakeFailed) {
                  return Effect.succeed({
                    failure: badGateway,
                    threadDisposition: "reusable",
                    evidenceId: 3,
                  } as const);
                }
                return Effect.succeed(
                  !baselineSawWakeFailure && wakeFailed
                    ? ({
                        failure: badGateway,
                        threadDisposition: "reusable",
                        evidenceId: 3,
                      } as const)
                    : ("completed" as const),
                );
              }
              if (id === 1 && wakeFailed) {
                return Effect.succeed({
                  failure: badGateway,
                  threadDisposition: "reusable",
                } as const);
              }
              if (id === 2 && mode === "live check timeout") {
                turn2CheckCalls += 1;
                if (turn2CheckCalls >= 2) {
                  return Effect.never;
                }
              }
              return Effect.succeed("completed" as const);
            });
          },
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              handleRequestPermission: (handler) =>
                Effect.sync(() => {
                  requestPermissionHandler = handler;
                }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
              prompt: (_payload, promptOptions) =>
                Effect.gen(function* () {
                  promptCalls += 1;
                  if (promptOptions?.dispatched !== undefined) {
                    yield* Deferred.succeed(promptOptions.dispatched, undefined);
                  }
                  if (isUnavailableRefreshRealSqliteMode && promptCalls === 2) {
                    // Turn 2 prompt 1 answers in SQLite, then pauses so a user steer can follow.
                    appendRealSteps([[15, Buffer.from("Turn 2 initial planner reply")]]);
                    yield* sessionUpdateHandler!({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Answer 2" },
                      },
                    });
                    yield* Deferred.succeed(turn2PromptStarted, undefined);
                    return yield* Deferred.await(turn2PromptGate);
                  }
                  if (isUnavailableRefreshRealSqliteMode && promptCalls === 3) {
                    // Steered prompt hits a 404 after Turn 2 already reached the model; must be retryable.
                    appendRealSteps([
                      [
                        17,
                        Buffer.concat([
                          Buffer.from([0x0a, 0x24]),
                          Buffer.from(
                            "Agent execution terminated due to error.\u0012agent executor error: Error 404, Message: Requested entity was not found., Status: NOT_FOUND, Details: []",
                          ),
                        ]),
                      ],
                    ]);
                    return { stopReason: "end_turn" as const };
                  }
                  if (isUnavailableRefreshRealSqliteMode && promptCalls === 4) {
                    // Automatic retry confirms Turn 2 preserved its original promptBaselines identity.
                    appendRealSteps([[15, Buffer.from("Recovered steer answer")]]);
                    yield* sessionUpdateHandler!({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Recovered steer answer" },
                      },
                    });
                    yield* Deferred.succeed(turn2RetryPromptStarted, undefined);
                    return { stopReason: "end_turn" as const };
                  }
                  if (isContinuousWakeTrafficMode && promptCalls === 2) {
                    yield* sessionUpdateHandler!({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Answer 2" },
                      },
                    });
                    yield* Deferred.succeed(turn2PromptStarted, undefined);
                    return yield* Deferred.await(turn2PromptGate);
                  }
                  if (
                    (isTentativeOverwrittenMode || isContinuationCarryoverReplayMode) &&
                    promptCalls === 1
                  ) {
                    return yield* Deferred.await(turn1PromptGate);
                  }
                  if (promptCalls === 2) {
                    if (isContinuationCarryoverReplayMode) {
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: {
                          sessionUpdate: "agent_message_chunk",
                          messageId: "turn-2-msg",
                          content: { type: "text", text: "Answer 2" },
                        },
                      });
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: { sessionUpdate: "usage_update", size: 100, used: 20 },
                      });
                      return { stopReason: "end_turn" as const };
                    }
                    if (isLateWakeUnansweredWatchdogRealSqliteMode) {
                      // Wake sends usage_update BEFORE SQLite commits its DONE planner response;
                      // wait for the early wake check, commit ONLY the wake's planner response,
                      // and hang Turn 2 without recording USER_INPUT or a user answer.
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: { sessionUpdate: "usage_update", size: 100, used: 11 },
                      });
                      yield* Deferred.await(earlyWakeCheckDone);
                      yield* Effect.yieldNow;
                      appendRealSteps([[15, Buffer.from("Wake late planner reply")]]);
                      yield* Deferred.succeed(turn2PromptStarted, undefined);
                      return yield* Effect.never;
                    }
                    if (
                      isLateWakeCommitAfterEarlyCheckRealSqliteMode ||
                      isLateWakeWatchdogRealSqliteMode ||
                      isLateWakeSteeredRealSqliteMode
                    ) {
                      // Wake sends usage_update BEFORE SQLite flushes its 502; wait for that
                      // early wake check to complete before SQLite commits wake 502 + user reply.
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: { sessionUpdate: "usage_update", size: 100, used: 11 },
                      });
                      yield* Deferred.await(earlyWakeCheckDone);
                      yield* Effect.yieldNow;
                      appendRealSteps([
                        [
                          17,
                          Buffer.concat([
                            Buffer.from([0x0a, 0x24]),
                            Buffer.from(
                              "Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad Gateway, Status: 502 Bad Gateway, Details: []",
                            ),
                          ]),
                        ],
                        [14, Buffer.from("User 2")],
                        [15, Buffer.from("Answer 2")],
                      ]);
                      if (isLateWakeWatchdogRealSqliteMode) {
                        yield* sessionUpdateHandler!({
                          sessionId: "mock-session-1",
                          update: {
                            sessionUpdate: "agent_message_chunk",
                            content: { type: "text", text: "Answer 2" },
                          },
                        });
                        yield* Deferred.succeed(turn2PromptStarted, undefined);
                        // Hang session/prompt forever so the inactivity watchdog retires it.
                        return yield* Effect.never;
                      }
                      if (isLateWakeSteeredRealSqliteMode) {
                        yield* sessionUpdateHandler!({
                          sessionId: "mock-session-1",
                          update: {
                            sessionUpdate: "agent_message_chunk",
                            content: { type: "text", text: "Answer 2" },
                          },
                        });
                        yield* sessionUpdateHandler!({
                          sessionId: "mock-session-1",
                          update: { sessionUpdate: "usage_update", size: 100, used: 20 },
                        });
                        yield* Deferred.succeed(turn2PromptStarted, undefined);
                        return yield* Deferred.await(turn2PromptGate);
                      }
                    }
                    if (isWakeBeforeBaselineMode) {
                      // Second chunk and usage_update of a wake that began BEFORE baseline capture
                      // arrive after prompt dispatch and must stay in wakeBuffer.
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: {
                          sessionUpdate: "agent_message_chunk",
                          messageId: "wake-msg-1",
                          content: { type: "text", text: "wake-before-2" },
                        },
                      });
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: { sessionUpdate: "usage_update", size: 100, used: 11 },
                      });
                    }
                    if (isMixedKindUnnamedWakeMode) {
                      // First explicit assistant messageId latches onto the unnamed assistant chunk,
                      // and the wake's first thought (arriving after assistant) plus a matching
                      // second thought chunk both stay in wakeBuffer without crossing message kinds.
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: {
                          sessionUpdate: "agent_message_chunk",
                          messageId: "answer-1",
                          content: { type: "text", text: "wake-named-2" },
                        },
                      });
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: {
                          sessionUpdate: "agent_thought_chunk",
                          messageId: "reason-1",
                          content: { type: "text", text: "wake-thought-1" },
                        },
                      });
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: {
                          sessionUpdate: "agent_thought_chunk",
                          messageId: "reason-1",
                          content: { type: "text", text: "wake-thought-2" },
                        },
                      });
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: { sessionUpdate: "usage_update", size: 100, used: 11 },
                      });
                    }
                    if (isLateWakeFailureRealSqliteMode) {
                      // Preserved wake writes a 502 at step 1 AFTER Turn 2's baseline (step 0) and
                      // closes with usage_update; Turn 2 then succeeds cleanly at steps 2–3.
                      appendRealSteps([
                        [
                          17,
                          Buffer.concat([
                            Buffer.from([0x0a, 0x24]),
                            Buffer.from(
                              "Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad Gateway, Status: 502 Bad Gateway, Details: []",
                            ),
                          ]),
                        ],
                      ]);
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: {
                          sessionUpdate: "agent_message_chunk",
                          messageId: "wake-late-1",
                          content: { type: "text", text: "wake-late-2" },
                        },
                      });
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: { sessionUpdate: "usage_update", size: 100, used: 11 },
                      });
                      appendRealSteps([
                        [14, Buffer.from("User 2")],
                        [15, Buffer.from("Answer 2")],
                      ]);
                    }
                    if (
                      isUnavailableUpperBoundRealSqliteMode ||
                      isTimedOutUpperBoundRealSqliteMode
                    ) {
                      // Wake closes cleanly; Turn 2 writes USER_INPUT + INVALID_ARGUMENT after its
                      // baseline was unavailable (SQLITE_BUSY or timed-out watcher factory).
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: { sessionUpdate: "usage_update", size: 100, used: 11 },
                      });
                      appendRealSteps([
                        [14, Buffer.from("User 2")],
                        [
                          17,
                          Buffer.concat([
                            Buffer.from([0x0a, 0x24]),
                            Buffer.from(
                              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
                            ),
                          ]),
                        ],
                      ]);
                      yield* Deferred.succeed(turn2PromptStarted, undefined);
                    }
                    if (isDelayedWakeUserFailureRealSqliteMode) {
                      // Wake writes 502 at step 1 and closes; its async SQLite check pauses until
                      // after Turn 2 writes USER_INPUT at step 2 and INVALID_ARGUMENT at step 3.
                      appendRealSteps([
                        [
                          17,
                          Buffer.concat([
                            Buffer.from([0x0a, 0x24]),
                            Buffer.from(
                              "Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad Gateway, Status: 502 Bad Gateway, Details: []",
                            ),
                          ]),
                        ],
                      ]);
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: { sessionUpdate: "usage_update", size: 100, used: 11 },
                      });
                      appendRealSteps([
                        [14, Buffer.from("User 2")],
                        [
                          17,
                          Buffer.concat([
                            Buffer.from([0x0a, 0x24]),
                            Buffer.from(
                              "Agent execution terminated due to error.\u0012agent executor error: Error 400, Message: Request contains an invalid argument., Status: INVALID_ARGUMENT, Details: []",
                            ),
                          ]),
                        ],
                      ]);
                      yield* Deferred.succeed(turn2PromptStarted, undefined);
                    }
                    if (isSuccessfulLateWake404RealSqliteMode || isFailedRecheck404RealSqliteMode) {
                      // Clean wake writes PLANNER_RESPONSE at step 1 after Turn 2's baseline (step 0)
                      // and closes; Turn 2 then hits 404 at step 3 before answering.
                      appendRealSteps([[15, Buffer.from("Wake clean planner reply")]]);
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: { sessionUpdate: "usage_update", size: 100, used: 11 },
                      });
                      appendRealSteps([
                        [14, Buffer.from("User 2")],
                        [
                          17,
                          Buffer.concat([
                            Buffer.from([0x0a, 0x24]),
                            Buffer.from(
                              "Agent execution terminated due to error.\u0012agent executor error: Error 404, Message: Requested entity was not found., Status: NOT_FOUND, Details: []",
                            ),
                          ]),
                        ],
                      ]);
                      yield* Deferred.succeed(turn2PromptStarted, undefined);
                    }
                    if (
                      isOmittedUsagePromptEchoMode ||
                      isOmittedUsageDistinctMessageIdMode ||
                      isSessionMetadataPreservesWakeIdMode
                    ) {
                      // Wake writes a late 502 at step 1 AFTER Turn 2's baseline and omits usage_update;
                      // Turn 2 writes USER_INPUT at step 2 and PLANNER_RESPONSE at step 3.
                      appendRealSteps([
                        [
                          17,
                          Buffer.concat([
                            Buffer.from([0x0a, 0x24]),
                            Buffer.from(
                              "Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad Gateway, Status: 502 Bad Gateway, Details: []",
                            ),
                          ]),
                        ],
                        [14, Buffer.from("User 2")],
                        [15, Buffer.from("Answer 2")],
                      ]);
                    }
                    if (isSessionMetadataPreservesWakeIdMode) {
                      // Session metadata arrives after USER_INPUT is visible in SQLite, followed by
                      // another chunk carrying the open wake's messageId. Metadata must not clear
                      // preAttachWakeAssistantMessageId or leak the wake chunk into Turn 2.
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: { sessionUpdate: "session_info_update", title: "Mid-wake title" },
                      });
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: {
                          sessionUpdate: "agent_message_chunk",
                          messageId: "wake-msg-1",
                          content: { type: "text", text: "wake-after-meta" },
                        },
                      });
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: { sessionUpdate: "usage_update", size: 100, used: 11 },
                      });
                    }
                    if (isOmittedUsagePromptEchoMode) {
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: {
                          sessionUpdate: "user_message_chunk",
                          content: { type: "text", text: "User turn 2 echo" },
                        },
                      });
                    }
                    yield* sessionUpdateHandler!({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        ...(isOmittedUsageDistinctMessageIdMode ||
                        isSessionMetadataPreservesWakeIdMode ||
                        isWakeBeforeBaselineMode ||
                        isMixedKindUnnamedWakeMode ||
                        isSteeredCleanInferredWakeMode
                          ? { messageId: "turn-2-msg" }
                          : {}),
                        content: { type: "text", text: "Answer 2" },
                      },
                    });
                    if (
                      isSerializedBurstMode ||
                      isTentativeOverwrittenMode ||
                      isWakeBeforeBaselineMode ||
                      isMixedKindUnnamedWakeMode ||
                      isOmittedUsagePromptEchoMode ||
                      isOmittedUsageDistinctMessageIdMode ||
                      isSessionMetadataPreservesWakeIdMode ||
                      isLateWakeFailureRealSqliteMode ||
                      isLateWakeCommitAfterEarlyCheckRealSqliteMode ||
                      isDelayedWakeUserFailureRealSqliteMode ||
                      isUnavailableUpperBoundRealSqliteMode ||
                      isTimedOutUpperBoundRealSqliteMode ||
                      isSuccessfulLateWake404RealSqliteMode ||
                      isFailedRecheck404RealSqliteMode ||
                      isSteeredCleanInferredWakeMode
                    ) {
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: { sessionUpdate: "usage_update", size: 100, used: 20 },
                      });
                    }
                  }
                  if (isLateWakeSteeredRealSqliteMode && promptCalls === 3) {
                    appendRealSteps([
                      [14, Buffer.from("Steer 2b")],
                      [15, Buffer.from("Steer answer 2b")],
                    ]);
                    yield* sessionUpdateHandler!({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Steer answer 2b" },
                      },
                    });
                    yield* sessionUpdateHandler!({
                      sessionId: "mock-session-1",
                      update: { sessionUpdate: "usage_update", size: 100, used: 24 },
                    });
                    return { stopReason: "end_turn" as const };
                  }
                  if (
                    (isSteeredCleanInferredWakeMode ||
                      isLiveReplyDuringContinuationCarryoverMode) &&
                    promptCalls === 3
                  ) {
                    if (isLiveReplyDuringContinuationCarryoverMode) {
                      yield* Deferred.succeed(steeredPromptStarted, undefined);
                      const steerResult = yield* Deferred.await(steeredPromptGate);
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: {
                          sessionUpdate: "agent_message_chunk",
                          content: { type: "text", text: "Steer reply C" },
                        },
                      });
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: { sessionUpdate: "usage_update", size: 100, used: 30 },
                      });
                      return steerResult;
                    }
                    yield* sessionUpdateHandler!({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Steer response" },
                      },
                    });
                    yield* sessionUpdateHandler!({
                      sessionId: "mock-session-1",
                      update: { sessionUpdate: "usage_update", size: 100, used: 25 },
                    });
                    return { stopReason: "end_turn" as const };
                  }
                  if (isSteeredPreservedContinuationMode && promptCalls === 3) {
                    yield* Deferred.succeed(steeredPromptStarted, undefined);
                    const result = yield* Deferred.await(steeredPromptGate);
                    yield* sessionUpdateHandler!({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Clean steered continuation reply" },
                      },
                    });
                    yield* sessionUpdateHandler!({
                      sessionId: "mock-session-1",
                      update: { sessionUpdate: "usage_update", size: 100, used: 20 },
                    });
                    return result;
                  }
                  return { stopReason: "end_turn" as const };
                }),
            }),
          }),
        },
        selfInvocation,
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationOffers.push(request);
            }).pipe(
              Effect.andThen(
                Effect.suspend(() =>
                  continuationOffers.length >= 2
                    ? Deferred.succeed(secondContinuationOffered, undefined).pipe(Effect.asVoid)
                    : Effect.void,
                ),
              ),
            ),
        },
        testHooks: {
          onAwaitWakeReplay: () =>
            Deferred.succeed(awaitWakeReplayEntered, undefined).pipe(Effect.asVoid),
          afterPromptSettledWithBackgroundWork: () =>
            Effect.suspend(() => {
              settledWithBgCalls += 1;
              return Deferred.succeed(
                settledWithBgCalls === 1 ? turn1SettledWithBg : turn2SettledWithBg,
                undefined,
              ).pipe(Effect.asVoid);
            }),
        },
      });
      const threadId = ThreadId.make(`thread-acp-wake-failure-${mode.replaceAll(" ", "-")}`);
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          `provider-session-wake-failure-${mode.replaceAll(" ", "-")}`,
        ),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const awaitTurnEvents = (ordinal: number) =>
        Effect.gen(function* () {
          const providerTurnId = idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, `mock-session-1:turn:${ordinal}`),
          });
          const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
          while (true) {
            const event = yield* Queue.take(events);
            collected.push(event);
            if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
              return { terminal: event, events: collected };
            }
          }
        });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 1,
        }),
      );
      if (isContinuationCarryoverReplayMode) {
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool-child-replay",
            title: "Carryover worker",
            kind: "execute",
            status: "in_progress",
          },
        });
        yield* Deferred.succeed(turn1PromptGate, { stopReason: "end_turn" });
        yield* Deferred.await(turn1SettledWithBg);
        const turn1Id = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        yield* runtime.interruptTurn({ providerThread, providerTurnId: turn1Id });
        assert.equal((yield* awaitTurnEvents(1)).terminal.status, "interrupted");
        // Buffer Wake 1 ("Old wake A", no usage_update), then run Turn 2 which closes Wake 1 via
        // inferred boundary (distinct messageId) while carrying over the running child subagent.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "wake-a",
            content: { type: "text", text: "Old wake A" },
          },
        });
        assert.lengthOf(continuationOffers, 1);
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 2,
          }),
        );
        yield* Deferred.await(turn2SettledWithBg);
        const turn2Id = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        });
        yield* runtime.interruptTurn({ providerThread, providerTurnId: turn2Id });
        assert.equal((yield* awaitTurnEvents(2)).terminal.status, "interrupted");
        // Complete the carried-over child while no turn is active (projectsLateUpdates is false
        // after an interrupted root), so Continuation Turn 3 projects its terminal on attach.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text: "CHILD_DONE:child-replay-1" },
          },
        });
        assert.isTrue(Option.isSome(yield* continuationOffers[0]!.dispatchIfCurrent!(Effect.void)));
        const continuationFiber = yield* runtime
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 3,
              messageCreatedBy: "agent",
              messageCreationSource: "provider",
              messageText: "Background task completed.",
            }),
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(carryoverDrainEntered);
        const turn3Id = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:3"),
        });
        if (isPermissionDuringContinuationCarryoverMode || isInterruptedContinuationStartupMode) {
          // A root permission request arrives while projectDeferredCarryoverTerminals is paused
          // and deterministically reaches the awaitWakeReplay barrier before we proceed.
          const permissionFiber = yield* requestPermissionHandler!(
            {
              sessionId: "mock-session-1",
              toolCall: {
                toolCallId: "call_replay_perm",
                title: "Follow-up tool",
                kind: "execute",
                status: "pending",
              },
              options: [
                { optionId: "allow_once", name: "Allow", kind: "allow_once" },
                { optionId: "reject_once", name: "Reject", kind: "reject_once" },
              ],
            },
            { requestId: "req-replay-perm", method: "session/request_permission" },
          ).pipe(Effect.forkScoped);
          yield* Deferred.await(awaitWakeReplayEntered);
          if (isInterruptedContinuationStartupMode) {
            // Queue live reply B + usage_update while carryover projection is paused, then
            // interrupt continuation startup while permissionFiber is blocked on wakeReplayCompleted.
            yield* sessionUpdateHandler!({
              sessionId: "mock-session-1",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Live reply B" },
              },
            });
            yield* sessionUpdateHandler!({
              sessionId: "mock-session-1",
              update: { sessionUpdate: "usage_update", size: 100, used: 26 },
            });
            yield* Fiber.interrupt(continuationFiber);
            const interruptedTurn3 = yield* awaitTurnEvents(3);
            assert.equal(interruptedTurn3.terminal.status, "interrupted");
            // Wait for awaitRequestTurn to wake up, see activeTurn cleared, and offer a fresh continuation.
            yield* Deferred.await(secondContinuationOffered);
            assert.isTrue(
              Option.isSome(yield* continuationOffers[1]!.dispatchIfCurrent!(Effect.void)),
            );
            yield* runtime.startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                now: yield* DateTime.now,
                ordinal: 4,
                messageCreatedBy: "agent",
                messageCreationSource: "provider",
                messageText: "Background task completed.",
              }),
            );
            const permissionResponse = yield* Fiber.join(permissionFiber);
            assert.deepEqual(permissionResponse, {
              outcome: { outcome: "selected", optionId: "allow_once" },
            });
            yield* sessionUpdateHandler!({
              sessionId: "mock-session-1",
              update: { sessionUpdate: "usage_update", size: 100, used: 28 },
            });
            yield* TestClock.adjust("3 seconds");
            const turn4 = yield* awaitTurnEvents(4);
            assert.equal(turn4.terminal.status, "completed");
            const finalAssistantById = new Map<string, string>();
            for (const event of turn4.events) {
              if (event.type === "message.updated" && event.message.role === "assistant") {
                finalAssistantById.set(event.message.id, event.message.text);
              }
            }
            assert.deepEqual(
              Array.from(finalAssistantById.values()),
              ["Old wake A", "Live reply B"],
              "interrupted continuation startup must preserve buffered Old wake A, inferred closure, and queued Live reply B in order",
            );
            return;
          }
          yield* Deferred.succeed(carryoverDrainRelease, undefined);
          yield* Fiber.join(continuationFiber);
          const permissionResponse = yield* Fiber.join(permissionFiber);
          assert.deepEqual(permissionResponse, {
            outcome: { outcome: "selected", optionId: "allow_once" },
          });
          // Advance 3s with no further chunks: Turn 3 must remain OPEN because the permission
          // response resumed the reply AFTER inferred closure finished replaying.
          yield* TestClock.adjust("3 seconds");
          const emittedBeforeResumedReply: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
          while (true) {
            const polled = yield* Queue.poll(events);
            if (Option.isNone(polled)) break;
            emittedBeforeResumedReply.push(polled.value);
          }
          assert.isFalse(
            emittedBeforeResumedReply.some(
              (event) => event.type === "turn.terminal" && event.providerTurnId === turn3Id,
            ),
            "inferred closure must not prematurely settle Turn 3 after a permission response resumed the reply",
          );
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Permission follow-up" },
            },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "usage_update", size: 100, used: 28 },
          });
          yield* TestClock.adjust("3 seconds");
          const turn3After = yield* awaitTurnEvents(3);
          assert.equal(turn3After.terminal.status, "completed");
          const finalAssistantById = new Map<string, string>();
          for (const event of [...emittedBeforeResumedReply, ...turn3After.events]) {
            if (event.type === "message.updated" && event.message.role === "assistant") {
              finalAssistantById.set(event.message.id, event.message.text);
            }
          }
          assert.deepEqual(Array.from(finalAssistantById.values()), [
            "Old wake A",
            "Permission follow-up",
          ]);
          return;
        }
        // Live reply B arrives while projectDeferredCarryoverTerminals is still running.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Live reply B" },
          },
        });
        yield* Deferred.succeed(carryoverDrainRelease, undefined);
        yield* Fiber.join(continuationFiber);
        // First prove the original 3-second deferred finalize timer stays open WITHOUT steering.
        yield* TestClock.adjust("3 seconds");
        const emittedBeforeSteer: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        while (true) {
          const polled = yield* Queue.poll(events);
          if (Option.isNone(polled)) break;
          emittedBeforeSteer.push(polled.value);
        }
        assert.isFalse(
          emittedBeforeSteer.some(
            (event) => event.type === "turn.terminal" && event.providerTurnId === turn3Id,
          ),
          "inferred closure of Old wake A must not prematurely settle Turn 3 while Live reply B is open",
        );
        // Now steer while Live reply B is still open: steer must defer (proving steerBoundary is open).
        const steerFiber = yield* runtime
          .steerTurn({
            threadId,
            runId: RunId.make(`run:${threadId}:3`),
            providerThread,
            providerTurnId: turn3Id,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-steer-during-live-b"),
              text: "Steer while live B is open",
              attachments: [],
            },
          })
          .pipe(Effect.forkScoped);
        yield* Fiber.join(steerFiber);
        yield* Deferred.await(steeredPromptStarted);
        const emittedBeforeLiveBUsage: Array<ProviderAdapter.ProviderAdapterV2Event> = [
          ...emittedBeforeSteer,
        ];
        let steerStatusBeforeUsage: string | undefined = undefined;
        while (steerStatusBeforeUsage === undefined) {
          const event = yield* Queue.take(events);
          emittedBeforeLiveBUsage.push(event);
          if (
            event.type === "steer.updated" &&
            event.messageId === MessageId.make("msg-steer-during-live-b")
          ) {
            steerStatusBeforeUsage = event.status;
          }
        }
        assert.equal(
          steerStatusBeforeUsage,
          "pending",
          "inferred closure of Old wake A must not leave steer classifier closed while Live reply B is open",
        );
        // Close Live reply B with its usage_update, then let the steer prompt reply and settle.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 25 },
        });
        yield* Deferred.succeed(steeredPromptGate, { stopReason: "end_turn" });
        const turn3After = yield* awaitTurnEvents(3);
        assert.equal(turn3After.terminal.status, "completed");
        const allTurn3Events = [...emittedBeforeLiveBUsage, ...turn3After.events];
        const finalAssistantById = new Map<string, string>();
        for (const event of allTurn3Events) {
          if (event.type === "message.updated" && event.message.role === "assistant") {
            finalAssistantById.set(event.message.id, event.message.text);
          }
        }
        assert.deepEqual(
          Array.from(finalAssistantById.values()),
          ["Old wake A", "Live reply B", "Steer reply C"],
          "buffered wake must replay before a live reply arriving during carryover projection without closing it",
        );
        return;
      }
      if (isTentativeOverwrittenMode) {
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "cmd-bg-tentative",
            title: "Background job",
            kind: "execute",
            status: "in_progress",
          },
        });
        yield* Deferred.succeed(turn1PromptGate, { stopReason: "end_turn" });
        yield* Deferred.await(turn1SettledWithBg);
        const turn1Id = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        yield* runtime.interruptTurn({ providerThread, providerTurnId: turn1Id });
        assert.equal((yield* awaitTurnEvents(1)).terminal.status, "interrupted");
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-bg-tentative",
            status: "completed",
          },
        });
      } else {
        assert.equal((yield* awaitTurnEvents(1)).terminal.status, "completed");
      }

      if (isTentativeOverwrittenMode) {
        // Turn 2's snapshot reads tentative failure A (id 3) and pauses on id===2;
        // meanwhile a wake usage_update publishes confirmed failure B (id 7).
        const userTurnFiber = yield* runtime
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 2,
            }),
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(pauseEntered);
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "502 Bad Gateway" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 10 },
        });
        yield* TestClock.adjust("50 millis");
        yield* Deferred.succeed(pauseRelease, undefined);
        yield* Fiber.join(userTurnFiber);
      } else if (
        isWakeBeforeBaselineMode ||
        isMixedKindUnnamedWakeMode ||
        isOmittedUsagePromptEchoMode ||
        isOmittedUsageDistinctMessageIdMode ||
        isSessionMetadataPreservesWakeIdMode ||
        isLateWakeFailureRealSqliteMode ||
        isLateWakeCommitAfterEarlyCheckRealSqliteMode ||
        isLateWakeWatchdogRealSqliteMode ||
        isLateWakeUnansweredWatchdogRealSqliteMode ||
        isLateWakeSteeredRealSqliteMode ||
        isDelayedWakeUserFailureRealSqliteMode ||
        isUnavailableUpperBoundRealSqliteMode ||
        isTimedOutUpperBoundRealSqliteMode ||
        isSuccessfulLateWake404RealSqliteMode ||
        isFailedRecheck404RealSqliteMode ||
        isSteeredCleanInferredWakeMode
      ) {
        if (isWakeBeforeBaselineMode || isMixedKindUnnamedWakeMode) {
          wakeFailed = true;
        }
        // Buffer the first wake chunk BEFORE Turn 2 even starts baseline capture (no usage_update).
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            ...(isWakeBeforeBaselineMode ||
            isOmittedUsageDistinctMessageIdMode ||
            isSessionMetadataPreservesWakeIdMode ||
            isSteeredCleanInferredWakeMode
              ? { messageId: "wake-msg-1" }
              : isLateWakeFailureRealSqliteMode ||
                  isLateWakeCommitAfterEarlyCheckRealSqliteMode ||
                  isLateWakeWatchdogRealSqliteMode ||
                  isLateWakeSteeredRealSqliteMode ||
                  isDelayedWakeUserFailureRealSqliteMode
                ? { messageId: "wake-late-1" }
                : isSuccessfulLateWake404RealSqliteMode ||
                    isFailedRecheck404RealSqliteMode ||
                    isUnavailableUpperBoundRealSqliteMode ||
                    isTimedOutUpperBoundRealSqliteMode ||
                    isLateWakeUnansweredWatchdogRealSqliteMode
                  ? { messageId: "wake-clean-1" }
                  : {}),
            content: {
              type: "text",
              text: isWakeBeforeBaselineMode
                ? "wake-before-1"
                : isMixedKindUnnamedWakeMode
                  ? "wake-unnamed-1"
                  : isSteeredCleanInferredWakeMode
                    ? "Wake text"
                    : isSuccessfulLateWake404RealSqliteMode ||
                        isFailedRecheck404RealSqliteMode ||
                        isUnavailableUpperBoundRealSqliteMode ||
                        isTimedOutUpperBoundRealSqliteMode ||
                        isLateWakeUnansweredWatchdogRealSqliteMode
                      ? "Wake done"
                      : "502 Bad Gateway",
            },
          },
        });
        assert.lengthOf(continuationOffers, 1);
        if (isTimedOutUpperBoundRealSqliteMode) {
          const turn2StartFiber = yield* runtime
            .startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                now: yield* DateTime.now,
                ordinal: 2,
              }),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(pauseEntered);
          yield* TestClock.adjust("5 seconds");
          yield* Fiber.join(turn2StartFiber);
        } else {
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 2,
            }),
          );
        }
        if (isLateWakeWatchdogRealSqliteMode || isLateWakeUnansweredWatchdogRealSqliteMode) {
          yield* Deferred.await(turn2PromptStarted);
          yield* TestClock.adjust("1 minute");
        }
        if (isLateWakeSteeredRealSqliteMode) {
          yield* Deferred.await(turn2PromptStarted);
          const turn2Id = idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
          });
          yield* runtime.steerTurn({
            threadId,
            runId: RunId.make(`run:${threadId}:2`),
            providerThread,
            providerTurnId: turn2Id,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-steer-late-wake-sqlite"),
              text: "Steer 2b",
              attachments: [],
            },
          });
          yield* Deferred.succeed(turn2PromptGate, { stopReason: "end_turn" });
        }
        if (
          isDelayedWakeUserFailureRealSqliteMode ||
          isUnavailableUpperBoundRealSqliteMode ||
          isTimedOutUpperBoundRealSqliteMode ||
          isSuccessfulLateWake404RealSqliteMode ||
          isFailedRecheck404RealSqliteMode
        ) {
          yield* Deferred.await(pendingUsageEntered);
          yield* Deferred.await(turn2PromptStarted);
          yield* Deferred.succeed(pendingUsageRelease, undefined);
        }
      } else if (isSerializedBurstMode) {
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 2,
          }),
        );
      } else if (isPendingUsageAfterTimeoutMode || isSteeredPreservedContinuationMode) {
        // Turn 2 stalls in watchPromptOutcome; at 4.9s a wake usage_update starts an async check,
        // at 5.0s Turn 2's admission budget expires, and the check stays alive for continuation.
        const userTurnFiber = yield* runtime
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 2,
            }),
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(pauseEntered);
        yield* TestClock.adjust("4900 millis");
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "502 Bad Gateway" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 10 },
        });
        yield* Deferred.await(pendingUsageEntered);
        assert.lengthOf(continuationOffers, 1);
        yield* TestClock.adjust("100 millis");
        yield* Fiber.join(userTurnFiber);
        if (isPendingUsageAfterTimeoutMode) {
          yield* TestClock.adjust("100 millis");
          yield* Deferred.succeed(pendingUsageRelease, undefined);
          yield* TestClock.adjust("50 millis");
        }
      } else if (isAsyncPublishedWake502Mode) {
        // Pending wake check takes 4.0s (> 3.5s pre-watch reserve) and publishes 502 at evidenceId 5
        // via its async callback; Turn 2 must still capture its baseline and bound it past 5.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "502 Bad Gateway" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 10 },
        });
        yield* Deferred.await(pendingUsageEntered);
        assert.lengthOf(continuationOffers, 1);
        const userTurnFiber = yield* runtime
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 2,
            }),
          )
          .pipe(Effect.forkScoped);
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.join(userTurnFiber);
      } else if (isSharedBudgetMode) {
        // Pending usage check takes 4.9s and follow-up snapshot hangs; admission must finish within 5s.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Wake progress" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 10 },
        });
        yield* Deferred.await(pendingUsageEntered);
        const startMs = yield* Clock.currentTimeMillis;
        const userTurnFiber = yield* runtime
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 2,
            }),
          )
          .pipe(Effect.forkScoped);
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.join(userTurnFiber);
        const elapsedMs = (yield* Clock.currentTimeMillis) - startMs;
        assert.isAtMost(
          elapsedMs,
          5_000,
          "handoff must share a single 5s deadline across pending checks and snapshot reads",
        );
        assert.isAtLeast(
          watchCalls,
          2,
          "slow pending wake checks must still reserve budget for Turn 2's baseline watcher",
        );
        const turn2 = yield* awaitTurnEvents(2);
        assert.equal(turn2.terminal.status, "failed");
        assert.equal(turn2.terminal.failure?.code, "502");
        return;
      } else if (
        mode === "live check timeout" ||
        mode === "wake failure written during snapshot" ||
        mode === "wake failure written between snapshot and baseline" ||
        isContinuousWakeTrafficMode ||
        isUnavailableRefreshRealSqliteMode
      ) {
        wakeBuffered = true;
        if (mode === "live check timeout" || isContinuousWakeTrafficMode) {
          wakeFailed = true;
        }
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "502 Bad Gateway" },
          },
        });
        assert.lengthOf(continuationOffers, 1);
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 2,
          }),
        );
        if (mode === "wake failure written during snapshot") {
          assert.isTrue(
            turn2BaselineSawWakeFailure,
            "Turn 2 must snapshot buffered wake failures before capturing its own outcome baseline",
          );
        }
        if (isContinuousWakeTrafficMode) {
          assert.isAtLeast(
            watchCalls,
            4,
            "continuous wake traffic must exhaust optimistic attempts and reach serialized fallback",
          );
          assert.isAtMost(
            watchCalls,
            5,
            "continuous wake traffic must bound optimistic retries and finish serialized attach",
          );
          yield* Deferred.await(turn2PromptStarted);
          // Verify Stop interrupts the still-live Turn 2 immediately after bounded admission.
          const turn2Id = idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
          });
          const stopFiber = yield* runtime
            .interruptTurn({ providerThread, providerTurnId: turn2Id })
            .pipe(Effect.forkScoped);
          yield* Deferred.succeed(turn2PromptGate, { stopReason: "cancelled" });
          yield* Fiber.join(stopFiber);
        }
        if (isUnavailableRefreshRealSqliteMode) {
          yield* Deferred.await(turn2PromptStarted);
          const turn2Id = idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
          });
          yield* runtime.steerTurn({
            threadId,
            runId: RunId.make(`run:${threadId}:2`),
            providerThread,
            providerTurnId: turn2Id,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-steer-after-busy-refresh"),
              text: "Follow up",
              attachments: [],
            },
          });
          yield* Deferred.succeed(turn2PromptGate, { stopReason: "end_turn" });
          yield* Deferred.await(turn2RetryPromptStarted);
          assert.equal(
            promptCalls,
            4,
            "working watcher and preserved turn baseline must make post-steer 404 auto-retryable",
          );
        }
      } else {
        // User turn 2 pauses before attaching while a wake records a 502 and buffers output.
        if (mode === "outcome baseline capture") {
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "usage_update", size: 100, used: 10 },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "session_info_update", title: "Old title" },
          });
        }
        const userTurnFiber = yield* runtime
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 2,
            }),
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(pauseEntered);
        wakeFailed = true;
        if (mode === "outcome baseline capture") {
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "usage_update", size: 100, used: 20 },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "session_info_update", title: "Fresh title" },
          });
        }
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "502 Bad Gateway" },
          },
        });
        assert.lengthOf(continuationOffers, 1);

        yield* Deferred.succeed(pauseRelease, undefined);
        yield* Fiber.join(userTurnFiber);
      }

      const turn2 = yield* awaitTurnEvents(2);
      if (mode === "outcome baseline capture") {
        const turn2ActiveUpdates = turn2.events.filter(
          (event): event is Extract<typeof event, { type: "provider_thread.updated" }> =>
            event.type === "provider_thread.updated" && event.sessionScoped !== true,
        );
        assert.isNotEmpty(turn2ActiveUpdates);
        assert.isTrue(
          turn2ActiveUpdates.every(
            (event) =>
              event.providerThread.contextUsage?.usedTokens === 20 &&
              event.providerThread.nativeMetadata?.title === "Fresh title",
          ),
          "usage and metadata updated during async baseline capture must not roll back when Turn 2 attaches",
        );
      }
      if (
        isWakeBeforeBaselineMode ||
        isMixedKindUnnamedWakeMode ||
        isLateWakeFailureRealSqliteMode ||
        isLateWakeCommitAfterEarlyCheckRealSqliteMode ||
        isDelayedWakeUserFailureRealSqliteMode ||
        isUnavailableUpperBoundRealSqliteMode ||
        isTimedOutUpperBoundRealSqliteMode ||
        isSuccessfulLateWake404RealSqliteMode ||
        isFailedRecheck404RealSqliteMode
      ) {
        const turn2ThreadUpdates = turn2.events.filter(
          (event): event is Extract<typeof event, { type: "provider_thread.updated" }> =>
            event.type === "provider_thread.updated",
        );
        const usageUpdates = turn2ThreadUpdates.filter(
          (event) => event.providerThread.contextUsage !== null,
        );
        assert.isAtLeast(
          usageUpdates.length,
          2,
          "expected both pre-attach wake usage_update and Turn 2 usage_update during Turn 2",
        );
        assert.isTrue(
          turn2ThreadUpdates.every(
            (event) => event.providerThread.status === "active" && event.sessionScoped !== true,
          ),
          "late pre-attach wake usage_update must never mark a running provider thread idle",
        );
      }
      if (isContinuousWakeTrafficMode) {
        assert.equal(turn2.terminal.status, "interrupted");
        const turn2Assistant = turn2.events.findLast(
          (event) => event.type === "message.updated" && event.message.role === "assistant",
        );
        assert.equal(
          turn2Assistant?.type === "message.updated" ? turn2Assistant.message.text : null,
          "Answer 2",
          "pre-attach wakes queued behind serialized fallback must not leak into Turn 2's answer",
        );
        return;
      }
      if (isUnavailableUpperBoundRealSqliteMode || isTimedOutUpperBoundRealSqliteMode) {
        assert.equal(
          delayedWakeCheckOutcome,
          "inconclusive",
          "delayed wake check with an unavailable user baseline must stay inconclusive instead of reading Turn 2's error",
        );
        assert.isUndefined(
          delayedWakeCheckStepBound,
          "an unresolved upper bound must not advance the wake step bound",
        );
        assert.isTrue(Option.isSome(yield* continuationOffers[0]!.dispatchIfCurrent!(Effect.void)));
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 3,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
            messageText: "Background task completed.",
          }),
        );
        yield* TestClock.adjust("3 seconds");
        const turn3 = yield* awaitTurnEvents(3);
        assert.equal(
          turn3.terminal.status,
          "completed",
          "queued continuation must not inherit Turn 2's INVALID_ARGUMENT when Turn 2's baseline was unavailable",
        );
        return;
      }
      if (isDelayedWakeUserFailureRealSqliteMode) {
        assert.equal(turn2.terminal.status, "failed");
        assert.equal(
          turn2.terminal.failure?.code,
          "INVALID_ARGUMENT",
          "delayed wake check must not hide a genuine user failure written after USER_INPUT",
        );
        assert.deepEqual(
          delayedWakeCheckOutcome,
          { code: "502 Bad Gateway", evidenceId: 1 },
          "delayed wake check must stay bounded before Turn 2's USER_INPUT and report the wake's 502",
        );
        assert.equal(delayedWakeCheckStepBound, 1);
        return;
      } else if (isSuccessfulLateWake404RealSqliteMode || isFailedRecheck404RealSqliteMode) {
        assert.equal(turn2.terminal.status, "failed");
        assert.equal(turn2.terminal.failure?.code, "NOT_FOUND");
        assert.equal(
          turn2.terminal.failure?.retryable,
          false,
          "successful late wake planner response must not make user turn's first 404 retryable",
        );
        assert.equal(
          promptCalls,
          2,
          "non-retryable 404 after successful late wake must not trigger an automatic continue retry",
        );
        assert.isUndefined(delayedWakeCheckOutcome);
        assert.equal(delayedWakeCheckStepBound, 1);
        if (isFailedRecheck404RealSqliteMode) {
          assert.isAtLeast(
            turn2CheckCalls,
            2,
            "failed recheck case must exercise the inconclusive corrective reread",
          );
        }
        return;
      } else if (isLateWakeWatchdogRealSqliteMode) {
        assert.equal(
          turn2.terminal.status,
          "completed",
          "inactivity watchdog must filter late wake 502 and complete a finished user turn",
        );
        return;
      } else if (isLateWakeUnansweredWatchdogRealSqliteMode) {
        assert.equal(
          turn2.terminal.status,
          "failed",
          "a late successful wake planner response must not complete an unanswered user prompt whose USER_INPUT was never recorded",
        );
        return;
      } else {
        assert.equal(turn2.terminal.status, "completed");
        if (isLateWakeSteeredRealSqliteMode) {
          const finalTurn2Assistants = new Map<string, string>();
          for (const event of turn2.events) {
            if (event.type === "message.updated" && event.message.role === "assistant") {
              finalTurn2Assistants.set(event.message.id, event.message.text);
            }
          }
          assert.deepEqual(
            Array.from(finalTurn2Assistants.values()),
            ["Answer 2", "Steer answer 2b"],
            "steering after a late wake 502 must preserve the prior user reply instead of discarding it",
          );
        } else {
          const turn2Assistant = turn2.events.findLast(
            (event) => event.type === "message.updated" && event.message.role === "assistant",
          );
          assert.equal(
            turn2Assistant?.type === "message.updated" ? turn2Assistant.message.text : null,
            isUnavailableRefreshRealSqliteMode ? "Recovered steer answer" : "Answer 2",
            "buffered wake error text must not leak into the intervening user turn",
          );
        }
        if (isSessionMetadataPreservesWakeIdMode) {
          const turn2AllText = turn2.events
            .filter(
              (event): event is Extract<typeof event, { type: "message.updated" }> =>
                event.type === "message.updated" && event.message.role === "assistant",
            )
            .map((event) => event.message.text)
            .join("\n");
          assert.notInclude(
            turn2AllText,
            "wake-after-meta",
            "session_info_update must not clear preAttachWakeAssistantMessageId and leak matching wake chunks into Turn 2",
          );
          const finalTurn2Thread = turn2.events.findLast(
            (event): event is Extract<typeof event, { type: "provider_thread.updated" }> =>
              event.type === "provider_thread.updated" && event.sessionScoped !== true,
          );
          assert.equal(finalTurn2Thread?.providerThread.nativeMetadata?.title, "Mid-wake title");
        }
        if (isMixedKindUnnamedWakeMode) {
          assert.isFalse(
            turn2.events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "reasoning" &&
                (event.turnItem.text ?? "").includes("wake-thought"),
            ),
            "wake thought chunk matching wake thought messageId must stay off the user turn",
          );
        }
      }

      // Continuation turn 3 must fail with the wake's 502 even though turn 2 succeeded
      // (and even if turn 3's live outcome check times out).
      assert.isTrue(Option.isSome(yield* continuationOffers[0]!.dispatchIfCurrent!(Effect.void)));
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 3,
          messageCreatedBy: "agent",
          messageCreationSource: "provider",
          messageText: "Background task completed.",
        }),
      );
      if (isSteeredPreservedContinuationMode) {
        // Record a known failure on Turn 3's own watcher so steerTurn commits at t=8.5s (1.4s
        // BEFORE the preserved wake check's 9.9s timeout), then keep Turn 3 open and steer it.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Continuation error" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 15 },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Continuation still open" },
          },
        });
        const turn3Id = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:3"),
        });
        const steerFiber = yield* runtime
          .steerTurn({
            threadId,
            runId: RunId.make(`run:${threadId}:3`),
            providerThread,
            providerTurnId: turn3Id,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-steer-preserved-continuation"),
              text: "Steer continuation before old wake check resolves",
              attachments: [],
            },
          })
          .pipe(Effect.forkScoped);
        yield* TestClock.adjust("3500 millis");
        yield* Fiber.join(steerFiber);
        yield* Deferred.await(steeredPromptStarted);
        // Preserved wake check is still live (t=8.5s < 9.9s timeout); release it now and prove
        // its late 502 actually ran and was retired rather than failing the steered reply.
        yield* Deferred.succeed(pendingUsageRelease, undefined);
        yield* TestClock.adjust("100 millis");
        assert.isTrue(
          late502Delivered,
          "preserved wake check must actually deliver its late 502 after steer commit instead of timing out beforehand",
        );
        yield* Deferred.succeed(steeredPromptGate, { stopReason: "end_turn" });
        yield* TestClock.adjust("3 seconds");
        const steeredContinued = yield* awaitTurnEvents(3);
        assert.equal(
          steeredContinued.terminal.status,
          "completed",
          "retired preserved wake check resolving late must not fail a clean steered continuation",
        );
        return;
      }
      if (isSteeredCleanInferredWakeMode) {
        // Steer during the 3-second debounce after a clean wake closed by inferred boundary;
        // Antigravity's steer classifier must treat the prior wake reply as closed and separate
        // the unnamed steer response into a distinct assistant message.
        const turn3Id = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:3"),
        });
        yield* runtime.steerTurn({
          threadId,
          runId: RunId.make(`run:${threadId}:3`),
          providerThread,
          providerTurnId: turn3Id,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("msg-steer-after-inferred-wake"),
            text: "Follow up during debounce",
            attachments: [],
          },
        });
        const steeredContinued = yield* awaitTurnEvents(3);
        assert.equal(steeredContinued.terminal.status, "completed");
        const finalAssistantById = new Map<string, string>();
        for (const event of steeredContinued.events) {
          if (event.type === "message.updated" && event.message.role === "assistant") {
            finalAssistantById.set(event.message.id, event.message.text);
          }
        }
        assert.deepEqual(
          Array.from(finalAssistantById.values()),
          ["Wake text", "Steer response"],
          "inferred wake closure must close the steer classifier so steer output does not merge into wake text",
        );
        return;
      }
      yield* TestClock.adjust("3 seconds");
      if (mode === "live check timeout") {
        yield* TestClock.adjust("10 seconds");
      }
      const continued = yield* awaitTurnEvents(3);
      if (
        isWakeBeforeBaselineMode ||
        isMixedKindUnnamedWakeMode ||
        isLateWakeFailureRealSqliteMode ||
        isLateWakeCommitAfterEarlyCheckRealSqliteMode
      ) {
        const continuedThreadUpdates = continued.events.filter(
          (event): event is Extract<typeof event, { type: "provider_thread.updated" }> =>
            event.type === "provider_thread.updated",
        );
        assert.isNotEmpty(continuedThreadUpdates);
        assert.isTrue(
          continuedThreadUpdates.every(
            (event) => event.providerThread.contextUsage?.usedTokens === 20,
          ),
          "replaying buffered wake usage_update must not roll back newer context usage from Turn 2",
        );
      }
      assert.equal(continued.terminal.status, "failed");
      assert.equal(
        continued.terminal.failure?.message,
        isTentativeOverwrittenMode ? "Confirmed async 502" : "Bad Gateway",
      );
      if (
        isSerializedBurstMode ||
        isWakeBeforeBaselineMode ||
        isMixedKindUnnamedWakeMode ||
        isSessionMetadataPreservesWakeIdMode
      ) {
        const continuedText = continued.events
          .filter(
            (event): event is Extract<typeof event, { type: "message.updated" }> =>
              event.type === "message.updated" && event.message.role === "assistant",
          )
          .map((event) => event.message.text)
          .join("\n");
        if (isWakeBeforeBaselineMode) {
          assert.include(continuedText, "wake-before-1");
          assert.include(continuedText, "wake-before-2");
        } else if (isSessionMetadataPreservesWakeIdMode) {
          assert.include(continuedText, "502 Bad Gateway");
          assert.include(continuedText, "wake-after-meta");
        } else if (isMixedKindUnnamedWakeMode) {
          assert.include(continuedText, "wake-unnamed-1");
          assert.include(continuedText, "wake-named-2");
          const continuedReasoning = continued.events
            .flatMap((event) =>
              event.type === "turn_item.updated" && event.turnItem.type === "reasoning"
                ? [event.turnItem.text ?? ""]
                : [],
            )
            .join("\n");
          assert.include(continuedReasoning, "wake-thought-1");
          assert.include(continuedReasoning, "wake-thought-2");
        } else {
          assert.include(continuedText, "wake-a");
          assert.include(continuedText, "wake-b");
        }
      } else {
        assert.isTrue(
          continued.events.some(
            (event) =>
              event.type === "message.updated" &&
              event.message.role === "assistant" &&
              event.message.text.includes("502 Bad Gateway"),
          ),
        );
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "drains confirmed ambiguous output before deferred finalization and preserves streamed tool chunks and watchdog activity",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const fs = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const realProfileDir = yield* fs.makeTempDirectoryScoped();
        const realSessionId = "e6aba774-5472-4277-b6ee-27b2e05570a9";
        const realDbPath = pathService.join(
          realProfileDir,
          "antigravity-acp",
          "conversations",
          `${realSessionId}.db`,
        );
        yield* fs.makeDirectory(
          pathService.join(realProfileDir, "antigravity-acp", "conversations"),
          { recursive: true },
        );
        let nextStepIndex = 0;
        const appendRealSteps = (steps: ReadonlyArray<readonly [number, Uint8Array]>) => {
          const database = new NodeSqlite.DatabaseSync(realDbPath);
          try {
            database.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB, status INTEGER DEFAULT 3)",
            );
            const insert = database.prepare(
              "INSERT INTO steps (idx, step_type, step_payload, status) VALUES (?, ?, ?, 3)",
            );
            for (const [type, payload] of steps) {
              insert.run(nextStepIndex++, type, payload);
            }
          } finally {
            database.close();
          }
        };
        appendRealSteps([[15, Buffer.from("Turn 1 answer")]]);

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const continuationOffers: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        const turn2PromptStarted = yield* Deferred.make<void>();
        const turn2PromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        let promptCalls = 0;

        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            enablePostSettleContinuation: true,
            deferFinalizeForBackgroundWork: true,
            replyEndsWithUsageUpdate: true,
            promptInactivityTimeout: "1 minute",
            watchPromptOutcome: (_sessionId, turnStart) =>
              watchAntigravityPromptOutcome(realProfileDir, realSessionId, turnStart),
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (_payload, promptOptions) =>
                  Effect.gen(function* () {
                    promptCalls += 1;
                    if (promptOptions?.dispatched !== undefined) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    if (promptCalls === 2) {
                      yield* Deferred.succeed(turn2PromptStarted, undefined);
                      return yield* Deferred.await(turn2PromptGate);
                    }
                    return { stopReason: "end_turn" as const };
                  }),
              }),
            }),
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationOffers.push(request);
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-ambiguous-drain-tool-watchdog");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-ambiguous-drain-tool"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const awaitTurn = (ordinal: number) =>
          Effect.gen(function* () {
            const providerTurnId = idAllocator.derive.providerTurn({
              driver: ACP_TEST_DRIVER,
              nativeTurnId: acpScopedNativeId(instanceId, `mock-session-1:turn:${ordinal}`),
            });
            const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
            while (true) {
              const event = yield* Queue.take(events);
              collected.push(event);
              if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
                return { terminal: event, events: collected };
              }
            }
          });

        // Turn 1 completes cleanly, then an unnamed wake opens without usage_update.
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 1,
          }),
        );
        assert.equal((yield* awaitTurn(1)).terminal.status, "completed");
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Old wake" },
          },
        });

        // Turn 2: test P2 #3 (tool_call + tool_call_content_chunk queued before USER_INPUT)
        // AND P2 #4 (watchdog drains queued running tool & confirmed activity before retiring).
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 2,
          }),
        );
        yield* Deferred.await(turn2PromptStarted);
        yield* TestClock.adjust("55 seconds");
        // Arrive before USER_INPUT: queued together in pendingAmbiguousPreAttachWake.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "edit-queued-1",
            title: "Edit file",
            kind: "edit",
            status: "in_progress",
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_content_chunk",
            toolCallId: "edit-queued-1",
            content: {
              type: "diff",
              path: "src/app.ts",
              oldText: "old",
              newText: "updated line",
            },
          },
        });
        // Commit USER_INPUT after the 3 scheduled rechecks have run, right before the 1-minute deadline.
        yield* TestClock.adjust("4 seconds");
        appendRealSteps([[14, Buffer.from("Turn 2 user input")]]);
        // Reaching 1 minute triggers retireInactivePrompt, which must drain the queued
        // tool + diff chunk, record Turn 2 progress & pause on the running tool, and REARM.
        yield* TestClock.adjust("1 second");
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "edit-queued-1",
            status: "completed",
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Turn 2 reply" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 20 },
        });
        appendRealSteps([[15, Buffer.from("Turn 2 reply")]]);
        yield* Deferred.succeed(turn2PromptGate, { stopReason: "end_turn" });
        const turn2 = yield* awaitTurn(2);
        assert.equal(
          turn2.terminal.status,
          "completed",
          "watchdog must drain queued user activity and rearm instead of retiring Turn 2",
        );
        const editToolEvents = turn2.events.filter(
          (event): event is Extract<typeof event, { type: "turn_item.updated" }> =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "file_change" &&
            (event.turnItem.nativeItemRef?.nativeId?.endsWith("edit-queued-1") ?? false),
        );
        const finalEditTool = editToolEvents.at(-1)?.turnItem;
        assert.isDefined(finalEditTool);
        assert.equal(
          finalEditTool?.type === "file_change" ? finalEditTool.diffStr : undefined,
          "updated line",
          "tool_call_content_chunk queued with ambiguous tool_call must preserve streamed diff output",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "drains late post-settle ambiguous output before deferred finalize commits without deleting it",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let userInputCommitted = false;
        const turn2PromptStarted = yield* Deferred.make<void>();
        const turn2PromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const turn2SettledWithBg = yield* Deferred.make<void>();
        let promptCalls = 0;

        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            enablePostSettleContinuation: true,
            deferFinalizeForBackgroundWork: true,
            replyEndsWithUsageUpdate: true,
            toolOutlivesPrompt: (tool) => tool.toolCallId === "bg-carry",
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId !== "bg-carry"
                ? undefined
                : {
                    nativeTaskId: "task-bg-carry",
                    prompt: "Carryover worker",
                    title: "Carryover worker",
                    model: null,
                    status:
                      toolCall.status === "completed"
                        ? ("completed" as const)
                        : ("running" as const),
                    childSessionId: "child-bg-carry",
                    result: null,
                  },
            watchPromptOutcome: () =>
              Effect.succeed(
                Object.assign(() => Effect.succeed("completed" as const), {
                  hasUserInputSinceBaseline: () => Effect.sync(() => userInputCommitted),
                }),
              ),
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (_payload, promptOptions) =>
                  Effect.gen(function* () {
                    promptCalls += 1;
                    if (promptOptions?.dispatched !== undefined) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    if (promptCalls === 2) {
                      yield* Deferred.succeed(turn2PromptStarted, undefined);
                      return yield* Deferred.await(turn2PromptGate);
                    }
                    return { stopReason: "end_turn" as const };
                  }),
              }),
            }),
          },
          selfInvocation,
          continuationRequests: { offer: () => Effect.void },
          testHooks: {
            afterPromptSettledWithBackgroundWork: () =>
              Deferred.succeed(turn2SettledWithBg, undefined).pipe(Effect.asVoid),
          },
        });
        const threadId = ThreadId.make("thread-acp-deferred-ambiguous-post-settle");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-deferred-ambiguous"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const awaitTurn = (ordinal: number) =>
          Effect.gen(function* () {
            const providerTurnId = idAllocator.derive.providerTurn({
              driver: ACP_TEST_DRIVER,
              nativeTurnId: acpScopedNativeId(instanceId, `mock-session-1:turn:${ordinal}`),
            });
            const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
            while (true) {
              const event = yield* Queue.take(events);
              collected.push(event);
              if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
                return { terminal: event, events: collected };
              }
            }
          });

        // Turn 1 starts a subagent that carries over into Turn 2 so Turn 2 enters deferred
        // finalization even while an unnamed pre-attach wake remains open.
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 1,
          }),
        );
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "bg-carry",
            title: "Carryover worker",
            kind: "execute",
            status: "in_progress",
          },
        });
        const turn1Id = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        yield* runtime.interruptTurn({ providerThread, providerTurnId: turn1Id });
        assert.equal((yield* awaitTurn(1)).terminal.status, "interrupted");

        // Open an unnamed wake without usage_update, then start Turn 2 which settles with bg-carry.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Open wake" },
          },
        });
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 2,
          }),
        );
        yield* Deferred.await(turn2PromptStarted);
        yield* Deferred.succeed(turn2PromptGate, { stopReason: "end_turn" });
        yield* Deferred.await(turn2SettledWithBg);
        // Complete the carried-over subagent so deferred finalize arms (3s).
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "bg-carry",
            status: "completed",
          },
        });
        // Post-settle ambiguous chunk arrives before USER_INPUT commits.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Confirmed post-settle reply" },
          },
        });
        // Exhaust all 3 rechecks (50ms + 100ms + 200ms) while USER_INPUT is still false.
        yield* TestClock.adjust("500 millis");
        // Now USER_INPUT commits before the 3-second deferred finalizer fires!
        userInputCommitted = true;
        yield* TestClock.adjust("3 seconds");
        const turn2Id = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        });
        const beforeUsage: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        while (true) {
          const polled = yield* Queue.poll(events);
          if (Option.isNone(polled)) break;
          beforeUsage.push(polled.value);
        }
        assert.isFalse(
          beforeUsage.some(
            (event) => event.type === "turn.terminal" && event.providerTurnId === turn2Id,
          ),
          "deferred finalize must drain confirmed user output and keep the open reply alive",
        );
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 22 },
        });
        yield* TestClock.adjust("3 seconds");
        const turn2 = yield* awaitTurn(2);
        assert.equal(turn2.terminal.status, "completed");
        const allTurn2Text = [...beforeUsage, ...turn2.events]
          .filter(
            (event): event is Extract<typeof event, { type: "message.updated" }> =>
              event.type === "message.updated" && event.message.role === "assistant",
          )
          .map((event) => event.message.text)
          .join("\n");
        assert.include(
          allTurn2Text,
          "Confirmed post-settle reply",
          "deferred finalization must project confirmed ambiguous output instead of discarding it",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "prevents a stale deferred finalizer from failing a clean steer sharing its base watcher",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const prompt1Gate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const prompt1SettledWithBg = yield* Deferred.make<void>();
        const prompt2SettledWithBg = yield* Deferred.make<void>();
        const staleFinalizeReadEntered = yield* Deferred.make<void>();
        const staleFinalizeReadRelease = yield* Deferred.make<void>();
        const steerPromptStarted = yield* Deferred.make<void>();
        const steerPromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        let settledWithBgCalls = 0;
        let promptCalls = 0;
        let watchCalls = 0;
        let w1Checks = 0;

        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            deferFinalizeForBackgroundWork: true,
            steersWithPrompt: () => true,
            toolOutlivesPrompt: (tool) =>
              tool.toolCallId === "bg-steer-1" || tool.toolCallId === "bg-steer-2",
            watchPromptOutcome: () => {
              watchCalls += 1;
              if (watchCalls === 1) {
                return Effect.succeed((_result, checkOptions) => {
                  w1Checks += 1;
                  if (w1Checks === 2) {
                    // Deferred finalizer on prompt 1 reads a stale failure while paused.
                    return Deferred.succeed(staleFinalizeReadEntered, undefined).pipe(
                      Effect.andThen(Deferred.await(staleFinalizeReadRelease)),
                      Effect.as({
                        failure: {
                          class: "provider_error" as const,
                          code: "502",
                          message: "Stale prompt 1 failure",
                          retryable: true,
                        },
                        threadDisposition: "reusable" as const,
                        evidenceId: 1,
                      }),
                    );
                  }
                  const ignoreAtOrBefore = checkOptions?.ignoreErrorAtOrBefore;
                  if (ignoreAtOrBefore !== undefined && ignoreAtOrBefore >= 1) {
                    return Effect.undefined;
                  }
                  return Effect.succeed("completed" as const);
                });
              }
              // Replacement watcher for the steer is unavailable -> steer wraps W1 via failureOnlyOutcomeCheck.
              return Effect.succeed(
                Object.assign(() => Effect.undefined, { baselineUnavailable: true as const }),
              );
            },
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (_payload, promptOptions) =>
                  Effect.gen(function* () {
                    promptCalls += 1;
                    if (promptOptions?.dispatched !== undefined) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    if (promptCalls === 1) {
                      return yield* Deferred.await(prompt1Gate);
                    }
                    yield* Deferred.succeed(steerPromptStarted, undefined);
                    yield* sessionUpdateHandler!({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "tool_call",
                        toolCallId: "bg-steer-2",
                        title: "Background job 2",
                        kind: "execute",
                        status: "in_progress",
                      },
                    });
                    yield* sessionUpdateHandler!({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Clean steered answer" },
                      },
                    });
                    yield* sessionUpdateHandler!({
                      sessionId: "mock-session-1",
                      update: { sessionUpdate: "usage_update", size: 100, used: 25 },
                    });
                    return yield* Deferred.await(steerPromptGate);
                  }),
              }),
            }),
          },
          selfInvocation,
          testHooks: {
            afterPromptSettledWithBackgroundWork: () =>
              Effect.suspend(() => {
                settledWithBgCalls += 1;
                return Deferred.succeed(
                  settledWithBgCalls === 1 ? prompt1SettledWithBg : prompt2SettledWithBg,
                  undefined,
                ).pipe(Effect.asVoid);
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-stale-finalizer-shared-base-watcher");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-stale-finalizer"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });

        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 1,
          }),
        );
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "bg-steer-1",
            title: "Background job",
            kind: "execute",
            status: "in_progress",
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 10 },
        });
        yield* Deferred.succeed(prompt1Gate, { stopReason: "end_turn" });
        yield* Deferred.await(prompt1SettledWithBg);
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "bg-steer-1",
            status: "completed",
          },
        });
        // Trigger prompt 1's deferred finalizer and pause inside its outcome read.
        yield* TestClock.adjust("3 seconds");
        yield* Deferred.await(staleFinalizeReadEntered);
        // While prompt 1's finalizer is paused, steer takes over with failureOnlyOutcomeCheck(W1).
        const turn1Id = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        yield* runtime.steerTurn({
          threadId,
          runId: RunId.make(`run:${threadId}:1`),
          providerThread,
          providerTurnId: turn1Id,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("msg-steer-over-stale-finalizer"),
            text: "Clean follow-up",
            attachments: [],
          },
        });
        yield* Deferred.await(steerPromptStarted);
        // Release prompt 1's stale finalizer with its old 502 failure BEFORE prompt 2 settles.
        yield* Deferred.succeed(staleFinalizeReadRelease, undefined);
        yield* TestClock.adjust("50 millis");
        yield* Deferred.succeed(steerPromptGate, { stopReason: "end_turn" });
        yield* Deferred.await(prompt2SettledWithBg);
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "bg-steer-2",
            status: "completed",
          },
        });
        yield* TestClock.adjust("3 seconds");
        while (true) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === turn1Id) {
            assert.equal(
              event.status,
              "completed",
              "stale deferred finalizer from prompt 1 must not restore its failure onto a clean steer sharing baseCheck",
            );
            break;
          }
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "unblocks permission-only wakes interrupted before turnAttached and preserves mid-replay wake tails",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let requestPermissionHandler:
          | Parameters<RuntimeService["handleRequestPermission"]>[0]
          | undefined;
        const continuationOffers: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        const firstOfferReady = yield* Deferred.make<void>();
        const secondOfferReady = yield* Deferred.make<void>();
        const thirdOfferReady = yield* Deferred.make<void>();
        const fourthOfferReady = yield* Deferred.make<void>();
        const continuationWatchEntered = yield* Deferred.make<void>();
        const continuationWatchRelease = yield* Deferred.make<void>();
        const midReplayEntered = yield* Deferred.make<void>();
        const midReplayRelease = yield* Deferred.make<void>();
        let watchCalls = 0;
        let pauseMidReplayOnce = false;

        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            enablePostSettleContinuation: true,
            deferFinalizeForBackgroundWork: true,
            replyEndsWithUsageUpdate: true,
            wakeOnDetachedRequest: true,
            toolOutlivesPrompt: (tool) => tool.toolCallId === "bg-perm-subagent",
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId !== "bg-perm-subagent"
                ? undefined
                : {
                    nativeTaskId: "task-perm-subagent",
                    prompt: "Outliving worker",
                    title: "Outliving worker",
                    model: null,
                    status: "running" as const,
                    childSessionId: "child-perm-subagent",
                    result: null,
                  },
            subagentsOutlivingPrompt: () =>
              Effect.gen(function* () {
                if (pauseMidReplayOnce) {
                  pauseMidReplayOnce = false;
                  yield* Deferred.succeed(midReplayEntered, undefined);
                  yield* Deferred.await(midReplayRelease);
                }
                return ["task-perm-subagent"];
              }),
            watchPromptOutcome: () =>
              Effect.gen(function* () {
                watchCalls += 1;
                if (watchCalls === 1) {
                  // Make Turn 1's baseline unavailable so Continuation Turn 2 calls watchPromptOutcome
                  // before attaching and before signaling turnAttached.
                  return Object.assign(() => Effect.undefined, {
                    baselineUnavailable: true as const,
                  });
                }
                if (watchCalls === 2) {
                  // Also unavailable during Turn 1 finalize refresh so Continuation Turn 2 must watch.
                  return Object.assign(() => Effect.undefined, {
                    baselineUnavailable: true as const,
                  });
                }
                if (watchCalls === 3) {
                  yield* Deferred.succeed(continuationWatchEntered, undefined);
                  yield* Deferred.await(continuationWatchRelease);
                }
                return () => Effect.succeed("completed" as const);
              }),
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                handleRequestPermission: (handler) =>
                  Effect.sync(() => {
                    requestPermissionHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
                prompt: (_payload, promptOptions) =>
                  Effect.gen(function* () {
                    if (promptOptions?.dispatched !== undefined) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    return { stopReason: "end_turn" as const };
                  }),
              }),
            }),
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.gen(function* () {
                continuationOffers.push(request);
                if (continuationOffers.length === 1) {
                  yield* Deferred.succeed(firstOfferReady, undefined);
                } else if (continuationOffers.length === 2) {
                  yield* Deferred.succeed(secondOfferReady, undefined);
                } else if (continuationOffers.length === 3) {
                  yield* Deferred.succeed(thirdOfferReady, undefined);
                } else if (continuationOffers.length === 4) {
                  yield* Deferred.succeed(fourthOfferReady, undefined);
                }
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-pre-attach-interrupt-and-mid-replay");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-pre-attach-interrupt"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const awaitTurn = (ordinal: number) =>
          Effect.gen(function* () {
            const providerTurnId = idAllocator.derive.providerTurn({
              driver: ACP_TEST_DRIVER,
              nativeTurnId: acpScopedNativeId(instanceId, `mock-session-1:turn:${ordinal}`),
            });
            const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
            while (true) {
              const event = yield* Queue.take(events);
              collected.push(event);
              if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
                return { terminal: event, events: collected };
              }
            }
          });

        // Turn 1 starts an outliving subagent and completes so subsequent wakes are detached.
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 1,
          }),
        );
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "bg-perm-subagent",
            title: "Outliving worker",
            kind: "execute",
            status: "in_progress",
          },
        });
        const turn1Id = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        yield* runtime.interruptTurn({ providerThread, providerTurnId: turn1Id });
        assert.equal((yield* awaitTurn(1)).terminal.status, "interrupted");

        // Part A: permission-only wake (empty wakeBuffer) waits on turnAttached while Continuation
        // Turn 2 is interrupted inside watchPromptOutcome BEFORE turnAttached is signaled.
        const permissionFiber = yield* requestPermissionHandler!(
          {
            sessionId: "mock-session-1",
            toolCall: {
              toolCallId: "call_detached_perm",
              title: "Detached command",
              kind: "execute",
              status: "pending",
            },
            options: [
              { optionId: "allow_once", name: "Allow", kind: "allow_once" },
              { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ],
          },
          { requestId: "req-detached-perm", method: "session/request_permission" },
        ).pipe(Effect.forkScoped);
        yield* Deferred.await(firstOfferReady);
        assert.isTrue(Option.isSome(yield* continuationOffers[0]!.dispatchIfCurrent!(Effect.void)));
        const interruptedStartFiber = yield* runtime
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 2,
              messageCreatedBy: "agent",
              messageCreationSource: "provider",
              messageText: "Background task completed.",
            }),
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(continuationWatchEntered);
        yield* Fiber.interrupt(interruptedStartFiber);
        // Releasing turnAttached lets awaitRequestTurn loop and offer a fresh continuation.
        yield* Deferred.await(secondOfferReady);
        assert.isTrue(Option.isSome(yield* continuationOffers[1]!.dispatchIfCurrent!(Effect.void)));
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 3,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
            messageText: "Background task completed.",
          }),
        );
        const permissionResponse = yield* Fiber.join(permissionFiber);
        assert.deepEqual(permissionResponse, {
          outcome: { outcome: "selected", optionId: "allow_once" },
        });
        const turn3Id = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:3"),
        });
        yield* runtime.interruptTurn({ providerThread, providerTurnId: turn3Id });
        assert.equal((yield* awaitTurn(3)).terminal.status, "interrupted");

        // Part B: interrupt continuation startup MID-REPLAY after takeWakeBuffer emptied wakeBuffer.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Replay head A" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 20 },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Replay tail B" },
          },
        });
        yield* Deferred.await(thirdOfferReady);
        assert.isTrue(Option.isSome(yield* continuationOffers[2]!.dispatchIfCurrent!(Effect.void)));
        pauseMidReplayOnce = true;
        const midReplayFiber = yield* runtime
          .startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 4,
              messageCreatedBy: "agent",
              messageCreationSource: "provider",
              messageText: "Background task completed.",
            }),
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(midReplayEntered);
        yield* Fiber.interrupt(midReplayFiber);
        assert.equal((yield* awaitTurn(4)).terminal.status, "interrupted");
        yield* Deferred.await(fourthOfferReady);
        assert.isTrue(Option.isSome(yield* continuationOffers[3]!.dispatchIfCurrent!(Effect.void)));
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 5,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
            messageText: "Background task completed.",
          }),
        );
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 30 },
        });
        const turn5Id = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:5"),
        });
        yield* runtime.interruptTurn({ providerThread, providerTurnId: turn5Id });
        const turn5 = yield* awaitTurn(5);
        const turn5Assistant = turn5.events
          .filter(
            (event): event is Extract<typeof event, { type: "message.updated" }> =>
              event.type === "message.updated" && event.message.role === "assistant",
          )
          .map((event) => event.message.text)
          .join("\n");
        assert.include(
          turn5Assistant,
          "Replay tail B",
          "mid-replay interruption must restore unprocessed wake buffer tail onto the next continuation",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "preserves wake-owned streamed diffs and external paths on user echo and rearms text-only ambiguous watchdog",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let requestPermissionHandler:
          | Parameters<RuntimeService["handleRequestPermission"]>[0]
          | undefined;
        let onOutgoingResponse: ((requestId: string) => Effect.Effect<void>) | undefined;
        const continuationOffers: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        const turn2PromptStarted = yield* Deferred.make<void>();
        const turn2PromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const turn4PromptStarted = yield* Deferred.make<void>();
        const turn4PromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        let promptCalls = 0;
        let userInputCommitted = false;

        const workspace = process.cwd();
        const insidePath = `${workspace}/src/inside.ts`;
        const outsidePath = "/tmp/outside-wake-edit.ts";

        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            enablePostSettleContinuation: true,
            deferFinalizeForBackgroundWork: true,
            replyEndsWithUsageUpdate: true,
            promptInactivityTimeout: Duration.minutes(1),
            watchPromptOutcome: () =>
              Effect.succeed(
                Object.assign(
                  (
                    _result: EffectAcpSchema.PromptResponse | undefined,
                    checkOptions?: { readonly retired?: boolean },
                  ) =>
                    checkOptions?.retired === true
                      ? Effect.undefined
                      : Effect.succeed("completed" as const),
                  {
                    hasUserInputSinceBaseline: () => Effect.sync(() => userInputCommitted),
                  },
                ),
              ),
            makeRuntime: (runtimeOptions) => {
              onOutgoingResponse = runtimeOptions.onOutgoingResponse;
              return makeMockRuntime({
                childProcessSpawner,
                mockAgentPath,
                environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
                wrapRuntime: (runtime) => ({
                  ...runtime,
                  handleSessionUpdate: (handler) =>
                    Effect.sync(() => {
                      sessionUpdateHandler = handler;
                    }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                  handleRequestPermission: (handler) =>
                    Effect.sync(() => {
                      requestPermissionHandler = handler;
                    }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
                  prompt: (_payload, promptOptions) =>
                    Effect.gen(function* () {
                      promptCalls += 1;
                      if (promptOptions?.dispatched !== undefined) {
                        yield* Deferred.succeed(promptOptions.dispatched, undefined);
                      }
                      if (promptCalls === 2) {
                        yield* Deferred.succeed(turn2PromptStarted, undefined);
                        return yield* Deferred.await(turn2PromptGate);
                      }
                      if (promptCalls === 3) {
                        yield* Deferred.succeed(turn4PromptStarted, undefined);
                        return yield* Deferred.await(turn4PromptGate);
                      }
                      return { stopReason: "end_turn" as const };
                    }),
                }),
              })(runtimeOptions);
            },
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationOffers.push(request);
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-wake-diff-chunk-and-text-watchdog");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "auto-accept-edits",
          interactionMode: "default",
          cwd: workspace,
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-wake-diff-text-watchdog"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const awaitTurn = (ordinal: number) =>
          Effect.gen(function* () {
            const providerTurnId = idAllocator.derive.providerTurn({
              driver: ACP_TEST_DRIVER,
              nativeTurnId: acpScopedNativeId(instanceId, `mock-session-1:turn:${ordinal}`),
            });
            const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
            while (true) {
              const event = yield* Queue.take(events);
              collected.push(event);
              if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
                return { terminal: event, events: collected };
              }
            }
          });

        // Turn 1 completes cleanly.
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 1,
          }),
        );
        assert.equal((yield* awaitTurn(1)).terminal.status, "completed");

        // Open an unnamed pre-attach wake, then start Turn 2 before USER_INPUT commits.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Open wake text" },
          },
        });
        assert.lengthOf(continuationOffers, 1);
        userInputCommitted = false;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 2,
          }),
        );
        yield* Deferred.await(turn2PromptStarted);
        // Wake-owned edit tool_calls queue before USER_INPUT: one gets its diff chunk before user
        // echo, and the second gets a delayed diff chunk AFTER user echo closes preAttachWakeReplyOpen.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "edit-wake-diff",
            title: "Edit file",
            kind: "edit",
            status: "pending",
            locations: [{ path: insidePath }],
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_content_chunk",
            toolCallId: "edit-wake-diff",
            content: {
              type: "diff",
              changes: [{ operation: "modify", path: outsidePath }],
              patch: { format: "unified", text: "+outside wake diff" },
            },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "edit-wake-delayed",
            title: "Delayed edit file",
            kind: "edit",
            status: "pending",
            locations: [{ path: insidePath }],
          },
        });
        // User echo resolves the queued edits to "wake" and closes preAttachWakeReplyOpen.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "user_message_chunk",
            content: { type: "text", text: "User echo for Turn 2" },
          },
        });
        userInputCommitted = true;
        // Delayed status update + diff chunk for wake-owned edit-wake-delayed arrive AFTER user echo!
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "edit-wake-delayed",
            status: "in_progress",
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_content_chunk",
            toolCallId: "edit-wake-delayed",
            content: {
              type: "diff",
              changes: [{ operation: "modify", path: outsidePath }],
              patch: { format: "unified", text: "+delayed wake diff" },
            },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Turn 2 reply" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 15 },
        });
        yield* Deferred.succeed(turn2PromptGate, { stopReason: "end_turn" });
        const turn2 = yield* awaitTurn(2);
        assert.equal(turn2.terminal.status, "completed");
        assert.isFalse(
          turn2.events.some(
            (event) =>
              event.type === "turn_item.updated" &&
              (event.turnItem.nativeItemRef?.nativeId?.endsWith("edit-wake-delayed") ?? false),
          ),
          "delayed wake-owned tool_call_content_chunk must not create a placeholder on the user turn",
        );

        // Continuation Turn 3 replays wakeBuffer and must preserve BOTH diff texts and outside paths.
        assert.isTrue(Option.isSome(yield* continuationOffers[0]!.dispatchIfCurrent!(Effect.void)));
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 3,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
            messageText: "Background task completed.",
          }),
        );
        // Request permission on BOTH wake edits in auto-accept-edits mode: outside paths must ask!
        const permissionFiber = yield* requestPermissionHandler!(
          {
            sessionId: "mock-session-1",
            toolCall: {
              toolCallId: "edit-wake-diff",
              title: "Edit file",
              kind: "edit",
              status: "pending",
            },
            options: [
              { optionId: "allow_once", name: "Allow", kind: "allow_once" },
              { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ],
          },
          { requestId: "req-wake-outside-edit", method: "session/request_permission" },
        ).pipe(
          Effect.tap(() => onOutgoingResponse?.("req-wake-outside-edit") ?? Effect.void),
          Effect.forkScoped,
        );
        let pendingRequestId:
          | Extract<
              ProviderAdapter.ProviderAdapterV2Event,
              { type: "runtime_request.updated" }
            >["runtimeRequest"]["id"]
          | undefined;
        let observedWakeDiff: string | undefined;
        let observedDelayedWakeDiff: string | undefined;
        while (pendingRequestId === undefined) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "file_change" &&
            event.turnItem.diffStr !== null
          ) {
            if (event.turnItem.nativeItemRef?.nativeId?.endsWith("edit-wake-diff")) {
              observedWakeDiff = event.turnItem.diffStr;
            } else if (event.turnItem.nativeItemRef?.nativeId?.endsWith("edit-wake-delayed")) {
              observedDelayedWakeDiff = event.turnItem.diffStr;
            }
          }
          if (
            event.type === "runtime_request.updated" &&
            event.runtimeRequest.status === "pending"
          ) {
            pendingRequestId = event.runtimeRequest.id;
          }
        }
        assert.equal(
          observedWakeDiff,
          "+outside wake diff",
          "wake-owned tool_call_content_chunk diff text must survive user-echo resolution into continuation replay",
        );
        assert.equal(
          observedDelayedWakeDiff,
          "+delayed wake diff",
          "delayed wake-owned tool_call_content_chunk arriving after user echo must still replay onto the continuation",
        );
        yield* runtime.respondToRuntimeRequest({
          requestId: pendingRequestId,
          decision: "accept",
        });
        assert.deepEqual(yield* Fiber.join(permissionFiber), {
          outcome: { outcome: "selected", optionId: "allow_once" },
        });
        const delayedPermissionFiber = yield* requestPermissionHandler!(
          {
            sessionId: "mock-session-1",
            toolCall: {
              toolCallId: "edit-wake-delayed",
              title: "Delayed edit file",
              kind: "edit",
              status: "pending",
            },
            options: [
              { optionId: "allow_once", name: "Allow", kind: "allow_once" },
              { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ],
          },
          { requestId: "req-wake-delayed-edit", method: "session/request_permission" },
        ).pipe(
          Effect.tap(() => onOutgoingResponse?.("req-wake-delayed-edit") ?? Effect.void),
          Effect.forkScoped,
        );
        let delayedPendingRequestId: typeof pendingRequestId | undefined = undefined;
        while (delayedPendingRequestId === undefined) {
          const event = yield* Queue.take(events);
          if (
            event.type === "runtime_request.updated" &&
            event.runtimeRequest.status === "pending"
          ) {
            delayedPendingRequestId = event.runtimeRequest.id;
          }
        }
        yield* runtime.respondToRuntimeRequest({
          requestId: delayedPendingRequestId,
          decision: "accept",
        });
        assert.deepEqual(yield* Fiber.join(delayedPermissionFiber), {
          outcome: { outcome: "selected", optionId: "allow_once" },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "edit-wake-diff",
            status: "completed",
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "edit-wake-delayed",
            status: "completed",
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 22 },
        });
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* awaitTurn(3)).terminal.status, "completed");

        // Part B: text-only ambiguous chunk watchdog (NO running tool) drains, records progress, and rearms.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Open wake 2" },
          },
        });
        userInputCommitted = false;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 4,
          }),
        );
        yield* Deferred.await(turn4PromptStarted);
        const turn4Id = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:4"),
        });
        yield* TestClock.adjust("55 seconds");
        // Send ONLY a text chunk (no tool_call) before USER_INPUT commits.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Text-only ambiguous reply" },
          },
        });
        yield* TestClock.adjust("4 seconds");
        userInputCommitted = true;
        // Landing on 1 minute fires retireInactivePrompt, which drains the text chunk, records
        // lastProgressAt without any running tool pause, and rearms for another full minute.
        yield* TestClock.adjust("1 second");
        yield* TestClock.adjust("30 seconds");
        const beforeTurn4End: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        while (true) {
          const polled = yield* Queue.poll(events);
          if (Option.isNone(polled)) break;
          beforeTurn4End.push(polled.value);
        }
        assert.isFalse(
          beforeTurn4End.some(
            (event) => event.type === "turn.terminal" && event.providerTurnId === turn4Id,
          ),
          "Turn 4 must remain open after watchdog drains text-only ambiguous output and rearms",
        );
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 28 },
        });
        yield* Deferred.succeed(turn4PromptGate, { stopReason: "end_turn" });
        const turn4 = yield* awaitTurn(4);
        assert.equal(
          turn4.terminal.status,
          "completed",
          "text-only ambiguous output drained at watchdog expiry must record progress and rearm",
        );
        const turn4RunId = RunId.make(`run:${threadId}:4`);
        const turn4AssistantById = new Map<string, string>();
        for (const event of [...beforeTurn4End, ...turn4.events]) {
          if (
            event.type === "message.updated" &&
            event.message.role === "assistant" &&
            event.message.runId === turn4RunId
          ) {
            turn4AssistantById.set(event.message.id, event.message.text);
          }
        }
        assert.deepEqual(
          Array.from(turn4AssistantById.values()),
          ["Text-only ambiguous reply"],
          "text-only ambiguous reply must be projected exact-once on Turn 4",
        );

        // Part C: detached pending wake tools discarded by an ordinary user turn keep wake
        // ownership (staying off the user turn and its watchdog, preserving diffs across direct
        // promotion or completion during another continuation) while leaving pending work false.
        {
          let freshUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
          const freshOffers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
          let nextFreshPromptMode: {
            readonly entered: Deferred.Deferred<void>;
            readonly release?: Deferred.Deferred<EffectAcpSchema.PromptResponse>;
          } | null = null;
          const freshAdapter = yield* makeAcpAdapterV2({
            instanceId,
            flavor: {
              driver: ACP_TEST_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              enablePostSettleContinuation: true,
              deferFinalizeForBackgroundWork: true,
              replyEndsWithUsageUpdate: true,
              promptInactivityTimeout: Duration.minutes(1),
              watchPromptOutcome: () =>
                Effect.succeed(
                  (
                    _result: EffectAcpSchema.PromptResponse | undefined,
                    checkOptions?: { readonly retired?: boolean },
                  ) =>
                    checkOptions?.retired === true
                      ? Effect.undefined
                      : Effect.succeed("completed" as const),
                ),
              makeRuntime: makeMockRuntime({
                childProcessSpawner,
                mockAgentPath,
                environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
                wrapRuntime: (rt) => ({
                  ...rt,
                  handleSessionUpdate: (handler) =>
                    Effect.sync(() => {
                      freshUpdateHandler = handler;
                    }).pipe(Effect.andThen(rt.handleSessionUpdate(handler))),
                  prompt: (_payload, promptOptions) =>
                    Effect.gen(function* () {
                      if (promptOptions?.dispatched !== undefined) {
                        yield* Deferred.succeed(promptOptions.dispatched, undefined);
                      }
                      const mode = nextFreshPromptMode;
                      if (mode !== null) {
                        nextFreshPromptMode = null;
                        yield* Deferred.succeed(mode.entered, undefined);
                        return mode.release === undefined
                          ? yield* Effect.never
                          : yield* Deferred.await(mode.release);
                      }
                      return { stopReason: "end_turn" as const };
                    }),
                }),
              }),
            },
            selfInvocation,
            continuationRequests: {
              offer: (request) =>
                Effect.sync(() => {
                  freshOffers.push(request);
                }),
            },
          });
          const freshThreadId = ThreadId.make("thread-acp-pending-wake-tool-fresh-session");
          const freshRuntime = yield* freshAdapter.openSession({
            threadId: freshThreadId,
            providerSessionId: ProviderSessionId.make("provider-session-pending-wake-tool-fresh"),
            modelSelection,
            runtimePolicy,
          });
          const freshEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          yield* freshRuntime.events.pipe(
            Stream.runForEach((event) => Queue.offer(freshEvents, event)),
            Effect.forkScoped,
          );
          const freshProviderThread = yield* freshRuntime.ensureThread({
            threadId: freshThreadId,
            modelSelection,
            runtimePolicy,
          });
          const awaitFreshTurn = (ordinal: number) =>
            Effect.gen(function* () {
              const providerTurnId = idAllocator.derive.providerTurn({
                driver: ACP_TEST_DRIVER,
                nativeTurnId: acpScopedNativeId(instanceId, `mock-session-1:turn:${ordinal}`),
              });
              const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
              while (true) {
                const event = yield* Queue.take(freshEvents);
                collected.push(event);
                if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
                  return { terminal: event, events: collected };
                }
              }
            });
          yield* freshRuntime.startTurn(
            makeTurnInput({
              threadId: freshThreadId,
              providerThread: freshProviderThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 1,
            }),
          );
          assert.equal((yield* awaitFreshTurn(1)).terminal.status, "completed");

          // 1. Direct promotion after discarding an unoffered wake buffer preserves diff contents
          // and keeps hasPendingBackgroundWork false before terminal promotion.
          yield* freshUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "edit-wake-direct",
              title: "Direct wake edit",
              kind: "edit",
              status: "pending",
              locations: [{ path: insidePath }],
            },
          });
          assert.lengthOf(
            freshOffers,
            0,
            "a detached pending tool must not offer a continuation yet",
          );
          // Ordinary user Turn 2 completes cleanly and clears the unoffered wake buffer.
          yield* freshRuntime.startTurn(
            makeTurnInput({
              threadId: freshThreadId,
              providerThread: freshProviderThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 2,
            }),
          );
          assert.equal((yield* awaitFreshTurn(2)).terminal.status, "completed");
          assert.isFalse(
            yield* freshRuntime.hasPendingBackgroundWork!,
            "discarding an unoffered wake buffer must leave hasPendingBackgroundWork false before terminal promotion",
          );
          yield* freshUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "edit-wake-direct",
              status: "in_progress",
            },
          });
          yield* freshUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_content_chunk",
              toolCallId: "edit-wake-direct",
              content: {
                type: "diff",
                changes: [{ operation: "modify", path: insidePath }],
                patch: { format: "unified", text: "+preserved-direct-diff" },
              },
            },
          });
          assert.isFalse(
            yield* freshRuntime.hasPendingBackgroundWork!,
            "in-place updates/chunks on a pending wake tool must not set hasPendingBackgroundWork before terminal promotion",
          );
          assert.lengthOf(freshOffers, 0);
          // Status-only terminal update promotes edit-wake-direct with its accumulated diff.
          yield* freshUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "edit-wake-direct",
              status: "completed",
            },
          });
          yield* freshUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "usage_update", size: 100, used: 12 },
          });
          assert.lengthOf(freshOffers, 1);
          assert.isTrue(Option.isSome(yield* freshOffers[0]!.dispatchIfCurrent!(Effect.void)));
          yield* freshRuntime.startTurn(
            makeTurnInput({
              threadId: freshThreadId,
              providerThread: freshProviderThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 3,
              messageCreatedBy: "agent",
              messageCreationSource: "provider",
              messageText: "Background task completed.",
            }),
          );
          yield* TestClock.adjust("3 seconds");
          const freshTurn3 = yield* awaitFreshTurn(3);
          assert.equal(freshTurn3.terminal.status, "completed");
          const promotedDirectItem = freshTurn3.events.findLast(
            (event): event is Extract<typeof event, { type: "turn_item.updated" }> =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "file_change" &&
              (event.turnItem.nativeItemRef?.nativeId?.endsWith("edit-wake-direct") ?? false),
          );
          if (
            promotedDirectItem === undefined ||
            promotedDirectItem.turnItem.type !== "file_change"
          ) {
            return assert.fail(
              "terminal promotion must preserve edit kind and diff contents on the offered continuation",
            );
          }
          assert.equal(promotedDirectItem.turnItem.status, "completed");
          assert.include(promotedDirectItem.turnItem.diffStr ?? "", "+preserved-direct-diff");
          assert.isFalse(yield* freshRuntime.hasPendingBackgroundWork!);

          // 2. Completion during ANOTHER continuation must adopt the pending edit tool with its
          // kind, paths, and accumulated diff, and remove its stale pending entry.
          yield* freshUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "edit-wake-other-cont",
              title: "Other-continuation wake edit",
              kind: "edit",
              status: "pending",
              locations: [{ path: insidePath }],
            },
          });
          assert.lengthOf(freshOffers, 1);
          // Ordinary user Turn 4 completes cleanly and moves edit-wake-other-cont to pendingWakeTools.
          yield* freshRuntime.startTurn(
            makeTurnInput({
              threadId: freshThreadId,
              providerThread: freshProviderThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 4,
            }),
          );
          assert.equal((yield* awaitFreshTurn(4)).terminal.status, "completed");
          assert.isFalse(yield* freshRuntime.hasPendingBackgroundWork!);
          yield* freshUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_content_chunk",
              toolCallId: "edit-wake-other-cont",
              content: {
                type: "diff",
                changes: [{ operation: "modify", path: outsidePath }],
                patch: { format: "unified", text: "+preserved-other-cont-diff" },
              },
            },
          });
          assert.isFalse(yield* freshRuntime.hasPendingBackgroundWork!);
          // Another wake starts Continuation Turn 5 before edit-wake-other-cont completes.
          yield* freshUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Unrelated continuation wake" },
            },
          });
          assert.lengthOf(freshOffers, 2);
          assert.isTrue(Option.isSome(yield* freshOffers[1]!.dispatchIfCurrent!(Effect.void)));
          yield* freshRuntime.startTurn(
            makeTurnInput({
              threadId: freshThreadId,
              providerThread: freshProviderThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 5,
              messageCreatedBy: "agent",
              messageCreationSource: "provider",
              messageText: "Background task completed.",
            }),
          );
          // Status-only completion arrives while Continuation Turn 5 is active.
          yield* freshUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "edit-wake-other-cont",
              status: "completed",
            },
          });
          yield* freshUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "usage_update", size: 100, used: 14 },
          });
          yield* TestClock.adjust("3 seconds");
          const freshTurn5 = yield* awaitFreshTurn(5);
          assert.equal(freshTurn5.terminal.status, "completed");
          const otherContItem = freshTurn5.events.findLast(
            (event): event is Extract<typeof event, { type: "turn_item.updated" }> =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "file_change" &&
              (event.turnItem.nativeItemRef?.nativeId?.endsWith("edit-wake-other-cont") ?? false),
          );
          if (otherContItem === undefined || otherContItem.turnItem.type !== "file_change") {
            return assert.fail(
              "completing a pending wake tool during another continuation must adopt its saved file_change kind and diff",
            );
          }
          assert.equal(otherContItem.turnItem.status, "completed");
          assert.include(otherContItem.turnItem.diffStr ?? "", "+preserved-other-cont-diff");
          assert.isFalse(yield* freshRuntime.hasPendingBackgroundWork!);

          // Confirm stale pending entry was removed on terminal adoption: a later status-only
          // completion on edit-wake-other-cont must not recover the old file_change kind or diff.
          yield* freshUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "edit-wake-other-cont",
              status: "completed",
            },
          });
          yield* freshUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "usage_update", size: 100, used: 15 },
          });
          assert.lengthOf(freshOffers, 3);
          assert.isTrue(Option.isSome(yield* freshOffers[2]!.dispatchIfCurrent!(Effect.void)));
          yield* freshRuntime.startTurn(
            makeTurnInput({
              threadId: freshThreadId,
              providerThread: freshProviderThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 6,
              messageCreatedBy: "agent",
              messageCreationSource: "provider",
              messageText: "Background task completed.",
            }),
          );
          yield* TestClock.adjust("3 seconds");
          const freshTurn6 = yield* awaitFreshTurn(6);
          assert.equal(freshTurn6.terminal.status, "completed");
          assert.isFalse(
            freshTurn6.events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "file_change" &&
                (event.turnItem.nativeItemRef?.nativeId?.endsWith("edit-wake-other-cont") ?? false),
            ),
            "stale pending edit entry must not survive genuine terminal adoption",
          );
          assert.isFalse(yield* freshRuntime.hasPendingBackgroundWork!);

          // 3. Partial adoption (chunk-first during an unrelated continuation that settles before
          // terminal completion) must preserve non-terminal ownership and diff across settlement.
          yield* freshUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "edit-wake-partial-adopt",
              title: "Partial adopt edit",
              kind: "edit",
              status: "pending",
              locations: [{ path: insidePath }],
            },
          });
          assert.lengthOf(freshOffers, 3);
          yield* freshRuntime.startTurn(
            makeTurnInput({
              threadId: freshThreadId,
              providerThread: freshProviderThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 7,
            }),
          );
          assert.equal((yield* awaitFreshTurn(7)).terminal.status, "completed");
          assert.isFalse(yield* freshRuntime.hasPendingBackgroundWork!);
          yield* freshUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Partial adopt host wake" },
            },
          });
          assert.lengthOf(freshOffers, 4);
          assert.isTrue(Option.isSome(yield* freshOffers[3]!.dispatchIfCurrent!(Effect.void)));
          yield* freshRuntime.startTurn(
            makeTurnInput({
              threadId: freshThreadId,
              providerThread: freshProviderThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 8,
              messageCreatedBy: "agent",
              messageCreationSource: "provider",
              messageText: "Background task completed.",
            }),
          );
          // Only a diff chunk arrives during Continuation Turn 8 (no terminal update before settle).
          yield* freshUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_content_chunk",
              toolCallId: "edit-wake-partial-adopt",
              content: {
                type: "diff",
                changes: [{ operation: "modify", path: outsidePath }],
                patch: { format: "unified", text: "+partial-adopt-diff" },
              },
            },
          });
          yield* freshUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "usage_update", size: 100, used: 16 },
          });
          yield* TestClock.adjust("3 seconds");
          assert.equal((yield* awaitFreshTurn(8)).terminal.status, "completed");
          assert.isFalse(yield* freshRuntime.hasPendingBackgroundWork!);
          // Start ordinary user Turn 9; status-only completion arrives while Turn 9 is active
          // and must stay off Turn 9 while offering a continuation with the preserved edit/diff.
          const turn9Gate = {
            entered: yield* Deferred.make<void>(),
            release: yield* Deferred.make<EffectAcpSchema.PromptResponse>(),
          };
          nextFreshPromptMode = turn9Gate;
          yield* freshRuntime.startTurn(
            makeTurnInput({
              threadId: freshThreadId,
              providerThread: freshProviderThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 9,
            }),
          );
          yield* Deferred.await(turn9Gate.entered);
          yield* freshUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "edit-wake-partial-adopt",
              status: "completed",
            },
          });
          yield* freshUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "usage_update", size: 100, used: 17 },
          });
          assert.lengthOf(freshOffers, 5);
          yield* Deferred.succeed(turn9Gate.release, { stopReason: "end_turn" });
          const freshTurn9 = yield* awaitFreshTurn(9);
          assert.equal(freshTurn9.terminal.status, "completed");
          assert.isFalse(
            freshTurn9.events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                (event.turnItem.nativeItemRef?.nativeId?.endsWith("edit-wake-partial-adopt") ??
                  false),
            ),
            "terminal update for a partially adopted wake tool must stay off an active user turn",
          );
          assert.isTrue(Option.isSome(yield* freshOffers[4]!.dispatchIfCurrent!(Effect.void)));
          yield* freshRuntime.startTurn(
            makeTurnInput({
              threadId: freshThreadId,
              providerThread: freshProviderThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 10,
              messageCreatedBy: "agent",
              messageCreationSource: "provider",
              messageText: "Background task completed.",
            }),
          );
          yield* TestClock.adjust("2 minutes");
          const freshTurn10 = yield* awaitFreshTurn(10);
          assert.equal(freshTurn10.terminal.status, "completed");
          const partialAdoptedItem = freshTurn10.events.findLast(
            (event): event is Extract<typeof event, { type: "turn_item.updated" }> =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "file_change" &&
              (event.turnItem.nativeItemRef?.nativeId?.endsWith("edit-wake-partial-adopt") ??
                false),
          );
          if (
            partialAdoptedItem === undefined ||
            partialAdoptedItem.turnItem.type !== "file_change"
          ) {
            return assert.fail(
              "partially adopted wake tool must retain edit kind and diff after continuation settles",
            );
          }
          assert.equal(partialAdoptedItem.turnItem.status, "completed");
          assert.include(partialAdoptedItem.turnItem.diffStr ?? "", "+partial-adopt-diff");
          assert.isFalse(yield* freshRuntime.hasPendingBackgroundWork!);

          // 4. Discarded terminal tool after failed continuation dispatch must NOT enter
          // pendingWakeTools or resurrect a continuation on a later output-only patch.
          yield* freshUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "edit-failed-dispatch",
              title: "Discarded terminal edit",
              kind: "edit",
              status: "completed",
              locations: [{ path: insidePath }],
            },
          });
          yield* freshUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_content_chunk",
              toolCallId: "edit-failed-dispatch",
              content: {
                type: "diff",
                changes: [{ operation: "modify", path: insidePath }],
                patch: { format: "unified", text: "+discarded-terminal-diff" },
              },
            },
          });
          assert.lengthOf(freshOffers, 6);
          yield* freshOffers[5]!.dispatchIfCurrent!(Effect.fail("dispatch-boom")).pipe(
            Effect.ignore,
          );
          // Ordinary user Turn 11 discards the unoffered wake buffer and must drop the terminal tool.
          yield* freshRuntime.startTurn(
            makeTurnInput({
              threadId: freshThreadId,
              providerThread: freshProviderThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 11,
            }),
          );
          assert.equal((yield* awaitFreshTurn(11)).terminal.status, "completed");
          assert.isFalse(yield* freshRuntime.hasPendingBackgroundWork!);
          yield* freshUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "edit-failed-dispatch",
              rawOutput: { output: "late patch after discard" },
            },
          });
          assert.lengthOf(
            freshOffers,
            6,
            "an output-only update must not resurrect a discarded terminal wake tool",
          );
          // Ordinary user Turn 12 clears the non-offered patch buffer cleanly.
          yield* freshRuntime.startTurn(
            makeTurnInput({
              threadId: freshThreadId,
              providerThread: freshProviderThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 12,
            }),
          );
          assert.equal((yield* awaitFreshTurn(12)).terminal.status, "completed");
          assert.isFalse(yield* freshRuntime.hasPendingBackgroundWork!);

          // 5. Watchdog isolation: a fresh detached pending tool discarded by hung user Turn 13
          // stays off Turn 13 and must not refresh Turn 13's inactivity timer.
          yield* freshUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "edit-wake-inactive",
              title: "Background wake edit",
              kind: "edit",
              status: "pending",
              locations: [{ path: insidePath }],
            },
          });
          assert.lengthOf(freshOffers, 6);
          const turn13HungStarted = yield* Deferred.make<void>();
          nextFreshPromptMode = { entered: turn13HungStarted };
          yield* freshRuntime.startTurn(
            makeTurnInput({
              threadId: freshThreadId,
              providerThread: freshProviderThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 13,
            }),
          );
          yield* Deferred.await(turn13HungStarted);
          yield* TestClock.adjust("55 seconds");
          yield* freshUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "edit-wake-inactive",
              status: "in_progress",
            },
          });
          yield* freshUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_content_chunk",
              toolCallId: "edit-wake-inactive",
              content: {
                type: "diff",
                changes: [{ operation: "modify", path: outsidePath }],
                patch: { format: "unified", text: "+wake edit during idle user turn" },
              },
            },
          });
          // If wake-owned updates had refreshed Turn 13's lastProgressAt at 55s, +5s would not retire.
          yield* TestClock.adjust("5 seconds");
          const freshTurn13 = yield* awaitFreshTurn(13);
          assert.equal(
            freshTurn13.terminal.status,
            "failed",
            "delayed wake-owned tool updates and chunks must not refresh the user turn's inactivity timer even after discarding an unoffered wake buffer",
          );
          assert.isFalse(
            freshTurn13.events.some(
              (event) =>
                event.type === "turn_item.updated" &&
                (event.turnItem.nativeItemRef?.nativeId?.endsWith("edit-wake-inactive") ?? false),
            ),
            "delayed wake-owned updates must stay off the user turn in a fresh session",
          );
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "bounds outliving subagent reads during ambiguous replay and serializes soft interrupt with in-progress recheck",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let userInputCommitted = false;
        let subagentProbeMode: "fast" | "hang" | "gate" = "fast";
        let outlivingAtWorkHang = false;
        let recordTurn2Failure = false;
        const midDrainEntered = yield* Deferred.make<void>();
        const midDrainRelease = yield* Deferred.make<void>();
        const interruptBeforeDrainReached = yield* Deferred.make<void>();
        let watchInterruptBeforeDrain = false;
        const turn2PromptStarted = yield* Deferred.make<void>();
        const turn2PromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const turn2SettledWithBg = yield* Deferred.make<void>();
        const turn3SettledWithBg = yield* Deferred.make<void>();
        const turn4PromptStarted = yield* Deferred.make<void>();
        const turn4PromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        let promptCalls = 0;

        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            enablePostSettleContinuation: true,
            deferFinalizeForBackgroundWork: true,
            replyEndsWithUsageUpdate: true,
            toolOutlivesPrompt: (tool) => tool.toolCallId === "bg-sub-budget",
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId !== "bg-sub-budget"
                ? undefined
                : {
                    nativeTaskId: "task-sub-budget",
                    prompt: "Worker",
                    title: "Worker",
                    model: null,
                    status: "running" as const,
                    childSessionId: "child-sub-budget",
                    result: null,
                  },
            outlivingSubagentsAtWork: () =>
              outlivingAtWorkHang ? Effect.never : Effect.succeed([]),
            subagentsOutlivingPrompt: () =>
              Effect.gen(function* () {
                if (subagentProbeMode === "hang") {
                  return yield* Effect.never;
                }
                if (subagentProbeMode === "gate") {
                  subagentProbeMode = "fast";
                  yield* Deferred.succeed(midDrainEntered, undefined);
                  yield* Deferred.await(midDrainRelease);
                }
                return ["task-sub-budget"];
              }),
            watchPromptOutcome: () =>
              Effect.succeed(
                Object.assign(
                  () =>
                    recordTurn2Failure
                      ? Effect.sleep("1 second").pipe(
                          Effect.as({
                            failure: {
                              class: "provider_error" as const,
                              code: "502",
                              message: "Turn 2 recorded 502",
                              retryable: false,
                            },
                            threadDisposition: "reusable" as const,
                          }),
                        )
                      : Effect.succeed("completed" as const),
                  {
                    hasUserInputSinceBaseline: () => Effect.sync(() => userInputCommitted),
                  },
                ),
              ),
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (_payload, promptOptions) =>
                  Effect.gen(function* () {
                    promptCalls += 1;
                    if (promptOptions?.dispatched !== undefined) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    if (promptCalls === 2) {
                      yield* Deferred.succeed(turn2PromptStarted, undefined);
                      return yield* Deferred.await(turn2PromptGate);
                    }
                    if (promptCalls === 4) {
                      yield* Deferred.succeed(turn4PromptStarted, undefined);
                      return yield* Deferred.await(turn4PromptGate);
                    }
                    return { stopReason: "end_turn" as const };
                  }),
              }),
            }),
          },
          selfInvocation,
          continuationRequests: { offer: () => Effect.void },
          testHooks: {
            afterPromptSettledWithBackgroundWork: () =>
              Effect.suspend(() =>
                promptCalls === 2
                  ? Deferred.succeed(turn2SettledWithBg, undefined).pipe(Effect.asVoid)
                  : promptCalls === 3
                    ? Deferred.succeed(turn3SettledWithBg, undefined).pipe(Effect.asVoid)
                    : Effect.void,
              ),
            onInterruptBeforeAmbiguousDrain: () =>
              Effect.suspend(() =>
                watchInterruptBeforeDrain
                  ? Deferred.succeed(interruptBeforeDrainReached, undefined).pipe(Effect.asVoid)
                  : Effect.void,
              ),
          },
        });
        const threadId = ThreadId.make("thread-acp-ambiguous-budget-and-soft-interrupt");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-ambiguous-budget-race"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const awaitTurn = (ordinal: number) =>
          Effect.gen(function* () {
            const providerTurnId = idAllocator.derive.providerTurn({
              driver: ACP_TEST_DRIVER,
              nativeTurnId: acpScopedNativeId(instanceId, `mock-session-1:turn:${ordinal}`),
            });
            const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
            while (true) {
              const event = yield* Queue.take(events);
              collected.push(event);
              if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
                return { terminal: event, events: collected };
              }
            }
          });

        // Turn 1 starts an outliving subagent so reconcileOutlivingSubagents probes on usage_update.
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 1,
          }),
        );
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "bg-sub-budget",
            title: "Worker",
            kind: "execute",
            status: "in_progress",
          },
        });
        const turn1Id = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        yield* runtime.interruptTurn({ providerThread, providerTurnId: turn1Id });
        assert.equal((yield* awaitTurn(1)).terminal.status, "interrupted");

        // Part A: live ambiguous drain bounds stalled outlivingSubagentsAtWork instead of blocking
        // runtimeCallbackPermit (and Stop) indefinitely.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Open wake A" },
          },
        });
        userInputCommitted = false;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 2,
          }),
        );
        yield* Deferred.await(turn2PromptStarted);
        yield* Deferred.succeed(turn2PromptGate, { stopReason: "end_turn" });
        yield* Deferred.await(turn2SettledWithBg);
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Live bounded chunk" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 24 },
        });
        userInputCommitted = true;
        outlivingAtWorkHang = true;
        const liveDrainFiber = yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Live trigger" },
          },
        }).pipe(Effect.forkScoped);
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(liveDrainFiber);
        outlivingAtWorkHang = false;
        const turn2Id = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        });
        yield* runtime.interruptTurn({ providerThread, providerTurnId: turn2Id });
        assert.equal((yield* awaitTurn(2)).terminal.status, "interrupted");

        // Part B: soft interrupt arriving while recheck is mid-drain waits for all queued chunks exact-once.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Open wake B" },
          },
        });
        userInputCommitted = false;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 3,
          }),
        );
        yield* Deferred.await(turn3SettledWithBg);
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Confirmed part 1" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 25 },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Confirmed part 2" },
          },
        });
        userInputCommitted = true;
        subagentProbeMode = "gate";
        // Fire the 50ms recheck fiber and pause it mid-drain between part 1 and part 2.
        yield* TestClock.adjust("50 millis");
        yield* Deferred.await(midDrainEntered);
        const turn3Id = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:3"),
        });
        watchInterruptBeforeDrain = true;
        const interruptFiber = yield* runtime
          .interruptTurn({ providerThread, providerTurnId: turn3Id })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(interruptBeforeDrainReached);
        yield* Deferred.succeed(midDrainRelease, undefined);
        yield* Fiber.join(interruptFiber);
        watchInterruptBeforeDrain = false;
        const turn3 = yield* awaitTurn(3);
        assert.equal(turn3.terminal.status, "interrupted");
        const turn3RunId = RunId.make(`run:${threadId}:3`);
        const turn3AssistantById = new Map<string, string>();
        for (const event of turn3.events) {
          if (
            event.type === "message.updated" &&
            event.message.role === "assistant" &&
            event.message.runId === turn3RunId
          ) {
            turn3AssistantById.set(event.message.id, event.message.text);
          }
        }
        assert.deepEqual(
          Array.from(turn3AssistantById.values()),
          ["Confirmed part 1Confirmed part 2"],
          "soft interrupt must serialize with an in-progress ambiguous recheck drain and keep remaining chunks exact-once",
        );

        // Part C: two consecutive stalled probes during ambiguous usage_update replay must stop at
        // a fixed cutoff 1.5s before settleDeadline so a 1s primary outcome read still catches 502.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Open wake C" },
          },
        });
        userInputCommitted = false;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 4,
          }),
        );
        yield* Deferred.await(turn4PromptStarted);
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Bounded reply" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 28 },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 29 },
        });
        userInputCommitted = true;
        subagentProbeMode = "hang";
        recordTurn2Failure = true;
        yield* Deferred.succeed(turn4PromptGate, { stopReason: "end_turn" });
        // Probe 1 hits the fixed 3.5s cutoff; probe 2 sees 0ms remaining and skips immediately so
        // the 1s primary outcome check finishes at 4.5s inside the reserved 1.5s budget.
        yield* TestClock.adjust("3500 millis");
        yield* TestClock.adjust("1 second");
        subagentProbeMode = "fast";
        recordTurn2Failure = false;
        const turn4 = yield* awaitTurn(4);
        assert.equal(
          turn4.terminal.status,
          "failed",
          "ambiguous replay must reserve budget for the primary outcome check instead of skipping it",
        );
        assert.equal(turn4.terminal.failure?.message, "Turn 2 recorded 502");
        const turn4Text = turn4.events
          .filter(
            (event): event is Extract<typeof event, { type: "message.updated" }> =>
              event.type === "message.updated" && event.message.role === "assistant",
          )
          .map((event) => event.message.text)
          .join("\n");
        assert.include(turn4Text, "Bounded reply");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "prevents a stale late-wake reread from resurrecting a consumed wake failure onto a later clean continuation",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const continuationOffers: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        const turn2PromptStarted = yield* Deferred.make<void>();
        const turn2PromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const turn2SettledWithBg = yield* Deferred.make<void>();
        const wakeRereadEntered = yield* Deferred.make<void>();
        const wakeRereadRelease = yield* Deferred.make<void>();
        let promptCalls = 0;
        let watchCalls = 0;
        let triggerUsageFailure = false;

        const staleWake502 = {
          failure: {
            class: "provider_error" as const,
            code: "502",
            message: "Stale wake 502",
            retryable: true,
          },
          threadDisposition: "reusable" as const,
          evidenceId: 1,
        };

        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            enablePostSettleContinuation: true,
            deferFinalizeForBackgroundWork: true,
            replyEndsWithUsageUpdate: true,
            toolOutlivesPrompt: (tool) => tool.toolCallId === "bg-stale-reread",
            watchPromptOutcome: () => {
              watchCalls += 1;
              if (watchCalls === 1) {
                // Turn 1's watcher becomes Turn 2's preAttachWakeOutcomeCheck.
                return Effect.succeed((_result, checkOptions) => {
                  if (checkOptions?.requireUserInputUpperBound === true) {
                    return Deferred.succeed(wakeRereadEntered, undefined).pipe(
                      Effect.andThen(Deferred.await(wakeRereadRelease)),
                      Effect.tap(() =>
                        Effect.sync(() => {
                          checkOptions.onStepBound?.(1);
                        }),
                      ),
                      Effect.as(staleWake502),
                    );
                  }
                  return Effect.undefined;
                });
              }
              if (watchCalls === 2) {
                // Turn 2's watcher triggers filterLateWakeFailure during its deferred usage check.
                return Effect.succeed(
                  Object.assign(
                    (
                      _result: EffectAcpSchema.PromptResponse | undefined,
                      checkOptions?: { readonly ignoreErrorAtOrBefore?: number },
                    ) =>
                      !triggerUsageFailure ||
                      (checkOptions?.ignoreErrorAtOrBefore !== undefined &&
                        checkOptions.ignoreErrorAtOrBefore >= 1)
                        ? Effect.succeed("completed" as const)
                        : Effect.succeed(staleWake502),
                    {
                      hasUserInputSinceBaseline: () => Effect.succeed(true),
                    },
                  ),
                );
              }
              return Effect.succeed(() => Effect.succeed("completed" as const));
            },
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (_payload, promptOptions) =>
                  Effect.gen(function* () {
                    promptCalls += 1;
                    if (promptOptions?.dispatched !== undefined) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    if (promptCalls === 2) {
                      yield* Deferred.succeed(turn2PromptStarted, undefined);
                      return yield* Deferred.await(turn2PromptGate);
                    }
                    return { stopReason: "end_turn" as const };
                  }),
              }),
            }),
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationOffers.push(request);
              }),
          },
          testHooks: {
            afterPromptSettledWithBackgroundWork: () =>
              Deferred.succeed(turn2SettledWithBg, undefined).pipe(Effect.asVoid),
          },
        });
        const threadId = ThreadId.make("thread-acp-stale-wake-reread-generation");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-stale-wake-reread"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const awaitTurn = (ordinal: number) =>
          Effect.gen(function* () {
            const providerTurnId = idAllocator.derive.providerTurn({
              driver: ACP_TEST_DRIVER,
              nativeTurnId: acpScopedNativeId(instanceId, `mock-session-1:turn:${ordinal}`),
            });
            const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
            while (true) {
              const event = yield* Queue.take(events);
              collected.push(event);
              if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
                return { terminal: event, events: collected };
              }
            }
          });

        // Turn 1 completes, then an early wake buffers before Turn 2 attaches.
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 1,
          }),
        );
        assert.equal((yield* awaitTurn(1)).terminal.status, "completed");
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Early wake" },
          },
        });
        assert.lengthOf(continuationOffers, 1);

        // Turn 2 attaches with preAttachWakeOutcomeCheck = W1, settles with a background tool,
        // and triggers a deferred usage check that pauses inside filterLateWakeFailure's wake reread.
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 2,
          }),
        );
        yield* Deferred.await(turn2PromptStarted);
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "bg-stale-reread",
            title: "Background job",
            kind: "execute",
            status: "in_progress",
          },
        });
        yield* Deferred.succeed(turn2PromptGate, { stopReason: "end_turn" });
        yield* Deferred.await(turn2SettledWithBg);
        triggerUsageFailure = true;
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Turn 2 reply" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 20 },
        });
        yield* Deferred.await(wakeRereadEntered);

        // Soft-interrupt Turn 2 and complete Continuation Turn 3 while Turn 2's wake reread is paused.
        const turn2Id = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        });
        yield* runtime.interruptTurn({ providerThread, providerTurnId: turn2Id });
        assert.equal((yield* awaitTurn(2)).terminal.status, "interrupted");
        assert.isTrue(Option.isSome(yield* continuationOffers[0]!.dispatchIfCurrent!(Effect.void)));
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 3,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
            messageText: "Background task completed.",
          }),
        );
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 25 },
        });
        yield* TestClock.adjust("3 seconds");
        assert.equal((yield* awaitTurn(3)).terminal.status, "completed");

        // Now release Turn 2's stale wake reread with 502: it must NOT repopulate bufferedWakeState.
        yield* Deferred.succeed(wakeRereadRelease, undefined);
        yield* Effect.yieldNow;

        // A later clean wake must complete cleanly on Continuation Turn 4.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Clean wake 2" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 30 },
        });
        assert.lengthOf(continuationOffers, 2);
        assert.isTrue(Option.isSome(yield* continuationOffers[1]!.dispatchIfCurrent!(Effect.void)));
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 4,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
            messageText: "Background task completed.",
          }),
        );
        yield* TestClock.adjust("3 seconds");
        const turn4 = yield* awaitTurn(4);
        assert.equal(
          turn4.terminal.status,
          "completed",
          "stale wake reread from an earlier turn must not resurrect a consumed wake failure onto a later clean continuation",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "preserves wake failure across interrupted live replay and recovers ACP v2 full messages with live idle",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        // Part 1: interrupting during queued live replay restores BOTH the remaining live chunk
        // AND the continuation's captured 502 failure so the replacement continuation fails.
        {
          let sessionUpdateHandler:
            | Parameters<RuntimeService["handleSessionUpdate"]>[0]
            | undefined;
          const continuationOffers: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
            [];
          const offer1Ready = yield* Deferred.make<void>();
          const offer2Ready = yield* Deferred.make<void>();
          const offer3Ready = yield* Deferred.make<void>();
          const turn1PromptStarted = yield* Deferred.make<void>();
          const turn1PromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
          const wake502Checked = yield* Deferred.make<void>();
          const carryoverDrainEntered = yield* Deferred.make<void>();
          const carryoverDrainRelease = yield* Deferred.make<void>();
          const liveReplayUsageEntered = yield* Deferred.make<void>();
          const liveReplayUsageRelease = yield* Deferred.make<void>();
          const turn1SettledWithBg = yield* Deferred.make<void>();
          let pauseCarryoverOnce = false;
          let countAtWorkAfterCarryover = false;
          let atWorkCallsAfterCarryover = 0;
          let postReplayAtWorkCalls = 0;
          let pausePostReplayAtWorkCall: {
            readonly targetCall: number;
            readonly entered: Deferred.Deferred<void>;
            readonly release: Deferred.Deferred<void>;
          } | null = null;
          let emitWake502 = false;

          const instanceId = ProviderInstanceId.make("acp-test");
          const adapter = yield* makeAcpAdapterV2({
            instanceId,
            flavor: {
              driver: ACP_TEST_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              enablePostSettleContinuation: true,
              deferFinalizeForBackgroundWork: true,
              replyEndsWithUsageUpdate: true,
              toolOutlivesPrompt: (tool) => tool.toolCallId === "bg-live-replay",
              extractSubagentUpdate: (toolCall) =>
                toolCall.toolCallId !== "bg-live-replay"
                  ? undefined
                  : {
                      nativeTaskId: "task-live-replay",
                      prompt: "Worker",
                      title: "Worker",
                      model: null,
                      status: "running" as const,
                      childSessionId: "child-live-replay",
                      result: null,
                    },
              extractSubagentEndNotice: (text) =>
                text === "LIVE_CHILD_DONE"
                  ? { childSessionId: "child-live-replay", status: "completed" as const }
                  : undefined,
              readSubagentTranscript: () =>
                Effect.gen(function* () {
                  if (pauseCarryoverOnce) {
                    pauseCarryoverOnce = false;
                    yield* Deferred.succeed(carryoverDrainEntered, undefined);
                    yield* Deferred.await(carryoverDrainRelease);
                  }
                  return { entries: [] };
                }),
              subagentsOutlivingPrompt: () => Effect.succeed(["task-live-replay"]),
              outlivingSubagentsAtWork: () =>
                Effect.gen(function* () {
                  if (countAtWorkAfterCarryover) {
                    atWorkCallsAfterCarryover += 1;
                    // Call 1 is wakeBuffer's usage_update(20); call 2 is queued live usage_update(25).
                    if (atWorkCallsAfterCarryover === 2) {
                      countAtWorkAfterCarryover = false;
                      yield* Deferred.succeed(liveReplayUsageEntered, undefined);
                      yield* Deferred.await(liveReplayUsageRelease);
                    }
                  } else if (pausePostReplayAtWorkCall !== null) {
                    postReplayAtWorkCalls += 1;
                    if (postReplayAtWorkCalls === pausePostReplayAtWorkCall.targetCall) {
                      const gate = pausePostReplayAtWorkCall;
                      pausePostReplayAtWorkCall = null;
                      yield* Deferred.succeed(gate.entered, undefined);
                      yield* Deferred.await(gate.release);
                    }
                  }
                  return [];
                }),
              watchPromptOutcome: () =>
                Effect.succeed(() =>
                  emitWake502
                    ? Deferred.succeed(wake502Checked, undefined).pipe(
                        Effect.as({
                          failure: {
                            class: "provider_error" as const,
                            code: "502",
                            message: "Preserved wake 502",
                            retryable: false,
                          },
                          threadDisposition: "reusable" as const,
                          evidenceId: 1,
                        }),
                      )
                    : Effect.succeed("completed" as const),
                ),
              makeRuntime: makeMockRuntime({
                childProcessSpawner,
                mockAgentPath,
                environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
                wrapRuntime: (runtime) => ({
                  ...runtime,
                  handleSessionUpdate: (handler) =>
                    Effect.sync(() => {
                      sessionUpdateHandler = handler;
                    }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                  prompt: (_payload, promptOptions) =>
                    Effect.gen(function* () {
                      if (promptOptions?.dispatched !== undefined) {
                        yield* Deferred.succeed(promptOptions.dispatched, undefined);
                      }
                      yield* Deferred.succeed(turn1PromptStarted, undefined);
                      return yield* Deferred.await(turn1PromptGate);
                    }),
                }),
              }),
            },
            selfInvocation,
            continuationRequests: {
              offer: (request) =>
                Effect.gen(function* () {
                  continuationOffers.push(request);
                  if (continuationOffers.length === 1) {
                    yield* Deferred.succeed(offer1Ready, undefined);
                  } else if (continuationOffers.length === 2) {
                    yield* Deferred.succeed(offer2Ready, undefined);
                  } else if (continuationOffers.length === 3) {
                    yield* Deferred.succeed(offer3Ready, undefined);
                  }
                }),
            },
            testHooks: {
              afterPromptSettledWithBackgroundWork: () =>
                Deferred.succeed(turn1SettledWithBg, undefined).pipe(Effect.asVoid),
            },
          });
          const threadId = ThreadId.make("thread-acp-live-replay-failure-recovery");
          const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          });
          const modelSelection = { instanceId, model: "default" } as const;
          const runtime = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("provider-session-live-replay-failure"),
            modelSelection,
            runtimePolicy,
          });
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          yield* runtime.events.pipe(
            Stream.runForEach((event) => Queue.offer(events, event)),
            Effect.forkScoped,
          );
          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
          });
          const awaitTurn = (ordinal: number) =>
            Effect.gen(function* () {
              const providerTurnId = idAllocator.derive.providerTurn({
                driver: ACP_TEST_DRIVER,
                nativeTurnId: acpScopedNativeId(instanceId, `mock-session-1:turn:${ordinal}`),
              });
              const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
              while (true) {
                const event = yield* Queue.take(events);
                collected.push(event);
                if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
                  return { terminal: event, events: collected };
                }
              }
            });

          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 1,
            }),
          );
          yield* Deferred.await(turn1PromptStarted);
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "bg-live-replay",
              title: "Worker",
              kind: "execute",
              status: "in_progress",
            },
          });
          yield* Deferred.succeed(turn1PromptGate, { stopReason: "end_turn" });
          yield* Deferred.await(turn1SettledWithBg);
          const turn1Id = idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
          });
          yield* runtime.interruptTurn({ providerThread, providerTurnId: turn1Id });
          assert.equal((yield* awaitTurn(1)).terminal.status, "interrupted");

          // Buffer a wake with a 502 failure, plus complete the carryover child so startup pauses.
          emitWake502 = true;
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Wake before live replay" },
            },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "usage_update", size: 100, used: 20 },
          });
          yield* Deferred.await(wake502Checked);
          yield* Effect.yieldNow;
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "user_message_chunk",
              content: { type: "text", text: "LIVE_CHILD_DONE" },
            },
          });
          yield* Deferred.await(offer1Ready);
          assert.isTrue(
            Option.isSome(yield* continuationOffers[0]!.dispatchIfCurrent!(Effect.void)),
          );
          pauseCarryoverOnce = true;
          const turn2Fiber = yield* runtime
            .startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                now: yield* DateTime.now,
                ordinal: 2,
                messageCreatedBy: "agent",
                messageCreationSource: "provider",
                messageText: "Background task completed.",
              }),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(carryoverDrainEntered);
          // Queue live [usage_update, "Live tail C"] while carryover projection is paused.
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "usage_update", size: 100, used: 25 },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Live tail C" },
            },
          });
          // Now release carryover drain; pause inside the LIVE usage_update replay!
          countAtWorkAfterCarryover = true;
          yield* Deferred.succeed(carryoverDrainRelease, undefined);
          yield* Deferred.await(liveReplayUsageEntered);
          // Interrupt during live replay while "Live tail C" and capturedWakeFailure are pending.
          yield* Fiber.interrupt(turn2Fiber);
          assert.equal((yield* awaitTurn(2)).terminal.status, "interrupted");
          yield* Deferred.await(offer2Ready);
          assert.isTrue(
            Option.isSome(yield* continuationOffers[1]!.dispatchIfCurrent!(Effect.void)),
          );
          // Newer detached usage 80 arrives BEFORE replacement Turn 3 attaches; replaying queued
          // usage 25 must NOT roll contextUsage back from 80 to 25.
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "usage_update", size: 100, used: 80 },
          });
          // Clear live watcher error so retries fail ONLY if captured 502 was restored; pause Turn 3
          // in post-replay reconcileOutlivingSubagents (call 3, after replay drains completely).
          emitWake502 = false;
          const postReplayGate = {
            targetCall: 3,
            entered: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          pausePostReplayAtWorkCall = postReplayGate;
          const turn3Fiber = yield* runtime
            .startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                now: yield* DateTime.now,
                ordinal: 3,
                messageCreatedBy: "agent",
                messageCreationSource: "provider",
                messageText: "Background task completed.",
              }),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(postReplayGate.entered);
          yield* Fiber.interrupt(turn3Fiber);
          const turn3 = yield* awaitTurn(3);
          assert.equal(turn3.terminal.status, "interrupted");
          const turn3ThreadUsages = turn3.events
            .filter(
              (event): event is Extract<typeof event, { type: "provider_thread.updated" }> =>
                event.type === "provider_thread.updated",
            )
            .map((event) => event.providerThread.contextUsage?.usedTokens);
          assert.equal(
            turn3ThreadUsages.at(-1),
            80,
            "replaying older queued usage 25 must not roll back newer detached usage 80",
          );
          const turn3Text = turn3.events
            .filter(
              (event): event is Extract<typeof event, { type: "message.updated" }> =>
                event.type === "message.updated" && event.message.role === "assistant",
            )
            .map((event) => event.message.text)
            .join("\n");
          assert.include(turn3Text, "Live tail C");
          assert.notInclude(turn3Text, "Wake before live replay");
          // Post-replay interruption with zero remaining messages must still restore captured 502.
          yield* Deferred.await(offer3Ready);
          assert.isTrue(
            Option.isSome(yield* continuationOffers[2]!.dispatchIfCurrent!(Effect.void)),
          );
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 4,
              messageCreatedBy: "agent",
              messageCreationSource: "provider",
              messageText: "Background task completed.",
            }),
          );
          yield* TestClock.adjust("3 seconds");
          const turn4 = yield* awaitTurn(4);
          assert.equal(
            turn4.terminal.status,
            "failed",
            "interrupting post-replay reconcileOutlivingSubagents must still restore capturedWakeFailure onto the replacement continuation",
          );
          assert.equal(turn4.terminal.failure?.message, "Preserved wake 502");
          const turn4Text = turn4.events
            .filter(
              (event): event is Extract<typeof event, { type: "message.updated" }> =>
                event.type === "message.updated" && event.message.role === "assistant",
            )
            .map((event) => event.message.text)
            .join("\n");
          assert.notInclude(turn4Text, "Live tail C");
        }

        // Part 2: ACP v2 (followAgentWorkState) recovery preserves full agent_message offer
        // criteria and replays preserved live state_update(idle) so the retry settles cleanly.
        {
          let sessionUpdateHandler:
            | Parameters<RuntimeService["handleSessionUpdate"]>[0]
            | undefined;
          let finishSubagentNotice:
            | ((notice: {
                readonly sessionId: string;
                readonly childSessionId: string;
                readonly status: "completed" | "failed" | "cancelled";
                readonly result: string | null;
              }) => Effect.Effect<void>)
            | undefined;
          const continuationOffers: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
            [];
          let nextTranscriptGate: {
            readonly entered: Deferred.Deferred<void>;
            readonly release: Deferred.Deferred<void>;
          } | null = null;
          let v2PromptCalls = 0;

          const instanceId = ProviderInstanceId.make("acp-test");
          const adapter = yield* makeAcpAdapterV2({
            instanceId,
            flavor: {
              driver: ACP_TEST_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              followAgentWorkState: true,
              toolOutlivesPrompt: (tool) =>
                tool.toolCallId === "bg-v2-carry" || tool.toolCallId === "bg-v2-carry-2",
              extractSubagentUpdate: (toolCall) => {
                if (toolCall.toolCallId === "bg-v2-carry") {
                  return {
                    nativeTaskId: "task-v2-carry",
                    prompt: "Worker",
                    title: "Worker",
                    model: null,
                    status: "running" as const,
                    childSessionId: "child-v2-carry",
                    result: null,
                  };
                }
                if (toolCall.toolCallId === "bg-v2-carry-2") {
                  return {
                    nativeTaskId: "task-v2-carry-2",
                    prompt: "Worker 2",
                    title: "Worker 2",
                    model: null,
                    status: "running" as const,
                    childSessionId: "child-v2-carry-2",
                    result: null,
                  };
                }
                if (toolCall.toolCallId === "bg-v2-replay-pause") {
                  return {
                    nativeTaskId: "task-v2-replay-pause",
                    prompt: "Historical worker",
                    title: "Historical worker",
                    model: null,
                    status:
                      toolCall.status === "completed"
                        ? ("completed" as const)
                        : ("running" as const),
                    childSessionId: "child-v2-replay-pause",
                    result: toolCall.status === "completed" ? "historical done" : null,
                  };
                }
                return undefined;
              },
              registerExtensions: ({ finishSubagent }) =>
                Effect.sync(() => {
                  finishSubagentNotice = finishSubagent;
                }),
              readSubagentTranscript: () =>
                Effect.gen(function* () {
                  const gate = nextTranscriptGate;
                  if (gate !== null) {
                    nextTranscriptGate = null;
                    yield* Deferred.succeed(gate.entered, undefined);
                    yield* Deferred.await(gate.release);
                  }
                  return { entries: [] };
                }),
              makeRuntime: makeMockRuntime({
                childProcessSpawner,
                mockAgentPath,
                environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
                wrapRuntime: (runtime) => ({
                  ...runtime,
                  start: () =>
                    runtime.start().pipe(
                      Effect.map((result) => ({
                        ...result,
                        initializeResult: {
                          ...result.initializeResult,
                          protocolVersion: 2,
                        },
                      })),
                    ),
                  handleSessionUpdate: (handler) =>
                    Effect.sync(() => {
                      sessionUpdateHandler = handler;
                    }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                  prompt: (_payload, promptOptions) =>
                    Effect.gen(function* () {
                      v2PromptCalls += 1;
                      if (promptOptions?.dispatched !== undefined) {
                        yield* Deferred.succeed(promptOptions.dispatched, undefined);
                      }
                      if (v2PromptCalls === 1) {
                        yield* sessionUpdateHandler!({
                          sessionId: "mock-session-1",
                          update: {
                            sessionUpdate: "user_message",
                            messageId: "msg-v2-user-1",
                            content: [{ type: "text", text: "turn 1" }],
                          },
                        });
                        yield* sessionUpdateHandler!({
                          sessionId: "mock-session-1",
                          update: {
                            sessionUpdate: "tool_call",
                            toolCallId: "bg-v2-carry",
                            title: "Worker",
                            kind: "execute",
                            status: "in_progress",
                          },
                        });
                        yield* sessionUpdateHandler!({
                          sessionId: "mock-session-1",
                          update: {
                            sessionUpdate: "state_update",
                            state: "idle",
                            stopReason: "error",
                            error: { code: -32603, message: "transient" },
                          },
                        });
                        return { stopReason: "error" as const };
                      }
                      if (v2PromptCalls === 2) {
                        yield* sessionUpdateHandler!({
                          sessionId: "mock-session-1",
                          update: {
                            sessionUpdate: "user_message",
                            messageId: "msg-v2-user-2",
                            content: [{ type: "text", text: "turn 6" }],
                          },
                        });
                        yield* sessionUpdateHandler!({
                          sessionId: "mock-session-1",
                          update: {
                            sessionUpdate: "tool_call",
                            toolCallId: "bg-v2-carry-2",
                            title: "Worker 2",
                            kind: "execute",
                            status: "in_progress",
                          },
                        });
                        yield* sessionUpdateHandler!({
                          sessionId: "mock-session-1",
                          update: {
                            sessionUpdate: "state_update",
                            state: "idle",
                            stopReason: "error",
                            error: { code: -32603, message: "transient" },
                          },
                        });
                        return { stopReason: "error" as const };
                      }
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: {
                          sessionUpdate: "user_message",
                          messageId: `msg-v2-user-${v2PromptCalls}`,
                          content: [{ type: "text", text: `turn ${v2PromptCalls}` }],
                        },
                      });
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: {
                          sessionUpdate: "state_update",
                          state: "idle",
                          stopReason: "end_turn",
                        },
                      });
                      return { stopReason: "end_turn" as const };
                    }),
                }),
              }),
            },
            selfInvocation,
            continuationRequests: {
              offer: (request) =>
                Effect.sync(() => {
                  continuationOffers.push(request);
                }),
            },
          });
          const threadId = ThreadId.make("thread-acp-v2-full-message-idle-recovery");
          const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          });
          const modelSelection = { instanceId, model: "default" } as const;
          const runtime = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("provider-session-v2-idle-recovery"),
            modelSelection,
            runtimePolicy,
          });
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          yield* runtime.events.pipe(
            Stream.runForEach((event) => Queue.offer(events, event)),
            Effect.forkScoped,
          );
          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
          });
          const awaitTurn = (ordinal: number) =>
            Effect.gen(function* () {
              const providerTurnId = idAllocator.derive.providerTurn({
                driver: ACP_TEST_DRIVER,
                nativeTurnId: acpScopedNativeId(instanceId, `mock-session-1:turn:${ordinal}`),
              });
              const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
              while (true) {
                const event = yield* Queue.take(events);
                collected.push(event);
                if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
                  return { terminal: event, events: collected };
                }
              }
            });

          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 1,
            }),
          );
          assert.equal((yield* awaitTurn(1)).terminal.status, "failed");

          // Complete the carried-over subagent so Turn 2 pauses in projectDeferredCarryoverTerminals.
          yield* finishSubagentNotice!({
            sessionId: "mock-session-1",
            childSessionId: "child-v2-carry",
            status: "completed",
            result: "done",
          });
          // Detached ACP v2 wake arrives with ONLY a full agent_message (no agent_message_chunk
          // and no state_update(running)) to exercise ACP v2's offer criteria on recovery.
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message",
              messageId: "msg-v2-wake-1",
              content: [{ type: "text", text: "Full ACP v2 wake" }],
            },
          });
          assert.lengthOf(continuationOffers, 1);
          assert.isTrue(
            Option.isSome(yield* continuationOffers[0]!.dispatchIfCurrent!(Effect.void)),
          );
          const carryoverGate1 = {
            entered: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          nextTranscriptGate = carryoverGate1;
          const turn2Fiber = yield* runtime
            .startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                now: yield* DateTime.now,
                ordinal: 2,
                messageCreatedBy: "agent",
                messageCreationSource: "provider",
                messageText: "Background task completed.",
              }),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(carryoverGate1.entered);
          // Live state_update(idle) arrives while carryover projection is paused!
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "state_update",
              state: "idle",
              stopReason: "end_turn",
            },
          });
          yield* Fiber.interrupt(turn2Fiber);
          assert.equal((yield* awaitTurn(2)).terminal.status, "interrupted");
          // Recovery must offer a continuation for the full agent_message and preserve live idle.
          assert.lengthOf(continuationOffers, 2);
          assert.isTrue(
            Option.isSome(yield* continuationOffers[1]!.dispatchIfCurrent!(Effect.void)),
          );
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 3,
              messageCreatedBy: "agent",
              messageCreationSource: "provider",
              messageText: "Background task completed.",
            }),
          );
          const turn3 = yield* awaitTurn(3);
          assert.equal(
            turn3.terminal.status,
            "completed",
            "retry continuation must apply preserved live idle state and settle without hanging",
          );
          const turn3Text = turn3.events
            .filter(
              (event): event is Extract<typeof event, { type: "message.updated" }> =>
                event.type === "message.updated" && event.message.role === "assistant",
            )
            .map((event) => event.message.text)
            .join("\n");
          assert.include(turn3Text, "Full ACP v2 wake");

          // 2b. Interruption DURING historical replay must not overwrite live idle agentWork
          // with an older historical state_update(running).
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "state_update",
              state: "running",
            },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "bg-v2-replay-pause",
              title: "Historical worker",
              kind: "execute",
              status: "completed",
            },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message",
              messageId: "msg-v2-historical-tail",
              content: [{ type: "text", text: "Historical tail after replay pause" }],
            },
          });
          // Detached idle closes the wake BEFORE Continuation Turn 4 replays the historical burst.
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "state_update",
              state: "idle",
              stopReason: "end_turn",
            },
          });
          assert.lengthOf(continuationOffers, 3);
          assert.isTrue(
            Option.isSome(yield* continuationOffers[2]!.dispatchIfCurrent!(Effect.void)),
          );
          const historicalReplayGate = {
            entered: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          nextTranscriptGate = historicalReplayGate;
          const turn4Fiber = yield* runtime
            .startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                now: yield* DateTime.now,
                ordinal: 4,
                messageCreatedBy: "agent",
                messageCreationSource: "provider",
                messageText: "Background task completed.",
              }),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(historicalReplayGate.entered);
          yield* Fiber.interrupt(turn4Fiber);
          assert.equal((yield* awaitTurn(4)).terminal.status, "interrupted");
          assert.lengthOf(continuationOffers, 4);
          assert.isTrue(
            Option.isSome(yield* continuationOffers[3]!.dispatchIfCurrent!(Effect.void)),
          );
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 5,
              messageCreatedBy: "agent",
              messageCreationSource: "provider",
              messageText: "Background task completed.",
            }),
          );
          const turn5 = yield* awaitTurn(5);
          assert.equal(
            turn5.terminal.status,
            "completed",
            "interrupting historical replay after an older state_update(running) must leave live idle state intact",
          );
          const turn5Text = turn5.events
            .filter(
              (event): event is Extract<typeof event, { type: "message.updated" }> =>
                event.type === "message.updated" && event.message.role === "assistant",
            )
            .map((event) => event.message.text)
            .join("\n");
          assert.include(turn5Text, "Historical tail after replay pause");

          // 2c. Interrupted live state_update(running) followed by an intervening user turn that
          // reports newer state_update(idle) must NOT roll agentWork back to running on retry.
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 6,
            }),
          );
          assert.equal((yield* awaitTurn(6)).terminal.status, "failed");
          yield* finishSubagentNotice!({
            sessionId: "mock-session-1",
            childSessionId: "child-v2-carry-2",
            status: "completed",
            result: "done-2",
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message",
              messageId: "msg-v2-wake-running",
              content: [{ type: "text", text: "Wake before intervening idle user turn" }],
            },
          });
          assert.lengthOf(continuationOffers, 5);
          assert.isTrue(
            Option.isSome(yield* continuationOffers[4]!.dispatchIfCurrent!(Effect.void)),
          );
          const carryoverGate2 = {
            entered: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          nextTranscriptGate = carryoverGate2;
          const turn7Fiber = yield* runtime
            .startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                now: yield* DateTime.now,
                ordinal: 7,
                messageCreatedBy: "agent",
                messageCreationSource: "provider",
                messageText: "Background task completed.",
              }),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(carryoverGate2.entered);
          // Live state_update(running) queues during startup and is published on interrupt exit.
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "state_update",
              state: "running",
            },
          });
          yield* Fiber.interrupt(turn7Fiber);
          assert.equal((yield* awaitTurn(7)).terminal.status, "interrupted");
          assert.lengthOf(continuationOffers, 6);
          // Intervening ordinary user Turn 8 completes with newer state_update(idle).
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 8,
            }),
          );
          assert.equal((yield* awaitTurn(8)).terminal.status, "completed");
          // Replacement Continuation Turn 9 must replay the wake and settle using the newer idle state.
          assert.isTrue(
            Option.isSome(yield* continuationOffers[5]!.dispatchIfCurrent!(Effect.void)),
          );
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 9,
              messageCreatedBy: "agent",
              messageCreationSource: "provider",
              messageText: "Background task completed.",
            }),
          );
          const turn9 = yield* awaitTurn(9);
          assert.equal(
            turn9.terminal.status,
            "completed",
            "replaying an already-published live state_update(running) must not roll back newer idle state from an intervening user turn",
          );
          const turn9Text = turn9.events
            .filter(
              (event): event is Extract<typeof event, { type: "message.updated" }> =>
                event.type === "message.updated" && event.message.role === "assistant",
            )
            .map((event) => event.message.text)
            .join("\n");
          assert.include(turn9Text, "Wake before intervening idle user turn");
        }

        // Part 3: interrupting continuation startup during already-published wake usage_update
        // must NOT roll back a newer user turn's context usage, and a remaining diff chunk must
        // retain tool ownership, offer a replacement continuation, and clear pending work.
        {
          let sessionUpdateHandler:
            | Parameters<RuntimeService["handleSessionUpdate"]>[0]
            | undefined;
          const continuationOffers: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
            [];
          let nextAtWorkGate: {
            readonly entered: Deferred.Deferred<void>;
            readonly release: Deferred.Deferred<void>;
          } | null = null;
          let nextCarryoverGate: {
            readonly entered: Deferred.Deferred<void>;
            readonly release: Deferred.Deferred<void>;
          } | null = null;
          const turn2PromptStarted = yield* Deferred.make<void>();
          const turn2PromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
          const turn9PromptStarted = yield* Deferred.make<void>();
          const turn9PromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
          const turn9SettledWithBg = yield* Deferred.make<void>();
          let configTailCarryoverActive = false;
          let promptCalls = 0;

          const instanceId = ProviderInstanceId.make("acp-test");
          const adapter = yield* makeAcpAdapterV2({
            instanceId,
            flavor: {
              driver: ACP_TEST_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              enablePostSettleContinuation: true,
              deferFinalizeForBackgroundWork: true,
              replyEndsWithUsageUpdate: true,
              toolOutlivesPrompt: (tool) => tool.toolCallId === "bg-config-tail",
              extractSubagentUpdate: (toolCall) =>
                toolCall.toolCallId !== "bg-config-tail"
                  ? undefined
                  : {
                      nativeTaskId: "task-config-tail",
                      prompt: "Config worker",
                      title: "Config worker",
                      model: null,
                      status: "running" as const,
                      childSessionId: "child-config-tail",
                      result: null,
                    },
              extractSubagentEndNotice: (text) =>
                text === "CONFIG_TAIL_CHILD_DONE"
                  ? { childSessionId: "child-config-tail", status: "completed" as const }
                  : undefined,
              readSubagentTranscript: () =>
                Effect.gen(function* () {
                  const gate = nextCarryoverGate;
                  if (gate !== null) {
                    nextCarryoverGate = null;
                    yield* Deferred.succeed(gate.entered, undefined);
                    yield* Deferred.await(gate.release);
                  }
                  return { entries: [] };
                }),
              subagentsOutlivingPrompt: () =>
                Effect.succeed(configTailCarryoverActive ? ["task-config-tail"] : []),
              outlivingSubagentsAtWork: () =>
                Effect.gen(function* () {
                  const gate = nextAtWorkGate;
                  if (gate !== null) {
                    nextAtWorkGate = null;
                    yield* Deferred.succeed(gate.entered, undefined);
                    yield* Deferred.await(gate.release);
                  }
                  return [];
                }),
              makeRuntime: makeMockRuntime({
                childProcessSpawner,
                mockAgentPath,
                environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
                wrapRuntime: (runtime) => ({
                  ...runtime,
                  handleSessionUpdate: (handler) =>
                    Effect.sync(() => {
                      sessionUpdateHandler = handler;
                    }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                  prompt: (_payload, promptOptions) =>
                    Effect.gen(function* () {
                      promptCalls += 1;
                      if (promptOptions?.dispatched !== undefined) {
                        yield* Deferred.succeed(promptOptions.dispatched, undefined);
                      }
                      if (promptCalls === 2) {
                        yield* Deferred.succeed(turn2PromptStarted, undefined);
                        return yield* Deferred.await(turn2PromptGate);
                      }
                      if (promptCalls === 4) {
                        yield* Deferred.succeed(turn9PromptStarted, undefined);
                        return yield* Deferred.await(turn9PromptGate);
                      }
                      return { stopReason: "end_turn" as const };
                    }),
                }),
              }),
            },
            selfInvocation,
            continuationRequests: {
              offer: (request) =>
                Effect.sync(() => {
                  continuationOffers.push(request);
                }),
            },
            testHooks: {
              afterPromptSettledWithBackgroundWork: () =>
                Deferred.succeed(turn9SettledWithBg, undefined).pipe(Effect.asVoid),
            },
          });
          const threadId = ThreadId.make("thread-acp-interrupted-usage-and-diff-tail");
          const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          });
          const modelSelection = { instanceId, model: "default" } as const;
          const runtime = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("provider-session-usage-and-diff-tail"),
            modelSelection,
            runtimePolicy,
          });
          const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          yield* runtime.events.pipe(
            Stream.runForEach((event) => Queue.offer(events, event)),
            Effect.forkScoped,
          );
          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
          });
          const awaitTurn = (ordinal: number) =>
            Effect.gen(function* () {
              const providerTurnId = idAllocator.derive.providerTurn({
                driver: ACP_TEST_DRIVER,
                nativeTurnId: acpScopedNativeId(instanceId, `mock-session-1:turn:${ordinal}`),
              });
              const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
              while (true) {
                const event = yield* Queue.take(events);
                collected.push(event);
                if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
                  return { terminal: event, events: collected };
                }
              }
            });

          // Turn 1 completes, then wake publishes usage 20.
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 1,
            }),
          );
          assert.equal((yield* awaitTurn(1)).terminal.status, "completed");
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Old wake text" },
            },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "compaction_update",
              compactionId: "cmp-historical-wake",
              status: "completed",
            },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "usage_update", size: 100, used: 20 },
          });
          assert.lengthOf(continuationOffers, 1);

          // Intervening ordinary user Turn 2 publishes newer usage 80.
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 2,
            }),
          );
          yield* Deferred.await(turn2PromptStarted);
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "usage_update", size: 100, used: 80 },
          });
          yield* Deferred.succeed(turn2PromptGate, { stopReason: "end_turn" });
          assert.equal((yield* awaitTurn(2)).terminal.status, "completed");

          // Continuation Turn 3 replays "Old wake text" and is interrupted mid-usage(20) reconciliation.
          assert.isTrue(
            Option.isSome(yield* continuationOffers[0]!.dispatchIfCurrent!(Effect.void)),
          );
          const usageGate = {
            entered: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          nextAtWorkGate = usageGate;
          const turn3Fiber = yield* runtime
            .startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                now: yield* DateTime.now,
                ordinal: 3,
                messageCreatedBy: "agent",
                messageCreationSource: "provider",
                messageText: "Background task completed.",
              }),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(usageGate.entered);
          yield* Fiber.interrupt(turn3Fiber);
          const turn3 = yield* awaitTurn(3);
          assert.equal(turn3.terminal.status, "interrupted");
          // Send a deterministic stream barrier and inspect both collected turn3 events and
          // post-terminal events through the barrier; usage must stay 80, never roll back to 20.
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "session_info_update", title: "after-turn3-barrier" },
          });
          const observedTurn3Usages: Array<number | undefined> = turn3.events
            .filter(
              (event): event is Extract<typeof event, { type: "provider_thread.updated" }> =>
                event.type === "provider_thread.updated",
            )
            .map((event) => event.providerThread.contextUsage?.usedTokens);
          while (true) {
            const event = yield* Queue.take(events);
            if (event.type === "provider_thread.updated") {
              observedTurn3Usages.push(event.providerThread.contextUsage?.usedTokens);
              if (event.providerThread.nativeMetadata?.title === "after-turn3-barrier") {
                break;
              }
            }
          }
          assert.isFalse(
            observedTurn3Usages.includes(20),
            "interrupted continuation metadata cleanup must not roll contextUsage back from 80 to 20",
          );
          assert.isFalse(
            observedTurn3Usages.includes(undefined),
            "replaying a historical completed compaction_update must not clear newer contextUsage 80 to null",
          );
          assert.equal(
            observedTurn3Usages.at(-1),
            80,
            "contextUsage must remain 80 through the post-terminal stream barrier",
          );
          assert.isFalse(
            yield* runtime.hasPendingBackgroundWork!,
            "metadata-only tail cleanup must leave the session idle",
          );

          // Now verify a remaining diff chunk after interrupted tool replay retains ownership,
          // offers a replacement continuation, survives an intervening user turn, and clears work.
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "edit-interrupted-tail",
              title: "Edit config",
              kind: "edit",
              status: "completed",
            },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "usage_update", size: 100, used: 82 },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_content_chunk",
              toolCallId: "edit-interrupted-tail",
              content: {
                type: "diff",
                changes: [{ operation: "modify", path: `${process.cwd()}/config.ts` }],
                patch: { format: "unified", text: "+restored diff chunk" },
              },
            },
          });
          assert.lengthOf(continuationOffers, 2);
          assert.isTrue(
            Option.isSome(yield* continuationOffers[1]!.dispatchIfCurrent!(Effect.void)),
          );
          // Pause inside usage_update(82) reconciliation AFTER tool_call already replayed.
          const diffGate = {
            entered: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          nextAtWorkGate = diffGate;
          const turn4Fiber = yield* runtime
            .startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                now: yield* DateTime.now,
                ordinal: 4,
                messageCreatedBy: "agent",
                messageCreationSource: "provider",
                messageText: "Background task completed.",
              }),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(diffGate.entered);
          yield* Fiber.interrupt(turn4Fiber);
          assert.equal((yield* awaitTurn(4)).terminal.status, "interrupted");
          assert.lengthOf(
            continuationOffers,
            3,
            "a remaining buffered diff chunk after interrupted replay must offer a replacement continuation",
          );
          // Intervening ordinary user Turn 5 must preserve the chunk and keep delayed chunks off Turn 5.
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 5,
            }),
          );
          const turn5 = yield* awaitTurn(5);
          assert.equal(turn5.terminal.status, "completed");
          // Replacement Continuation Turn 6 replays the remaining diff chunk with preserved metadata.
          assert.isTrue(
            Option.isSome(yield* continuationOffers[2]!.dispatchIfCurrent!(Effect.void)),
          );
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 6,
              messageCreatedBy: "agent",
              messageCreationSource: "provider",
              messageText: "Background task completed.",
            }),
          );
          yield* TestClock.adjust("3 seconds");
          const turn6 = yield* awaitTurn(6);
          assert.equal(turn6.terminal.status, "completed");
          const replayedDiffItem = turn6.events.find(
            (event): event is Extract<typeof event, { type: "turn_item.updated" }> =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "file_change" &&
              (event.turnItem.nativeItemRef?.nativeId?.endsWith("edit-interrupted-tail") ?? false),
          );
          if (replayedDiffItem === undefined || replayedDiffItem.turnItem.type !== "file_change") {
            return assert.fail(
              "replacement continuation must project the remaining diff chunk with seeded file_change kind",
            );
          }
          assert.equal(replayedDiffItem.turnItem.status, "completed");
          assert.include(replayedDiffItem.turnItem.diffStr ?? "", "+restored diff chunk");
          assert.isFalse(
            yield* runtime.hasPendingBackgroundWork!,
            "completing the replacement continuation must clear pending background work",
          );

          // Output-only tool_call_update (no explicit status) left behind after interrupted replay
          // of a completed tool must also merge saved tool state, offer a replacement continuation,
          // replay its rawOutput, and clear pending background work.
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "run-interrupted-output",
              title: "Run check",
              kind: "execute",
              status: "completed",
            },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "usage_update", size: 100, used: 84 },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "run-interrupted-output",
              rawOutput: { output: "final tool output" },
            },
          });
          assert.lengthOf(continuationOffers, 4);
          assert.isTrue(
            Option.isSome(yield* continuationOffers[3]!.dispatchIfCurrent!(Effect.void)),
          );
          const outputGate = {
            entered: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          nextAtWorkGate = outputGate;
          const turn7Fiber = yield* runtime
            .startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                now: yield* DateTime.now,
                ordinal: 7,
                messageCreatedBy: "agent",
                messageCreationSource: "provider",
                messageText: "Background task completed.",
              }),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(outputGate.entered);
          yield* Fiber.interrupt(turn7Fiber);
          assert.equal((yield* awaitTurn(7)).terminal.status, "interrupted");
          assert.lengthOf(
            continuationOffers,
            5,
            "an output-only tool_call_update whose saved tool seed is completed must offer a replacement continuation",
          );
          assert.isTrue(
            Option.isSome(yield* continuationOffers[4]!.dispatchIfCurrent!(Effect.void)),
          );
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 8,
              messageCreatedBy: "agent",
              messageCreationSource: "provider",
              messageText: "Background task completed.",
            }),
          );
          yield* TestClock.adjust("2 minutes");
          const turn8 = yield* awaitTurn(8);
          assert.equal(turn8.terminal.status, "completed");
          const replayedOutputItem = turn8.events.find(
            (event): event is Extract<typeof event, { type: "turn_item.updated" }> =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "command_execution" &&
              (event.turnItem.nativeItemRef?.nativeId?.endsWith("run-interrupted-output") ?? false),
          );
          if (
            replayedOutputItem === undefined ||
            replayedOutputItem.turnItem.type !== "command_execution"
          ) {
            return assert.fail(
              "replacement continuation must project the output-only tool_call_update onto the seeded command tool",
            );
          }
          assert.equal(replayedOutputItem.turnItem.status, "completed");
          assert.include(replayedOutputItem.turnItem.output ?? "", "final tool output");
          assert.isFalse(
            yield* runtime.hasPendingBackgroundWork!,
            "completing the output-only replacement continuation must clear pending background work",
          );

          // Mixed session-config + usage live tail: queueing [usage_update, available_commands_update,
          // config_option_update] during continuation startup and interrupting usage reconciliation
          // after historical output has replayed must clean up the tail and leave the session idle.
          configTailCarryoverActive = true;
          yield* runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 9,
            }),
          );
          yield* Deferred.await(turn9PromptStarted);
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: "bg-config-tail",
              title: "Config worker",
              kind: "execute",
              status: "in_progress",
            },
          });
          yield* Deferred.succeed(turn9PromptGate, { stopReason: "end_turn" });
          yield* Deferred.await(turn9SettledWithBg);
          const turn9Id = idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:9"),
          });
          yield* runtime.interruptTurn({ providerThread, providerTurnId: turn9Id });
          assert.equal((yield* awaitTurn(9)).terminal.status, "interrupted");
          configTailCarryoverActive = false;
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Historical text before config tail" },
            },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "user_message_chunk",
              content: { type: "text", text: "CONFIG_TAIL_CHILD_DONE" },
            },
          });
          assert.lengthOf(continuationOffers, 6);
          assert.isTrue(
            Option.isSome(yield* continuationOffers[5]!.dispatchIfCurrent!(Effect.void)),
          );
          const configCarryoverGate = {
            entered: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          nextCarryoverGate = configCarryoverGate;
          const turn10Fiber = yield* runtime
            .startTurn(
              makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                now: yield* DateTime.now,
                ordinal: 10,
                messageCreatedBy: "agent",
                messageCreationSource: "provider",
                messageText: "Background task completed.",
              }),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(configCarryoverGate.entered);
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "usage_update", size: 100, used: 88 },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "available_commands_update",
              availableCommands: [{ name: "status", description: "Show status" }],
            },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "config_option_update",
              configOptions: [],
            },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "   \n\t  " },
            },
          });
          const configUsageGate = {
            entered: yield* Deferred.make<void>(),
            release: yield* Deferred.make<void>(),
          };
          nextAtWorkGate = configUsageGate;
          yield* Deferred.succeed(configCarryoverGate.release, undefined);
          yield* Deferred.await(configUsageGate.entered);
          yield* Fiber.interrupt(turn10Fiber);
          assert.equal((yield* awaitTurn(10)).terminal.status, "interrupted");
          assert.lengthOf(
            continuationOffers,
            6,
            "a metadata/config-only remaining tail must not offer a replacement continuation",
          );
          assert.isFalse(
            yield* runtime.hasPendingBackgroundWork!,
            "interrupting usage reconciliation with available_commands_update/config_option_update in the tail must leave hasPendingBackgroundWork false",
          );
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "retires discarded thought-only wake checks on ordinary turn reset without polluting later continuations",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const continuationOffers: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        const thoughtCheckEntered = yield* Deferred.make<void>();
        const thoughtCheckRelease = yield* Deferred.make<void>();
        const turn2PromptStarted = yield* Deferred.make<void>();
        const turn2PromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        let promptCalls = 0;
        let watchCalls = 0;
        let blockThoughtWakeCheck = false;

        const discardedWake502 = {
          failure: {
            class: "provider_error" as const,
            code: "502",
            message: "Discarded thought-only wake 502",
            retryable: false,
          },
          threadDisposition: "reusable" as const,
          evidenceId: 1,
        };

        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            enablePostSettleContinuation: true,
            deferFinalizeForBackgroundWork: true,
            replyEndsWithUsageUpdate: true,
            watchPromptOutcome: () => {
              watchCalls += 1;
              if (watchCalls === 1) {
                return Effect.succeed((_result, checkOptions) => {
                  if (!blockThoughtWakeCheck) {
                    return Effect.succeed("completed" as const);
                  }
                  if (checkOptions?.requireUserInputUpperBound === true) {
                    // Local watchdog / filterLateWakeFailure reread confirms step 1 predates Turn 2.
                    checkOptions.onStepBound?.(1);
                    return Effect.succeed(discardedWake502);
                  }
                  // Post-settle launcher check launched by the discarded thought-only wake.
                  return Deferred.succeed(thoughtCheckEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(thoughtCheckRelease)),
                    Effect.as(discardedWake502),
                  );
                });
              }
              if (watchCalls === 2) {
                // Turn 2's own watcher sees step 1 until local filterLateWakeFailure bounds it.
                return Effect.succeed(
                  Object.assign(
                    (
                      _result: EffectAcpSchema.PromptResponse | undefined,
                      checkOptions?: { readonly ignoreErrorAtOrBefore?: number },
                    ) =>
                      checkOptions?.ignoreErrorAtOrBefore !== undefined &&
                      checkOptions.ignoreErrorAtOrBefore >= 1
                        ? Effect.succeed("completed" as const)
                        : Effect.succeed(discardedWake502),
                    {
                      hasUserInputSinceBaseline: () => Effect.succeed(true),
                    },
                  ),
                );
              }
              return Effect.succeed(() => Effect.succeed("completed" as const));
            },
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (_payload, promptOptions) =>
                  Effect.gen(function* () {
                    promptCalls += 1;
                    if (promptOptions?.dispatched !== undefined) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    if (promptCalls === 2) {
                      yield* Deferred.succeed(turn2PromptStarted, undefined);
                      return yield* Deferred.await(turn2PromptGate);
                    }
                    return { stopReason: "end_turn" as const };
                  }),
              }),
            }),
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationOffers.push(request);
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-discarded-thought-wake-reset");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-discarded-thought-wake"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const awaitTurn = (ordinal: number) =>
          Effect.gen(function* () {
            const providerTurnId = idAllocator.derive.providerTurn({
              driver: ACP_TEST_DRIVER,
              nativeTurnId: acpScopedNativeId(instanceId, `mock-session-1:turn:${ordinal}`),
            });
            const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
            while (true) {
              const event = yield* Queue.take(events);
              collected.push(event);
              if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
                return { terminal: event, events: collected };
              }
            }
          });

        // Turn 1 completes, then a thought-only wake + usage_update launches a pending check
        // WITHOUT offering a continuation.
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 1,
          }),
        );
        assert.equal((yield* awaitTurn(1)).terminal.status, "completed");
        blockThoughtWakeCheck = true;
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "Background thought only" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 15 },
        });
        assert.lengthOf(continuationOffers, 0);
        yield* Deferred.await(thoughtCheckEntered);

        // Ordinary user Turn 2 resets the discarded buffer & generation and retires the old check.
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 2,
          }),
        );
        yield* Deferred.await(turn2PromptStarted);
        // Release the discarded launcher check WHILE Turn 2 is still active and non-finalized.
        yield* Deferred.succeed(thoughtCheckRelease, undefined);
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Clean Turn 2 reply" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 20 },
        });
        yield* Deferred.succeed(turn2PromptGate, { stopReason: "end_turn" });
        // Turn 2 still filters step 1 locally via filterLateWakeFailure without writing to buffer.
        assert.equal(
          (yield* awaitTurn(2)).terminal.status,
          "completed",
          "ordinary turn must preserve local late-wake filtering after discarding a thought-only wake",
        );

        // A later clean wake must complete cleanly without consuming the discarded 502.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Clean continuation wake" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 25 },
        });
        assert.lengthOf(continuationOffers, 1);
        assert.isTrue(Option.isSome(yield* continuationOffers[0]!.dispatchIfCurrent!(Effect.void)));
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 3,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
            messageText: "Background task completed.",
          }),
        );
        yield* TestClock.adjust("3 seconds");
        assert.equal(
          (yield* awaitTurn(3)).terminal.status,
          "completed",
          "discarded thought-only wake check must not contaminate a later clean continuation",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "shares one settlement deadline across open subagent transcript terminalization on prompt exit",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const promptStarted = yield* Deferred.make<void>();
        const promptFailGate = yield* Deferred.make<void>();
        let transcriptReads = 0;

        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId.startsWith("sub-exit-")
                ? {
                    nativeTaskId: toolCall.toolCallId,
                    prompt: "Worker",
                    title: "Worker",
                    model: null,
                    status: "running" as const,
                    childSessionId: `child-${toolCall.toolCallId}`,
                    result: null,
                  }
                : undefined,
            readSubagentTranscript: () =>
              Effect.sync(() => {
                transcriptReads += 1;
              }).pipe(Effect.andThen(Effect.never)),
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (_payload, promptOptions) =>
                  Effect.gen(function* () {
                    if (promptOptions?.dispatched !== undefined) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    yield* Deferred.succeed(promptStarted, undefined);
                    yield* Deferred.await(promptFailGate);
                    return yield* new EffectAcpErrors.AcpTransportError({
                      detail: "ACP runtime exited during prompt",
                      cause: new Error("ACP runtime exited during prompt"),
                    });
                  }),
              }),
            }),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-acp-prompt-exit-shared-deadline");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-prompt-exit-deadline"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });

        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 1,
          }),
        );
        yield* Deferred.await(promptStarted);
        // Spawn two open subagents whose final transcript drains stall forever.
        for (const id of ["sub-exit-1", "sub-exit-2"]) {
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call",
              toolCallId: id,
              title: "Worker",
              kind: "execute",
              status: "in_progress",
            },
          });
        }
        yield* Deferred.succeed(promptFailGate, undefined);
        // One shared 5s deadline must cover BOTH open subagents (not 10s+).
        yield* TestClock.adjust("5 seconds");
        const turn1Id = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        while (true) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === turn1Id) {
            assert.equal(event.status, "failed");
            break;
          }
        }
        assert.isAtLeast(transcriptReads, 1);

        // Part B: 4 stalled deferred carryover subagent drains during continuation startup share
        // one 5s startup deadline so a concurrent Stop never times out waiting on transitionPermit.
        {
          let carryUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
          const carryOffers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
          const carryPromptStarted = yield* Deferred.make<void>();
          const carryPromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
          const carrySettledWithBg = yield* Deferred.make<void>();
          const firstCarryDrainEntered = yield* Deferred.make<void>();
          let hangCarryTranscript = false;

          const carryAdapter = yield* makeAcpAdapterV2({
            instanceId,
            flavor: {
              driver: ACP_TEST_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              enablePostSettleContinuation: true,
              deferFinalizeForBackgroundWork: true,
              replyEndsWithUsageUpdate: true,
              toolOutlivesPrompt: (tool) => tool.toolCallId.startsWith("sub-carry-"),
              extractSubagentUpdate: (toolCall) =>
                toolCall.toolCallId.startsWith("sub-carry-")
                  ? {
                      nativeTaskId: toolCall.toolCallId,
                      prompt: "Worker",
                      title: "Worker",
                      model: null,
                      status: "running" as const,
                      childSessionId: `child-${toolCall.toolCallId}`,
                      result: null,
                    }
                  : undefined,
              extractSubagentEndNotice: (text) =>
                text.startsWith("CARRY_DONE:")
                  ? {
                      childSessionId: text.slice("CARRY_DONE:".length),
                      status: "completed" as const,
                    }
                  : undefined,
              readSubagentTranscript: () =>
                hangCarryTranscript
                  ? Deferred.succeed(firstCarryDrainEntered, undefined).pipe(
                      Effect.andThen(Effect.never),
                    )
                  : Effect.succeed({ entries: [] }),
              makeRuntime: makeMockRuntime({
                childProcessSpawner,
                mockAgentPath,
                environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
                wrapRuntime: (rt) => ({
                  ...rt,
                  handleSessionUpdate: (handler) =>
                    Effect.sync(() => {
                      carryUpdateHandler = handler;
                    }).pipe(Effect.andThen(rt.handleSessionUpdate(handler))),
                  prompt: (_payload, promptOptions) =>
                    Effect.gen(function* () {
                      if (promptOptions?.dispatched !== undefined) {
                        yield* Deferred.succeed(promptOptions.dispatched, undefined);
                      }
                      yield* Deferred.succeed(carryPromptStarted, undefined);
                      return yield* Deferred.await(carryPromptGate);
                    }),
                }),
              }),
            },
            selfInvocation,
            continuationRequests: {
              offer: (request) =>
                Effect.sync(() => {
                  carryOffers.push(request);
                }),
            },
            testHooks: {
              afterPromptSettledWithBackgroundWork: () =>
                Deferred.succeed(carrySettledWithBg, undefined).pipe(Effect.asVoid),
            },
          });
          const carryThreadId = ThreadId.make("thread-acp-carryover-startup-shared-deadline");
          const carryRuntime = yield* carryAdapter.openSession({
            threadId: carryThreadId,
            providerSessionId: ProviderSessionId.make(
              "provider-session-carryover-startup-deadline",
            ),
            modelSelection,
            runtimePolicy,
          });
          const carryEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          yield* carryRuntime.events.pipe(
            Stream.runForEach((event) => Queue.offer(carryEvents, event)),
            Effect.forkScoped,
          );
          const carryProviderThread = yield* carryRuntime.ensureThread({
            threadId: carryThreadId,
            modelSelection,
            runtimePolicy,
          });
          yield* carryRuntime.startTurn(
            makeTurnInput({
              threadId: carryThreadId,
              providerThread: carryProviderThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 1,
            }),
          );
          yield* Deferred.await(carryPromptStarted);
          for (const id of ["sub-carry-1", "sub-carry-2", "sub-carry-3", "sub-carry-4"]) {
            yield* carryUpdateHandler!({
              sessionId: "mock-session-1",
              update: {
                sessionUpdate: "tool_call",
                toolCallId: id,
                title: "Worker",
                kind: "execute",
                status: "in_progress",
              },
            });
          }
          yield* Deferred.succeed(carryPromptGate, { stopReason: "end_turn" });
          yield* Deferred.await(carrySettledWithBg);
          const carryTurn1Id = idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
          });
          yield* carryRuntime.interruptTurn({
            providerThread: carryProviderThread,
            providerTurnId: carryTurn1Id,
          });
          while (true) {
            const event = yield* Queue.take(carryEvents);
            if (event.type === "turn.terminal" && event.providerTurnId === carryTurn1Id) {
              assert.equal(event.status, "interrupted");
              break;
            }
          }
          for (const id of ["sub-carry-1", "sub-carry-2", "sub-carry-3", "sub-carry-4"]) {
            yield* carryUpdateHandler!({
              sessionId: "mock-session-1",
              update: {
                sessionUpdate: "user_message_chunk",
                content: { type: "text", text: `CARRY_DONE:child-${id}` },
              },
            });
          }
          yield* carryUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "All four workers done" },
            },
          });
          assert.lengthOf(carryOffers, 1);
          assert.isTrue(Option.isSome(yield* carryOffers[0]!.dispatchIfCurrent!(Effect.void)));
          hangCarryTranscript = true;
          const startTurn2Fiber = yield* carryRuntime
            .startTurn(
              makeTurnInput({
                threadId: carryThreadId,
                providerThread: carryProviderThread,
                instanceId,
                runtimePolicy,
                now: yield* DateTime.now,
                ordinal: 2,
                messageCreatedBy: "agent",
                messageCreationSource: "provider",
                messageText: "Background task completed.",
              }),
            )
            .pipe(Effect.forkScoped);
          yield* Deferred.await(firstCarryDrainEntered);
          const carryTurn2Id = idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
          });
          const concurrentStopFiber = yield* carryRuntime
            .interruptTurn({
              providerThread: carryProviderThread,
              providerTurnId: carryTurn2Id,
            })
            .pipe(Effect.forkScoped);
          // All 4 stalled carryover drains must share ONE 5s startup deadline (not 20s), letting
          // concurrent Stop acquire transitionPermit and complete well below Stop's 15s timeout.
          yield* TestClock.adjust("5 seconds");
          yield* Fiber.join(startTurn2Fiber);
          yield* Fiber.join(concurrentStopFiber);
          while (true) {
            const event = yield* Queue.take(carryEvents);
            if (event.type === "turn.terminal" && event.providerTurnId === carryTurn2Id) {
              assert.equal(event.status, "interrupted");
              break;
            }
          }
        }

        // Part C: inactivity retirement shares one 5s retireDeadline across outcome check and
        // executedModel so stalled finalize reads never consume a second 5s budget.
        {
          const retirePromptStarted = yield* Deferred.make<void>();
          let executedModelCalls = 0;
          const retireAdapter = yield* makeAcpAdapterV2({
            instanceId,
            flavor: {
              driver: ACP_TEST_DRIVER,
              capabilities: AcpProviderCapabilitiesV2,
              promptInactivityTimeout: "1 minute",
              watchPromptOutcome: () => Effect.succeed(() => Effect.never),
              executedModel: () =>
                Effect.sync(() => {
                  executedModelCalls += 1;
                }).pipe(Effect.andThen(Effect.never)),
              makeRuntime: makeMockRuntime({
                childProcessSpawner,
                mockAgentPath,
                environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
                wrapRuntime: (rt) => ({
                  ...rt,
                  prompt: (_payload, promptOptions) =>
                    Effect.gen(function* () {
                      if (promptOptions?.dispatched !== undefined) {
                        yield* Deferred.succeed(promptOptions.dispatched, undefined);
                      }
                      yield* Deferred.succeed(retirePromptStarted, undefined);
                      return yield* Effect.never;
                    }),
                }),
              }),
            },
            selfInvocation,
          });
          const retireThreadId = ThreadId.make("thread-acp-inactivity-retire-shared-deadline");
          const retireRuntime = yield* retireAdapter.openSession({
            threadId: retireThreadId,
            providerSessionId: ProviderSessionId.make("provider-session-retire-deadline"),
            modelSelection,
            runtimePolicy,
          });
          const retireEvents = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
          yield* retireRuntime.events.pipe(
            Stream.runForEach((event) => Queue.offer(retireEvents, event)),
            Effect.forkScoped,
          );
          const retireProviderThread = yield* retireRuntime.ensureThread({
            threadId: retireThreadId,
            modelSelection,
            runtimePolicy,
          });
          yield* retireRuntime.startTurn(
            makeTurnInput({
              threadId: retireThreadId,
              providerThread: retireProviderThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 1,
            }),
          );
          yield* Deferred.await(retirePromptStarted);
          // 1m fires inactivity retirement; 5s exhausts the single shared retireDeadline across
          // both the stalled outcome check and finalizeTurn's executedModel read.
          yield* TestClock.adjust("1 minute");
          yield* TestClock.adjust("5 seconds");
          const retireTurn1Id = idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
          });
          while (true) {
            const event = yield* Queue.take(retireEvents);
            if (event.type === "turn.terminal" && event.providerTurnId === retireTurn1Id) {
              assert.equal(event.status, "failed");
              break;
            }
          }
          assert.equal(
            executedModelCalls,
            0,
            "exhausting retireDeadline on the outcome check must skip a second 5s executedModel wait",
          );
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "refreshes an unavailable initial SQLite baseline when a turn completes so later wakes still catch 502s",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const fs = yield* FileSystem.FileSystem;
        const pathService = yield* Path.Path;
        const realProfileDir = yield* fs.makeTempDirectoryScoped();
        const realSessionId = "e6aba774-5472-4277-b6ee-27b2e05570aa";
        const realDbPath = pathService.join(
          realProfileDir,
          "antigravity-acp",
          "conversations",
          `${realSessionId}.db`,
        );
        yield* fs.makeDirectory(
          pathService.join(realProfileDir, "antigravity-acp", "conversations"),
          { recursive: true },
        );
        let nextStepIndex = 0;
        const appendRealSteps = (steps: ReadonlyArray<readonly [number, Uint8Array]>) => {
          const database = new NodeSqlite.DatabaseSync(realDbPath);
          try {
            database.exec(
              "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB, status INTEGER DEFAULT 3)",
            );
            const insert = database.prepare(
              "INSERT INTO steps (idx, step_type, step_payload, status) VALUES (?, ?, ?, 3)",
            );
            for (const [type, payload] of steps) {
              insert.run(nextStepIndex++, type, payload);
            }
          } finally {
            database.close();
          }
        };
        appendRealSteps([[15, Buffer.from("Prior step")]]);

        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const continuationOffers: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        let watchCalls = 0;

        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            enablePostSettleContinuation: true,
            deferFinalizeForBackgroundWork: true,
            replyEndsWithUsageUpdate: true,
            watchPromptOutcome: (_sessionId, turnStart) => {
              watchCalls += 1;
              if (watchCalls === 1) {
                // Hold an exclusive SQLite lock during Turn 1's initial baseline capture -> typedOnly.
                return Effect.acquireUseRelease(
                  Effect.sync(() => {
                    const conn = new NodeSqlite.DatabaseSync(realDbPath);
                    conn.exec("BEGIN EXCLUSIVE");
                    return conn;
                  }),
                  () => watchAntigravityPromptOutcome(realProfileDir, realSessionId, turnStart),
                  (conn) =>
                    Effect.sync(() => {
                      try {
                        conn.exec("ROLLBACK");
                      } finally {
                        conn.close();
                      }
                    }),
                );
              }
              return watchAntigravityPromptOutcome(realProfileDir, realSessionId, turnStart);
            },
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (_payload, promptOptions) =>
                  Effect.gen(function* () {
                    if (promptOptions?.dispatched !== undefined) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    appendRealSteps([
                      [14, Buffer.from("Turn 1 prompt")],
                      [15, Buffer.from("Turn 1 answer")],
                    ]);
                    yield* sessionUpdateHandler!({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Turn 1 answer" },
                      },
                    });
                    yield* sessionUpdateHandler!({
                      sessionId: "mock-session-1",
                      update: { sessionUpdate: "usage_update", size: 100, used: 15 },
                    });
                    return { stopReason: "end_turn" as const };
                  }),
              }),
            }),
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationOffers.push(request);
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-completed-refresh-unavailable-baseline");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-refresh-baseline"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const awaitTurn = (ordinal: number) =>
          Effect.gen(function* () {
            const providerTurnId = idAllocator.derive.providerTurn({
              driver: ACP_TEST_DRIVER,
              nativeTurnId: acpScopedNativeId(instanceId, `mock-session-1:turn:${ordinal}`),
            });
            const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
            while (true) {
              const event = yield* Queue.take(events);
              collected.push(event);
              if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
                return { terminal: event, events: collected };
              }
            }
          });

        // Turn 1 hits SQLITE_BUSY at initial watchPromptOutcome, then recovers before completing.
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 1,
          }),
        );
        assert.equal((yield* awaitTurn(1)).terminal.status, "completed");
        assert.isAtLeast(
          watchCalls,
          2,
          "completed finalization must refresh an unavailable initial baseline watcher",
        );

        // A post-finalize daemon wake hits a 502 error in SQLite and streams its error text.
        appendRealSteps([
          [
            17,
            Buffer.concat([
              Buffer.from([0x0a, 0x24]),
              Buffer.from(
                "Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad Gateway, Status: 502 Bad Gateway, Details: []",
              ),
            ]),
          ],
        ]);
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "502 Bad Gateway" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 18 },
        });
        assert.lengthOf(continuationOffers, 1);
        assert.isTrue(Option.isSome(yield* continuationOffers[0]!.dispatchIfCurrent!(Effect.void)));
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 2,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
            messageText: "Background task completed.",
          }),
        );
        yield* TestClock.adjust("3 seconds");
        const continued = yield* awaitTurn(2);
        assert.equal(continued.terminal.status, "failed");
        assert.equal(continued.terminal.failure?.message, "Bad Gateway");
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    "rearms quiet wait",
    "rearm races wake finalizing under callback permit",
  ] as const)(
    "rearms the open-reply wait when hasPendingReply turns true during a short-debounce outcome read (%s)",
    (mode) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const promptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const promptSettledWithBg = yield* Deferred.make<void>();
        const checkEntered = yield* Deferred.make<void>();
        const checkRelease = yield* Deferred.make<void>();
        const scheduledDebounces = yield* Queue.unbounded<Duration.Input>();
        const continuationOffers: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        let pendingReply = false;
        let outcomeChecks = 0;
        const isWakeRaceMode = mode === "rearm races wake finalizing under callback permit";
        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            enablePostSettleContinuation: isWakeRaceMode,
            deferFinalizeForBackgroundWork: true,
            toolOutlivesPrompt: (tool) => tool.toolCallId === "cmd-bg",
            ...(isWakeRaceMode
              ? {
                  isProviderWakeNotification: (notification: EffectAcpSchema.SessionNotification) =>
                    notification.update.sessionUpdate === "agent_message_chunk" &&
                    notification.update.content.type === "text" &&
                    notification.update.content.text === "Wake result",
                }
              : {}),
            hasPendingReply: () => Effect.sync(() => pendingReply),
            watchPromptOutcome: () =>
              Effect.succeed(() => {
                outcomeChecks += 1;
                if (outcomeChecks === 2) {
                  return Deferred.succeed(checkEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(checkRelease)),
                    Effect.as("completed" as const),
                  );
                }
                return Effect.succeed("completed" as const);
              }),
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: () => Deferred.await(promptGate),
              }),
            }),
          },
          selfInvocation,
          ...(isWakeRaceMode
            ? {
                continuationRequests: {
                  offer: (request: ProviderContinuationRequests.ProviderContinuationRequest) =>
                    Effect.sync(() => {
                      continuationOffers.push(request);
                    }),
                },
              }
            : {}),
          testHooks: {
            afterPromptSettledWithBackgroundWork: () =>
              Deferred.succeed(promptSettledWithBg, undefined).pipe(Effect.asVoid),
            onDeferredFinalizeScheduled: (debounce) => Queue.offer(scheduledDebounces, debounce),
          },
        });
        const threadId = ThreadId.make(
          `thread-acp-pending-reply-recheck-${mode.replaceAll(" ", "-")}`,
        );
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            `provider-session-pending-reply-recheck-${mode.replaceAll(" ", "-")}`,
          ),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        );
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "cmd-bg",
            title: "Background task",
            kind: "execute",
            status: "in_progress",
          },
        });
        yield* Deferred.succeed(promptGate, { stopReason: "end_turn" });
        yield* Deferred.await(promptSettledWithBg);
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-bg",
            status: "completed",
          },
        });
        assert.equal(yield* Queue.take(scheduledDebounces), "3000 millis");
        yield* Queue.clear(scheduledDebounces);

        yield* TestClock.adjust("3 seconds");
        yield* Deferred.await(checkEntered);
        // Provider enqueues a reply while the short-debounce outcome read is in flight.
        pendingReply = true;
        if (isWakeRaceMode) {
          // A wake arriving under runtimeCallbackPermit drains the timer's finalizeEntry;
          // releasing the timer while hasPendingReply returns true must resolve finalizeEntry
          // before reacquiring runtimeCallbackPermit to avoid deadlock.
          const wakeFiber = yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Wake result" },
            },
          }).pipe(Effect.forkScoped);
          yield* TestClock.adjust("50 millis");
          yield* Deferred.succeed(checkRelease, undefined);
          yield* Fiber.join(wakeFiber);
          const turn1Id = idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
          });
          while (true) {
            const event = yield* Queue.take(events);
            if (event.type === "turn.terminal" && event.providerTurnId === turn1Id) {
              assert.equal(event.status, "completed");
              break;
            }
          }
          assert.lengthOf(continuationOffers, 1);
          return;
        }
        yield* Deferred.succeed(checkRelease, undefined);
        assert.equal(yield* Queue.take(scheduledDebounces), "2 minutes");
        const queuedBeforeDeadline = yield* Queue.takeAll(events);
        assert.isFalse(
          queuedBeforeDeadline.some((event) => event.type === "turn.terminal"),
          "turn must remain open after rearming the 2-minute quiet wait",
        );

        // The bounded 2-minute quiet limit must still complete the turn even if pendingReply stays true.
        yield* TestClock.adjust("2 minutes");
        const turn1Id = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        while (true) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === turn1Id) {
            assert.equal(event.status, "completed");
            break;
          }
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "does not let late output after a broken deferred failure block replacing the session",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const continuationOffers: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        const deferredArmed = yield* Deferred.make<void>();
        let pendingReply = true;
        let checks = 0;
        const poisoned = {
          class: "provider_error",
          code: "INVALID_ARGUMENT",
          message: "Session history is broken.",
          retryable: true,
        } as const;
        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            enablePostSettleContinuation: true,
            deferFinalizeForBackgroundWork: true,
            replyEndsWithUsageUpdate: true,
            hasPendingReply: () =>
              Effect.sync(() => {
                const current = pendingReply;
                pendingReply = false;
                return current;
              }),
            watchPromptOutcome: () =>
              Effect.succeed(() => {
                checks += 1;
                return Effect.succeed(
                  checks === 2
                    ? ({ failure: poisoned, threadDisposition: "broken" } as const)
                    : ("completed" as const),
                );
              }),
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
              }),
            }),
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationOffers.push(request);
              }),
          },
          testHooks: {
            onDeferredFinalizeScheduled: () =>
              Deferred.succeed(deferredArmed, undefined).pipe(Effect.asVoid),
          },
        });
        const threadId = ThreadId.make("thread-acp-broken-late-output");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-broken-late-output"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        );
        yield* Deferred.await(deferredArmed);
        yield* TestClock.adjust("2 minutes");
        const turn1Id = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        while (true) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === turn1Id) {
            assert.equal(event.status, "failed");
            assert.equal(event.threadDisposition, "broken");
            break;
          }
        }

        // Late output from the dying session must not populate wakeBuffer or block replacement.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Late output from broken session" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "usage_update",
            size: 100,
            used: 10,
          },
        });
        assert.lengthOf(continuationOffers, 0);
        assert.isFalse(yield* runtime.hasPendingBackgroundWork!);

        const replaced = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
          forceNewNativeThread: true,
          existingProviderThread: providerThread,
        });
        assert.equal(replaced.id, providerThread.id);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "does not promote failed 404 text to final_answer when a deferred steer is pending",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const firstPromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        let promptCalls = 0;
        let watchCalls = 0;
        const notFound = {
          class: "provider_error",
          code: "NOT_FOUND",
          message: "Requested entity was not found.",
          retryable: true,
        } as const;
        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            steersWithPrompt: () => true,
            replyEndsWithUsageUpdate: true,
            promptSteerBoundary: () => ({
              onSteerQueued: () => "defer",
              onSessionUpdate: ({
                notification,
                ingestsOutput,
                hasPendingSteers,
                hasCompletedPreSteerReply,
              }) => {
                if (notification.update.sessionUpdate === "usage_update") {
                  return hasPendingSteers ? "mark_reply_complete" : "none";
                }
                return ingestsOutput && hasCompletedPreSteerReply && hasPendingSteers
                  ? "release_deferred"
                  : "none";
              },
            }),
            watchPromptOutcome: () => {
              const id = ++watchCalls;
              return Effect.succeed(() =>
                Effect.succeed(
                  id === 2
                    ? ({
                        failure: notFound,
                        threadDisposition: "reusable",
                        resumeWith: "continue",
                      } as const)
                    : ("completed" as const),
                ),
              );
            },
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (_payload, promptOptions) =>
                  Effect.gen(function* () {
                    promptCalls += 1;
                    if (promptOptions?.dispatched !== undefined) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    if (promptCalls === 1) {
                      return yield* Deferred.await(firstPromptGate);
                    }
                    if (promptCalls === 2) {
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: {
                          sessionUpdate: "agent_message_chunk",
                          content: { type: "text", text: "404 error message" },
                        },
                      });
                      yield* sessionUpdateHandler!({
                        sessionId: "mock-session-1",
                        update: {
                          sessionUpdate: "usage_update",
                          size: 100,
                          used: 10,
                        },
                      });
                      return { stopReason: "end_turn" as const };
                    }
                    yield* sessionUpdateHandler!({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "Recovered answer" },
                      },
                    });
                    yield* sessionUpdateHandler!({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "usage_update",
                        size: 100,
                        used: 20,
                      },
                    });
                    return { stopReason: "end_turn" as const };
                  }),
              }),
            }),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-acp-deferred-steer-404");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-deferred-steer-404"),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        );
        const turn1Id = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        // Queue a deferred steer while prompt 1 is open; prompt 2 hits 404 + usage_update, then auto-retries.
        yield* runtime.steerTurn({
          threadId,
          runId: RunId.make(`run:${threadId}:1`),
          providerThread,
          providerTurnId: turn1Id,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("msg-deferred-steer-404"),
            text: "Follow-up",
            attachments: [],
          },
        });
        yield* Deferred.succeed(firstPromptGate, { stopReason: "end_turn" });

        const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        while (true) {
          const event = yield* Queue.take(events);
          seen.push(event);
          if (event.type === "turn.terminal" && event.providerTurnId === turn1Id) {
            assert.equal(event.status, "completed");
            break;
          }
        }
        assert.isFalse(
          seen.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "assistant_message" &&
              event.turnItem.text.includes("404 error message") &&
              event.turnItem.phase === "final_answer",
          ),
          "404 error text must not be promoted to final_answer when the auto-retry streams",
        );
        const finalAssistant = seen.findLast(
          (event) => event.type === "message.updated" && event.message.role === "assistant",
        );
        assert.equal(
          finalAssistant?.type === "message.updated" ? finalAssistant.message.text : null,
          "Recovered answer",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("waits for deferred reply outcome before reporting Provider recovered on retry", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const deferredArmed = yield* Deferred.make<void>();
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      let watchCalls = 0;
      let promptCalls = 0;
      let retryChecks = 0;
      let pendingReplyOnRetry = true;
      const notFound = {
        class: "provider_error",
        code: "NOT_FOUND",
        message: "Requested entity was not found.",
        retryable: true,
      } as const;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          deferFinalizeForBackgroundWork: true,
          steersWithPrompt: () => true,
          hasPendingReply: () =>
            Effect.sync(() => {
              if (watchCalls < 2) return false;
              const current = pendingReplyOnRetry;
              pendingReplyOnRetry = false;
              return current;
            }),
          watchPromptOutcome: () => {
            const id = ++watchCalls;
            return Effect.succeed(() => {
              if (id === 1) {
                return Effect.succeed({
                  failure: notFound,
                  threadDisposition: "reusable",
                  resumeWith: "continue",
                } as const);
              }
              retryChecks += 1;
              return Effect.succeed(
                retryChecks === 1
                  ? ("completed" as const)
                  : ({
                      failure: notFound,
                      threadDisposition: "reusable",
                      resumeWith: "continue",
                    } as const),
              );
            });
          },
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: (_payload, promptOptions) =>
                Effect.gen(function* () {
                  promptCalls += 1;
                  if (promptOptions?.dispatched !== undefined) {
                    yield* Deferred.succeed(promptOptions.dispatched, undefined);
                  }
                  if (promptCalls === 2) {
                    yield* sessionUpdateHandler!({
                      sessionId: "mock-session-1",
                      update: {
                        sessionUpdate: "agent_message_chunk",
                        content: { type: "text", text: "NOT_FOUND (code 404)" },
                      },
                    });
                  }
                  return { stopReason: "end_turn" as const };
                }),
            }),
          }),
        },
        selfInvocation,
        testHooks: {
          onDeferredFinalizeScheduled: () =>
            Deferred.succeed(deferredArmed, undefined).pipe(Effect.asVoid),
        },
      });
      const threadId = ThreadId.make("thread-acp-retry-pending-reply-fails");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-retry-pending-reply-fails"),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      // Retry prompt settles with hasPendingReply === true and defers finalize; deferred check hits 404.
      yield* Deferred.await(deferredArmed);
      yield* TestClock.adjust("2 minutes");

      const turn1Id = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      let terminal: Extract<
        ProviderAdapter.ProviderAdapterV2Event,
        { type: "turn.terminal" }
      > | null = null;
      while (true) {
        const event = yield* Queue.take(events);
        seen.push(event);
        if (event.type === "turn.terminal" && event.providerTurnId === turn1Id) {
          terminal = event;
          break;
        }
      }
      if (terminal === null || terminal.status !== "failed") {
        return assert.fail("expected failed turn.terminal");
      }
      assert.equal(terminal.failure.code, "NOT_FOUND");
      assert.equal(
        terminal.retry?.attempt,
        1,
        "terminal failure must preserve retry metadata when deferred retry reply fails",
      );
      assert.isFalse(
        seen.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "error" &&
            event.turnItem.title === "Provider recovered",
        ),
        "must not report Provider recovered before the deferred retry reply settles cleanly",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    "deferred without usage_update",
    "deferred with usage_update",
    "deferred with unresolved pre-existing usage_update check",
    "deferred with unresolved usage_update check despite known prior failure",
    "wire settled without usage_update",
    "wire settled with usage_update",
    "before wire settlement without usage_update",
    "before wire settlement with usage_update",
    "late error after steer without usage_update",
    "late error after steer with usage_update",
    "late error after steer cleared by auto-approved permission",
    "chunks spanning steer without usage_update",
    "chunks spanning steer with usage_update",
    "wire settled chunks spanning steer with usage_update",
    "404 arriving during steer baseline capture with usage_update",
    "404 arriving during steer baseline consuming deadline with usage_update",
    "unavailable initial watcher does not promote 404 text with usage_update",
  ] as const)("separates failed 404 text when a user steer races settlement (%s)", (mode) =>
    Effect.gen(function* () {
      const isUnavailableInitialWatcherSteerMode =
        mode === "unavailable initial watcher does not promote 404 text with usage_update";
      const is404DuringSteerBaselineDeadlineMode =
        mode === "404 arriving during steer baseline consuming deadline with usage_update";
      const is404DuringSteerBaselineMode =
        mode === "404 arriving during steer baseline capture with usage_update" ||
        is404DuringSteerBaselineDeadlineMode;
      const isUnresolvedPreExistingUsageMode =
        mode === "deferred with unresolved pre-existing usage_update check" ||
        mode === "deferred with unresolved usage_update check despite known prior failure";
      const isUnresolvedUsageWithKnownFailureMode =
        mode === "deferred with unresolved usage_update check despite known prior failure";
      const isAutoApprovedPermissionMode =
        mode === "late error after steer cleared by auto-approved permission";
      const isWireSettledChunksMode =
        mode === "wire settled chunks spanning steer with usage_update";
      const isWireSettledMode = mode.startsWith("wire settled") && !isWireSettledChunksMode;
      const isBeforeWireSettlementMode =
        mode.startsWith("before wire settlement") ||
        is404DuringSteerBaselineMode ||
        isUnavailableInitialWatcherSteerMode;
      const isLateErrorAfterSteerMode = mode.startsWith("late error after steer");
      const isChunksSpanningSteerMode =
        mode.startsWith("chunks spanning steer") || isWireSettledChunksMode;
      const isDeferredMode = mode.startsWith("deferred");
      const withUsageUpdate =
        mode.endsWith("with usage_update") || isUnresolvedPreExistingUsageMode;
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const realProfileDir = isUnavailableInitialWatcherSteerMode
        ? yield* fs.makeTempDirectoryScoped()
        : undefined;
      const realSessionId = "e6aba774-5472-4277-b6ee-27b2e05570aa";
      const realDbPath =
        realProfileDir === undefined
          ? undefined
          : pathService.join(
              realProfileDir,
              "antigravity-acp",
              "conversations",
              `${realSessionId}.db`,
            );
      let realNextStepIndex = 0;
      const appendRealSteps = (steps: ReadonlyArray<readonly [number, Uint8Array]>) => {
        const database = new NodeSqlite.DatabaseSync(realDbPath!);
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?)");
          for (const [type, payload] of steps) {
            insert.run(realNextStepIndex++, type, payload);
          }
        } finally {
          database.close();
        }
      };
      if (realProfileDir !== undefined) {
        yield* fs.makeDirectory(
          pathService.join(realProfileDir, "antigravity-acp", "conversations"),
          { recursive: true },
        );
        appendRealSteps([[14, Buffer.from("Initial prompt")]]);
      }
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      let requestPermissionHandler:
        | Parameters<RuntimeService["handleRequestPermission"]>[0]
        | undefined;
      const deferredArmed = yield* Deferred.make<void>();
      const deferredCheckEntered = yield* Deferred.make<void>();
      const deferredCheckRelease = yield* Deferred.make<void>();
      const steerBaselineEntered = yield* Deferred.make<void>();
      const steerBaselineRelease = yield* Deferred.make<void>();
      const wireSettledEntered = yield* Deferred.make<void>();
      const wireSettledRelease = yield* Deferred.make<void>();
      const firstPromptCallbackDone = yield* Deferred.make<void>();
      const firstPromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const steerPromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      let pendingReply = isDeferredMode;
      let wakeFailed = false;
      let watchCalls = 0;
      let firstWatchChecks = 0;
      let promptCalls = 0;
      let wireSettles = 0;
      let promptCallbacks = 0;
      const notFound = {
        class: "provider_error",
        code: "NOT_FOUND",
        message: "Requested entity was not found.",
        retryable: true,
      } as const;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          deferFinalizeForBackgroundWork: isDeferredMode,
          replyEndsWithUsageUpdate: true,
          steersWithPrompt: () => true,
          promptSteerBoundary:
            is404DuringSteerBaselineMode || isUnavailableInitialWatcherSteerMode
              ? createAntigravityPromptSteerBoundary
              : () => {
                  let replyOpen = false;
                  return {
                    onSteerQueued: ({
                      previousPromptSettled,
                      hasPendingSteers,
                      hasAssistantReply,
                    }) => {
                      if (!replyOpen && !hasPendingSteers && hasAssistantReply) {
                        return "finalize_prior_reply";
                      }
                      if (replyOpen || hasPendingSteers || !previousPromptSettled) {
                        return "defer";
                      }
                      return "none";
                    },
                    onSessionUpdate: ({
                      notification,
                      ingestsOutput,
                      hasPendingSteers,
                      hasCompletedPreSteerReply,
                    }) => {
                      if (notification.update.sessionUpdate === "usage_update") {
                        replyOpen = false;
                        return hasPendingSteers ? "mark_reply_complete" : "none";
                      }
                      if (!ingestsOutput) return "none";
                      replyOpen = true;
                      return hasCompletedPreSteerReply && hasPendingSteers
                        ? "release_deferred"
                        : "none";
                    },
                    onReplyResumed: () => {
                      replyOpen = true;
                    },
                  };
                },
          hasPendingReply: () =>
            Effect.sync(() => {
              const current = pendingReply;
              pendingReply = false;
              return current;
            }),
          watchPromptOutcome: (_sessionId, turnStart) => {
            const id = ++watchCalls;
            if (isUnavailableInitialWatcherSteerMode) {
              if (id === 1) {
                // Lock SQLite during initial baseline capture so Turn 1 gets a typedOnly watcher.
                return Effect.acquireUseRelease(
                  Effect.sync(() => {
                    const conn = new NodeSqlite.DatabaseSync(realDbPath!);
                    conn.exec("BEGIN EXCLUSIVE");
                    return conn;
                  }),
                  () => watchAntigravityPromptOutcome(realProfileDir!, realSessionId, turnStart),
                  (conn) =>
                    Effect.sync(() => {
                      try {
                        conn.exec("ROLLBACK");
                      } finally {
                        conn.close();
                      }
                    }),
                );
              }
              return watchAntigravityPromptOutcome(realProfileDir!, realSessionId, turnStart);
            }
            if (is404DuringSteerBaselineMode && id === 2) {
              return Deferred.succeed(steerBaselineEntered, undefined).pipe(
                Effect.andThen(Deferred.await(steerBaselineRelease)),
                Effect.as(() => Effect.succeed("completed" as const)),
              );
            }
            return Effect.succeed(() => {
              if (id === 1 && wakeFailed) {
                firstWatchChecks += 1;
                const failure = {
                  failure: notFound,
                  threadDisposition: "reusable" as const,
                  resumeWith: "continue",
                };
                if (
                  isDeferredMode &&
                  firstWatchChecks ===
                    (withUsageUpdate && !isUnresolvedPreExistingUsageMode ? 2 : 1)
                ) {
                  return Deferred.succeed(deferredCheckEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(deferredCheckRelease)),
                    Effect.as(failure),
                  );
                }
                if (
                  isUnresolvedPreExistingUsageMode &&
                  !isUnresolvedUsageWithKnownFailureMode &&
                  firstWatchChecks >= 2
                ) {
                  // Simulate a subsequent clean step advancing SQLite while the pre-existing
                  // usage_update check is still pending its delayed 404.
                  return Effect.succeed("completed" as const);
                }
                return Effect.succeed(failure);
              }
              return Effect.succeed("completed" as const);
            });
          },
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              handleRequestPermission: (handler) =>
                Effect.sync(() => {
                  requestPermissionHandler = handler;
                }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
              prompt: (_payload, promptOptions) =>
                Effect.gen(function* () {
                  promptCalls += 1;
                  if (promptOptions?.dispatched !== undefined) {
                    yield* Deferred.succeed(promptOptions.dispatched, undefined);
                  }
                  if (promptCalls === 1) {
                    return isWireSettledMode ||
                      isBeforeWireSettlementMode ||
                      isLateErrorAfterSteerMode ||
                      isChunksSpanningSteerMode
                      ? yield* Deferred.await(firstPromptGate)
                      : { stopReason: "end_turn" as const };
                  }
                  return yield* Deferred.await(steerPromptGate);
                }),
            }),
          }),
        },
        selfInvocation,
        testHooks: {
          onDeferredFinalizeScheduled: () =>
            Deferred.succeed(deferredArmed, undefined).pipe(Effect.asVoid),
          afterPromptCallback: () =>
            Effect.suspend(() => {
              promptCallbacks += 1;
              return promptCallbacks === 1
                ? Deferred.succeed(firstPromptCallbackDone, undefined).pipe(Effect.asVoid)
                : Effect.void;
            }),
          ...(isWireSettledMode || isWireSettledChunksMode
            ? {
                afterPromptWireSettled: () =>
                  Effect.suspend(() => {
                    wireSettles += 1;
                    return wireSettles === 1
                      ? Deferred.succeed(wireSettledEntered, undefined).pipe(
                          Effect.andThen(Deferred.await(wireSettledRelease)),
                        )
                      : Effect.void;
                  }),
              }
            : {}),
        },
      });
      const threadId = ThreadId.make(`thread-acp-deferred-steer-race-${mode.replaceAll(" ", "-")}`);
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          `provider-session-deferred-steer-race-${mode.replaceAll(" ", "-")}`,
        ),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      if (isDeferredMode) {
        yield* Deferred.await(deferredArmed);
      }

      if (isUnavailableInitialWatcherSteerMode) {
        appendRealSteps([
          [
            17,
            Buffer.concat([
              Buffer.from([0x0a, 0x24]),
              Buffer.from(
                "Agent execution terminated due to error.\u0012agent executor error: Error 404, Message: Requested entity was not found., Status: NOT_FOUND, Details: []",
              ),
            ]),
          ],
        ]);
      }
      if (!is404DuringSteerBaselineMode) {
        wakeFailed = true;
      }
      if (isChunksSpanningSteerMode) {
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "404 " },
          },
        });
      } else if (!isLateErrorAfterSteerMode && !is404DuringSteerBaselineMode) {
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "404 error message" },
          },
        });
        if (withUsageUpdate) {
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "usage_update", size: 100, used: 10 },
          });
        }
      }
      if (isWireSettledMode || isWireSettledChunksMode) {
        yield* Deferred.succeed(firstPromptGate, { stopReason: "end_turn" });
        yield* Deferred.await(wireSettledEntered);
      } else if (isUnresolvedPreExistingUsageMode) {
        // Keep the pre-existing usage_update check unresolved before steering.
        yield* Deferred.await(deferredCheckEntered);
      } else if (isDeferredMode) {
        yield* TestClock.adjust(withUsageUpdate ? "3 seconds" : "2 minutes");
        yield* Deferred.await(deferredCheckEntered);
      }

      const turn1Id = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      const steerEffect = runtime.steerTurn({
        threadId,
        runId: RunId.make(`run:${threadId}:1`),
        providerThread,
        providerTurnId: turn1Id,
        message: {
          createdBy: "user",
          creationSource: "web",
          messageId: MessageId.make(`msg-deferred-steer-race-${mode.replaceAll(" ", "-")}`),
          text: "User follow-up",
          attachments: [],
        },
      });
      if (is404DuringSteerBaselineMode) {
        // Prior check reads clean, then an unsettled prompt emits 404 + usage_update while
        // the steer's replacement baseline is being captured.
        const steerFiber = yield* steerEffect.pipe(Effect.forkScoped);
        yield* Deferred.await(steerBaselineEntered);
        wakeFailed = true;
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "404 error message" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 10 },
        });
        if (is404DuringSteerBaselineDeadlineMode) {
          // Consume the entire 5s steer preparation deadline so post-baseline reconcile is skipped;
          // commit must still conservatively avoid promoting the unverified 404 reply to final_answer.
          yield* TestClock.adjust("5 seconds");
        } else {
          yield* Deferred.succeed(steerBaselineRelease, undefined);
        }
        yield* Fiber.join(steerFiber);
      } else if (isUnresolvedPreExistingUsageMode) {
        const steerFiber = yield* steerEffect.pipe(Effect.forkScoped);
        yield* TestClock.adjust("50 millis");
        // Steer must not capture its replacement baseline before draining the pending prior check.
        assert.equal(watchCalls, 1);
        // Release the pre-existing check with 404 while steerWithPrompt is waiting for it.
        yield* Deferred.succeed(deferredCheckRelease, undefined);
        yield* Fiber.join(steerFiber);
        assert.equal(watchCalls, 2);
      } else {
        yield* steerEffect;
      }
      if (isLateErrorAfterSteerMode || isChunksSpanningSteerMode) {
        if (isWireSettledChunksMode) {
          // Release the superseded wire-settled callback immediately after steer admission,
          // before the trailing error chunk and usage_update arrive.
          yield* Deferred.succeed(wireSettledRelease, undefined);
          yield* Deferred.await(firstPromptCallbackDone);
        }
        if (isLateErrorAfterSteerMode) {
          // Deliver the original 404 error across multiple chunks after steer admission.
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "404 " },
            },
          });
        }
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "error message" },
          },
        });
        if (isAutoApprovedPermissionMode) {
          // An auto-approved new root-session tool clears the failed-reply boundary even
          // when no usage_update or tool_call update follows.
          const permissionResponse = yield* requestPermissionHandler!(
            {
              sessionId: "mock-session-1",
              toolCall: {
                toolCallId: "call_auto_steer_tool",
                title: "Auto-approved steer tool",
                kind: "execute",
                status: "pending",
              },
              options: [
                { optionId: "allow_once", name: "Allow", kind: "allow_once" },
                { optionId: "reject_once", name: "Reject", kind: "reject_once" },
              ],
            },
            { requestId: "req-auto-steer-tool", method: "session/request_permission" },
          );
          assert.deepEqual(permissionResponse, {
            outcome: { outcome: "selected", optionId: "allow_once" },
          });
        } else if (withUsageUpdate) {
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "usage_update", size: 100, used: 10 },
          });
        } else {
          yield* Deferred.succeed(firstPromptGate, { stopReason: "end_turn" });
          yield* Deferred.await(firstPromptCallbackDone);
        }
      } else if (isWireSettledMode) {
        yield* Deferred.succeed(wireSettledRelease, undefined);
      } else if (isBeforeWireSettlementMode) {
        yield* Deferred.succeed(firstPromptGate, { stopReason: "end_turn" });
      } else if (!isUnresolvedPreExistingUsageMode) {
        yield* Deferred.succeed(deferredCheckRelease, undefined);
      }
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "User steer answer" },
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: { sessionUpdate: "usage_update", size: 100, used: 20 },
      });
      if (
        (isLateErrorAfterSteerMode || isChunksSpanningSteerMode) &&
        (withUsageUpdate || isAutoApprovedPermissionMode) &&
        !isWireSettledChunksMode
      ) {
        yield* Deferred.succeed(firstPromptGate, { stopReason: "end_turn" });
      }
      yield* Deferred.succeed(steerPromptGate, { stopReason: "end_turn" });

      const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      while (true) {
        const event = yield* Queue.take(events);
        seen.push(event);
        if (event.type === "turn.terminal" && event.providerTurnId === turn1Id) {
          assert.equal(event.status, "completed");
          break;
        }
      }
      const finalAssistant = seen.findLast(
        (event) => event.type === "message.updated" && event.message.role === "assistant",
      );
      assert.equal(
        finalAssistant?.type === "message.updated" ? finalAssistant.message.text : null,
        "User steer answer",
        "user steer reply must not concatenate onto failed 404 text",
      );
      assert.isFalse(
        seen.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "assistant_message" &&
            (event.turnItem.text.includes("404") ||
              event.turnItem.text.includes("error message")) &&
            event.turnItem.phase === "final_answer",
        ),
        "failed 404 text must not be promoted to final_answer",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    "completes before restart",
    "fails on restart",
    "fails when replacement runtime creation fails",
  ] as const)("settles a released command across a reusable hidden failure (%s)", (mode) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const continuationOffers: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      const prompt1Gate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const promptSettledWithBg = yield* Deferred.make<void>();
      let promptCalls = 0;
      let watchCalls = 0;
      let runtimeStarts = 0;
      const quotaFailure = {
        class: "usage_limit",
        code: "RESOURCE_EXHAUSTED",
        message: "Quota exhausted.",
        retryable: true,
      } as const;
      const instanceId = ProviderInstanceId.make("acp-test");
      const baseMakeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
        wrapRuntime: (runtime) => ({
          ...runtime,
          handleSessionUpdate: (handler) =>
            Effect.sync(() => {
              sessionUpdateHandler = handler;
            }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
          prompt: () => {
            promptCalls += 1;
            return promptCalls === 1
              ? Deferred.await(prompt1Gate)
              : Effect.succeed({ stopReason: "end_turn" as const });
          },
        }),
      });
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          enablePostSettleContinuation: true,
          deferFinalizeForBackgroundWork: true,
          toolOutlivesPrompt: (tool) => tool.toolCallId === "cmd-released",
          watchPromptOutcome: () => {
            const id = ++watchCalls;
            return Effect.succeed(() =>
              Effect.succeed(
                id === 2
                  ? ({ failure: quotaFailure, threadDisposition: "reusable" } as const)
                  : ("completed" as const),
              ),
            );
          },
          makeRuntime: (runtimeInput) => {
            runtimeStarts += 1;
            if (mode === "fails when replacement runtime creation fails" && runtimeStarts === 2) {
              return Effect.fail(
                new EffectAcpErrors.AcpTransportError({
                  detail: "Injected replacement runtime startup failure",
                  cause: "test",
                }),
              );
            }
            return baseMakeRuntime(runtimeInput);
          },
        },
        selfInvocation,
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationOffers.push(request);
            }),
        },
        testHooks: {
          afterPromptSettledWithBackgroundWork: () =>
            Deferred.succeed(promptSettledWithBg, undefined).pipe(Effect.asVoid),
        },
      });
      const threadId = ThreadId.make(`thread-acp-released-cmd-${mode.replaceAll(" ", "-")}`);
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          `provider-session-released-cmd-${mode.replaceAll(" ", "-")}`,
        ),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const awaitTerminal = (ordinal: number) =>
        Effect.gen(function* () {
          const turnId = idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, `mock-session-1:turn:${ordinal}`),
          });
          const collected: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
          while (true) {
            const event = yield* Queue.take(events);
            collected.push(event);
            if (event.type === "turn.terminal" && event.providerTurnId === turnId) {
              return { terminal: event, events: collected };
            }
          }
        });

      // Turn 1 starts a background command, releases it with awaited: false, and completes.
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 1,
        }),
      );
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "cmd-released",
          title: "Background build",
          kind: "execute",
          status: "in_progress",
        },
      });
      yield* Deferred.succeed(prompt1Gate, { stopReason: "end_turn" });
      yield* Deferred.await(promptSettledWithBg);
      const released = yield* runtime.awaitBackgroundTasks!({
        providerThread,
        taskIds: ["cmd-released"],
        awaited: false,
      });
      assert.deepEqual(released.matched, ["cmd-released"]);
      yield* TestClock.adjust("3 seconds");
      assert.equal((yield* awaitTerminal(1)).terminal.status, "completed");

      // Turn 2 fails with a reusable hidden failure, marking runtimeRestartRequired.
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 2,
        }),
      );
      assert.equal((yield* awaitTerminal(2)).terminal.status, "failed");

      if (mode === "completes before restart") {
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-released",
            status: "completed",
          },
        });
        while (true) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId?.endsWith("cmd-released")
          ) {
            assert.equal(event.turnItem.status, "completed");
            break;
          }
        }
        assert.lengthOf(continuationOffers, 0);
        return;
      }

      if (mode === "fails when replacement runtime creation fails") {
        const turn3Exit = yield* Effect.exit(
          runtime.startTurn(
            makeTurnInput({
              threadId,
              providerThread,
              instanceId,
              runtimePolicy,
              now: yield* DateTime.now,
              ordinal: 3,
            }),
          ),
        );
        assert.isTrue(Exit.isFailure(turn3Exit));
        while (true) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId?.endsWith("cmd-released")
          ) {
            assert.equal(event.turnItem.status, "failed");
            break;
          }
        }
        return;
      }

      // Turn 3 restarts the runtime; the still-running released command must settle as failed.
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 3,
        }),
      );
      const turn3 = yield* awaitTerminal(3);
      assert.equal(turn3.terminal.status, "completed");
      assert.isTrue(
        turn3.events.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId?.endsWith("cmd-released") &&
            event.turnItem.status === "failed",
        ),
        "restarting the runtime must settle remaining released commands as failed",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    "wake failure",
    "wake failure during executedModel",
    "wake 502 during precheck before error chunk",
    "wake 502 during precheck steered before deferred settlement",
    "wake 502 during precheck steered before late error chunk and usage_update",
    "wake 502 during precheck steered before late error chunk and user_message",
    "wake 502 recorded during precheck with notifications after soft interrupt",
    "wake 502 recorded during precheck when post-baseline read is unreadable",
    "wake 502 recorded during precheck when baseline watcher times out",
    "clean precheck with timed-out baseline watcher still catches later wake 502",
    "real Antigravity watcher falls back on SQLITE_BUSY and catches later wake 502",
    "wake 502 recorded before baseline read with notifications after soft interrupt",
    "resumable 404 wake during baseline read retries directly",
    "resumable 404 recorded before baseline read with notifications after soft interrupt",
    "same-shape wake failure with new evidenceId",
    "prior failure stays isolated",
    "prior failure stays isolated on mid-precheck completion",
    "prior 502 with clean wake output during precheck",
    "confirmed usage progress clears tentative 502 when finalize check is unavailable",
    "permission request wake",
  ] as const)("handles a wake arriving during a soft interrupt's baseline read (%s)", (mode) =>
    Effect.gen(function* () {
      const isConfirmedUsageClearsTentative502Mode =
        mode === "confirmed usage progress clears tentative 502 when finalize check is unavailable";
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      let requestPermission: Parameters<RuntimeService["handleRequestPermission"]>[0] | undefined;
      let capturedRuntimeInput: AcpAdapterV2RuntimeInput | undefined;
      const continuationOffers: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      const continuationOffered = yield* Deferred.make<void>();
      const prompt1Gate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const steerPromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const promptSettledWithBg = yield* Deferred.make<void>();
      const pauseEntered = yield* Deferred.make<void>();
      const pauseRelease = yield* Deferred.make<void>();
      let watchCalls = 0;
      let firstWatchChecks = 0;
      let executedModelCalls = 0;
      let promptCalls = 0;
      const promptTexts: Array<string> = [];
      let postBaselineCleanStepAppended = false;
      let firstTurnFailed =
        mode === "prior failure stays isolated" ||
        mode === "prior failure stays isolated on mid-precheck completion" ||
        mode === "prior 502 with clean wake output during precheck" ||
        isConfirmedUsageClearsTentative502Mode ||
        mode === "same-shape wake failure with new evidenceId";
      let wakeFailed = false;
      const isRealAntigravityBusyMode =
        mode === "real Antigravity watcher falls back on SQLITE_BUSY and catches later wake 502";
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const realProfileDir = isRealAntigravityBusyMode
        ? yield* fs.makeTempDirectoryScoped()
        : undefined;
      const realAntigravitySessionId = "e6aba774-5472-4277-b6ee-27b2e05570a7";
      const realDbPath =
        realProfileDir === undefined
          ? undefined
          : pathService.join(
              realProfileDir,
              "antigravity-acp",
              "conversations",
              `${realAntigravitySessionId}.db`,
            );
      let realNextStepIndex = 0;
      const appendRealSteps = (steps: ReadonlyArray<readonly [number, Uint8Array]>) => {
        const database = new NodeSqlite.DatabaseSync(realDbPath!);
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?)");
          for (const [type, payload] of steps) {
            insert.run(realNextStepIndex++, type, payload);
          }
        } finally {
          database.close();
        }
      };
      if (realProfileDir !== undefined) {
        yield* fs.makeDirectory(
          pathService.join(realProfileDir, "antigravity-acp", "conversations"),
          { recursive: true },
        );
        appendRealSteps([[15, Buffer.from("Initial turn reply")]]);
      }
      let realLockConnection: NodeSqlite.DatabaseSync | undefined;
      const pausesDuringPrecheck =
        mode === "prior failure stays isolated on mid-precheck completion" ||
        mode === "prior 502 with clean wake output during precheck" ||
        isConfirmedUsageClearsTentative502Mode ||
        mode === "wake 502 during precheck before error chunk" ||
        mode === "wake 502 during precheck steered before deferred settlement" ||
        mode === "wake 502 during precheck steered before late error chunk and usage_update" ||
        mode === "wake 502 during precheck steered before late error chunk and user_message" ||
        mode === "wake 502 recorded during precheck with notifications after soft interrupt" ||
        mode === "wake 502 recorded during precheck when post-baseline read is unreadable" ||
        mode === "wake 502 recorded during precheck when baseline watcher times out" ||
        mode === "clean precheck with timed-out baseline watcher still catches later wake 502";
      const isSteeredPrecheck502 =
        mode === "wake 502 during precheck steered before deferred settlement" ||
        mode === "wake 502 during precheck steered before late error chunk and usage_update" ||
        mode === "wake 502 during precheck steered before late error chunk and user_message";
      const isResumable404Wake =
        mode === "resumable 404 wake during baseline read retries directly" ||
        mode ===
          "resumable 404 recorded before baseline read with notifications after soft interrupt";
      const isPostInterruptWakeNotification =
        mode === "wake 502 recorded during precheck with notifications after soft interrupt" ||
        mode === "wake 502 recorded during precheck when post-baseline read is unreadable" ||
        mode === "wake 502 recorded during precheck when baseline watcher times out" ||
        mode === "clean precheck with timed-out baseline watcher still catches later wake 502" ||
        isRealAntigravityBusyMode ||
        mode === "wake 502 recorded before baseline read with notifications after soft interrupt" ||
        mode ===
          "resumable 404 recorded before baseline read with notifications after soft interrupt";
      const badGateway = {
        class: "provider_error",
        code: "502",
        message: "Bad Gateway",
        retryable: true,
      } as const;
      const notFound = {
        class: "provider_error",
        code: "NOT_FOUND",
        message: "Requested entity was not found.",
        retryable: true,
      } as const;
      const instanceId = ProviderInstanceId.make("acp-test");
      const baseMakeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
        wrapRuntime: (runtime) => ({
          ...runtime,
          handleSessionUpdate: (handler) =>
            Effect.sync(() => {
              sessionUpdateHandler = handler;
            }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
          handleRequestPermission: (handler) =>
            Effect.sync(() => {
              requestPermission = handler;
            }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
          prompt: (payload, promptOptions) =>
            Effect.gen(function* () {
              promptCalls += 1;
              promptTexts.push(
                payload.prompt
                  .flatMap((block) => (block.type === "text" ? [block.text] : []))
                  .join("\n"),
              );
              if (promptOptions?.dispatched !== undefined) {
                yield* Deferred.succeed(promptOptions.dispatched, undefined);
              }
              if (promptCalls === 1) {
                return yield* Deferred.await(prompt1Gate);
              }
              return yield* Deferred.await(steerPromptGate);
            }),
        }),
      });
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          enablePostSettleContinuation: true,
          deferFinalizeForBackgroundWork: true,
          replyEndsWithUsageUpdate: isSteeredPrecheck502 || isConfirmedUsageClearsTentative502Mode,
          steersWithPrompt: () => isSteeredPrecheck502 || isResumable404Wake,
          ...(isSteeredPrecheck502
            ? {
                promptSteerBoundary: () => {
                  let replyOpen = false;
                  return {
                    onSteerQueued: ({
                      previousPromptSettled,
                      hasPendingSteers,
                      hasAssistantReply,
                    }) => {
                      if (!replyOpen && !hasPendingSteers && hasAssistantReply) {
                        return "finalize_prior_reply";
                      }
                      if (replyOpen || hasPendingSteers || !previousPromptSettled) {
                        return "defer";
                      }
                      return "none";
                    },
                    onSessionUpdate: ({
                      notification,
                      ingestsOutput,
                      hasPendingSteers,
                      hasCompletedPreSteerReply,
                    }) => {
                      if (notification.update.sessionUpdate === "usage_update") {
                        replyOpen = false;
                        return hasPendingSteers ? "mark_reply_complete" : "none";
                      }
                      if (!ingestsOutput) return "none";
                      replyOpen = true;
                      return hasCompletedPreSteerReply && hasPendingSteers
                        ? "release_deferred"
                        : "none";
                    },
                  };
                },
              }
            : {}),
          wakeOnDetachedRequest: mode === "permission request wake",
          preserveRuntimeOnSettledInterrupt: true,
          toolOutlivesPrompt: (tool) => tool.toolCallId === "cmd-soft",
          ...(mode === "wake failure during executedModel"
            ? {
                executedModel: () => {
                  executedModelCalls += 1;
                  return executedModelCalls === 1
                    ? Deferred.succeed(pauseEntered, undefined).pipe(
                        Effect.andThen(Deferred.await(pauseRelease)),
                        Effect.as("default"),
                      )
                    : Effect.succeed("default");
                },
              }
            : {}),
          watchPromptOutcome: (_sessionId, turnStart) => {
            const id = ++watchCalls;
            if (isRealAntigravityBusyMode) {
              if (id === 2) {
                return Deferred.succeed(pauseEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(pauseRelease)),
                  Effect.andThen(
                    watchAntigravityPromptOutcome(
                      realProfileDir!,
                      realAntigravitySessionId,
                      turnStart,
                    ),
                  ),
                );
              }
              return watchAntigravityPromptOutcome(
                realProfileDir!,
                realAntigravitySessionId,
                turnStart,
              );
            }
            if (id === 2) {
              if (
                mode === "wake 502 recorded during precheck when baseline watcher times out" ||
                mode ===
                  "clean precheck with timed-out baseline watcher still catches later wake 502"
              ) {
                return Effect.never;
              }
              let postBaselineChecks = 0;
              const checkAfterBaseline = (
                _result: EffectAcpSchema.PromptResponse,
                checkOptions?: { readonly retired?: boolean; readonly reportProgress?: boolean },
              ) =>
                Effect.sync(() => {
                  postBaselineChecks += 1;
                  if (mode === "wake failure during executedModel" && wakeFailed) {
                    return { failure: badGateway, threadDisposition: "reusable" } as const;
                  }
                  if (
                    mode === "wake 502 during precheck before error chunk" ||
                    isSteeredPrecheck502 ||
                    isResumable404Wake ||
                    isPostInterruptWakeNotification
                  ) {
                    // Matches SQLite: wake error landed before baseline S_2, so no newer step exists after S_2.
                    return undefined;
                  }
                  if (isConfirmedUsageClearsTentative502Mode) {
                    // Usage check confirms newer planner progress, then SQLite is unavailable at finalize.
                    return postBaselineChecks === 1 && checkOptions?.reportProgress === true
                      ? ("completed" as const)
                      : undefined;
                  }
                  if (mode === "prior 502 with clean wake output during precheck") {
                    return checkOptions?.reportProgress === true && postBaselineCleanStepAppended
                      ? ("completed" as const)
                      : undefined;
                  }
                  return "completed" as const;
                });
              if (mode === "wake failure during executedModel" || pausesDuringPrecheck) {
                return Effect.succeed(checkAfterBaseline);
              }
              return Deferred.succeed(pauseEntered, undefined).pipe(
                Effect.andThen(Deferred.await(pauseRelease)),
                Effect.as(checkAfterBaseline),
              );
            }
            if (id >= 3) {
              return Effect.succeed(() =>
                mode === "wake 502 recorded during precheck when baseline watcher times out" ||
                mode ===
                  "clean precheck with timed-out baseline watcher still catches later wake 502"
                  ? Effect.undefined
                  : Effect.succeed("completed" as const),
              );
            }
            return Effect.succeed(() => {
              firstWatchChecks += 1;
              if (
                id === 1 &&
                mode ===
                  "wake 502 recorded during precheck when post-baseline read is unreadable" &&
                firstWatchChecks >= 3
              ) {
                return Effect.undefined;
              }
              const readOutcome = () => {
                if (id === 1 && isResumable404Wake && wakeFailed) {
                  return {
                    failure: notFound,
                    threadDisposition: "reusable" as const,
                    resumeWith: "continue",
                    evidenceId: 4,
                  } as const;
                }
                return id === 1 && (firstTurnFailed || wakeFailed)
                  ? ({
                      failure: badGateway,
                      threadDisposition: "reusable" as const,
                      ...(mode === "same-shape wake failure with new evidenceId"
                        ? { evidenceId: wakeFailed ? 5 : 3 }
                        : mode === "wake 502 during precheck before error chunk" ||
                            isSteeredPrecheck502 ||
                            mode ===
                              "wake 502 recorded during precheck with notifications after soft interrupt" ||
                            mode ===
                              "wake 502 recorded during precheck when post-baseline read is unreadable" ||
                            mode ===
                              "wake 502 recorded during precheck when baseline watcher times out" ||
                            mode ===
                              "wake 502 recorded before baseline read with notifications after soft interrupt"
                          ? { evidenceId: 4 }
                          : mode === "prior 502 with clean wake output during precheck" ||
                              isConfirmedUsageClearsTentative502Mode
                            ? { evidenceId: 3 }
                            : {}),
                    } as const)
                  : ("completed" as const);
              };
              if (id === 1 && pausesDuringPrecheck && firstWatchChecks === 2) {
                return Deferred.succeed(pauseEntered, undefined).pipe(
                  Effect.andThen(Deferred.await(pauseRelease)),
                  Effect.map(readOutcome),
                );
              }
              return Effect.sync(readOutcome);
            });
          },
          makeRuntime: (runtimeInput) => {
            capturedRuntimeInput = runtimeInput;
            return baseMakeRuntime(runtimeInput);
          },
        },
        selfInvocation,
        continuationRequests: {
          offer: (request) =>
            Effect.sync(() => {
              continuationOffers.push(request);
            }).pipe(
              Effect.andThen(Deferred.succeed(continuationOffered, undefined)),
              Effect.asVoid,
            ),
        },
        testHooks: {
          afterPromptSettledWithBackgroundWork: () =>
            Deferred.succeed(promptSettledWithBg, undefined).pipe(Effect.asVoid),
        },
      });
      const threadId = ThreadId.make(
        `thread-acp-soft-interrupt-mid-baseline-${mode.replaceAll(" ", "-")}`,
      );
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: mode === "permission request wake" ? "approval-required" : "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          `provider-session-soft-interrupt-mid-baseline-${mode.replaceAll(" ", "-")}`,
        ),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 1,
        }),
      );
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "cmd-soft",
          title: "Background fetch",
          kind: "execute",
          status: "in_progress",
        },
      });
      // Wait for prompt 1 to settle with the running background command before recording any failure.
      const savedFirstTurnFailed = firstTurnFailed;
      firstTurnFailed = false;
      yield* Deferred.succeed(prompt1Gate, { stopReason: "end_turn" });
      yield* Deferred.await(promptSettledWithBg);
      firstTurnFailed = savedFirstTurnFailed;
      if (mode === "wake failure during executedModel") {
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 10 },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "session_info_update", title: "Old title" },
        });
      }

      const turn1Id = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      const softInterruptFiber = yield* runtime
        .interruptTurn({
          providerThread,
          providerTurnId: turn1Id,
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(pauseEntered);
      if (mode === "wake failure during executedModel") {
        // Fresh usage and title arrive after context.finalized = true while executedModel pauses.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 25 },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "session_info_update", title: "Updated title" },
        });
      }

      let permissionFiber:
        | Fiber.Fiber<EffectAcpSchema.RequestPermissionResponse, EffectAcpErrors.AcpError>
        | undefined;
      if (mode === "permission request wake") {
        permissionFiber = yield* requestPermission!(
          {
            sessionId: "mock-session-1",
            toolCall: {
              toolCallId: "call_soft_perm",
              title: "Run follow-up command",
              kind: "execute",
              status: "pending",
            },
            options: [
              { optionId: "allow_once", name: "Allow", kind: "allow_once" },
              { optionId: "reject_once", name: "Reject", kind: "reject_once" },
            ],
          },
          { requestId: "req-soft-perm", method: "session/request_permission" },
        ).pipe(Effect.forkScoped);
      } else if (isPostInterruptWakeNotification) {
        if (isRealAntigravityBusyMode) {
          // Hold an exclusive SQLite lock during the soft interrupt's fresh baseline read so
          // watchAntigravityPromptOutcome hits SQLITE_BUSY and returns baselineUnavailable.
          realLockConnection = new NodeSqlite.DatabaseSync(realDbPath!);
          realLockConnection.exec("BEGIN EXCLUSIVE");
        } else if (
          mode !== "clean precheck with timed-out baseline watcher still catches later wake 502"
        ) {
          // Record the wake failure in the session log before watchPromptOutcome reads S_2,
          // while keeping wakeBuffer empty until after the soft interrupt completes.
          wakeFailed = true;
        }
      } else {
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-soft",
            status: "completed",
          },
        });
        if (mode === "wake 502 during precheck before error chunk" || isSteeredPrecheck502) {
          wakeFailed = true;
        } else if (mode === "prior 502 with clean wake output during precheck") {
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Clean wake reply" },
            },
          });
        } else if (
          mode === "wake failure" ||
          mode === "wake failure during executedModel" ||
          mode === "resumable 404 wake during baseline read retries directly" ||
          mode === "same-shape wake failure with new evidenceId"
        ) {
          wakeFailed = true;
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text:
                  mode === "resumable 404 wake during baseline read retries directly"
                    ? "404 error message"
                    : "502 Bad Gateway",
              },
            },
          });
        }
      }

      yield* Deferred.succeed(pauseRelease, undefined);
      if (
        mode === "wake 502 recorded during precheck when baseline watcher times out" ||
        mode === "clean precheck with timed-out baseline watcher still catches later wake 502"
      ) {
        yield* TestClock.adjust("3 seconds");
      }
      yield* Fiber.join(softInterruptFiber);
      if (isPostInterruptWakeNotification) {
        if (isRealAntigravityBusyMode) {
          try {
            realLockConnection?.exec("ROLLBACK");
          } finally {
            realLockConnection?.close();
            realLockConnection = undefined;
          }
          appendRealSteps([
            [
              17,
              Buffer.concat([
                Buffer.from([0x0a, 0x24]),
                Buffer.from(
                  "Agent execution terminated due to error.\u0012agent executor error: Error 502, Message: Bad Gateway, Status: 502 Bad Gateway, Details: []",
                ),
              ]),
            ],
          ]);
        } else if (
          mode === "clean precheck with timed-out baseline watcher still catches later wake 502"
        ) {
          // Wake fails after the soft interrupt timed out creating its fresh watcher.
          wakeFailed = true;
        }
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-soft",
            status: "completed",
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: isResumable404Wake ? "404 error message" : "502 Bad Gateway",
            },
          },
        });
      }
      if (
        mode === "wake 502 during precheck before error chunk" ||
        mode === "wake 502 during precheck steered before deferred settlement"
      ) {
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "502 Bad Gateway" },
          },
        });
        if (mode === "wake 502 during precheck steered before deferred settlement") {
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "usage_update", size: 100, used: 10 },
          });
        }
      }
      if (mode === "prior 502 with clean wake output during precheck") {
        postBaselineCleanStepAppended = true;
      }
      const turn1Events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      while (true) {
        const event = yield* Queue.take(events);
        turn1Events.push(event);
        if (event.type === "turn.terminal" && event.providerTurnId === turn1Id) {
          assert.equal(event.status, "interrupted");
          break;
        }
      }
      if (mode === "wake failure during executedModel") {
        const finalTurn1Thread = turn1Events.findLast(
          (event): event is Extract<typeof event, { type: "provider_thread.updated" }> =>
            event.type === "provider_thread.updated" && event.sessionScoped !== true,
        );
        assert.equal(
          finalTurn1Thread?.providerThread.contextUsage?.usedTokens,
          25,
          "soft-interrupt finalization must not roll back usage updated during executedModel",
        );
        assert.equal(
          finalTurn1Thread?.providerThread.nativeMetadata?.title,
          "Updated title",
          "soft-interrupt finalization must not roll back title updated during executedModel",
        );
      }
      yield* Deferred.await(continuationOffered);
      assert.lengthOf(continuationOffers, 1);
      assert.isTrue(Option.isSome(yield* continuationOffers[0]!.dispatchIfCurrent!(Effect.void)));

      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 2,
          messageCreatedBy: "agent",
          messageCreationSource: "provider",
          messageText: "Background task completed.",
        }),
      );
      const turn2Id = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
      });

      if (mode === "permission request wake") {
        let approvalRequest:
          | Extract<
              ProviderAdapter.ProviderAdapterV2Event,
              { type: "runtime_request.updated" }
            >["runtimeRequest"]
          | null = null;
        while (approvalRequest === null) {
          const event = yield* Queue.take(events);
          if (
            event.type === "runtime_request.updated" &&
            event.runtimeRequest.status === "pending"
          ) {
            approvalRequest = event.runtimeRequest;
          }
        }
        const responseFiber = yield* runtime
          .respondToRuntimeRequest({
            requestId: approvalRequest.id,
            decision: "accept",
          })
          .pipe(Effect.forkScoped);
        const permissionResponse = yield* Fiber.join(permissionFiber!);
        assert.deepEqual(permissionResponse, {
          outcome: { outcome: "selected", optionId: "allow_once" },
        });
        yield* capturedRuntimeInput!.onOutgoingResponse!("req-soft-perm");
        yield* Fiber.join(responseFiber);
        yield* TestClock.adjust("3 seconds");
        while (true) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === turn2Id) {
            assert.equal(event.status, "completed");
            break;
          }
        }
        return;
      }

      if (isSteeredPrecheck502) {
        yield* runtime.steerTurn({
          threadId,
          runId: RunId.make(`run:${threadId}:2`),
          providerThread,
          providerTurnId: turn2Id,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make(`msg-steer-tentative-502-${mode.replaceAll(" ", "-")}`),
            text: "Try again after 502",
            attachments: [],
          },
        });
        if (
          mode === "wake 502 during precheck steered before late error chunk and usage_update" ||
          mode === "wake 502 during precheck steered before late error chunk and user_message"
        ) {
          // Deliver the tentative wake's 502 error text AFTER steer admission.
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "502 Bad Gateway" },
            },
          });
          if (
            mode === "wake 502 during precheck steered before late error chunk and usage_update"
          ) {
            yield* sessionUpdateHandler!({
              sessionId: "mock-session-1",
              update: { sessionUpdate: "usage_update", size: 100, used: 10 },
            });
          } else {
            // Failed reply omits usage_update; the agent's prompt echo separates the steer reply.
            yield* sessionUpdateHandler!({
              sessionId: "mock-session-1",
              update: {
                sessionUpdate: "user_message",
                messageId: "msg-steer-echo-1",
                content: [{ type: "text", text: "Try again after 502" }],
              },
            });
          }
        }
        if (mode === "wake 502 during precheck steered before late error chunk and user_message") {
          // Verify an initially missing messageId followed by the first supplied id stays one segment.
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Steer " },
            },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "msg-steer-late-id",
              content: { type: "text", text: "recovered reply" },
            },
          });
        } else {
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Steer recovered reply" },
            },
          });
        }
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 20 },
        });
        yield* Deferred.succeed(steerPromptGate, { stopReason: "end_turn" });
        const steeredEvents: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        while (true) {
          const event = yield* Queue.take(events);
          steeredEvents.push(event);
          if (event.type === "turn.terminal" && event.providerTurnId === turn2Id) {
            assert.equal(event.status, "completed");
            break;
          }
        }
        const finalAssistant = steeredEvents.findLast(
          (event) => event.type === "message.updated" && event.message.role === "assistant",
        );
        assert.equal(
          finalAssistant?.type === "message.updated" ? finalAssistant.message.text : null,
          "Steer recovered reply",
        );
        assert.isFalse(
          steeredEvents.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "assistant_message" &&
              event.turnItem.text.includes("502 Bad Gateway") &&
              event.turnItem.phase === "final_answer",
          ),
          "tentative mid-precheck 502 must not be promoted to final_answer when steered",
        );
        return;
      }

      if (isResumable404Wake) {
        yield* TestClock.adjust("3 seconds");
        // Direct continuation should auto-retry "continue" rather than failing immediately.
        while (true) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "error" &&
            event.turnItem.title === "Provider retry"
          ) {
            break;
          }
        }
        assert.deepEqual(promptTexts.slice(1), ["continue"]);
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Recovered after 404 retry" },
          },
        });
        yield* Deferred.succeed(steerPromptGate, { stopReason: "end_turn" });
        while (true) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === turn2Id) {
            assert.equal(event.status, "completed");
            break;
          }
        }
        return;
      }

      const isIsolatedPriorFailure =
        mode === "prior failure stays isolated" ||
        mode === "prior failure stays isolated on mid-precheck completion" ||
        mode === "prior 502 with clean wake output during precheck" ||
        isConfirmedUsageClearsTentative502Mode;
      if (isConfirmedUsageClearsTentative502Mode) {
        // Emit clean wake reply + usage_update so the usage check confirms progress and clears
        // the tentative 502 even though finalize's subsequent SQLite check returns undefined.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Clean wake reply" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 10 },
        });
        yield* Effect.yieldNow;
      }
      if (
        mode === "prior failure stays isolated" ||
        mode === "prior failure stays isolated on mid-precheck completion"
      ) {
        // A clean wake reply arrives after the soft interrupt and must complete without Turn 1's 502.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Clean wake reply" },
          },
        });
      }
      yield* TestClock.adjust("3 seconds");
      const turn2Events: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      let turn2Terminal: Extract<
        ProviderAdapter.ProviderAdapterV2Event,
        { type: "turn.terminal" }
      > | null = null;
      while (true) {
        const event = yield* Queue.take(events);
        turn2Events.push(event);
        if (event.type === "turn.terminal" && event.providerTurnId === turn2Id) {
          turn2Terminal = event;
          break;
        }
      }
      if (isIsolatedPriorFailure) {
        assert.equal(turn2Terminal?.status, "completed");
        assert.isTrue(
          turn2Events.some(
            (event) =>
              event.type === "message.updated" &&
              event.message.role === "assistant" &&
              event.message.text.includes("Clean wake reply"),
          ),
        );
        return;
      }
      assert.equal(turn2Terminal?.status, "failed");
      assert.equal(turn2Terminal?.failure?.message, "Bad Gateway");
      assert.isTrue(
        turn2Events.some(
          (event) =>
            event.type === "message.updated" &&
            event.message.role === "assistant" &&
            event.message.text.includes("502 Bad Gateway"),
        ),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    "immediate retry baseline",
    "deferred outcome read",
    "wire settlement with outliving tool",
    "wire settlement with no outstanding work",
    "wire settlement on steered continuation with no outstanding work",
  ] as const)("handles runtime termination cleanly during %s", (mode) =>
    Effect.gen(function* () {
      const isWireSettledMode = mode.startsWith("wire settlement");
      const isSteeredContinuationMode =
        mode === "wire settlement on steered continuation with no outstanding work";
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const runtimeInputs: Array<AcpAdapterV2RuntimeInput> = [];
      const pauseEntered = yield* Deferred.make<void>();
      const pauseRelease = yield* Deferred.make<void>();
      const promptCallbackDone = yield* Deferred.make<void>();
      const prompt1Gate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const steerPromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const promptSettledWithBg = yield* Deferred.make<void>();
      const continuationOffered = yield* Deferred.make<void>();
      const continuationOffers: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      let watchCalls = 0;
      let checkCalls = 0;
      let promptCalls = 0;
      let wireSettles = 0;
      let promptCallbacks = 0;
      const notFound = {
        class: "provider_error",
        code: "NOT_FOUND",
        message: "Requested entity was not found.",
        retryable: true,
      } as const;
      const instanceId = ProviderInstanceId.make("acp-test");
      const baseMakeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
        wrapRuntime: (runtime) => ({
          ...runtime,
          handleSessionUpdate: (handler) =>
            Effect.sync(() => {
              sessionUpdateHandler = handler;
            }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
          prompt: (_payload, promptOptions) =>
            Effect.gen(function* () {
              promptCalls += 1;
              if (promptOptions?.dispatched !== undefined) {
                yield* Deferred.succeed(promptOptions.dispatched, undefined);
              }
              if (isSteeredContinuationMode) {
                return promptCalls === 1
                  ? { stopReason: "end_turn" as const }
                  : yield* Deferred.await(steerPromptGate);
              }
              return mode !== "immediate retry baseline" && promptCalls === 1
                ? yield* Deferred.await(prompt1Gate)
                : { stopReason: "end_turn" as const };
            }),
        }),
      });
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          enablePostSettleContinuation: isSteeredContinuationMode,
          deferFinalizeForBackgroundWork: mode !== "immediate retry baseline",
          replyEndsWithUsageUpdate: mode === "deferred outcome read",
          ...(mode !== "immediate retry baseline"
            ? {
                toolOutlivesPrompt: (tool) =>
                  tool.toolCallId === "cmd-term" || tool.title === "Run schedule",
              }
            : {}),
          steersWithPrompt: () => true,
          watchPromptOutcome: () => {
            const id = ++watchCalls;
            if (isWireSettledMode) {
              return Effect.succeed(() => Effect.succeed("completed" as const));
            }
            if (mode === "immediate retry baseline") {
              if (id === 1) {
                return Effect.succeed(() =>
                  Effect.succeed({
                    failure: notFound,
                    threadDisposition: "reusable" as const,
                    resumeWith: "continue",
                  }),
                );
              }
              return Deferred.succeed(pauseEntered, undefined).pipe(
                Effect.andThen(Deferred.await(pauseRelease)),
                Effect.as(() => Effect.succeed("completed" as const)),
              );
            }
            return Effect.succeed(() => {
              checkCalls += 1;
              if (checkCalls === 1) return Effect.succeed("completed" as const);
              return Deferred.succeed(pauseEntered, undefined).pipe(
                Effect.andThen(Deferred.await(pauseRelease)),
                Effect.as({
                  failure: notFound,
                  threadDisposition: "reusable" as const,
                  resumeWith: "continue",
                }),
              );
            });
          },
          makeRuntime: (runtimeInput) => {
            runtimeInputs.push(runtimeInput);
            return baseMakeRuntime(runtimeInput);
          },
        },
        selfInvocation,
        ...(isSteeredContinuationMode
          ? {
              continuationRequests: {
                offer: (request) =>
                  Effect.sync(() => {
                    continuationOffers.push(request);
                  }).pipe(
                    Effect.andThen(Deferred.succeed(continuationOffered, undefined)),
                    Effect.asVoid,
                  ),
              },
            }
          : {}),
        testHooks: {
          afterPromptSettledWithBackgroundWork: () =>
            Deferred.succeed(promptSettledWithBg, undefined).pipe(Effect.asVoid),
          ...(isWireSettledMode
            ? {
                afterPromptWireSettled: () =>
                  Effect.suspend(() => {
                    wireSettles += 1;
                    const targetSettle = isSteeredContinuationMode ? 2 : 1;
                    return wireSettles === targetSettle
                      ? Deferred.succeed(pauseEntered, undefined).pipe(
                          Effect.andThen(Deferred.await(pauseRelease)),
                        )
                      : Effect.void;
                  }),
                afterPromptCallback: () =>
                  Effect.suspend(() => {
                    promptCallbacks += 1;
                    const targetCallback = isSteeredContinuationMode ? 2 : 1;
                    return promptCallbacks === targetCallback
                      ? Deferred.succeed(promptCallbackDone, undefined).pipe(Effect.asVoid)
                      : Effect.void;
                  }),
              }
            : {}),
        },
      });
      const threadId = ThreadId.make(`thread-acp-terminate-during-${mode.replaceAll(" ", "-")}`);
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          `provider-session-terminate-during-${mode.replaceAll(" ", "-")}`,
        ),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 1,
        }),
      );
      let targetTurnOrdinal = 1;
      if (isSteeredContinuationMode) {
        const turn1Id = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        while (true) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === turn1Id) {
            assert.equal(event.status, "completed");
            break;
          }
        }
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Background wake update" },
          },
        });
        yield* Deferred.await(continuationOffered);
        assert.isTrue(Option.isSome(yield* continuationOffers[0]!.dispatchIfCurrent!(Effect.void)));
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 2,
            messageCreatedBy: "agent",
            messageCreationSource: "provider",
            messageText: "Background task completed.",
          }),
        );
        targetTurnOrdinal = 2;
        const turn2Id = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        });
        yield* runtime.steerTurn({
          threadId,
          runId: RunId.make(`run:${threadId}:2`),
          providerThread,
          providerTurnId: turn2Id,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("msg-steer-cont-terminate"),
            text: "Finish up",
            attachments: [],
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "All done!" },
          },
        });
        yield* Deferred.succeed(steerPromptGate, { stopReason: "end_turn" });
      } else if (mode === "wire settlement with outliving tool") {
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "schedule-term",
            title: "Run schedule",
            kind: "other",
            status: "in_progress",
          },
        });
        yield* Deferred.succeed(prompt1Gate, { stopReason: "end_turn" });
      } else if (mode === "wire settlement with no outstanding work") {
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "All done!" },
          },
        });
        yield* Deferred.succeed(prompt1Gate, { stopReason: "end_turn" });
      } else if (mode === "deferred outcome read") {
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "cmd-term",
            title: "Background command",
            kind: "execute",
            status: "in_progress",
          },
        });
        yield* Deferred.succeed(prompt1Gate, { stopReason: "end_turn" });
        yield* Deferred.await(promptSettledWithBg);
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-term",
            status: "completed",
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "404 error message" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 10 },
        });
        yield* TestClock.adjust("3 seconds");
      }
      yield* Deferred.await(pauseEntered);

      // Terminate the runtime before the retry, wire callback, or deferred outcome read commits.
      yield* runtimeInputs[0]!.onTermination!(
        new EffectAcpErrors.AcpTransportError({
          detail: `Injected runtime exit during ${mode}`,
          cause: "test",
        }),
      );
      const completesCleanly =
        mode === "wire settlement with no outstanding work" || isSteeredContinuationMode;
      if (completesCleanly) {
        yield* Deferred.succeed(pauseRelease, undefined);
        yield* Deferred.await(promptCallbackDone);
      }
      const targetTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, `mock-session-1:turn:${targetTurnOrdinal}`),
      });
      const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
      let terminal: Extract<
        ProviderAdapter.ProviderAdapterV2Event,
        { type: "turn.terminal" }
      > | null = null;
      while (true) {
        const event = yield* Queue.take(events);
        seen.push(event);
        if (event.type === "turn.terminal" && event.providerTurnId === targetTurnId) {
          terminal = event;
          break;
        }
      }
      if (completesCleanly) {
        assert.equal(terminal?.status, "completed");
        assert.isTrue(
          seen.some(
            (event) =>
              event.type === "message.updated" &&
              event.message.role === "assistant" &&
              event.message.text.includes("All done!"),
          ),
        );
        return;
      }
      yield* Deferred.succeed(pauseRelease, undefined);
      if (mode === "wire settlement with outliving tool") {
        yield* Deferred.await(promptCallbackDone);
      }
      if (terminal === null || terminal.status !== "failed") {
        return assert.fail("expected failed turn.terminal");
      }
      assert.equal(terminal.failure.class, "transport_error");
      assert.isUndefined(terminal.retry);
      assert.equal(promptCalls, 1);
      if (mode === "wire settlement with outliving tool") {
        assert.isTrue(
          seen.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "dynamic_tool" &&
              event.turnItem.nativeItemRef?.nativeId?.endsWith("schedule-term") === true &&
              event.turnItem.status === "failed",
          ),
          "runtime exit during wire settlement must fail the outliving tool",
        );
        assert.isFalse(
          (yield* Queue.takeAll(events)).some((event) => event.type === "turn.terminal"),
          "releasing prompt callback after termination must not emit a second terminal event",
        );
      }
      assert.isFalse(
        seen.some(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "error" &&
            event.turnItem.title === "Provider retry",
        ),
        "must not report a retry against an already terminated runtime",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    "outliving schedule",
    "elicitation form question",
    "child-session elicitation does not confirm root retry recovery",
    "automatic retry catches 502 via prior watcher when replacement baseline is busy",
    "unavailable initial watcher replaced by first usable steer watcher",
    "existing background command with pending retry reply",
    "existing background command after deferred retry 502",
    "existing background command when reasoning arrives during deferred retry 502 check",
    "existing background command when a second usage_update completes before a pending 502 check",
    "existing background command when deferred retry usage_update check times out",
    "existing background command when deferred retry usage_update check is inconclusive",
    "existing background command when retry prompt check is inconclusive",
    "existing background command when retry baseline watcher times out",
    "immediate retry end_turn when outcome check is inconclusive",
    "immediate retry end_turn when baseline watcher times out",
    "automatic retry separates late error chunk across usage_update",
    "automatic retry separates entirely late error chunk across usage_update",
    "automatic retry with user steer after late error chunk",
  ] as const)("handles automatic outcome retry recovery accurately (%s)", (mode) =>
    Effect.gen(function* () {
      const isChildSessionElicitationMode =
        mode === "child-session elicitation does not confirm root retry recovery";
      const isBusyRetryBaselineCatches502Mode =
        mode === "automatic retry catches 502 via prior watcher when replacement baseline is busy";
      const isUnavailableInitialWatcherMode =
        mode === "unavailable initial watcher replaced by first usable steer watcher";
      const isExistingBgRetryMode = mode.startsWith("existing background command");
      const isInconclusivePromptCheck =
        mode === "existing background command when retry prompt check is inconclusive";
      const isTimedOutBgRetryBaseline =
        mode === "existing background command when retry baseline watcher times out";
      const isTimedOutImmediateRetryBaseline =
        mode === "immediate retry end_turn when baseline watcher times out";
      const isImmediateInconclusiveRetry =
        mode === "immediate retry end_turn when outcome check is inconclusive" ||
        isTimedOutImmediateRetryBaseline;
      const isLateErrorChunkRetry =
        mode === "automatic retry separates late error chunk across usage_update" ||
        mode === "automatic retry separates entirely late error chunk across usage_update" ||
        mode === "automatic retry with user steer after late error chunk";
      const isEntirelyLateErrorChunkRetry =
        mode === "automatic retry separates entirely late error chunk across usage_update" ||
        mode === "automatic retry with user steer after late error chunk";
      const isUserSteerAfterLateErrorChunk =
        mode === "automatic retry with user steer after late error chunk";
      const isOverlappingUsageCheckMode =
        mode ===
        "existing background command when a second usage_update completes before a pending 502 check";
      const isDeferredRetry502Mode =
        mode === "existing background command after deferred retry 502" ||
        mode ===
          "existing background command when reasoning arrives during deferred retry 502 check" ||
        isOverlappingUsageCheckMode;
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      let elicitationHandler: Parameters<RuntimeService["handleElicitation"]>[0] | undefined;
      let capturedRuntimeInput: AcpAdapterV2RuntimeInput | undefined;
      const firstPromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const retryWatchEntered = yield* Deferred.make<void>();
      const retryPromptStarted = yield* Deferred.make<void>();
      const retryPromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const userSteerPromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const promptSettledWithBg = yield* Deferred.make<void>();
      const usageCheckEntered = yield* Deferred.make<void>();
      const usageCheckRelease = yield* Deferred.make<void>();
      const fs = yield* FileSystem.FileSystem;
      const pathService = yield* Path.Path;
      const realProfileDir = isUnavailableInitialWatcherMode
        ? yield* fs.makeTempDirectoryScoped()
        : undefined;
      const realSessionId = "e6aba774-5472-4277-b6ee-27b2e05570a9";
      const realDbPath =
        realProfileDir === undefined
          ? undefined
          : pathService.join(
              realProfileDir,
              "antigravity-acp",
              "conversations",
              `${realSessionId}.db`,
            );
      let realNextStepIndex = 0;
      const appendRealSteps = (steps: ReadonlyArray<readonly [number, Uint8Array]>) => {
        const database = new NodeSqlite.DatabaseSync(realDbPath!);
        try {
          database.exec(
            "CREATE TABLE IF NOT EXISTS steps (idx INTEGER PRIMARY KEY, step_type INTEGER, step_payload BLOB)",
          );
          const insert = database.prepare("INSERT INTO steps VALUES (?, ?, ?)");
          for (const [type, payload] of steps) {
            insert.run(realNextStepIndex++, type, payload);
          }
        } finally {
          database.close();
        }
      };
      if (realProfileDir !== undefined) {
        yield* fs.makeDirectory(
          pathService.join(realProfileDir, "antigravity-acp", "conversations"),
          { recursive: true },
        );
        appendRealSteps([[14, Buffer.from("Initial prompt")]]);
      }
      let watchCalls = 0;
      let retry502Recorded = false;
      let retryChecks = 0;
      let promptCalls = 0;
      let bgStepAppended = false;
      let hasPendingRetryReply =
        isExistingBgRetryMode && !isInconclusivePromptCheck && !isTimedOutBgRetryBaseline;
      const notFound = {
        class: "provider_error",
        code: "NOT_FOUND",
        message: "Requested entity was not found.",
        retryable: true,
      } as const;
      const badGateway = {
        class: "provider_error",
        code: "502",
        message: "Bad Gateway",
        retryable: true,
      } as const;
      const instanceId = ProviderInstanceId.make("acp-test");
      const baseMakeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
        wrapRuntime: (runtime) => ({
          ...runtime,
          handleSessionUpdate: (handler) =>
            Effect.sync(() => {
              sessionUpdateHandler = handler;
            }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
          handleElicitation: (handler) =>
            Effect.sync(() => {
              elicitationHandler = handler;
            }).pipe(Effect.andThen(runtime.handleElicitation(handler))),
          prompt: (_payload, promptOptions) =>
            Effect.gen(function* () {
              promptCalls += 1;
              if (promptOptions?.dispatched !== undefined) {
                yield* Deferred.succeed(promptOptions.dispatched, undefined);
              }
              if (promptCalls === 1) {
                return isExistingBgRetryMode ||
                  isLateErrorChunkRetry ||
                  isUnavailableInitialWatcherMode
                  ? yield* Deferred.await(firstPromptGate)
                  : { stopReason: "end_turn" as const };
              }
              if (promptCalls === 2) {
                if (isUnavailableInitialWatcherMode) {
                  appendRealSteps([[15, Buffer.from("First steer planner response")]]);
                }
                yield* Deferred.succeed(retryPromptStarted, undefined);
                return yield* Deferred.await(retryPromptGate);
              }
              if (isUnavailableInitialWatcherMode && promptCalls === 3) {
                // Second steer hits 404 before its own planner response; must still be resumable
                // because Steer 1 replaced the initial baselineUnavailable watcher as turnStart.
                appendRealSteps([
                  [14, Buffer.from("Second steer")],
                  [
                    17,
                    Buffer.concat([
                      Buffer.from([0x0a, 0x24]),
                      Buffer.from(
                        "Agent execution terminated due to error.\u0012agent executor error: Error 404, Message: Requested entity was not found., Status: NOT_FOUND, Details: []",
                      ),
                    ]),
                  ],
                ]);
                return { stopReason: "end_turn" as const };
              }
              if (isUnavailableInitialWatcherMode && promptCalls === 4) {
                appendRealSteps([[15, Buffer.from("Auto-retry recovered")]]);
                return { stopReason: "end_turn" as const };
              }
              return yield* Deferred.await(userSteerPromptGate);
            }),
        }),
      });
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          deferFinalizeForBackgroundWork: true,
          replyEndsWithUsageUpdate: isExistingBgRetryMode || isLateErrorChunkRetry,
          ...(isUserSteerAfterLateErrorChunk
            ? { promptSteerBoundary: createAntigravityPromptSteerBoundary }
            : {}),
          toolOutlivesPrompt: (tool) =>
            tool.title === "Run schedule" || tool.toolCallId === "cmd-bg-retry",
          hasPendingReply: () =>
            Effect.sync(() => {
              const current = hasPendingRetryReply;
              hasPendingRetryReply = false;
              return current;
            }),
          steersWithPrompt: () => true,
          watchPromptOutcome: (_sessionId, turnStart) => {
            const id = ++watchCalls;
            if (isUnavailableInitialWatcherMode) {
              if (id === 1) {
                // Lock SQLite during Turn 1 initial baseline so turnOutcomeCheck starts unavailable.
                return Effect.acquireUseRelease(
                  Effect.sync(() => {
                    const conn = new NodeSqlite.DatabaseSync(realDbPath!);
                    conn.exec("BEGIN EXCLUSIVE");
                    return conn;
                  }),
                  () => watchAntigravityPromptOutcome(realProfileDir!, realSessionId, turnStart),
                  (conn) =>
                    Effect.sync(() => {
                      try {
                        conn.exec("ROLLBACK");
                      } finally {
                        conn.close();
                      }
                    }),
                );
              }
              return watchAntigravityPromptOutcome(realProfileDir!, realSessionId, turnStart);
            }
            if (id === 2 && isBusyRetryBaselineCatches502Mode) {
              return Effect.succeed(
                Object.assign(() => Effect.undefined, { baselineUnavailable: true as const }),
              );
            }
            if (id === 2 && (isTimedOutBgRetryBaseline || isTimedOutImmediateRetryBaseline)) {
              return Deferred.succeed(retryWatchEntered, undefined).pipe(
                Effect.andThen(Effect.never),
              );
            }
            return Effect.succeed((_result, checkOptions) => {
              if (id === 1) {
                if (isBusyRetryBaselineCatches502Mode) {
                  if (retry502Recorded) {
                    const ignoreAtOrBefore = checkOptions?.ignoreErrorAtOrBefore;
                    assert.equal(
                      ignoreAtOrBefore,
                      4,
                      "retry fallback must bound prior watcher past the original 404 evidenceId",
                    );
                    return Effect.succeed({
                      failure: badGateway,
                      threadDisposition: "reusable" as const,
                      evidenceId: 6,
                    } as const);
                  }
                  return Effect.succeed({
                    failure: notFound,
                    threadDisposition: "reusable" as const,
                    resumeWith: "continue",
                    evidenceId: 4,
                  } as const);
                }
                return Effect.succeed({
                  failure: notFound,
                  threadDisposition: "reusable" as const,
                  resumeWith: "continue",
                } as const);
              }
              if (isChildSessionElicitationMode) {
                return Effect.succeed({
                  failure: badGateway,
                  threadDisposition: "reusable" as const,
                  evidenceId: 6,
                } as const);
              }
              if (mode === "existing background command with pending retry reply") {
                retryChecks += 1;
                return Effect.succeed(
                  retryChecks === 1
                    ? ("completed" as const)
                    : ({
                        failure: notFound,
                        threadDisposition: "reusable" as const,
                        resumeWith: "continue",
                      } as const),
                );
              }
              if (isDeferredRetry502Mode) {
                retryChecks += 1;
                if (retryChecks === 1) return Effect.succeed("completed" as const);
                if (retryChecks === 2) {
                  const result = {
                    failure: badGateway,
                    threadDisposition: "reusable" as const,
                  } as const;
                  if (
                    mode ===
                      "existing background command when reasoning arrives during deferred retry 502 check" ||
                    isOverlappingUsageCheckMode
                  ) {
                    return Deferred.succeed(usageCheckEntered, undefined).pipe(
                      Effect.andThen(Deferred.await(usageCheckRelease)),
                      Effect.as(result),
                    );
                  }
                  return Deferred.succeed(usageCheckEntered, undefined).pipe(Effect.as(result));
                }
                if (isOverlappingUsageCheckMode && retryChecks === 3) {
                  return Effect.succeed("completed" as const);
                }
                return Effect.succeed(
                  bgStepAppended
                    ? ("completed" as const)
                    : ({
                        failure: badGateway,
                        threadDisposition: "reusable" as const,
                      } as const),
                );
              }
              if (
                mode ===
                "existing background command when deferred retry usage_update check times out"
              ) {
                retryChecks += 1;
                if (retryChecks === 1) return Effect.succeed("completed" as const);
                if (retryChecks === 2) {
                  return Deferred.succeed(usageCheckEntered, undefined).pipe(
                    Effect.andThen(Effect.never),
                  );
                }
                return Effect.succeed({
                  failure: notFound,
                  threadDisposition: "reusable" as const,
                  resumeWith: "continue",
                } as const);
              }
              if (
                mode ===
                "existing background command when deferred retry usage_update check is inconclusive"
              ) {
                retryChecks += 1;
                if (retryChecks === 1) return Effect.succeed("completed" as const);
                if (retryChecks === 2) {
                  return Deferred.succeed(usageCheckEntered, undefined).pipe(Effect.as(undefined));
                }
                return Effect.succeed({
                  failure: notFound,
                  threadDisposition: "reusable" as const,
                  resumeWith: "continue",
                } as const);
              }
              if (isInconclusivePromptCheck) {
                retryChecks += 1;
                if (retryChecks === 1) return Effect.undefined;
                return Effect.succeed({
                  failure: notFound,
                  threadDisposition: "reusable" as const,
                  resumeWith: "continue",
                } as const);
              }
              if (isImmediateInconclusiveRetry) {
                return Effect.undefined;
              }
              return Effect.succeed("completed" as const);
            });
          },
          makeRuntime: (runtimeInput) => {
            capturedRuntimeInput = runtimeInput;
            return baseMakeRuntime(runtimeInput);
          },
        },
        selfInvocation,
        testHooks: {
          afterPromptSettledWithBackgroundWork: () =>
            Deferred.succeed(promptSettledWithBg, undefined).pipe(Effect.asVoid),
        },
      });
      const threadId = ThreadId.make(`thread-acp-retry-recovery-${mode.replaceAll(" ", "-")}`);
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          `provider-session-retry-recovery-${mode.replaceAll(" ", "-")}`,
        ),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      const turn1Id = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      if (isUnavailableInitialWatcherMode) {
        // Steer 1 captures the first usable SQLite watcher (replacing initial baselineUnavailable)
        // and records a planner response; Steer 2 hits 404 before answering and must auto-retry.
        yield* runtime.steerTurn({
          threadId,
          runId: RunId.make(`run:${threadId}:1`),
          providerThread,
          providerTurnId: turn1Id,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("msg-steer-replace-unavailable-1"),
            text: "Steer 1",
            attachments: [],
          },
        });
        yield* Deferred.succeed(firstPromptGate, { stopReason: "end_turn" });
        yield* Deferred.await(retryPromptStarted);
        yield* runtime.steerTurn({
          threadId,
          runId: RunId.make(`run:${threadId}:1`),
          providerThread,
          providerTurnId: turn1Id,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("msg-steer-replace-unavailable-2"),
            text: "Steer 2",
            attachments: [],
          },
        });
        yield* Deferred.succeed(retryPromptGate, { stopReason: "end_turn" });
        while (true) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === turn1Id) {
            assert.equal(event.status, "completed");
            break;
          }
        }
        assert.equal(
          promptCalls,
          4,
          "Steer 2's 404 must auto-retry using Steer 1's replaced turn-start baseline",
        );
        return;
      }
      if (isExistingBgRetryMode) {
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "cmd-bg-retry",
            title: "Background server",
            kind: "execute",
            status: "in_progress",
          },
        });
        yield* Deferred.succeed(firstPromptGate, { stopReason: "end_turn" });
      } else if (isLateErrorChunkRetry) {
        if (!isEntirelyLateErrorChunkRetry) {
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "old " },
            },
          });
        }
        yield* Deferred.succeed(firstPromptGate, { stopReason: "end_turn" });
      }
      if (isTimedOutBgRetryBaseline || isTimedOutImmediateRetryBaseline) {
        yield* Deferred.await(retryWatchEntered);
        yield* TestClock.adjust("5 seconds");
      }
      yield* Deferred.await(retryPromptStarted);

      if (isBusyRetryBaselineCatches502Mode) {
        yield* Deferred.await(retryPromptStarted);
        retry502Recorded = true;
        yield* Deferred.succeed(retryPromptGate, { stopReason: "end_turn" });
        while (true) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === turn1Id) {
            assert.equal(event.status, "failed");
            assert.equal(event.failure?.code, "502");
            break;
          }
        }
        return;
      }
      if (isChildSessionElicitationMode) {
        yield* Deferred.await(retryPromptStarted);
        // A child-session form elicitation must not confirm root retry recovery.
        const questionFiber = yield* elicitationHandler!(
          {
            sessionId: "child-session-1",
            mode: "form",
            message: "Child question",
            requestedSchema: {
              type: "object",
              properties: {
                target: { type: "string", title: "Target", enum: ["a", "b"] },
              },
              required: ["target"],
            },
          },
          { requestId: "req-child-elicit", method: "elicitation/create" },
        ).pipe(Effect.forkScoped);
        let pendingQuestion:
          | Extract<
              ProviderAdapter.ProviderAdapterV2Event,
              { type: "runtime_request.updated" }
            >["runtimeRequest"]
          | null = null;
        const retryItems: Array<readonly [string | null, string]> = [];
        while (pendingQuestion === null) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "error" &&
            event.turnItem.retry !== undefined
          ) {
            retryItems.push([event.turnItem.title, event.turnItem.status]);
          }
          if (
            event.type === "runtime_request.updated" &&
            event.runtimeRequest.kind === "user_input" &&
            event.runtimeRequest.status === "pending"
          ) {
            pendingQuestion = event.runtimeRequest;
          }
        }
        assert.isFalse(
          retryItems.some(([title]) => title === "Provider recovered"),
          "child-session elicitation must not emit Provider recovered for root retry",
        );
        const answerFiber = yield* runtime
          .respondToRuntimeRequest({
            requestId: pendingQuestion.id,
            answers: { target: "a" },
          })
          .pipe(Effect.forkScoped);
        yield* Fiber.join(questionFiber);
        yield* capturedRuntimeInput!.onOutgoingResponse!("req-child-elicit");
        yield* Fiber.join(answerFiber);
        yield* Deferred.succeed(retryPromptGate, { stopReason: "end_turn" });
        let failedTerminal: Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { type: "turn.terminal" }
        > | null = null;
        while (true) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "error" &&
            event.turnItem.retry !== undefined
          ) {
            retryItems.push([event.turnItem.title, event.turnItem.status]);
          }
          if (event.type === "turn.terminal" && event.providerTurnId === turn1Id) {
            failedTerminal = event;
            assert.equal(event.status, "failed");
            assert.equal(event.failure?.code, "502");
            break;
          }
        }
        assert.isFalse(
          retryItems.some(([title]) => title === "Provider recovered"),
          "failed root retry must keep retry metadata instead of falsely reporting recovery",
        );
        assert.isDefined(
          failedTerminal?.status === "failed" ? failedTerminal.retry : undefined,
          "failed root retry terminal event must retain retry metadata after child elicitation",
        );
        return;
      }
      if (isExistingBgRetryMode) {
        // Retry ends its prompt with a pending reply while cmd-bg-retry is still running.
        yield* Deferred.succeed(retryPromptGate, { stopReason: "end_turn" });
        yield* Deferred.await(promptSettledWithBg);
        if (isTimedOutBgRetryBaseline) {
          // Timed-out retry baseline must not report recovery on deferred settlement or final completion.
          const bufferedWhileDeferred = yield* Queue.takeAll(events);
          assert.isFalse(
            bufferedWhileDeferred.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "error" &&
                event.turnItem.title === "Provider recovered",
            ),
            "timed-out automatic retry baseline must not report recovery while deferred",
          );
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "cmd-bg-retry",
              status: "completed",
            },
          });
          yield* TestClock.adjust("2 minutes");
          const retryItems: Array<readonly [string | null, string]> = [];
          for (const event of bufferedWhileDeferred) {
            if (
              event.type === "turn_item.updated" &&
              event.turnItem.type === "error" &&
              event.turnItem.retry !== undefined
            ) {
              retryItems.push([event.turnItem.title, event.turnItem.status]);
            }
          }
          while (true) {
            const event = yield* Queue.take(events);
            if (
              event.type === "turn_item.updated" &&
              event.turnItem.type === "error" &&
              event.turnItem.retry !== undefined
            ) {
              retryItems.push([event.turnItem.title, event.turnItem.status]);
            }
            if (event.type === "turn.terminal" && event.providerTurnId === turn1Id) {
              assert.equal(event.status, "completed");
              break;
            }
          }
          assert.deepEqual(retryItems, [
            ["Provider retry", "running"],
            ["Provider retry stopped", "cancelled"],
          ]);
          return;
        }
        if (isInconclusivePromptCheck) {
          // Retry prompt settled while the session log read returned undefined (e.g. SQLITE_BUSY).
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "cmd-bg-retry",
              status: "completed",
            },
          });
        } else if (mode === "existing background command with pending retry reply") {
          // Background command finishes, deferred retry reply streams 404 and fails.
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "cmd-bg-retry",
              status: "completed",
            },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "404 error message" },
            },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "usage_update", size: 100, used: 10 },
          });
        } else {
          // Deferred retry reply ends with usage_update while cmd-bg-retry is still running.
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: isDeferredRetry502Mode ? "502 Bad Gateway" : "404 error message",
              },
            },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "usage_update", size: 100, used: 10 },
          });
          yield* Deferred.await(usageCheckEntered);
          if (
            mode ===
            "existing background command when reasoning arrives during deferred retry 502 check"
          ) {
            // Reasoning arrives while the usage_update 502 check is still in flight; it must not clear retry metadata.
            yield* sessionUpdateHandler!({
              sessionId: "mock-session-1",
              update: {
                sessionUpdate: "agent_thought_chunk",
                content: { type: "text", text: "Checking background task" },
              },
            });
            yield* Deferred.succeed(usageCheckRelease, undefined);
            yield* TestClock.adjust("50 millis");
            bgStepAppended = true;
          } else if (isOverlappingUsageCheckMode) {
            // A second usage_update check completes cleanly while the first 502 check is still pending.
            yield* sessionUpdateHandler!({
              sessionId: "mock-session-1",
              update: {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "Follow-up reply" },
              },
            });
            yield* sessionUpdateHandler!({
              sessionId: "mock-session-1",
              update: { sessionUpdate: "usage_update", size: 100, used: 20 },
            });
            yield* TestClock.adjust("50 millis");
            yield* Deferred.succeed(usageCheckRelease, undefined);
            yield* TestClock.adjust("50 millis");
            bgStepAppended = true;
          } else if (
            mode === "existing background command when deferred retry usage_update check times out"
          ) {
            yield* TestClock.adjust("6 seconds");
          } else {
            // Let the usage_update check record the observed 502 before cmd-bg-retry advances the log.
            yield* TestClock.adjust("50 millis");
            bgStepAppended = true;
          }
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "cmd-bg-retry",
              status: "completed",
            },
          });
        }
        yield* TestClock.adjust(
          mode === "existing background command with pending retry reply"
            ? "3 seconds"
            : "2 minutes",
        );
        const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        let terminal: Extract<
          ProviderAdapter.ProviderAdapterV2Event,
          { type: "turn.terminal" }
        > | null = null;
        while (true) {
          const event = yield* Queue.take(events);
          seen.push(event);
          if (event.type === "turn.terminal" && event.providerTurnId === turn1Id) {
            terminal = event;
            break;
          }
        }
        if (terminal === null || terminal.status !== "failed") {
          return assert.fail("expected failed turn.terminal");
        }
        assert.equal(terminal.failure.code, isDeferredRetry502Mode ? "502" : "NOT_FOUND");
        assert.equal(terminal.retry?.attempt, 1);
        assert.isFalse(
          seen.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "error" &&
              event.turnItem.title === "Provider recovered",
          ),
          "existing background work with a pending retry reply must not report recovery prematurely",
        );
        return;
      }

      if (isLateErrorChunkRetry) {
        // Late error chunk from the failed prompt arrives after retry admission, closed by usage_update.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "404" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 10 },
        });
        if (isUserSteerAfterLateErrorChunk) {
          // User steers after the late 404 + usage_update, before the retry's recovered answer arrives.
          yield* runtime.steerTurn({
            threadId,
            runId: RunId.make(`run:${threadId}:1`),
            providerThread,
            providerTurnId: turn1Id,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-steer-after-tentative-404"),
              text: "Follow up on the recovered answer",
              attachments: [],
            },
          });
        }
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Recovered answer" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 20 },
        });
        yield* Deferred.succeed(retryPromptGate, { stopReason: "end_turn" });
        if (isUserSteerAfterLateErrorChunk) {
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Steer answer" },
            },
          });
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "usage_update", size: 100, used: 30 },
          });
          yield* Deferred.succeed(userSteerPromptGate, { stopReason: "end_turn" });
        }
        const seen: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        while (true) {
          const event = yield* Queue.take(events);
          seen.push(event);
          if (event.type === "turn.terminal" && event.providerTurnId === turn1Id) {
            assert.equal(event.status, "completed");
            break;
          }
        }
        const finalAssistant = seen.findLast(
          (event) => event.type === "message.updated" && event.message.role === "assistant",
        );
        assert.equal(
          finalAssistant?.type === "message.updated" ? finalAssistant.message.text : null,
          isUserSteerAfterLateErrorChunk ? "Steer answer" : "Recovered answer",
          "automatic retry answer must not merge with a late error chunk from the failed prompt",
        );
        assert.isFalse(
          seen.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.type === "assistant_message" &&
              (event.turnItem.text.includes("old ") || event.turnItem.text.includes("404")) &&
              event.turnItem.phase === "final_answer",
          ),
          "late error chunks from failed prompt must not be promoted to final_answer",
        );
        if (isUserSteerAfterLateErrorChunk) {
          assert.isTrue(
            seen.some(
              (event) =>
                event.type === "turn_item.updated" &&
                event.turnItem.type === "assistant_message" &&
                event.turnItem.text === "Recovered answer" &&
                event.turnItem.phase === "final_answer",
            ),
            "legitimate recovered retry answer before user steer must still be promoted to final_answer",
          );
        }
        const completedAssistantItems = seen.flatMap((event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.type === "assistant_message" &&
          event.turnItem.status === "completed"
            ? [event.turnItem]
            : [],
        );
        const errorItem = completedAssistantItems.find((item) => item.text.includes("404"));
        const recoveredItem = completedAssistantItems.find(
          (item) => item.text === "Recovered answer",
        );
        assert.isDefined(recoveredItem, "recovered retry answer must emit its own completed item");
        assert.isDefined(errorItem, "late error chunk must be closed into its own item");
        assert.notEqual(
          recoveredItem?.id,
          errorItem?.id,
          "recovered retry answer must be distinct from the late error chunk item",
        );
        return;
      }

      if (isImmediateInconclusiveRetry) {
        yield* Deferred.succeed(retryPromptGate, { stopReason: "end_turn" });
        const retryItems: Array<readonly [string | null, string]> = [];
        while (true) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "error" &&
            event.turnItem.retry !== undefined
          ) {
            retryItems.push([event.turnItem.title, event.turnItem.status]);
          }
          if (event.type === "turn.terminal" && event.providerTurnId === turn1Id) {
            assert.equal(event.status, "completed");
            break;
          }
        }
        assert.deepEqual(retryItems, [
          ["Provider retry", "running"],
          ["Provider retry stopped", "cancelled"],
        ]);
        return;
      }

      if (mode === "elicitation form question") {
        // Retry immediately asks a form question with no preceding tool call or reasoning.
        const questionFiber = yield* elicitationHandler!(
          {
            sessionId: "mock-session-1",
            mode: "form",
            message: "Which target should I use?",
            requestedSchema: {
              type: "object",
              properties: {
                target: {
                  type: "string",
                  title: "Target",
                  enum: ["staging", "production"],
                },
              },
              required: ["target"],
            },
          },
          { requestId: "req-retry-elicit", method: "elicitation/create" },
        ).pipe(Effect.forkScoped);

        const retryItems: Array<readonly [string | null, string]> = [];
        let pendingQuestion:
          | Extract<
              ProviderAdapter.ProviderAdapterV2Event,
              { type: "runtime_request.updated" }
            >["runtimeRequest"]
          | null = null;
        while (
          pendingQuestion === null ||
          !retryItems.some(([, status]) => status === "completed")
        ) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "error" &&
            event.turnItem.retry !== undefined
          ) {
            retryItems.push([event.turnItem.title, event.turnItem.status]);
          }
          if (
            event.type === "runtime_request.updated" &&
            event.runtimeRequest.kind === "user_input" &&
            event.runtimeRequest.status === "pending"
          ) {
            pendingQuestion = event.runtimeRequest;
          }
        }
        assert.deepEqual(retryItems, [
          ["Provider retry", "running"],
          ["Provider recovered", "completed"],
        ]);
        yield* TestClock.adjust("31 minutes");
        const answerFiber = yield* runtime
          .respondToRuntimeRequest({
            requestId: pendingQuestion.id,
            answers: { target: "staging" },
          })
          .pipe(Effect.forkScoped);
        yield* Fiber.join(questionFiber);
        yield* capturedRuntimeInput!.onOutgoingResponse!("req-retry-elicit");
        yield* Fiber.join(answerFiber);
        yield* Deferred.succeed(retryPromptGate, { stopReason: "end_turn" });
        while (true) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === turn1Id) {
            assert.equal(event.status, "completed");
            break;
          }
        }
        return;
      }

      // Retry starts a 1-hour outliving schedule and ends its prompt cleanly.
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "schedule-retry-1",
          title: "Run schedule",
          kind: "other",
          status: "in_progress",
        },
      });
      yield* Deferred.succeed(retryPromptGate, { stopReason: "end_turn" });
      yield* Deferred.await(promptSettledWithBg);

      // Retry item must already be marked completed ("Provider recovered") before waiting an hour.
      const retryItems: Array<readonly [string | null, string]> = [];
      while (true) {
        const event = yield* Queue.take(events);
        if (
          event.type === "turn_item.updated" &&
          event.turnItem.type === "error" &&
          event.turnItem.retry !== undefined
        ) {
          retryItems.push([event.turnItem.title, event.turnItem.status]);
          if (event.turnItem.status === "completed") break;
        }
      }
      assert.deepEqual(retryItems, [
        ["Provider retry", "running"],
        ["Provider recovered", "completed"],
      ]);

      // Advancing 31 minutes and completing the schedule finishes the turn cleanly.
      yield* TestClock.adjust("31 minutes");
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "schedule-retry-1",
          status: "completed",
        },
      });
      yield* TestClock.adjust("3 seconds");
      while (true) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === turn1Id) {
          assert.equal(event.status, "completed");
          break;
        }
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    "second background command finishes after 502",
    "both background commands finish before 502 and reply 2 advances the log",
    "stale finalizer records 502 before timer rearm and replacement reads completed",
    "replacement finalizer waits for older stale finalizer returning 502",
    "failure written while final hasPendingReply probe returns false",
    "failure written while immediate hasPendingReply probe returns false",
    "stalled final hasPendingReply probe times out cleanly",
    "consistently stalled hasPendingReply probe shares single 5s budget",
  ] as const)("preserves a deferred wake failure on an ordinary turn (%s)", (mode) =>
    Effect.gen(function* () {
      const isStaleFinalizerMode =
        mode === "stale finalizer records 502 before timer rearm and replacement reads completed";
      const isReverseStaleFinalizerMode =
        mode === "replacement finalizer waits for older stale finalizer returning 502";
      const isImmediateProbeMode =
        mode === "failure written while immediate hasPendingReply probe returns false";
      const isFinalProbeMode =
        mode === "failure written while final hasPendingReply probe returns false";
      const isStalledProbeMode = mode === "stalled final hasPendingReply probe times out cleanly";
      const isConsistentlyStalledProbeMode =
        mode === "consistently stalled hasPendingReply probe shares single 5s budget";
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const promptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const promptSettledWithBg = yield* Deferred.make<void>();
      const usageCheckEntered = yield* Deferred.make<void>();
      const staleCheckRelease = yield* Deferred.make<void>();
      const stalledProbeEntered = yield* Deferred.make<void>();
      let checks = 0;
      let probeCalls = 0;
      let promptCalls = 0;
      let secondCommandAppended = false;
      let probeWroteFailure = false;
      let stalledProbeStarted = false;
      let checksAfterStalledProbe = 0;
      let turn1Terminal = false;
      const badGateway = {
        class: "provider_error",
        code: "502",
        message: "Bad Gateway",
        retryable: true,
      } as const;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          deferFinalizeForBackgroundWork: true,
          replyEndsWithUsageUpdate: !isStaleFinalizerMode && !isReverseStaleFinalizerMode,
          toolOutlivesPrompt: (tool) =>
            tool.toolCallId === "cmd-bg-1" || tool.toolCallId === "cmd-bg-2",
          ...(isFinalProbeMode || isImmediateProbeMode
            ? {
                hasPendingReply: () =>
                  Effect.sync(() => {
                    if (isImmediateProbeMode || checks >= 2) {
                      probeWroteFailure = true;
                    }
                    return false;
                  }),
              }
            : isStalledProbeMode || isConsistentlyStalledProbeMode
              ? {
                  hasPendingReply: () => {
                    probeCalls += 1;
                    const shouldStall = isConsistentlyStalledProbeMode
                      ? !turn1Terminal
                      : probeCalls === 2;
                    if (shouldStall) {
                      stalledProbeStarted = true;
                    }
                    return shouldStall
                      ? Deferred.succeed(stalledProbeEntered, undefined).pipe(
                          Effect.andThen(Effect.never),
                        )
                      : Effect.succeed(false);
                  },
                }
              : {}),
          watchPromptOutcome: () =>
            Effect.succeed(() => {
              checks += 1;
              if (isStalledProbeMode) {
                return Effect.succeed("completed" as const);
              }
              if (isConsistentlyStalledProbeMode) {
                if (stalledProbeStarted && !turn1Terminal) {
                  checksAfterStalledProbe += 1;
                  return Effect.succeed({
                    failure: badGateway,
                    threadDisposition: "reusable" as const,
                  } as const);
                }
                return Effect.succeed("completed" as const);
              }
              if (isFinalProbeMode || isImmediateProbeMode) {
                return Effect.succeed(
                  probeWroteFailure
                    ? ({
                        failure: badGateway,
                        threadDisposition: "reusable" as const,
                      } as const)
                    : ("completed" as const),
                );
              }
              if (checks === 1) return Effect.succeed("completed" as const);
              if (checks === 2) {
                const failureResult = {
                  failure: badGateway,
                  threadDisposition: "reusable" as const,
                } as const;
                if (isStaleFinalizerMode || isReverseStaleFinalizerMode) {
                  return Deferred.succeed(usageCheckEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(staleCheckRelease)),
                    Effect.as(failureResult),
                  );
                }
                return Deferred.succeed(usageCheckEntered, undefined).pipe(
                  Effect.as(failureResult),
                );
              }
              return Effect.succeed(
                secondCommandAppended
                  ? ("completed" as const)
                  : ({
                      failure: badGateway,
                      threadDisposition: "reusable" as const,
                    } as const),
              );
            }),
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: (_payload, promptOptions) =>
                Effect.gen(function* () {
                  promptCalls += 1;
                  if (promptOptions?.dispatched !== undefined) {
                    yield* Deferred.succeed(promptOptions.dispatched, undefined);
                  }
                  if (promptCalls === 1) {
                    return yield* Deferred.await(promptGate);
                  }
                  return { stopReason: "end_turn" as const };
                }),
            }),
          }),
        },
        selfInvocation,
        testHooks: {
          afterPromptSettledWithBackgroundWork: () =>
            Deferred.succeed(promptSettledWithBg, undefined).pipe(Effect.asVoid),
        },
      });
      const threadId = ThreadId.make(`thread-acp-two-bg-deferred-502-${mode.replaceAll(" ", "-")}`);
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          `provider-session-two-bg-deferred-502-${mode.replaceAll(" ", "-")}`,
        ),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        }),
      );
      if (!isImmediateProbeMode) {
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "cmd-bg-1",
            title: "First background command",
            kind: "execute",
            status: "in_progress",
          },
        });
      }
      if (
        !isFinalProbeMode &&
        !isImmediateProbeMode &&
        !isStaleFinalizerMode &&
        !isReverseStaleFinalizerMode &&
        !isStalledProbeMode &&
        !isConsistentlyStalledProbeMode
      ) {
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "cmd-bg-2",
            title: "Second background command",
            kind: "execute",
            status: "in_progress",
          },
        });
      }
      yield* Deferred.succeed(promptGate, { stopReason: "end_turn" });
      if (!isImmediateProbeMode) {
        yield* Deferred.await(promptSettledWithBg);
      }

      if (isImmediateProbeMode) {
        // Immediate followPrompt completion rechecks after hasPendingReply returns false.
      } else if (isStaleFinalizerMode || isReverseStaleFinalizerMode) {
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-bg-1",
            status: "completed",
          },
        });
        // First deferred finalizer starts its check and pauses.
        yield* TestClock.adjust("3 seconds");
        yield* Deferred.await(usageCheckEntered);
        // New output rearms the timer, making the first finalizer's generation stale.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Second reply" },
          },
        });
        if (isReverseStaleFinalizerMode) {
          // Replacement finalizer fires while the older check is still pending (within its 5s timeout);
          // replacement must wait for the older check instead of committing completed early.
          secondCommandAppended = true;
          yield* TestClock.adjust("3 seconds");
          yield* Deferred.succeed(staleCheckRelease, undefined);
        } else {
          // First finalizer finishes with 502, persists it, and exits stale; replacement reads completed.
          yield* Deferred.succeed(staleCheckRelease, undefined);
          yield* TestClock.adjust("50 millis");
          secondCommandAppended = true;
          yield* TestClock.adjust("3 seconds");
        }
      } else if (isFinalProbeMode || isStalledProbeMode || isConsistentlyStalledProbeMode) {
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-bg-1",
            status: "completed",
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Reply 1" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 10 },
        });
        yield* TestClock.adjust("3 seconds");
        if (isStalledProbeMode || isConsistentlyStalledProbeMode) {
          yield* Deferred.await(stalledProbeEntered);
          yield* TestClock.adjust("5 seconds");
          if (isConsistentlyStalledProbeMode) {
            assert.equal(
              probeCalls,
              1,
              "consistently stalled hasPendingReply must share one 5s budget instead of probing twice",
            );
            assert.equal(
              checksAfterStalledProbe,
              1,
              "stalled hasPendingReply probe must reserve budget for a final outcome read after the probe starts",
            );
          }
        }
      } else if (
        mode === "both background commands finish before 502 and reply 2 advances the log"
      ) {
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-bg-1",
            status: "completed",
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-bg-2",
            status: "completed",
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "502 Bad Gateway" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 10 },
        });
        yield* Deferred.await(usageCheckEntered);
        yield* TestClock.adjust("50 millis");
        // Reply 2 advances the log before the 3-second debounce fires.
        secondCommandAppended = true;
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Second reply" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 20 },
        });
        yield* TestClock.adjust("3 seconds");
      } else {
        // First command finishes and its ordinary deferred wake hits 502 + usage_update while cmd-bg-2 stays active.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-bg-1",
            status: "completed",
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "502 Bad Gateway" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "usage_update", size: 100, used: 10 },
        });
        yield* Deferred.await(usageCheckEntered);
        yield* TestClock.adjust("50 millis");

        // Second command then finishes and appends a successful tool step after the 502.
        secondCommandAppended = true;
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-bg-2",
            status: "completed",
          },
        });
        yield* TestClock.adjust("2 minutes");
      }

      const turn1Id = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      while (true) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === turn1Id) {
          turn1Terminal = true;
          if (isStalledProbeMode) {
            assert.equal(event.status, "completed");
          } else {
            assert.equal(event.status, "failed");
            assert.equal(event.failure?.code, "502");
          }
          break;
        }
      }
      if (isStalledProbeMode || isConsistentlyStalledProbeMode) {
        // Session must remain usable after a stalled pending-reply probe times out.
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 2,
          }),
        );
        const turn2Id = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        });
        while (true) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === turn2Id) {
            assert.equal(event.status, "completed");
            break;
          }
        }
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    "stalled reads bounded by shared 3s budget",
    "caller interrupt mid-finalize never strands session",
    "stalled executedModel never strands session on caller interrupt",
    "stalled steer baseline watcher times out and never blocks Stop",
    "continuous usage_update checks bound steer admission and never block Stop",
    "stalled prior steer outcome check reserves budget for replacement watcher",
    "timed-out steer watcher retains failure-only prior watcher fallback",
    "timed-out steer fallback preserves watchdog retired semantics",
    "stalled settlement reads share 5s deadline before soft interrupt",
    "hidden failure and terminal child transcript drain share 5s settlement deadline",
  ] as const)("bounds stalled soft-interrupt outcome checks (%s)", (mode) =>
    Effect.gen(function* () {
      const isStalledExecutedModelMode =
        mode === "stalled executedModel never strands session on caller interrupt";
      const isStalledSteerWatcherMode =
        mode === "stalled steer baseline watcher times out and never blocks Stop";
      const isContinuousSteerUsageStormMode =
        mode === "continuous usage_update checks bound steer admission and never block Stop";
      const isStalledPriorSteerCheckMode =
        mode === "stalled prior steer outcome check reserves budget for replacement watcher";
      const isTimedOutSteerWatcherFallbackMode =
        mode === "timed-out steer watcher retains failure-only prior watcher fallback";
      const isTimedOutSteerWatchdogMode =
        mode === "timed-out steer fallback preserves watchdog retired semantics";
      const isStalledSettlementSharedBudgetMode =
        mode === "stalled settlement reads share 5s deadline before soft interrupt";
      const isStalledFailureAndChildDrainBudgetMode =
        mode === "hidden failure and terminal child transcript drain share 5s settlement deadline";
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const prompt1Gate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const promptSettledWithBg = yield* Deferred.make<void>();
      const precheckEntered = yield* Deferred.make<void>();
      const watchEntered = yield* Deferred.make<void>();
      const retryPromptDispatched = yield* Deferred.make<void>();
      const steerPromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      let promptCalls = 0;
      const promptTexts: Array<string> = [];
      let check1Calls = 0;
      let steerWatchCalls = 0;
      let childTranscriptReads = 0;
      let inSoftInterruptFinalize = false;
      let steerPromptStarted = false;
      let sawProgressOnSteer = false;
      let sawRetiredOnWatchdog = false;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          enablePostSettleContinuation: true,
          deferFinalizeForBackgroundWork: true,
          replyEndsWithUsageUpdate: isContinuousSteerUsageStormMode,
          preserveRuntimeOnSettledInterrupt: true,
          ...(isTimedOutSteerWatchdogMode ? { promptInactivityTimeout: "1 minute" } : {}),
          ...(isStalledSettlementSharedBudgetMode
            ? {
                hasPendingReply: () => Effect.sleep("2 seconds").pipe(Effect.as(false)),
                executedModel: () => Effect.never,
              }
            : {}),
          ...(isStalledFailureAndChildDrainBudgetMode
            ? {
                executedModel: () => Effect.never,
                subagentsIdleOnTurnCompletion: true,
                readSubagentTranscript: () => {
                  childTranscriptReads += 1;
                  if (childTranscriptReads === 1) {
                    return Effect.succeed({
                      entries: [
                        {
                          kind: "reasoning" as const,
                          itemId: "child-reason-open",
                          text: "Inspecting logs...",
                          status: "running" as const,
                        },
                        {
                          kind: "tool" as const,
                          itemId: "child-tool-open",
                          toolCall: {
                            toolCallId: "child-tool-open",
                            title: "Child shell",
                            kind: "execute",
                            status: "inProgress" as const,
                            data: {},
                          },
                        },
                      ],
                      model: undefined,
                    });
                  }
                  return Effect.never;
                },
                extractSubagentUpdate: (toolCall) =>
                  toolCall.toolCallId !== "tool-child-budget"
                    ? undefined
                    : {
                        nativeTaskId: "task-child-budget",
                        prompt: "Background worker",
                        title: "Background worker",
                        model: null,
                        status: "running" as const,
                        childSessionId: "child-budget-1",
                        result: null,
                      },
              }
            : {}),
          steersWithPrompt: () =>
            isStalledSteerWatcherMode ||
            isContinuousSteerUsageStormMode ||
            isStalledPriorSteerCheckMode ||
            isTimedOutSteerWatcherFallbackMode ||
            isTimedOutSteerWatchdogMode,
          toolOutlivesPrompt: (tool) => tool.toolCallId === "cmd-stall",
          ...(isStalledExecutedModelMode
            ? {
                executedModel: () =>
                  inSoftInterruptFinalize
                    ? Deferred.succeed(precheckEntered, undefined).pipe(
                        Effect.andThen(Effect.never),
                      )
                    : Effect.succeed("default"),
              }
            : {}),
          watchPromptOutcome: () => {
            if (inSoftInterruptFinalize) {
              if (isStalledExecutedModelMode) {
                return Effect.succeed(() => Effect.succeed("completed" as const));
              }
              if (isStalledPriorSteerCheckMode) {
                steerWatchCalls += 1;
                const watchIndex = steerWatchCalls;
                return Effect.succeed(() =>
                  Effect.succeed(
                    watchIndex === 1
                      ? ({
                          failure: {
                            class: "provider_error",
                            code: "404",
                            message: "Not Found",
                            retryable: true,
                          },
                          threadDisposition: "reusable",
                          resumeWith: "continue",
                          evidenceId: 7,
                        } as const)
                      : ("completed" as const),
                  ),
                );
              }
              if (isContinuousSteerUsageStormMode) {
                steerWatchCalls += 1;
                return Effect.gen(function* () {
                  // Fire a fresh usage_update check during every steer baseline read.
                  yield* sessionUpdateHandler!({
                    sessionId: "mock-session-1",
                    update: {
                      sessionUpdate: "agent_message_chunk",
                      content: { type: "text", text: `storm-${steerWatchCalls}` },
                    },
                  }).pipe(Effect.forkDetach);
                  yield* sessionUpdateHandler!({
                    sessionId: "mock-session-1",
                    update: { sessionUpdate: "usage_update", size: 100, used: steerWatchCalls },
                  }).pipe(Effect.forkDetach);
                  yield* Effect.yieldNow;
                  return () => Effect.succeed("completed" as const);
                });
              }
              return Deferred.succeed(watchEntered, undefined).pipe(Effect.andThen(Effect.never));
            }
            return Effect.succeed((_result, checkOptions) => {
              if (isStalledFailureAndChildDrainBudgetMode && inSoftInterruptFinalize) {
                return Deferred.succeed(precheckEntered, undefined).pipe(
                  Effect.andThen(Effect.sleep("4900 millis")),
                  Effect.as({
                    failure: {
                      class: "provider_error",
                      code: "502",
                      message: "Bad Gateway",
                      retryable: false,
                    },
                    threadDisposition: "broken" as const,
                    evidenceId: 12,
                  }),
                );
              }
              if (isStalledSettlementSharedBudgetMode && inSoftInterruptFinalize) {
                check1Calls += 1;
                if (check1Calls === 1) {
                  return Deferred.succeed(precheckEntered, undefined).pipe(
                    Effect.andThen(Effect.sleep("1500 millis")),
                    Effect.as("completed" as const),
                  );
                }
                return Effect.never;
              }
              if (isTimedOutSteerWatchdogMode && steerPromptStarted) {
                if (checkOptions?.reportProgress === true) {
                  sawProgressOnSteer = true;
                }
                if (checkOptions?.retired === true) {
                  sawRetiredOnWatchdog = true;
                }
                // Return "completed" (as if prior prompt left a DONE planner step) — failureOnly
                // wrapper must still forward retired:true and convert "completed" to undefined.
                return Effect.succeed("completed" as const);
              }
              if (isTimedOutSteerWatcherFallbackMode && steerPromptStarted) {
                if (checkOptions?.reportProgress === true) {
                  sawProgressOnSteer = true;
                }
                return Effect.succeed({
                  failure: {
                    class: "provider_error",
                    code: "502",
                    message: "Bad Gateway",
                    retryable: true,
                  },
                  threadDisposition: "reusable" as const,
                  evidenceId: 8,
                });
              }
              if (isContinuousSteerUsageStormMode && inSoftInterruptFinalize) {
                return Effect.sleep("50 millis").pipe(Effect.as("completed" as const));
              }
              if (
                inSoftInterruptFinalize &&
                !isStalledExecutedModelMode &&
                !isStalledSteerWatcherMode &&
                !isTimedOutSteerWatcherFallbackMode &&
                !isTimedOutSteerWatchdogMode
              ) {
                check1Calls += 1;
                if (mode === "stalled reads bounded by shared 3s budget") {
                  return Deferred.succeed(precheckEntered, undefined).pipe(
                    Effect.andThen(Effect.sleep("1500 millis")),
                    Effect.as("completed" as const),
                  );
                }
                return Deferred.succeed(precheckEntered, undefined).pipe(
                  Effect.andThen(Effect.never),
                );
              }
              return Effect.succeed("completed" as const);
            });
          },
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: (payload, promptOptions) =>
                Effect.gen(function* () {
                  promptCalls += 1;
                  promptTexts.push(
                    payload.prompt
                      .flatMap((block) => (block.type === "text" ? [block.text] : []))
                      .join("\n"),
                  );
                  if (promptCalls === 2) {
                    steerPromptStarted = true;
                  }
                  if (promptOptions?.dispatched !== undefined) {
                    yield* Deferred.succeed(promptOptions.dispatched, undefined);
                  }
                  if (promptCalls === 1) {
                    return yield* Deferred.await(prompt1Gate);
                  }
                  if (isTimedOutSteerWatchdogMode && promptCalls === 2) {
                    return yield* Deferred.await(steerPromptGate);
                  }
                  if (isStalledPriorSteerCheckMode && promptCalls === 3) {
                    yield* Deferred.succeed(retryPromptDispatched, undefined);
                  }
                  return { stopReason: "end_turn" as const };
                }),
            }),
          }),
        },
        selfInvocation,
        continuationRequests: { offer: () => Effect.void },
        testHooks: {
          afterPromptSettledWithBackgroundWork: () =>
            Deferred.succeed(promptSettledWithBg, undefined).pipe(Effect.asVoid),
        },
      });
      const threadId = ThreadId.make(`thread-acp-soft-interrupt-budget-${mode}`);
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(`provider-session-soft-interrupt-${mode}`),
        modelSelection,
        runtimePolicy,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 1,
        }),
      );
      if (!isStalledSettlementSharedBudgetMode && !isStalledFailureAndChildDrainBudgetMode) {
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "cmd-stall",
            title: "Stalled command",
            kind: "execute",
            status: "in_progress",
          },
        });
        yield* Deferred.succeed(prompt1Gate, { stopReason: "end_turn" });
        yield* Deferred.await(promptSettledWithBg);
      }

      const turn1Id = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      inSoftInterruptFinalize = true;
      if (isStalledSteerWatcherMode) {
        // Async steer preparation runs outside runtimeTransitionPermit so Stop completes
        // immediately without waiting for the stalled steer baseline watcher to time out.
        const steerFiber = yield* runtime
          .steerTurn({
            threadId,
            runId: RunId.make(`run:${threadId}:1`),
            providerThread,
            providerTurnId: turn1Id,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-stalled-steer-watcher"),
              text: "Follow up",
              attachments: [],
            },
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(watchEntered);
        inSoftInterruptFinalize = false;
        const stopFiber = yield* runtime
          .interruptTurn({
            providerThread,
            providerTurnId: turn1Id,
          })
          .pipe(Effect.forkScoped);
        yield* Fiber.join(stopFiber);
        yield* TestClock.adjust("5 seconds");
        assert.isTrue(Exit.isFailure(yield* Fiber.await(steerFiber)));
      } else if (isContinuousSteerUsageStormMode) {
        // Continuous usage_update checks during steer preparation must be bounded to <= 3
        // preparation attempts and never starve the steer or a subsequent Stop.
        const steerFiber = yield* runtime
          .steerTurn({
            threadId,
            runId: RunId.make(`run:${threadId}:1`),
            providerThread,
            providerTurnId: turn1Id,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-usage-storm-steer"),
              text: "Follow up under usage storm",
              attachments: [],
            },
          })
          .pipe(Effect.forkScoped);
        yield* TestClock.adjust("500 millis");
        yield* Fiber.join(steerFiber);
        assert.isAtMost(
          steerWatchCalls,
          3,
          "continuous usage_update checks must bound steer preparation attempts",
        );
        inSoftInterruptFinalize = false;
        yield* runtime.interruptTurn({
          providerThread,
          providerTurnId: turn1Id,
        });
      } else if (isStalledPriorSteerCheckMode) {
        // A stalled prior-outcome check must leave reserved budget for watchPromptOutcomeBounded
        // so watcher-only failures on the steered prompt still trigger a resume retry.
        const steerFiber = yield* runtime
          .steerTurn({
            threadId,
            runId: RunId.make(`run:${threadId}:1`),
            providerThread,
            providerTurnId: turn1Id,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-stalled-prior-check-steer"),
              text: "Follow up after slow prior check",
              attachments: [],
            },
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(precheckEntered);
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.join(steerFiber);
        yield* Deferred.await(retryPromptDispatched);
        assert.isAtLeast(
          steerWatchCalls,
          2,
          "steer replacement watcher and automatic retry watcher must both run",
        );
        assert.equal(promptCalls, 3);
        assert.equal(promptTexts[2], "continue");
        inSoftInterruptFinalize = false;
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-stall",
            status: "completed",
          },
        });
        yield* TestClock.adjust("3 seconds");
      } else if (isTimedOutSteerWatchdogMode) {
        const steerFiber = yield* runtime
          .steerTurn({
            threadId,
            runId: RunId.make(`run:${threadId}:1`),
            providerThread,
            providerTurnId: turn1Id,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-timed-out-steer-watchdog"),
              text: "Steer that stalls until inactivity watchdog",
              attachments: [],
            },
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(watchEntered);
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.join(steerFiber);
        // Complete the background tool after steer commits so inactivity watchdog is not paused.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-stall",
            status: "completed",
          },
        });
        // Advance past the 1-minute promptInactivityTimeout so watchdog retires the silent steer.
        yield* TestClock.adjust("2 minutes");
      } else if (isStalledFailureAndChildDrainBudgetMode) {
        // Spawn a running subagent whose transcript follower projects open reasoning and tool
        // entries before stalling on subsequent reads. Consume the full 5s settlement budget in
        // the hidden 502 check; terminalization must finish within 5s AND settle open child entries.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tool-child-budget",
            title: "Background worker",
            kind: "other",
            status: "in_progress",
          },
        });
        let sawOpenReasoning = false;
        let sawOpenTool = false;
        while (!sawOpenReasoning || !sawOpenTool) {
          const event = yield* Queue.take(events);
          if (event.type === "turn_item.updated") {
            if (
              event.turnItem.nativeItemRef?.nativeId?.endsWith(":child-reason-open") === true &&
              event.turnItem.status === "running"
            ) {
              sawOpenReasoning = true;
            }
            if (
              event.turnItem.nativeItemRef?.nativeId?.endsWith(":child-tool-open") === true &&
              event.turnItem.status === "running"
            ) {
              sawOpenTool = true;
            }
          }
        }
        const startMs = yield* Clock.currentTimeMillis;
        yield* Deferred.succeed(prompt1Gate, { stopReason: "end_turn" });
        yield* Deferred.await(precheckEntered);
        yield* TestClock.adjust("5 seconds");
        const terminalEvents: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        while (true) {
          const event = yield* Queue.take(events);
          terminalEvents.push(event);
          if (event.type === "turn.terminal" && event.providerTurnId === turn1Id) {
            assert.equal(event.status, "failed");
            assert.equal(event.failure?.code, "502");
            break;
          }
        }
        const elapsedMs = (yield* Clock.currentTimeMillis) - startMs;
        assert.isAtMost(
          elapsedMs,
          5_000,
          "hidden failure finalization and terminal child transcript drain must share the 5s settlement deadline",
        );
        assert.isTrue(
          terminalEvents.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId?.endsWith(":child-reason-open") === true &&
              event.turnItem.status === "completed",
          ),
          "exhausted settlement budget must still close open child reasoning entries",
        );
        assert.isTrue(
          terminalEvents.some(
            (event) =>
              event.type === "turn_item.updated" &&
              event.turnItem.nativeItemRef?.nativeId?.endsWith(":child-tool-open") === true &&
              event.turnItem.status === "interrupted",
          ),
          "exhausted settlement budget must still interrupt open child tool entries",
        );
        return;
      } else if (isStalledSettlementSharedBudgetMode) {
        // Trigger normal prompt settlement with stalled outcome read (1.5s), hasPendingReply (2s),
        // post-probe outcome read (never), and executedModel (never), while Stop arrives at t=0.
        const startMs = yield* Clock.currentTimeMillis;
        yield* Deferred.succeed(prompt1Gate, { stopReason: "end_turn" });
        yield* Deferred.await(precheckEntered);
        const interruptFiber = yield* runtime
          .interruptTurn({
            providerThread,
            providerTurnId: turn1Id,
          })
          .pipe(Effect.forkScoped);
        yield* TestClock.adjust("8 seconds");
        yield* Fiber.join(interruptFiber);
        const elapsedMs = (yield* Clock.currentTimeMillis) - startMs;
        assert.isAtMost(
          elapsedMs,
          8_000,
          "sequential settlement reads must share a single 5s deadline before soft interrupt",
        );
        return;
      } else if (isTimedOutSteerWatcherFallbackMode) {
        // When replacement baseline capture itself times out on a user steer, retain a
        // failure-only view of the prior watcher rather than clearing outcome checks.
        const steerFiber = yield* runtime
          .steerTurn({
            threadId,
            runId: RunId.make(`run:${threadId}:1`),
            providerThread,
            providerTurnId: turn1Id,
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make("msg-timed-out-steer-fallback"),
              text: "Follow up with timed-out replacement watcher",
              attachments: [],
            },
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(watchEntered);
        yield* TestClock.adjust("5 seconds");
        yield* Fiber.join(steerFiber);
      } else {
        const interruptFiber = yield* runtime
          .interruptTurn({
            providerThread,
            providerTurnId: turn1Id,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(precheckEntered);
        yield* Effect.yieldNow;
        if (
          mode === "caller interrupt mid-finalize never strands session" ||
          isStalledExecutedModelMode
        ) {
          // Simulate caller timeout cancelling interruptTurn mid-finalize.
          yield* Fiber.interrupt(interruptFiber);
        } else {
          // Precheck consumes 1.5s, then stalled watchPromptOutcome times out at the shared 3s cap.
          yield* TestClock.adjust("1500 millis");
          yield* Deferred.await(watchEntered);
          yield* TestClock.adjust("1500 millis");
          yield* Fiber.join(interruptFiber);
        }
        if (!isStalledExecutedModelMode) {
          assert.equal(check1Calls, 1);
        }
      }
      while (true) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === turn1Id) {
          if (isStalledPriorSteerCheckMode) {
            assert.equal(event.status, "completed");
          } else if (isTimedOutSteerWatcherFallbackMode) {
            assert.equal(event.status, "failed");
            assert.equal(event.failure?.code, "502");
            assert.isFalse(sawProgressOnSteer);
          } else if (isTimedOutSteerWatchdogMode) {
            assert.equal(event.status, "failed");
            assert.isTrue(sawRetiredOnWatchdog, "failureOnly wrapper must forward retired: true");
            assert.isFalse(sawProgressOnSteer);
          } else {
            assert.equal(event.status, "interrupted");
          }
          break;
        }
      }
      inSoftInterruptFinalize = false;
      steerPromptStarted = false;

      // The session must remain usable and accept Turn 2 cleanly.
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 2,
        }),
      );
      const turn2Id = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
      });
      while (true) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === turn2Id) {
          assert.equal(event.status, "completed");
          break;
        }
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "rejects dispatching a preserved continuation once broken-session finalization requires restart",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const continuationOffers: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        const executedModelEntered = yield* Deferred.make<void>();
        const executedModelRelease = yield* Deferred.make<void>();
        let watchCalls = 0;
        let executedModelCalls = 0;
        const poisoned = {
          class: "provider_error",
          code: "INVALID_ARGUMENT",
          message: "Session history is broken.",
          retryable: true,
        } as const;
        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            enablePostSettleContinuation: true,
            deferFinalizeForBackgroundWork: true,
            executedModel: () => {
              executedModelCalls += 1;
              return executedModelCalls === 2
                ? Deferred.succeed(executedModelEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(executedModelRelease)),
                    Effect.as(undefined),
                  )
                : Effect.undefined;
            },
            watchPromptOutcome: () => {
              const id = ++watchCalls;
              return Effect.succeed(() =>
                Effect.succeed(
                  id === 2
                    ? ({ failure: poisoned, threadDisposition: "broken" } as const)
                    : ("completed" as const),
                ),
              );
            },
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: () => Effect.succeed({ stopReason: "end_turn" as const }),
              }),
            }),
          },
          selfInvocation,
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationOffers.push(request);
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-dispatch-rejected-on-restart");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-dispatch-rejected-on-restart",
          ),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const awaitTerminal = (ordinal: number) =>
          Effect.gen(function* () {
            const turnId = idAllocator.derive.providerTurn({
              driver: ACP_TEST_DRIVER,
              nativeTurnId: acpScopedNativeId(instanceId, `mock-session-1:turn:${ordinal}`),
            });
            while (true) {
              const event = yield* Queue.take(events);
              if (event.type === "turn.terminal" && event.providerTurnId === turnId) {
                return event;
              }
            }
          });

        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 1,
          }),
        );
        assert.equal((yield* awaitTerminal(1)).status, "completed");

        // Buffer a wake offer, then start Turn 2 (preserving the offer) which fails as broken and
        // pauses inside executedModel after runtimeRestartRequired is set.
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Queued wake" },
          },
        });
        assert.lengthOf(continuationOffers, 1);

        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 2,
          }),
        );
        yield* Deferred.await(executedModelEntered);

        const dispatched = yield* continuationOffers[0]!.dispatchIfCurrent!(Effect.void);
        assert.isTrue(
          Option.isNone(dispatched),
          "preserved continuation must not dispatch once restart becomes mandatory",
        );

        yield* Deferred.succeed(executedModelRelease, undefined);
        const turn2Terminal = yield* awaitTerminal(2);
        assert.equal(turn2Terminal.status, "failed");
        assert.equal(turn2Terminal.threadDisposition, "broken");
      }).pipe(Effect.provide(layerTest)),
  );
  it.live("durably poisons start and resume when required hard teardown is unavailable", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
            protocolEvents,
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-missing-hard-teardown");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-missing-hard-teardown"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
        )
        .pipe(Effect.forkScoped);
      yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
        ),
        Stream.runHead,
      );
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      const interruptExit = yield* runtime
        .interruptTurn({ providerThread, providerTurnId, requestRuntimeRestart: true })
        .pipe(Effect.exit);
      if (Exit.isSuccess(interruptExit)) assert.fail("missing hard teardown must fail interrupt");
      assert.include(Cause.pretty(interruptExit.cause), "session is poisoned");

      const startExit = yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 2 }),
        )
        .pipe(Effect.exit);
      if (Exit.isSuccess(startExit)) assert.fail("poisoned session must reject startTurn");
      assert.include(Cause.pretty(startExit.cause), "session is poisoned");
      const resumeExit = yield* runtime
        .resumeThread({ providerThread, modelSelection, runtimePolicy })
        .pipe(Effect.exit);
      if (Exit.isSuccess(resumeExit)) assert.fail("poisoned session must reject resumeThread");
      assert.include(Cause.pretty(resumeExit.cause), "session is poisoned");
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("holds concurrent startTurn behind successful hard teardown and reloads once", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const teardownStarted = yield* Deferred.make<void>();
      const releaseTeardown = yield* Deferred.make<void>();
      let runtimeOrdinalSeen = 0;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          interruptPromptOnCancel: true,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            ownDetachedProcessGroup: true,
            processGroupPlatform: "win32",
            windowsProcessTreeTerminator: () =>
              Deferred.succeed(teardownStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseTeardown)),
              ),
            environment: (runtimeOrdinal) => {
              runtimeOrdinalSeen = runtimeOrdinal;
              return runtimeOrdinal === 1 ? { T3_ACP_HANG_PROMPT_FOREVER: "1" } : {};
            },
            protocolEvents,
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-concurrent-hard-teardown");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-concurrent-hard-teardown"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
        )
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      yield* pollProtocolMethods(protocolEvents);
      const interruptFiber = yield* runtime
        .interruptTurn({ providerThread, providerTurnId, requestRuntimeRestart: true })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(teardownStarted);
      const startFiber = yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 2 }),
        )
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      yield* Effect.yieldNow;
      assert.isUndefined(startFiber.pollUnsafe());
      assert.equal(runtimeOrdinalSeen, 1);
      const methodsDuringTeardown = yield* pollProtocolMethods(protocolEvents);
      assert.notInclude(methodsDuringTeardown, "session/resume");
      assert.notInclude(methodsDuringTeardown, "session/prompt");

      yield* Deferred.succeed(releaseTeardown, undefined);
      yield* Fiber.join(interruptFiber);
      yield* Fiber.join(startFiber);
      assert.equal(runtimeOrdinalSeen, 2);
      const replacementMethods = yield* pollProtocolMethods(protocolEvents);
      assert.equal(replacementMethods.filter((method) => method === "session/resume").length, 1);
      if (!replacementMethods.includes("session/prompt")) {
        yield* Stream.fromQueue(protocolEvents).pipe(
          Stream.filter(
            (event) =>
              event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
          ),
          Stream.runHead,
        );
      }
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("lets a caller abandon Stop while hard teardown stalls, and finishes the teardown", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const teardownStarted = yield* Deferred.make<void>();
      const releaseTeardown = yield* Deferred.make<void>();
      let runtimeOrdinalSeen = 0;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          interruptPromptOnCancel: true,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            ownDetachedProcessGroup: true,
            processGroupPlatform: "win32",
            windowsProcessTreeTerminator: () =>
              Deferred.succeed(teardownStarted, undefined).pipe(
                Effect.andThen(Deferred.await(releaseTeardown)),
              ),
            environment: (runtimeOrdinal) => {
              runtimeOrdinalSeen = runtimeOrdinal;
              return runtimeOrdinal === 1 ? { T3_ACP_HANG_PROMPT_FOREVER: "1" } : {};
            },
            protocolEvents,
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-abandoned-hard-teardown");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-abandoned-hard-teardown"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 1 }),
        )
        .pipe(Effect.forkScoped);
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      yield* pollProtocolMethods(protocolEvents);
      const interruptFiber = yield* runtime
        .interruptTurn({ providerThread, providerTurnId, requestRuntimeRestart: true })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(teardownStarted);

      // The session manager's Stop timeout interrupts this call; it must not wait for teardown.
      yield* Fiber.interrupt(interruptFiber);

      const startFiber = yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 2 }),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.succeed(releaseTeardown, undefined);
      yield* Fiber.join(startFiber);
      assert.equal(runtimeOrdinalSeen, 2);
      const replacementMethods = yield* pollProtocolMethods(protocolEvents);
      assert.equal(replacementMethods.filter((method) => method === "session/resume").length, 1);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "direct Stop on a deferred subagent hold terminalizes the subagent and does not carry it forward",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const instanceId = ProviderInstanceId.make("acp-test");
        let subagentPhase: "spawn" | "complete" = "spawn";
        const promptSettled = yield* Deferred.make<void>();
        const adapter = yield* makeAcpAdapterV2({
          testHooks: {
            afterPromptSettledWithBackgroundWork: () =>
              Deferred.succeed(promptSettled, undefined).pipe(Effect.asVoid),
          },
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            deferFinalizeForBackgroundWork: true,
            restartRuntimeAfterInterrupt: true,
            extractSubagentUpdate: (toolCall) =>
              toolCall.toolCallId !== "tool-call-generic-1"
                ? undefined
                : subagentPhase === "spawn"
                  ? {
                      nativeTaskId: "task-generic-1",
                      prompt: "background subagent",
                      title: "background subagent",
                      model: null,
                      status: "running",
                      childSessionId: null,
                      result: null,
                    }
                  : {
                      nativeTaskId: "task-generic-1",
                      prompt: "",
                      title: null,
                      model: null,
                      status: "completed",
                      childSessionId: null,
                      result: "SUB_DONE",
                    },
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
            }),
          },
          selfInvocation,
        });
        const threadId = ThreadId.make("thread-acp-direct-stop-subagent-hold");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-direct-stop-subagent-hold",
          ),
          modelSelection,
          runtimePolicy,
        });
        const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
        yield* runtime.events.pipe(
          Stream.runForEach((event) => Queue.offer(events, event)),
          Effect.forkScoped,
        );
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const now = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
        );
        yield* Deferred.await(promptSettled);

        const firstProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        yield* runtime.interruptTurn({
          providerThread,
          providerTurnId: firstProviderTurnId,
          requestRuntimeRestart: true,
        });

        let subagentStatus: string | null = null;
        let firstTerminalStatus: string | null = null;
        while (firstTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn_item.updated" && event.turnItem.type === "subagent") {
            subagentStatus = event.turnItem.status;
          }
          if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
            firstTerminalStatus = event.status;
          }
        }
        assert.equal(firstTerminalStatus, "interrupted");
        assert.equal(subagentStatus, "interrupted");

        subagentPhase = "complete";
        const secondNow = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: secondNow,
            ordinal: 2,
          }),
        );
        const secondProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        });
        let carriedCompleted = false;
        let secondTerminalStatus: string | null = null;
        while (secondTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.status === "completed"
          ) {
            carriedCompleted = true;
          }
          if (event.type === "turn.terminal" && event.providerTurnId === secondProviderTurnId) {
            secondTerminalStatus = event.status;
          }
        }
        assert.equal(secondTerminalStatus, "completed");
        assert.isFalse(
          carriedCompleted,
          "Direct Stop must not carry a stopped subagent into the follow-up run",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.live(
    "delivers MCP appContext once per session, skips slash commands, and resends after unsuccessful turns, compaction, or runtime restart",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let runtimeCount = 0;
        let cancelCalled: Deferred.Deferred<void> | undefined;
        const prompts: Array<string> = [];
        const queuedResponses: Array<
          | { readonly _tag: "immediate"; readonly response: EffectAcpSchema.PromptResponse }
          | {
              readonly _tag: "gated";
              readonly started: Deferred.Deferred<void>;
              readonly gate: Deferred.Deferred<EffectAcpSchema.PromptResponse>;
            }
        > = [];
        const instanceId = ProviderInstanceId.make("acp-test-app-context-lifecycle");
        const threadId = ThreadId.make("thread-acp-app-context-lifecycle");
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            restartRuntimeAfterInterrupt: true,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              wrapRuntime: (runtime) => {
                runtimeCount += 1;
                return {
                  ...runtime,
                  handleSessionUpdate: (handler) =>
                    Effect.sync(() => {
                      sessionUpdateHandler = handler;
                    }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                  cancel: Effect.suspend(() =>
                    cancelCalled === undefined
                      ? Effect.void
                      : Deferred.succeed(cancelCalled, undefined).pipe(Effect.asVoid),
                  ),
                  prompt: (payload, promptOptions) =>
                    Effect.gen(function* () {
                      prompts.push(
                        payload.prompt
                          .flatMap((block) => (block.type === "text" ? [block.text] : []))
                          .join("\n"),
                      );
                      if (promptOptions?.dispatched) {
                        yield* Deferred.succeed(promptOptions.dispatched, undefined);
                      }
                      const next = queuedResponses.shift();
                      if (next === undefined) {
                        return { stopReason: "end_turn" as const };
                      }
                      if (next._tag === "immediate") {
                        return next.response;
                      }
                      yield* Deferred.succeed(next.started, undefined);
                      return yield* Deferred.await(next.gate);
                    }),
                };
              },
            }),
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-app-context-lifecycle"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const sessionId = providerThread.nativeThreadRef?.nativeId;
        if (sessionId == null) return assert.fail("expected native session id");
        let ordinal = 0;
        const noteSetAt = "2026-11-23T14:02:17.000Z";
        const runTurn = (input: {
          readonly text: string;
          readonly note: string;
          readonly response?: EffectAcpSchema.PromptResponse;
        }) =>
          Effect.gen(function* () {
            ordinal += 1;
            if (input.response !== undefined) {
              queuedResponses.push({ _tag: "immediate", response: input.response });
            }
            yield* runtime.startTurn({
              ...makeTurnInput({
                threadId,
                providerThread,
                instanceId,
                runtimePolicy,
                now: yield* DateTime.now,
                ordinal,
                messageText: input.text,
              }),
              appContext: [{ key: "mcp_app_item-1", text: input.note, updatedAt: noteSetAt }],
            });
            const events = Array.from(
              yield* runtime.events.pipe(
                Stream.takeUntil((event) => event.type === "turn.terminal"),
                Stream.runCollect,
              ),
            );
            const terminal = events.at(-1);
            return {
              prompt: prompts.at(-1) ?? "",
              status: terminal?.type === "turn.terminal" ? terminal.status : null,
            };
          });

        // Every send, a resend included, says when the app set the note.
        const tag = (note: string) =>
          `<external_mcp_app_item-1 updated_at="${noteSetAt}">${note}</external_mcp_app_item-1>`;

        // An unsuccessful stop reason must not mark appContext delivered.
        const refusedTurn = yield* runTurn({
          text: "Refused attempt",
          note: "Created Jira issue PROJ-42",
          response: { stopReason: "refusal" },
        });
        assert.include(refusedTurn.prompt, tag("Created Jira issue PROJ-42"));

        // Interrupted turns must not mark appContext delivered even if the prompt answers end_turn.
        const interruptedStarted = yield* Deferred.make<void>();
        const interruptedGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        cancelCalled = yield* Deferred.make<void>();
        queuedResponses.push({
          _tag: "gated",
          started: interruptedStarted,
          gate: interruptedGate,
        });
        ordinal += 1;
        const interruptedOrdinal = ordinal;
        yield* runtime.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: interruptedOrdinal,
            messageText: "Interrupted attempt",
          }),
          appContext: [
            { key: "mcp_app_item-1", text: "Created Jira issue PROJ-42", updatedAt: noteSetAt },
          ],
        });
        yield* Deferred.await(interruptedStarted);
        assert.include(prompts.at(-1) ?? "", tag("Created Jira issue PROJ-42"));
        const interruptFiber = yield* runtime
          .interruptTurn({
            providerThread,
            providerTurnId: idAllocator.derive.providerTurn({
              driver: ACP_TEST_DRIVER,
              nativeTurnId: acpScopedNativeId(
                instanceId,
                `${sessionId}:turn:${interruptedOrdinal}`,
              ),
            }),
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(cancelCalled);
        yield* Deferred.succeed(interruptedGate, { stopReason: "end_turn" });
        yield* Fiber.join(interruptFiber);
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );

        // Native slash commands skip appContext injection; the next normal turn sends it.
        const slashTurn = yield* runTurn({
          text: "  /repro-skill",
          note: "Created Jira issue PROJ-42",
        });
        assert.equal(slashTurn.status, "completed");
        assert.notInclude(slashTurn.prompt, "external_mcp_app_item-1");

        const deliveredTurn = yield* runTurn({
          text: "What did the app report?",
          note: "Created Jira issue PROJ-42",
        });
        assert.equal(deliveredTurn.status, "completed");
        assert.include(deliveredTurn.prompt, tag("Created Jira issue PROJ-42"));

        // Unchanged note is not resent; changed note is sent once.
        const unchangedTurn = yield* runTurn({
          text: "Follow up",
          note: "Created Jira issue PROJ-42",
        });
        assert.notInclude(unchangedTurn.prompt, "external_mcp_app_item-1");

        const changedTurn = yield* runTurn({
          text: "Updated check",
          note: "Updated Jira issue PROJ-43",
        });
        assert.include(changedTurn.prompt, tag("Updated Jira issue PROJ-43"));

        const afterChangeTurn = yield* runTurn({
          text: "Second follow up",
          note: "Updated Jira issue PROJ-43",
        });
        assert.notInclude(afterChangeTurn.prompt, "external_mcp_app_item-1");

        // Compaction clears delivered appContext so the next turn resends it.
        yield* sessionUpdateHandler!({
          sessionId,
          update: {
            sessionUpdate: "compaction_update",
            compactionId: "compact-app-context",
            status: "completed",
          },
        });
        const postCompactTurn = yield* runTurn({
          text: "After compaction",
          note: "Updated Jira issue PROJ-43",
        });
        assert.include(postCompactTurn.prompt, tag("Updated Jira issue PROJ-43"));

        const afterPostCompactTurn = yield* runTurn({
          text: "Already resent after compaction",
          note: "Updated Jira issue PROJ-43",
        });
        assert.notInclude(afterPostCompactTurn.prompt, "external_mcp_app_item-1");

        // Runtime restart clears delivered appContext even when resuming the same session id.
        const restartStarted = yield* Deferred.make<void>();
        const restartGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        cancelCalled = yield* Deferred.make<void>();
        queuedResponses.push({
          _tag: "gated",
          started: restartStarted,
          gate: restartGate,
        });
        ordinal += 1;
        const restartOrdinal = ordinal;
        yield* runtime.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: restartOrdinal,
            messageText: "Trigger restart",
          }),
          appContext: [
            { key: "mcp_app_item-1", text: "Updated Jira issue PROJ-43", updatedAt: noteSetAt },
          ],
        });
        yield* Deferred.await(restartStarted);
        const restartInterruptFiber = yield* runtime
          .interruptTurn({
            providerThread,
            providerTurnId: idAllocator.derive.providerTurn({
              driver: ACP_TEST_DRIVER,
              nativeTurnId: acpScopedNativeId(instanceId, `${sessionId}:turn:${restartOrdinal}`),
            }),
            requestRuntimeRestart: true,
          })
          .pipe(Effect.forkScoped);
        yield* Deferred.await(cancelCalled);
        yield* Deferred.succeed(restartGate, { stopReason: "cancelled" });
        yield* Fiber.join(restartInterruptFiber);
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );

        const postRestartTurn = yield* runTurn({
          text: "After runtime restart",
          note: "Updated Jira issue PROJ-43",
        });
        assert.isAbove(runtimeCount, 1);
        assert.include(postRestartTurn.prompt, tag("Updated Jira issue PROJ-43"));
      }).pipe(Effect.provide(layerTest)),
  );

  it.live("sends an image to an agent without image prompts as a file path", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const host = yield* ProviderHost.ProviderHost;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const sent: Array<EffectAcpSchema.PromptRequest["prompt"]> = [];
      const instanceId = ProviderInstanceId.make("acp-test-image-without-image-prompts");
      const threadId = ThreadId.make("thread-acp-image-without-image-prompts");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              prompt: (payload, promptOptions) =>
                Effect.sync(() => void sent.push(payload.prompt)).pipe(
                  Effect.andThen(runtime.prompt(payload, promptOptions)),
                ),
            }),
          }),
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-image-without-prompts"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const screenshot = {
        type: "image",
        id: "screenshot-1",
        name: "screenshot.png",
        mimeType: "image/png",
        sizeBytes: 8,
      } as const;
      const screenshotPath = host.resolveAttachmentPath(screenshot);
      if (screenshotPath === null) return assert.fail("expected a screenshot path");
      yield* fileSystem.writeFile(
        screenshotPath,
        Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a),
      );
      const base = makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        runtimePolicy,
        now: yield* DateTime.now,
        messageText: "What is in this screenshot?",
      });

      yield* runtime.startTurn({
        ...base,
        message: { ...base.message, attachments: [screenshot] },
      });
      const terminal = yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );

      assert.equal(Option.getOrThrow(terminal).status, "completed");
      const blocks = sent[0] ?? [];
      assert.deepEqual(
        blocks.filter((block) => block.type !== "text"),
        [],
      );
      assert.include(
        blocks.flatMap((block) => (block.type === "text" ? [block.text] : [])).join("\n"),
        `[Attached image "screenshot.png" is saved at: ${screenshotPath}]`,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.live.each(["refused", "stopped"] as const)(
    "marks a prompt steer with the flavor's _meta and resends it plain unless stopped (%s)",
    (outcome) =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("acp-test-steer-prompt-meta");
        const threadId = ThreadId.make("thread-acp-steer-prompt-meta");
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const sent: Array<{ readonly text: string; readonly meta: unknown }> = [];
        const firstStarted = yield* Deferred.make<void>();
        const firstGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const steerSent = yield* Deferred.make<void>();
        const refuseSteer = yield* Deferred.make<void>();
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation: yield* resolveSelfInvocation(),
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            steersWithPrompt: () => true,
            steerPromptMeta: { agent: { steer: true } },
            makeRuntime: makeMockRuntime({
              childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
              mockAgentPath: yield* bundledMockAgentPath,
              wrapRuntime: (runtime) => ({
                ...runtime,
                prompt: (payload, promptOptions) =>
                  Effect.gen(function* () {
                    sent.push({
                      text: payload.prompt
                        .flatMap((block) => (block.type === "text" ? [block.text] : []))
                        .join("\n"),
                      meta: payload._meta,
                    });
                    if (promptOptions?.dispatched) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    if (sent.length === 1) {
                      yield* Deferred.succeed(firstStarted, undefined);
                      return yield* Deferred.await(firstGate);
                    }
                    if (payload._meta !== undefined) {
                      yield* Deferred.succeed(steerSent, undefined);
                      yield* Deferred.await(refuseSteer);
                      // The running turn ends before it reads the steer.
                      yield* Deferred.succeed(firstGate, {
                        stopReason: outcome === "stopped" ? "cancelled" : "end_turn",
                      });
                      return yield* new EffectAcpErrors.AcpRequestError({
                        code: -32600,
                        errorMessage: "No active turn to steer",
                        method: "session/prompt",
                      });
                    }
                    return { stopReason: "end_turn" as const };
                  }),
              }),
            }),
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-steer-prompt-meta"),
          modelSelection,
          runtimePolicy,
        });
        assert.isTrue(runtime.providerSession.capabilities.turns.supportsActiveSteering);
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const sessionId = providerThread.nativeThreadRef?.nativeId;
        if (sessionId == null) return assert.fail("expected native session id");
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 1,
            messageText: "Start",
          }),
        );
        yield* Deferred.await(firstStarted);
        const providerTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, `${sessionId}:turn:1`),
        });
        yield* runtime.steerTurn({
          threadId,
          runId: RunId.make(`run:${threadId}:1`),
          providerThread,
          providerTurnId,
          message: {
            createdBy: "user",
            creationSource: "web",
            messageId: MessageId.make("steer-meta-1"),
            text: "Also say PINEAPPLE",
            attachments: [],
          },
        });
        yield* Deferred.await(steerSent);
        const stop =
          outcome === "stopped"
            ? yield* Effect.forkChild(runtime.interruptTurn({ providerThread, providerTurnId }))
            : undefined;
        if (stop !== undefined) {
          // Let Stop mark the turn before the agent refuses the steer.
          yield* Effect.yieldNow;
        }
        yield* Deferred.succeed(refuseSteer, undefined);
        const terminal = Array.from(
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        ).at(-1);
        if (stop !== undefined) yield* Fiber.join(stop);
        assert.equal(
          terminal?.type === "turn.terminal" ? terminal.status : null,
          outcome === "stopped" ? "interrupted" : "completed",
        );
        assert.deepEqual(
          sent.slice(1).map((prompt) => [prompt.text, prompt.meta]),
          [
            ["Also say PINEAPPLE", { agent: { steer: true } }],
            // A stopped turn never resends the steer.
            ...(outcome === "stopped" ? [] : [["Also say PINEAPPLE", undefined]]),
          ],
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.live(
    "delivers changed appContext on native flavor.steering and preserves undelivered notes on failure",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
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
        const instanceId = ProviderInstanceId.make("acp-test-app-context-native-steer");
        const threadId = ThreadId.make("thread-acp-app-context-native-steer");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: {
              ...AcpProviderCapabilitiesV2,
              turns: {
                ...AcpProviderCapabilitiesV2.turns,
                supportsActiveSteering: true,
              },
            },
            steering: {
              send: (_runtime, _sessionId, text) =>
                Effect.gen(function* () {
                  steeredTexts.push(text);
                  const outcome = steerOutcomes.shift() ?? { _tag: "accept" as const };
                  if (outcome._tag === "fail") {
                    return yield* new EffectAcpErrors.AcpRequestError({
                      code: -32603,
                      errorMessage: "Steering rejected",
                      method: "_test/steer",
                    });
                  }
                  if (outcome._tag === "waitId") {
                    yield* Deferred.succeed(outcome.sent, undefined);
                    return outcome.steerId;
                  }
                  return undefined;
                }),
              injectedSteerId: (notification) => {
                if (notification.update.sessionUpdate !== "session_info_update") return undefined;
                const meta = notification.update._meta as
                  | { readonly injectedSteerId?: string }
                  | undefined;
                return meta?.injectedSteerId;
              },
            },
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (payload, promptOptions) =>
                  Effect.gen(function* () {
                    prompts.push(
                      payload.prompt
                        .flatMap((block) => (block.type === "text" ? [block.text] : []))
                        .join("\n"),
                    );
                    if (promptOptions?.dispatched) {
                      yield* Deferred.succeed(promptOptions.dispatched, undefined);
                    }
                    const next = promptGates.shift();
                    if (next === undefined) return { stopReason: "end_turn" as const };
                    yield* Deferred.succeed(next.started, undefined);
                    return yield* Deferred.await(next.gate);
                  }),
              }),
            }),
          },
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-app-context-native-steer",
          ),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const sessionId = providerThread.nativeThreadRef?.nativeId;
        if (sessionId == null) return assert.fail("expected native session id");
        const tag = (note: string) => `<external_mcp_app_item-1>${note}</external_mcp_app_item-1>`;
        const providerTurnIdFor = (ordinal: number) =>
          idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, `${sessionId}:turn:${ordinal}`),
          });
        const steer = (ordinal: number, text: string, note: string) =>
          runtime.steerTurn({
            threadId,
            runId: RunId.make(`run:${threadId}:${ordinal}`),
            providerThread,
            providerTurnId: providerTurnIdFor(ordinal),
            message: {
              createdBy: "user",
              creationSource: "web",
              messageId: MessageId.make(`native-steer-${ordinal}-${steeredTexts.length}`),
              text,
              attachments: [],
            },
            appContext: [{ key: "mcp_app_item-1", text: note }],
          });

        const turn1 = yield* queueGate();
        yield* runtime.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 1,
            messageText: "Start native turn 1",
          }),
          appContext: [{ key: "mcp_app_item-1", text: "Note A" }],
        });
        yield* Deferred.await(turn1.started);
        assert.include(prompts.at(-1) ?? "", tag("Note A"));

        // Unchanged note is omitted on native steer.
        steerOutcomes.push({ _tag: "accept" });
        yield* steer(1, "Keep working", "Note A");
        assert.equal(steeredTexts.at(-1), "Keep working");

        // Slash steer skips appContext injection.
        steerOutcomes.push({ _tag: "accept" });
        yield* steer(1, "/status", "Note B");
        assert.equal(steeredTexts.at(-1), "/status");

        // Rejected steering.send must not mark Note B delivered.
        steerOutcomes.push({ _tag: "fail" });
        const failedExit = yield* Effect.exit(steer(1, "Failed steer", "Note B"));
        assert.isTrue(Exit.isFailure(failedExit));
        assert.include(steeredTexts.at(-1) ?? "", tag("Note B"));

        // Next steer with Note B resends it and marks it delivered once accepted.
        steerOutcomes.push({ _tag: "accept" });
        yield* steer(1, "Retry Note B", "Note B");
        assert.include(steeredTexts.at(-1) ?? "", tag("Note B"));

        // Repeated steer with Note B omits it.
        steerOutcomes.push({ _tag: "accept" });
        yield* steer(1, "After Note B", "Note B");
        assert.equal(steeredTexts.at(-1), "After Note B");

        // Completing turn 1 must not clobber Note B with Turn 1's earlier Note A.
        yield* Deferred.succeed(turn1.gate, { stopReason: "end_turn" });
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );

        const turn2 = yield* queueGate();
        yield* runtime.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 2,
            messageText: "Start native turn 2",
          }),
          appContext: [{ key: "mcp_app_item-1", text: "Note B" }],
        });
        yield* Deferred.await(turn2.started);
        assert.notInclude(prompts.at(-1) ?? "", "external_mcp_app_item-1");

        // A queued steer whose turn settles before injection must not mark Note C delivered.
        const droppedSteerSent = yield* Deferred.make<void>();
        steerOutcomes.push({
          _tag: "waitId",
          steerId: "steer-dropped-1",
          sent: droppedSteerSent,
        });
        const droppedSteerFiber = yield* Effect.forkScoped(
          Effect.exit(steer(2, "Dropped steer", "Note C")),
        );
        yield* Deferred.await(droppedSteerSent);
        yield* Deferred.succeed(turn2.gate, { stopReason: "end_turn" });
        const droppedExit = yield* Fiber.join(droppedSteerFiber);
        assert.isTrue(Exit.isFailure(droppedExit));
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );

        // Turn 3 must resend Note C; also verify injected steerId delivery works when notified.
        const turn3 = yield* queueGate();
        yield* runtime.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 3,
            messageText: "Start native turn 3",
          }),
          appContext: [{ key: "mcp_app_item-1", text: "Note C" }],
        });
        yield* Deferred.await(turn3.started);
        assert.include(prompts.at(-1) ?? "", tag("Note C"));

        const injectedSteerSent = yield* Deferred.make<void>();
        steerOutcomes.push({
          _tag: "waitId",
          steerId: "steer-injected-1",
          sent: injectedSteerSent,
        });
        const injectedSteerFiber = yield* Effect.forkScoped(steer(3, "Injected steer", "Note D"));
        yield* Deferred.await(injectedSteerSent);
        yield* sessionUpdateHandler!({
          sessionId,
          update: {
            sessionUpdate: "session_info_update",
            _meta: { injectedSteerId: "steer-injected-1" },
          },
        });
        yield* Fiber.join(injectedSteerFiber);
        assert.include(steeredTexts.at(-1) ?? "", tag("Note D"));
        yield* Deferred.succeed(turn3.gate, { stopReason: "end_turn" });
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );

        // Turn 4 sees Note D already delivered.
        yield* runtime.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 4,
            messageText: "Start native turn 4",
          }),
          appContext: [{ key: "mcp_app_item-1", text: "Note D" }],
        });
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );
        assert.notInclude(prompts.at(-1) ?? "", "external_mcp_app_item-1");
      }).pipe(Effect.provide(layerTest)),
  );
});
