import {
  antigravityApprovalPresentation,
  normalizeAntigravityToolCall,
} from "../../provider/acp/AntigravityProtocol.ts";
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
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodePath from "node:path";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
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
  type ProviderOptionDescriptor,
  type ProviderUserInputAnswers,
} from "@t3tools/contracts";
import { GrokSettings } from "@t3tools/provider-grok/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { deriveBlockedOnThreadWait } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import { resolveSelfInvocation } from "@t3tools/shared/nodeRuntime";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Ref from "effect/Ref";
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

import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  ACP_EMPTY_OPTION_VALUE,
  ACP_SESSION_MODE_OPTION_ID,
  acpProviderOptionDescriptors,
} from "@t3tools/provider-acp/server/sessionConfig";
import {
  extractXAiAcpSubagentUpdate,
  makeGrokAdapterV2,
  makeXAiPromptCompletionRuntime,
  normalizeXAiAcpToolCallState,
  registerXAiBackgroundTaskTracking,
} from "@t3tools/provider-grok/testing";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { t3AcpPromptWithInstructions } from "@t3tools/provider-core/server/orchestrationInstructions";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { makeTurnInput } from "./AcpAdapterV2.testkit.ts";
import type * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import {
  AcpProviderCapabilitiesV2,
  acpPerTurnPromptUsage,
  acpScopedNativeId,
  acpPostSettleContinuationOfferEvidence,
  acpPostSettleWakeEvidence,
  acpToolCallDiffPatch,
  acpToolCallSnippetEdit,
  makeAcpAdapterV2,
  type AcpAdapterV2ExtensionContext,
  type AcpAdapterV2Flavor,
  type AcpPromptBackgroundActivity,
  type AcpAdapterV2RuntimeInput,
  type AcpAdapterV2SubagentUpdate,
} from "@t3tools/provider-acp/server/adapter";

import { appendUserInputAttachmentPaths } from "../../provider/userInputAttachments.ts";

import { makeGrokAcpAdapterFlavor } from "@t3tools/provider-grok/testing";
import {
  acpRegistryPromptFailure,
  registerMistralVibeAcpExtensions,
} from "@t3tools/provider-acp-registry/testing";

const DEFAULT_GROK_SETTINGS = Schema.decodeSync(GrokSettings)({});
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

  it("clamps subsets that exceed their parents and drops unset counters", () => {
    assert.deepEqual(
      acpPerTurnPromptUsage(
        {
          inputTokens: 100,
          outputTokens: 10,
          totalTokens: 110,
          cachedReadTokens: 150,
          cachedWriteTokens: 120,
          thoughtTokens: 30,
        },
        false,
        "completed",
      ),
      {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 100,
        outputTokens: 10,
        cachedInputTokens: 100,
        cacheCreationTokens: 0,
        reasoningTokens: 10,
      },
    );
    assert.deepEqual(
      acpPerTurnPromptUsage(
        { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
        false,
        "completed",
      ),
      {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 100,
        outputTokens: 10,
      },
    );
  });

  it("caps cache writes at the input left over after cache reads", () => {
    // Each counter fits under input alone, but together they exceed it.
    assert.deepEqual(
      acpPerTurnPromptUsage(
        {
          inputTokens: 100,
          outputTokens: 10,
          totalTokens: 110,
          cachedReadTokens: 80,
          cachedWriteTokens: 80,
        },
        false,
        "completed",
      ),
      {
        usageScope: "main_agent",
        usageStatus: "complete",
        hasSubagents: false,
        inputTokens: 100,
        outputTokens: 10,
        cachedInputTokens: 80,
        cacheCreationTokens: 20,
      },
    );
  });

  it("marks present usage partial on a non-completed terminal and missing usage unavailable", () => {
    assert.deepEqual(
      acpPerTurnPromptUsage(
        { inputTokens: 100, outputTokens: 10, totalTokens: 110 },
        true,
        "interrupted",
      ),
      {
        usageScope: "main_agent",
        usageStatus: "partial",
        hasSubagents: true,
        inputTokens: 100,
        outputTokens: 10,
      },
    );
    assert.deepEqual(acpPerTurnPromptUsage(undefined, false, "completed"), {
      usageScope: "main_agent",
      usageStatus: "unavailable",
      hasSubagents: false,
    });
  });
});

describe("acpToolCallDiffPatch", () => {
  it("keeps an unplaced snippet as recorded text instead of numbering it from line 1", () => {
    const content = [
      {
        type: "diff",
        path: "/repo/a.ts",
        oldText: "const target = 10;",
        newText: "const target = 100;",
        patch: { format: "snippet", text: "@@ -1,1 +1,1 @@ snippet, line unknown\n" },
      },
    ];
    assert.isUndefined(acpToolCallDiffPatch(content));
    // An omitted preview is not re-diffed from the bare snippets either.
    assert.isUndefined(acpToolCallDiffPatch([{ ...content[0], patch: { format: "omitted" } }]));
    // A status block beside the snippet must not hide it.
    for (const blocks of [
      content,
      [{ type: "content", content: { type: "text", text: "Edited." } }, ...content],
    ]) {
      assert.isUndefined(acpToolCallDiffPatch(blocks));
      assert.deepEqual(acpToolCallSnippetEdit(blocks), {
        oldStr: "const target = 10;",
        newStr: "const target = 100;",
      });
    }
    // Beside another diff, the snippet is neither a patch nor a placed edit.
    const twoDiffs = [
      ...content,
      {
        type: "diff",
        path: "/repo/b.ts",
        oldText: "b\n",
        newText: "B\n",
        patch: { text: "@@ -1 +1 @@\n-b\n+B\n" },
      },
    ];
    assert.isUndefined(acpToolCallDiffPatch(twoDiffs));
    assert.isUndefined(acpToolCallSnippetEdit(twoDiffs));
  });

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
        'diff --git "a//repo/new.txt" "b//repo/new.txt"',
        "new file mode 100644",
        "--- /dev/null",
        "+++ /repo/new.txt",
        "@@ -0,0 +1,1 @@",
        "+hello",
        "",
        'diff --git "a//repo/a.ts" "b//repo/a.ts"',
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
        "new file mode 100644",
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

const openMockAcpHarness = Effect.fn("AcpAdapterV2.test.openMockAcpHarness")(function* (input: {
  readonly modelSelection: ModelSelection;
  readonly wrapRuntime: NonNullable<Parameters<typeof makeMockRuntime>[0]["wrapRuntime"]>;
  readonly flavor?: Partial<AcpAdapterV2Flavor>;
}) {
  const adapter = yield* makeAcpAdapterV2({
    instanceId: input.modelSelection.instanceId,
    flavor: {
      ...input.flavor,
      driver: ACP_TEST_DRIVER,
      capabilities: AcpProviderCapabilitiesV2,
      makeRuntime: makeMockRuntime({
        childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
        mockAgentPath: yield* bundledMockAgentPath,
        wrapRuntime: input.wrapRuntime,
      }),
    },
    selfInvocation: yield* resolveSelfInvocation(),
  });
  const harness = yield* AdapterHarness.open(adapter, { modelSelection: input.modelSelection });
  return { ...harness, thread: yield* harness.ensureThread() };
});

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
  readonly readPromptBackgroundActivity?: AcpAdapterV2Flavor["readPromptBackgroundActivity"];
  /** Ends replies with `usage_update` and verifies a silent prompt this long after one. */
  readonly unsettledReplyVerifyGrace?: Duration.Input;
  readonly wrapPrompt?: (
    prompt: AcpSessionRuntime.AcpSessionRuntime["Service"]["prompt"],
  ) => AcpSessionRuntime.AcpSessionRuntime["Service"]["prompt"];
  readonly cancelled?: Deferred.Deferred<void>;
  readonly followAgentWorkState?: boolean;
  readonly sessionScope?: Scope.Scope;
}) {
  const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const natives: Array<AcpSessionRuntime.AcpSessionRuntime["Service"]> = [];
  const inactivityChecks = yield* Queue.unbounded<"done" | "rearm" | "retired">();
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
      ...(input.readPromptBackgroundActivity === undefined
        ? {}
        : { readPromptBackgroundActivity: input.readPromptBackgroundActivity }),
      ...(input.unsettledReplyVerifyGrace === undefined
        ? {}
        : {
            replyEndsWithUsageUpdate: true,
            unsettledReplyVerifyGrace: input.unsettledReplyVerifyGrace,
          }),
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
    testHooks: {
      onPromptInactivityCheck: (outcome) => Queue.offer(inactivityChecks, outcome),
    },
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
    inactivityChecks,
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
    capabilities: new Set(["preview"]),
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
  assert.include(text, "AgentVela interaction mode: Default");
  assert.include(text, "## AgentVela browser");
  assert.include(text, "AgentVela orchestration");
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

  it.live("keeps a completed tool's status when its linked ACP terminal streams output", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-test-terminal-linked-tool");
      const threadId = ThreadId.make("thread-acp-terminal-linked-tool");
      let notify: Parameters<
        AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]
      >[0];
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
                  const send = (update: EffectAcpSchema.SessionUpdate) =>
                    notify({ sessionId: "mock-session-1", update });
                  yield* send({ sessionUpdate: "state_update", state: "running" });
                  yield* send({
                    sessionUpdate: "terminal_update",
                    terminalId: "term",
                    command: "npm run dev",
                  });
                  yield* send({
                    sessionUpdate: "tool_call_update",
                    toolCallId: "linked",
                    kind: "execute",
                    title: "Start dev server",
                    status: "completed",
                    content: [{ type: "terminal", terminalId: "term" }],
                  });
                  yield* send({
                    sessionUpdate: "terminal_output_chunk",
                    terminalId: "term",
                    data: Buffer.from("still running").toString("base64"),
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
        providerSessionId: ProviderSessionId.make("provider-session-acp-terminal-linked-tool"),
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
          ordinal: 1,
        }),
      );
      const items = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      ).flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.nativeItemRef?.nativeId === "linked"
          ? [event.turnItem]
          : [],
      );
      const last = items.at(-1);
      assert.equal(last?.type === "command_execution" ? last.output : null, "still running");
      assert.deepEqual(
        items.map((item) => item.status),
        items.map(() => "completed"),
        "terminal output must not reopen a tool the agent completed",
      );
    }).pipe(Effect.provide(layerTest)),
  );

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
  it.effect(
    "marks steered turn usage partial when only some prompts in the turn report usage",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("acp-test-steer-usage");
        const firstStarted = yield* Deferred.make<void>();
        const firstResult = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const releaseSteer = yield* Deferred.make<void>();
        let promptOrdinal = 0;
        const acp = yield* openMockAcpHarness({
          modelSelection: { instanceId, model: "default" },
          flavor: { steersWithPrompt: () => true, steerPromptMeta: { agent: { steer: true } } },
          wrapRuntime: (runtime) => ({
            ...runtime,
            prompt: Effect.fn("steerUsage.prompt")(function* (_payload, options) {
              promptOrdinal += 1;
              if (options?.dispatched !== undefined) {
                yield* Deferred.succeed(options.dispatched, undefined);
              }
              if (promptOrdinal === 1) {
                yield* Deferred.succeed(firstStarted, undefined);
                return yield* Deferred.await(firstResult);
              }
              yield* Deferred.await(releaseSteer);
              yield* Deferred.succeed(firstResult, {
                stopReason: "cancelled",
                usage: { inputTokens: 400, outputTokens: 25, totalTokens: 425 },
              });
              return { stopReason: "end_turn" as const };
            }),
          }),
        });
        const turn = yield* acp.thread.startTurn("Start");
        yield* Deferred.await(firstStarted);
        yield* turn.steer("Finish");
        yield* Deferred.succeed(releaseSteer, undefined);
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        assert.deepEqual(
          acp
            .eventsOf("provider_turn.updated")
            .find((event) => event.providerTurn.status === "completed")?.providerTurn
            .turnTokenUsage ?? null,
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
      assert.include(promptTexts[1] ?? "", "AgentVela interaction mode: Default");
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
      let blankReply: { readonly blankReply?: true } = {};
      let toolStatus: "completed" | "failed" | undefined;
      let spawned = 0;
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
              const outcome =
                checks === 2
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
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            wrapRuntime: (runtime) => {
              spawned += 1;
              let onUpdate: Parameters<typeof runtime.handleSessionUpdate>[0] | undefined;
              return {
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    onUpdate = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                prompt: (payload) =>
                  Effect.gen(function* () {
                    const text = payload.prompt
                      .flatMap((block) => (block.type === "text" ? [block.text] : []))
                      .join("\n");
                    promptTexts.push(text);
                    if (toolStatus !== undefined && text !== "continue") {
                      yield* onUpdate!({
                        sessionId: (yield* runtime.start()).sessionId,
                        update: {
                          sessionUpdate: "tool_call",
                          toolCallId: `t3-${toolStatus}`,
                          title: "Run mcp_t3-code_watch_pull_request",
                          status: toolStatus,
                          rawInput: { ServerName: "t3-code", ToolName: "watch_pull_request" },
                        },
                      });
                    }
                    return { stopReason: "end_turn" as const };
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

      // A blank reply keeps the runtime, and may follow an app tool that worked.
      blankReply = { blankReply: true };
      yield* runTurn(3);
      const spawnedBefore = spawned;
      for (const [ordinal, status, resends] of [
        [4, "completed", 0],
        [5, "failed", 1],
      ] as const) {
        const sent = promptTexts.length;
        toolStatus = status;
        const terminal = (yield* runTurn(ordinal)).at(-1);
        assert.equal(terminal?.type === "turn.terminal" ? terminal.status : null, status);
        assert.equal(promptTexts.length - sent - 1, resends);
      }
      // A restart would only show when the next turn starts.
      yield* runTurn(6);
      assert.equal(spawned, spawnedBefore);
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

  it.live("retains returned usage when Stop finalizes before the prompt callback", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-test-prompt-usage-stop");
      const threadId = ThreadId.make("thread-acp-prompt-usage-stop");
      const wireSettled = yield* Deferred.make<void>();
      const releaseCompletion = yield* Deferred.make<void>();
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        testHooks: {
          afterPromptWireSettled: () =>
            Deferred.succeed(wireSettled, undefined).pipe(
              Effect.andThen(Deferred.await(releaseCompletion)),
            ),
        },
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          preserveRuntimeOnSettledInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              prompt: () =>
                Effect.succeed({
                  stopReason: "end_turn" as const,
                  usage: { inputTokens: 60, outputTokens: 15, totalTokens: 75 },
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
        providerSessionId: ProviderSessionId.make("provider-session-acp-prompt-usage-stop"),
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
      yield* Deferred.await(wireSettled);
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      yield* runtime.interruptTurn({ providerThread, providerTurnId });
      const completed = Array.from(
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        ),
      ).find(
        (event) =>
          event.type === "provider_turn.updated" && event.providerTurn.status === "interrupted",
      );
      assert.deepEqual(
        completed?.type === "provider_turn.updated" ? completed.providerTurn.turnTokenUsage : null,
        {
          usageScope: "main_agent",
          usageStatus: "partial",
          hasSubagents: false,
          inputTokens: 60,
          outputTokens: 15,
        },
      );
      yield* Deferred.succeed(releaseCompletion, undefined);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("drops a late prompt response that lands after the turn finalized", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-test-prompt-usage-late");
      const threadId = ThreadId.make("thread-acp-prompt-usage-late");
      const dispatched = yield* Deferred.make<void>();
      const gate = yield* Deferred.make<void>();
      const wireSettled = yield* Deferred.make<void>();
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        testHooks: {
          afterPromptWireSettled: () =>
            Deferred.succeed(wireSettled, undefined).pipe(Effect.asVoid),
        },
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          terminateRuntimeProcessGroupOnInterrupt: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner: yield* ChildProcessSpawner.ChildProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            ownDetachedProcessGroup: true,
            processGroupTerminationGrace: 0,
            wrapRuntime: (runtime) => ({
              ...runtime,
              // The response only leaves the agent after the turn has been
              // force stopped and finalized: teardown does not interrupt this fiber.
              prompt: () =>
                Deferred.succeed(dispatched, undefined).pipe(
                  Effect.andThen(Deferred.await(gate)),
                  Effect.andThen(
                    Effect.succeed({
                      stopReason: "cancelled" as const,
                      usage: { inputTokens: 60, outputTokens: 15, totalTokens: 75 },
                    }),
                  ),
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
        providerSessionId: ProviderSessionId.make("provider-session-acp-prompt-usage-late"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      let stopCollector = false;
      const events: Array<Record<string, unknown>> = [];
      const usageRecorded = yield* Deferred.make<void>();
      const collector = yield* Stream.runForEach(
        runtime.events.pipe(Stream.takeUntil(() => stopCollector)),
        (event) =>
          Effect.suspend(() => {
            const record = event as Record<string, unknown>;
            events.push(record);
            return record.type === "provider_turn.updated" &&
              (record.providerTurn as Record<string, unknown>).turnTokenUsage !== undefined
              ? Deferred.succeed(usageRecorded, undefined)
              : Effect.void;
          }),
      ).pipe(Effect.forkScoped);
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          messageText: "Say hi.",
        }),
      );
      yield* Deferred.await(dispatched);
      const providerTurnId = idAllocator.derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
      });
      // Force stop finalizes the turn without waiting for the gated prompt response.
      yield* runtime.interruptTurn({
        providerThread,
        providerTurnId,
        requestRuntimeRestart: true,
      });
      yield* Deferred.await(usageRecorded);
      const usageAt = () => {
        const turns = events.filter(
          (event) =>
            event.type === "provider_turn.updated" &&
            (event.providerTurn as Record<string, unknown>).turnTokenUsage !== undefined,
        );
        const last = turns[turns.length - 1] as
          | { providerTurn: Record<string, unknown> }
          | undefined;
        return last?.providerTurn.turnTokenUsage as Record<string, unknown>;
      };
      assert.deepEqual(usageAt(), {
        usageScope: "main_agent",
        usageStatus: "unavailable",
        hasSubagents: false,
      });
      // The response lands now; the finalized turn must not adopt its counters.
      yield* Deferred.succeed(gate, undefined);
      yield* Deferred.await(wireSettled);
      assert.deepEqual(usageAt(), {
        usageScope: "main_agent",
        usageStatus: "unavailable",
        hasSubagents: false,
      });
      stopCollector = true;
      yield* Fiber.interrupt(collector);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live.each(["details", "none"] as const)(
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

  it.live.each(["failed", "recovered", "cancelled"] as const)(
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
    {
      // Without a `mode` category, T3 derives no mode state and only the config option switches.
      modeIds: "Copilot URL collaboration_mode",
      environment: { T3_ACP_COPILOT_MODES: "1", T3_ACP_MODE_OPTION_CATEGORY: "collaboration_mode" },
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
        const firstDefault = yield* runTurn(2, defaultPolicy, "/src/app.ts crashes on startup.");
        assert.equal(firstDefault.textBlockCount, 2);
        assert.include(firstDefault.prompt, "AgentVela interaction mode: Default");
        assert.notInclude(firstDefault.prompt, "## AgentVela browser");
        assert.include(firstDefault.prompt, "AgentVela orchestration");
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
        assert.include(firstPlan.prompt, "AgentVela interaction mode: Plan");
        assert.deepEqual(firstPlan.modeSets, [planModeId]);
        assert.include(
          (yield* runTurn(5, planPolicy, "Continue planning.")).prompt,
          "Continue planning.",
        );
        const restoredBuild = yield* runTurn(6, defaultPolicy, "Implement the change.");
        assert.include(restoredBuild.prompt, "AgentVela interaction mode: Default");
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

  it.live.each(["cancelled", "refusal", "error"] as const)(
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

  it.live.each([false, true])(
    "sends a bare /compact prompt with protocol compaction %s",
    (structured) =>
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
              event.type === "provider_thread.updated" &&
              event.providerThread.contextUsage === null,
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

  it.live("names the session's effort in the runtime notes and resends them when it changes", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-test-effort");
      const pick = (value: string): ModelSelection => ({
        instanceId,
        model: "default",
        options: [{ id: "effort", value }],
      });
      let effort = "medium";
      const effortOption = (): EffectAcpSchema.SessionConfigOption => ({
        id: "effort",
        name: "Effort",
        category: "thought_level",
        type: "select",
        currentValue: effort,
        options: ["auto", "medium", "high"].map((value) => ({ value, name: value })),
      });
      const prompts: Array<string> = [];
      const { thread } = yield* openMockAcpHarness({
        modelSelection: pick("high"),
        wrapRuntime: (runtime) => ({
          ...runtime,
          getConfigOptions: runtime.getConfigOptions.pipe(
            Effect.map((options) => [...options, effortOption()]),
          ),
          setConfigOption: (id, value) =>
            id === "effort"
              ? Effect.sync(() => {
                  effort = String(value);
                  return { configOptions: [effortOption()] };
                })
              : runtime.setConfigOption(id, value),
          prompt: (payload, options) => {
            prompts.push(
              payload.prompt.map((block) => (block.type === "text" ? block.text : "")).join(""),
            );
            return runtime.prompt(payload, options);
          },
        }),
      });
      for (const value of ["high", "high", "medium", "auto"]) {
        yield* thread.turn("next", { modelSelection: pick(value) });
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

  // The agent declines a model change it must confirm and keeps reporting its own model.
  it.live("reports a model the agent kept so a declined change is not replayed", () =>
    Effect.gen(function* () {
      const instanceId = ProviderInstanceId.make("acp-test-declined-model");
      const modelOption: EffectAcpSchema.SessionConfigOption = {
        id: "model",
        name: "Agent",
        category: "model",
        type: "select",
        currentValue: "agent",
        options: [
          { value: "agent", name: "Current" },
          { value: "beta", name: "Beta" },
        ],
      };
      const acp = yield* openMockAcpHarness({
        modelSelection: { instanceId, model: "agent" },
        wrapRuntime: (runtime) => ({
          ...runtime,
          getConfigOptions: Effect.succeed([modelOption]),
          setConfigOption: () => Effect.succeed({ configOptions: [modelOption] }),
        }),
      });
      yield* acp.thread.turn("first", { modelSelection: { instanceId, model: "agent" } });
      yield* acp.thread.turn("second", { modelSelection: { instanceId, model: "beta" } });
      assert.deepStrictEqual(
        acp.eventsOf("thread_model_selection.updated").map((event) => event.modelChange),
        [{ from: "beta", to: "agent" }],
      );
    }).pipe(Effect.provide(layerTest)),
  );

  // Only refusals that leave the session usable mark a start as refused before its prompt. A setup
  // step other than the model can fail because the session is gone.
  it.live("does not mark a start whose session setup failed as refused before its prompt", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const instanceId = ProviderInstanceId.make("acp-test-setup-failure");
      const threadId = ThreadId.make("thread-acp-setup-failure");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            protocolEvents,
            environment: { T3_ACP_FAIL_SET_MODE_CONFIG_OPTION: "1" },
          }),
        },
        selfInvocation: yield* resolveSelfInvocation(),
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const opened = { instanceId, model: "composer-2" } as const;
      const withMode = {
        instanceId,
        model: "composer-2",
        options: [{ id: ACP_SESSION_MODE_OPTION_ID, value: "code" }],
      } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-setup-failure"),
        modelSelection: opened,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: opened,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const error = yield* runtime
        .startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now,
            ordinal: 1,
            modelSelection: withMode,
          }),
        )
        .pipe(Effect.flip);
      assert.instanceOf(error, ProviderAdapter.ProviderAdapterTurnStartError);
      assert.notInstanceOf(
        (error as ProviderAdapter.ProviderAdapterTurnStartError).cause,
        ProviderAdapter.ProviderCompactionUnsupportedError,
      );
      assert.notEqual(
        (error as ProviderAdapter.ProviderAdapterTurnStartError).refusedBeforePrompt,
        true,
      );
      // The start reached the mode step the agent rejected, and sent no prompt.
      const outgoing = Array.from(yield* Queue.takeAll(protocolEvents)).filter(
        (event) => event.direction === "outgoing",
      );
      assert.isTrue(
        outgoing.some(
          (event) =>
            rawProtocolMethod(event) === "session/set_config_option" &&
            rawProtocolRequestParam(event, "configId") === "mode",
        ),
      );
      assert.notInclude(outgoing.map(rawProtocolMethod), "session/prompt");
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("reapplies a selection after a switch away from it failed partway", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const instanceId = ProviderInstanceId.make("acp-test-partial-selection-reapply");
      const threadId = ThreadId.make("thread-acp-partial-selection-reapply");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            protocolEvents,
            environment: { T3_ACP_FAIL_SET_MODE_CONFIG_OPTION: "1" },
          }),
        },
        selfInvocation: yield* resolveSelfInvocation(),
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const selectionA = { instanceId, model: "composer-2" } as const;
      const selectionB = {
        instanceId,
        model: "composer-2[fast=true]",
        options: [{ id: ACP_SESSION_MODE_OPTION_ID, value: "code" }],
      } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-partial-selection"),
        modelSelection: selectionA,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: selectionA,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const turnInput = (ordinal: number, modelSelection: ModelSelection) =>
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now,
          ordinal,
          modelSelection,
        });

      const switchToB = yield* Effect.exit(runtime.startTurn(turnInput(1, selectionB)));
      assert.isTrue(Exit.isFailure(switchToB), "the agent rejected B's mode step");
      yield* Queue.clear(protocolEvents);

      yield* runtime.startTurn(turnInput(2, selectionA));
      yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runDrain,
      );
      const modelSetsBeforePrompt: Array<unknown> = [];
      while (true) {
        const event = yield* Queue.take(protocolEvents);
        if (event.direction !== "outgoing") continue;
        const method = rawProtocolMethod(event);
        if (method === "session/prompt") break;
        if (
          method === "session/set_config_option" &&
          rawProtocolRequestParam(event, "configId") === "model"
        ) {
          modelSetsBeforePrompt.push(rawProtocolRequestParam(event, "value"));
        }
      }
      assert.deepEqual(
        modelSetsBeforePrompt,
        ["composer-2"],
        "the native model was left on B, so the turn on A must set it back first",
      );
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
      ]);
      yield* makeAcpReplayCompletenessAssertion(fileSystem, statusPath, transcript);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  // regression: #21499 turns blocked only on T3 thread waits must show as waiting
  it.effect.each(["agent_message_chunk"] as const)(
    "keeps named ACP %s open while deriving thread wait execution state",
    (sessionUpdate) =>
      Effect.gen(function* () {
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let handler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        const instanceId = ProviderInstanceId.make("acp-named-stream-wait");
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
                    const updates = [
                      {
                        sessionUpdate,
                        messageId: "named-stream",
                        content: { type: "text", text: "Waiting for the child result" },
                      },
                      {
                        sessionUpdate: "tool_call",
                        toolCallId: "wait",
                        title: "Wait for the child",
                        status: "in_progress",
                        rawInput: {
                          server: "t3-code",
                          tool: "t3_thread_wait",
                          arguments: { threadId: "child" },
                        },
                        _meta: { is_mcp_tool_call: true },
                      },
                      {
                        sessionUpdate: "tool_call",
                        toolCallId: "command",
                        kind: "execute",
                        title: "Run command",
                        status: "in_progress",
                        rawInput: { command: "pwd" },
                      },
                      {
                        sessionUpdate: "tool_call_update",
                        toolCallId: "command",
                        status: "completed",
                      },
                      {
                        sessionUpdate: "tool_call_update",
                        toolCallId: "wait",
                        status: "completed",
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
        const threadId = ThreadId.make("thread-acp-named-stream-wait");
        const modelSelection = { instanceId, model: "default" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("session-acp-named-stream-wait"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const input = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
        });
        yield* runtime.startTurn(input);
        const events = yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        );
        const retained = new Map<string, OrchestrationV2TurnItem>();
        const states: Array<boolean> = [];
        for (const event of events) {
          if (event.type !== "turn_item.updated") continue;
          const item = event.turnItem;
          retained.set(item.id, item);
          if (item.type !== "dynamic_tool" && item.type !== "command_execution") continue;
          const streams = [...retained.values()].filter(
            (entry) => entry.type === "assistant_message" || entry.type === "reasoning",
          );
          assert.deepEqual(
            streams.map((entry) => [entry.type, entry.status]),
            [
              [
                sessionUpdate === "agent_message_chunk" ? "assistant_message" : "reasoning",
                "completed",
              ],
            ],
          );
          states.push(
            deriveBlockedOnThreadWait({
              activeRun: { id: input.runId, status: "running" },
              turnItems: [...retained.values()],
            }),
          );
        }
        assert.deepEqual(states, [true, false, true, false]);
      }).pipe(Effect.provide(layerTest)),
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
      label: "named assistant messages interleave",
      steps: [answer("a", "A1 "), answer("b", "B1"), answer("a", "A2")],
      expected: [
        ["assistant_message", "A1 A2"],
        ["assistant_message", "B1"],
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
    {
      label: "opaque ids differ only in surrounding whitespace",
      steps: [answer("answer", "A"), answer(" answer ", "B")],
      expected: [
        ["assistant_message", "A"],
        ["assistant_message", "B"],
      ],
    },
    {
      label: "a chunk continues a full update with the same whitespace-padded id",
      steps: [agentMessage(" answer ", "A"), answer(" answer ", "B")],
      expected: [["assistant_message", "AB"]],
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

  it.effect("ignores a text flush scheduled before an ACP segment resumed", () =>
    Effect.gen(function* () {
      const events = yield* runScriptedTextTurn([
        answer("answer", "A"),
        answer("answer", "B"),
        thought("thought", "Thinking"),
        { advance: "30 millis" },
        answer("answer", "C"),
        answer("answer", "D"),
        { advance: "20 millis" },
        answer("answer", "E"),
        { advance: "30 millis" },
      ]);
      const snapshots = events.flatMap((event) =>
        event.type === "message.updated" && event.message.role === "assistant"
          ? [[event.message.text, event.message.streaming]]
          : [],
      );
      assert.deepEqual(snapshots, [
        ["A", true],
        ["AB", false],
        ["ABC", true],
        ["ABCDE", true],
        ["ABCDE", false],
      ]);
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
      label: "a preamble with trailing whitespace precedes a sequential tool call and reply",
      steps: [
        answer(undefined, "Let me check the config file. "),
        {
          sessionUpdate: "tool_call",
          toolCallId: "seq-ws",
          title: "Read config.json",
          kind: "read",
          status: "in_progress",
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "seq-ws",
          status: "completed",
        },
        answer(undefined, "Found the issue."),
      ],
      expectedAssistants: ["Let me check the config file. ", "Found the issue."],
    },
    {
      label: "a preamble containing an unpaired ** precedes a sequential tool call and reply",
      steps: [
        answer(undefined, "I'll search **/*.ts for usages."),
        {
          sessionUpdate: "tool_call",
          toolCallId: "seq-glob",
          title: "Read **/*.ts",
          kind: "read",
          status: "in_progress",
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "seq-glob",
          status: "completed",
        },
        answer(undefined, "Found 3 usages."),
      ],
      expectedAssistants: ["I'll search **/*.ts for usages.", "Found 3 usages."],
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
    {
      label: "a terse preamble without punctuation precedes a tool call and fresh reply",
      steps: [
        answer(undefined, "Checking"),
        {
          sessionUpdate: "tool_call",
          toolCallId: "seq-2",
          title: "Read config.json",
          kind: "read",
          status: "in_progress",
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "seq-2",
          status: "completed",
        },
        answer(undefined, "Found the issue."),
      ],
      expectedAssistants: ["Checking", "Found the issue."],
    },
    {
      label: "a terse unnamed preamble precedes a tool call and an identified reply",
      steps: [
        answer(undefined, "Checking"),
        {
          sessionUpdate: "tool_call",
          toolCallId: "seq-3",
          title: "Read config.json",
          kind: "read",
          status: "in_progress",
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "seq-3",
          status: "completed",
        },
        answer("reply-1", "Found the issue."),
      ],
      expectedAssistants: ["Checking", "Found the issue."],
    },
    {
      label: "a terse preamble precedes a tool call and a lowercase reply",
      steps: [
        answer(undefined, "Checking"),
        {
          sessionUpdate: "tool_call",
          toolCallId: "seq-lower",
          title: "Read config.json",
          kind: "read",
          status: "in_progress",
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "seq-lower",
          status: "completed",
        },
        answer(undefined, "found the issue."),
      ],
      expectedAssistants: ["Checking", "found the issue."],
    },
    {
      label: "a preamble without punctuation precedes a tool call and a digit-led reply",
      steps: [
        answer(undefined, "Running the tests"),
        {
          sessionUpdate: "tool_call",
          toolCallId: "seq-digit",
          title: "Read config.json",
          kind: "read",
          status: "in_progress",
        },
        {
          sessionUpdate: "tool_call_update",
          toolCallId: "seq-digit",
          status: "completed",
        },
        answer(undefined, "2 tests failed."),
      ],
      expectedAssistants: ["Running the tests", "2 tests failed."],
    },
    {
      label: "a preamble without punctuation precedes a still-running tool and a reply",
      steps: [
        answer(undefined, "Let me start the dev server with `vp run dev`"),
        {
          sessionUpdate: "tool_call",
          toolCallId: "seq-running",
          title: "vp run dev",
          kind: "execute",
          status: "in_progress",
          rawInput: { command: "vp run dev" },
        },
        answer(undefined, "The server is starting in the background."),
      ],
      expectedAssistants: [
        "Let me start the dev server with `vp run dev`",
        "The server is starting in the background.",
      ],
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

  it.effect(
    "keeps a named pre-tool assistant message out of final_answer when a new named reply follows",
    () =>
      Effect.gen(function* () {
        const events = yield* runScriptedTextTurn([
          answer("msg-pre-tool", "Neither follow-up has landed on main yet. Checking the branch."),
          {
            sessionUpdate: "tool_call",
            toolCallId: "tool-1",
            title: "jj status",
            kind: "execute",
            status: "in_progress",
            rawInput: { command: "jj status" },
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-1",
            status: "completed",
          },
          answer("msg-post-tool", "Both follow-ups are ready to merge."),
        ]);
        const latestById = new Map<string, OrchestrationV2TurnItem>();
        for (const event of events) {
          if (event.type !== "turn_item.updated") continue;
          latestById.set(String(event.turnItem.id), event.turnItem);
        }
        const ordered = [...latestById.values()].toSorted((a, b) => a.ordinal - b.ordinal);
        const assistants = ordered.flatMap((item) =>
          item.type === "assistant_message" ? [item] : [],
        );
        assert.equal(assistants.length, 2);
        assert.equal(assistants[0]?.phase, undefined);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "reopens a named assistant message intact when an interleaved tool call runs mid-message",
    () =>
      Effect.gen(function* () {
        const events = yield* runScriptedTextTurn([
          answer("msg-same", "First part. "),
          { advance: "1 second" as const },
          {
            sessionUpdate: "tool_call",
            toolCallId: "interleaved-1",
            title: "ls",
            kind: "execute",
            status: "in_progress",
            rawInput: { command: "ls" },
          },
          {
            sessionUpdate: "tool_call_update",
            toolCallId: "interleaved-1",
            status: "completed",
          },
          answer("msg-same", "Second part."),
        ]);
        const history = new Map<
          string,
          Array<Extract<OrchestrationV2TurnItem, { type: "assistant_message" }>>
        >();
        for (const event of events) {
          if (event.type !== "turn_item.updated" || event.turnItem.type !== "assistant_message") {
            continue;
          }
          const key = String(event.turnItem.id);
          history.set(key, [...(history.get(key) ?? []), event.turnItem]);
        }
        assert.equal(history.size, 1);
        const snaps = [...history.values()][0]!;
        assert.equal(new Set(snaps.map((item) => item.ordinal)).size, 1);
        assert.equal(new Set(snaps.map((item) => DateTime.formatIso(item.startedAt!))).size, 1);
        assert.equal(snaps.at(-1)?.text, "First part. Second part.");
        assert.equal(snaps.at(-1)?.status, "completed");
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

  it.effect("starts a new replay message after ACP v2 plan boundaries", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("acp-test-v2-plan-replay-boundary");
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
      const threadId = ThreadId.make("thread-acp-v2-plan-replay-boundary");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-v2-plan-replay-boundary"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      assert.isDefined(sessionUpdateHandler);

      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "before plan" },
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "plan_update",
          plan: {
            type: "items",
            planId: "plan-1",
            entries: [{ content: "Continue", priority: "medium", status: "in_progress" }],
          },
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "after plan" },
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "weighing it" },
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_thought",
          messageId: "whole-thought",
          content: [{ type: "text", text: "settled on it" }],
        },
      });

      const snapshot = yield* runtime.readThreadSnapshot({ providerThread });
      assert.deepEqual(
        snapshot.messages.map((message) => message.text),
        ["before plan", "after plan", "weighing it", "settled on it"],
      );
      assert.deepEqual(
        snapshot.reasoningMessageIds,
        snapshot.messages.slice(2).map((message) => message.id),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("strips T3 instructions from a replayed long prompt before the display limit", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const prompt = `Summarize this log.\n${"x".repeat(70_000)}`;
      const instanceId = ProviderInstanceId.make("acp-test-v2-long-replay-unwrap");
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
      const threadId = ThreadId.make("thread-acp-v2-long-replay-unwrap");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-v2-long-replay-unwrap"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      assert.isDefined(sessionUpdateHandler);

      const envelope = t3AcpPromptWithInstructions({
        prompt,
        state: {
          interactionMode: "default",
          hasT3Mcp: false,
          hasDeviceTools: false,
          hasBrowserTools: false,
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: envelope },
        },
      });
      yield* sessionUpdateHandler!({
        sessionId: "mock-session-1",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "three" },
        },
      });
      const loaded = yield* runtime.readThreadSnapshot({ providerThread });
      assert.deepEqual(
        loaded.messages.map((m) => `${m.role}:${m.text}`),
        [`user:${prompt.slice(0, 65_536)}`, "assistant:three"],
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("unwraps long T3 prompts replayed in chunks and echoed live", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const state = {
        interactionMode: "default",
        hasT3Mcp: false,
        hasDeviceTools: false,
        hasBrowserTools: false,
      } as const;
      const prompt = `${"x".repeat(79_997)}END`;
      const envelope = t3AcpPromptWithInstructions({ prompt, state });
      const runtimeBlock = `\n${buildRuntimeInstructions({ harness: "acp", model: "default" })}`;

      const replayed = (label: string, chunks: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          let sessionUpdateHandler:
            | Parameters<RuntimeService["handleSessionUpdate"]>[0]
            | undefined;
          const instanceId = ProviderInstanceId.make(`acp-test-v2-chunk-replay-${label}`);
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
          const threadId = ThreadId.make(`thread-acp-v2-chunk-replay-${label}`);
          const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          });
          const modelSelection = { instanceId, model: "default" } as const;
          const runtime = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make(`provider-session-chunk-replay-${label}`),
            modelSelection,
            runtimePolicy,
          });
          const providerThread = yield* runtime.ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
          });
          assert.isDefined(sessionUpdateHandler);
          for (const chunk of chunks) {
            yield* sessionUpdateHandler!({
              sessionId: "mock-session-1",
              update: {
                sessionUpdate: "user_message_chunk",
                messageId: "user-1",
                content: { type: "text", text: chunk },
              },
            });
          }
          const loaded = yield* runtime.readThreadSnapshot({ providerThread });
          return loaded.messages.map((m) => m.text);
        });

      // A model change can resend just the runtime block after a plain follow-up.
      const followUp = prompt.slice(0, 65_000);
      assert.deepEqual(yield* replayed("suffix", [`${followUp}${runtimeBlock}`]), [followUp]);
      assert.deepEqual(yield* replayed("block", ["Continue.", runtimeBlock.trimStart()]), [
        "Continue.",
      ]);
      // Each chunk is cut on its own: only the runtime text goes, not the user's tail.
      const splitFollowUp = `${"a".repeat(15_000)}${"b".repeat(64_997)}END`;
      assert.deepEqual(
        yield* replayed("split", [
          splitFollowUp.slice(0, 15_000),
          `${splitFollowUp.slice(15_000)}${runtimeBlock}`,
        ]),
        [splitFollowUp],
      );
      // A quote whose closing tag lands on the cut is judged by the uncut text, which goes on.
      const block = runtimeBlock.trimStart();
      const quoted = `${"z".repeat(65_536 - block.length)}${block} Why?`;
      assert.deepEqual(yield* replayed("quoted", [quoted]), [quoted.slice(0, 65_536)]);

      const tailSplit = envelope.length - 65_000;
      assert.deepEqual(
        yield* replayed("tail", [
          envelope.slice(0, tailSplit),
          `${envelope.slice(tailSplit)}${runtimeBlock}`,
        ]),
        [prompt],
      );
      assert.deepEqual(yield* replayed("cut", [envelope, runtimeBlock]), [prompt.slice(0, 65_536)]);
      assert.deepEqual(yield* replayed("head", [envelope.slice(0, 10), envelope.slice(10)]), [
        prompt.slice(0, 65_536),
      ]);

      let liveHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const liveInstanceId = ProviderInstanceId.make("acp-test-v2-long-echo-live");
      const liveAdapter = yield* makeAcpAdapterV2({
        instanceId: liveInstanceId,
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
                  liveHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: () =>
                Effect.gen(function* () {
                  assert.isDefined(liveHandler);
                  yield* liveHandler!({
                    sessionId: "mock-session-1",
                    update: {
                      sessionUpdate: "user_message",
                      messageId: "user-1",
                      content: [{ type: "text", text: `${envelope}${runtimeBlock}` }],
                    },
                  });
                  return { stopReason: "end_turn" as const };
                }),
            }),
          }),
        },
        selfInvocation,
      });
      const liveThreadId = ThreadId.make("thread-acp-v2-long-echo-live");
      const livePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const liveModel = { instanceId: liveInstanceId, model: "default" } as const;
      const liveSession = yield* liveAdapter.openSession({
        threadId: liveThreadId,
        providerSessionId: ProviderSessionId.make("provider-session-long-echo-live"),
        modelSelection: liveModel,
        runtimePolicy: livePolicy,
      });
      const collected = yield* liveSession.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runCollect,
        Effect.forkScoped,
      );
      const liveProviderThread = yield* liveSession.ensureThread({
        threadId: liveThreadId,
        modelSelection: liveModel,
        runtimePolicy: livePolicy,
      });
      yield* liveSession.startTurn(
        makeTurnInput({
          threadId: liveThreadId,
          providerThread: liveProviderThread,
          instanceId: liveInstanceId,
          runtimePolicy: livePolicy,
          modelSelection: liveModel,
          now: yield* DateTime.now,
          ordinal: 1,
          messageText: "go",
        }),
      );
      const events = yield* Fiber.join(collected);
      const echoed = events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "user_message"
          ? [event.turnItem]
          : [],
      );
      assert.isAbove(echoed.length, 0);
      assert.isTrue(echoed.every((i) => i.text === prompt.slice(0, 65_536)));
    }).pipe(Effect.provide(layerTest)),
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

  it.effect("emits coalesced subagent text before a failed turn's terminal", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type Runtime = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let handler: Parameters<Runtime["handleSessionUpdate"]>[0] | undefined;
      const instanceId = ProviderInstanceId.make("devin-failed-flush");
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
                          title: "Answer",
                          task: "Reply ONE.",
                        },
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
                  ] satisfies Array<EffectAcpSchema.SessionUpdate>;
                  for (const update of updates)
                    yield* handler!({ sessionId: "mock-session-1", update });
                  return yield* new EffectAcpErrors.AcpRequestError({
                    code: -32603,
                    errorMessage: "prompt failed",
                  });
                }),
            }),
          }),
        },
      });
      const threadId = ThreadId.make("devin-failed-flush-parent");
      const modelSelection = { instanceId, model: "default" };
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("devin-failed-flush-session"),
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
      const terminal = events.at(-1);
      assert.equal(terminal?.type === "turn.terminal" ? terminal.status : undefined, "failed");
      const childText = events.flatMap((event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.type === "assistant_message" &&
        event.turnItem.threadId !== threadId
          ? [event.turnItem.text]
          : [],
      );
      assert.equal(childText.at(-1), "ONE");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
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

  it.effect("keeps protocol diagnostics off unless a protocol logger is supplied", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const runTurn = Effect.fn("AcpAdapterV2.testProtocolLoggingTurn")(function* (
        name: string,
        nativeLogging?: NonNullable<Parameters<typeof makeAcpAdapterV2>[0]["nativeLogging"]>,
      ) {
        const events: Array<EffectAcpProtocol.AcpProtocolLogEvent> = [];
        const instanceId = ProviderInstanceId.make(`acp-test-${name}`);
        const threadId = ThreadId.make(`thread-acp-${name}`);
        const makeRuntime = makeMockRuntime({ childProcessSpawner, mockAgentPath });
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: (runtimeInput) =>
              makeRuntime({
                ...runtimeInput,
                protocolLogging: {
                  ...runtimeInput.protocolLogging,
                  logger: (event) =>
                    Effect.sync(() => void events.push(event)).pipe(
                      Effect.andThen(runtimeInput.protocolLogging.logger?.(event) ?? Effect.void),
                    ),
                },
              }),
          },
          selfInvocation,
          ...(nativeLogging === undefined ? {} : { nativeLogging }),
        });
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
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
        const terminal = yield* runtime.events.pipe(
          Stream.filter((event) => event.type === "turn.terminal"),
          Stream.runHead,
        );
        assert.equal(Option.getOrThrow(terminal).status, "completed");
        return events;
      });

      assert.deepEqual(yield* runTurn("protocol-logging-default"), []);

      const explicit: Array<EffectAcpProtocol.AcpProtocolLogEvent> = [];
      yield* runTurn("protocol-logging-explicit", () => ({
        protocolLogging: {
          logIncoming: true,
          logOutgoing: true,
          logger: (event) => Effect.sync(() => void explicit.push(event)),
        },
      }));
      assert.isTrue(explicit.some((e) => e.direction === "incoming" && e.stage === "raw"));
      assert.isTrue(explicit.some((e) => e.direction === "outgoing"));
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
        { input: "false", output: "boom: permission denied" },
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
      assert.deepInclude(
        items.flatMap((item) =>
          item.type === "command_execution" ? [{ input: item.input, output: item.output }] : [],
        ),
        {
          input: "npm test",
          output: "compiled 3 files\nerror TS2304: Cannot find name 'x'\n",
        },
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
      assert.deepEqual(fileSearch("structured-search-single-file"), {
        pattern: "name",
        results: [
          { fileName: "package.json", line: 2, preview: '  "name": "t3",' },
          { fileName: "package.json", line: 3, preview: '  "version": "0.0.0",' },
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
      assert.equal(webItem("grok-web-fetch", "completed")?.title, "Fetch: https://t3.codes");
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

  it.live("enables model switching when session/load answers with a model after replay idle", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      const lateConfigOptions = yield* Deferred.make<void>();
      let acpRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"] | undefined;
      const publishedConfigurations: Array<ReadonlyArray<EffectAcpSchema.SessionConfigOption>> = [];
      const instanceId = ProviderInstanceId.make("acp-test-late-session-load");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          onSessionConfigurationUpdate: (configOptions) =>
            Effect.sync(() => {
              publishedConfigurations.push(configOptions);
            }),
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: {
              T3_ACP_DELAY_LOAD_SESSION_AFTER_REPLAY: "1",
              T3_ACP_LOAD_SESSION_DELAY_MS: "500",
            },
            sessionLoadReplayIdleGap: "100 millis",
            wrapRuntime: (runtime) => {
              acpRuntime = runtime;
              return {
                ...runtime,
                getEvents: () =>
                  runtime
                    .getEvents()
                    .pipe(
                      Stream.tap((event) =>
                        event._tag === "ConfigOptionsUpdated"
                          ? Deferred.succeed(lateConfigOptions, undefined)
                          : Effect.void,
                      ),
                    ),
              };
            },
          }),
        },
        selfInvocation,
      });
      const runtime = yield* adapter.openSession({
        threadId: ThreadId.make("thread-acp-late-session-load"),
        providerSessionId: ProviderSessionId.make("provider-session-acp-late-session-load"),
        modelSelection: { instanceId, model: "default" },
        runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        }),
        initialNativeThreadId: "mock-session-1",
      });

      yield* Deferred.await(lateConfigOptions).pipe(Effect.timeoutOption("5 seconds"));
      yield* acpRuntime!.drainEvents;

      assert.isTrue(
        runtime.providerSession.capabilities.sessions.supportsModelSwitchInSession,
        "model switching stays disabled after the late session/load response offered a model",
      );
      // Registry agents fill their model picker from this callback.
      assert.equal(
        publishedConfigurations.filter((options) =>
          options.some((option) => option.category === "model"),
        ).length,
        1,
        "the late session/load configuration must reach the catalog exactly once",
      );
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  // The session manager releases an idle runtime after 2 minutes only when it can restore it.
  it.live.each([
    { restore: "session/load", agentCapabilities: { loadSession: true }, canResume: true },
    { restore: "no restore capabilities", agentCapabilities: {}, canResume: false },
    {
      restore: "a persisted thread but no load or resume support",
      agentCapabilities: { loadSession: false },
      initialNativeThreadId: "persisted-session",
      canResume: false,
    },
  ])(
    "opens a fresh session and reports restart support with $restore",
    ({ agentCapabilities, canResume, initialNativeThreadId }) =>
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
        const input = {
          threadId: ThreadId.make("thread-acp-can-resume"),
          providerSessionId: ProviderSessionId.make("provider-session-acp-can-resume"),
          modelSelection: { instanceId, model: "default" },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: directory,
          }),
          ...(initialNativeThreadId === undefined ? {} : { initialNativeThreadId }),
        };
        const runtime = yield* adapter.openSession(input);
        assert.strictEqual(runtime.canResumeAfterRestart, canResume);
        const thread = yield* runtime.ensureThread(input);
        assert.equal(thread.nativeThreadRef?.nativeId, sessionId);
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.live("applies the thread's model after a late session/load that lands during open", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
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
        selfInvocation: yield* resolveSelfInvocation(),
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

  // Adoption either reaches the adapter after openSession configured the
  // provisional setup, or before it, so openSession configures the adopted one.
  it.live.each([false, true])(
    "restores the native build mode after a Plan turn that followed a late session/load (adopted before configuration: %s)",
    (adoptedBeforeConfiguration) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const path = yield* Path.Path;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* path.fromFileUrl(
          new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
        );
        const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
        const adopted = yield* Deferred.make<void>();
        const adoptionHandled = yield* Deferred.make<void>();
        let holdFirstModeRead = adoptedBeforeConfiguration;
        let acpRuntime: AcpSessionRuntime.AcpSessionRuntime["Service"] | undefined;
        const instanceId = ProviderInstanceId.make("acp-test-late-session-load-plan");
        const threadId = ThreadId.make("thread-acp-late-session-load-plan");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            onSessionEvent: (event) =>
              event._tag === "SessionSetupAdopted"
                ? Deferred.succeed(adoptionHandled, undefined).pipe(Effect.asVoid)
                : Effect.void,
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
                return {
                  ...runtime,
                  getModeState: Effect.suspend(() => {
                    if (!holdFirstModeRead) return runtime.getModeState;
                    holdFirstModeRead = false;
                    return Deferred.await(adoptionHandled).pipe(
                      Effect.andThen(runtime.getModeState),
                    );
                  }),
                  getEvents: () =>
                    runtime
                      .getEvents()
                      .pipe(
                        Stream.tap((event) =>
                          event._tag === "SessionSetupAdopted"
                            ? Deferred.succeed(adopted, undefined)
                            : Effect.void,
                        ),
                      ),
                };
              },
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
        const planPolicy = policy("plan");
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-late-load-plan"),
          modelSelection,
          runtimePolicy: planPolicy,
          initialNativeThreadId: "mock-session-1",
        });
        yield* Deferred.await(adopted).pipe(Effect.timeoutOption("5 seconds"));
        yield* acpRuntime!.drainEvents;
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy: planPolicy,
        });
        yield* Queue.clear(protocolEvents);
        const now = yield* DateTime.now;
        const runTurn = Effect.fnUntraced(function* (
          ordinal: number,
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
        ) {
          yield* runtime.startTurn(
            makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal }),
          );
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runDrain,
          );
          const modeValues: Array<unknown> = [];
          while (true) {
            const event = yield* Queue.take(protocolEvents);
            if (event.direction !== "outgoing") continue;
            const request = rawProtocolRequest(event);
            if (request?.method === "session/prompt") return modeValues;
            if (request?.method === "session/set_config_option") {
              modeValues.push((request.params as { readonly value?: unknown }).value);
            }
          }
        });

        // Configured against the adopted setup, openSession already switched to Plan.
        assert.deepEqual(
          yield* runTurn(0, planPolicy),
          adoptedBeforeConfiguration ? [] : ["architect"],
        );
        assert.deepEqual(
          yield* runTurn(1, policy("default")),
          ["ask"],
          "Build must restore the mode the late session/load reported, not the provisional setup's",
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

  it.live("[#64835] opening a required session fails instead of starting another one", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const instanceId = ProviderInstanceId.make("acp-test-required-session");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath: yield* bundledMockAgentPath,
            protocolEvents,
            environment: () => ({ T3_ACP_FAIL_LOAD_SESSION: "1" }),
          }),
        },
        selfInvocation: yield* resolveSelfInvocation(),
      });
      const opened = yield* adapter
        .openSession({
          threadId: ThreadId.make("thread-acp-required-session"),
          providerSessionId: ProviderSessionId.make("provider-session-acp-required-session"),
          modelSelection: { instanceId, model: "default" },
          runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          }),
          initialNativeThreadId: "missing-session",
          requireExistingSession: true,
        })
        .pipe(Effect.result);
      assert.equal(opened._tag, "Failure");
      const startupMethods = yield* pollProtocolMethods(protocolEvents);
      assert.equal(startupMethods.filter((method) => method === "session/resume").length, 1);
      assert.notInclude(startupMethods, "session/new");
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

  it.live("clears the launch step once a replacement session replaces a terminated agent", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const runtimeInputs: AcpAdapterV2RuntimeInput[] = [];
      const baseMakeRuntime = makeMockRuntime({ childProcessSpawner, mockAgentPath });
      const instanceId = ProviderInstanceId.make("acp-test-replacement-clears-launch");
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
      const threadId = ThreadId.make("thread-acp-replacement-clears-launch");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-replacement-clears-launch"),
        modelSelection,
        runtimePolicy,
      });
      const original = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
      yield* runtimeInputs[0]!.onTermination!(
        new EffectAcpErrors.AcpTransportError({ detail: "Injected termination", cause: "test" }),
      );
      assert.equal(runtime.providerSession.startupPhase, "launch");

      yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
        existingProviderThread: { ...original, nativeThreadRef: null },
        forceNewNativeThread: true,
      });
      // The replacement agent is running, so the next send does not show it starting.
      assert.isUndefined(runtime.providerSession.startupPhase);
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

  it.effect("fails a silent prompt with the failure its outcome check recorded", () =>
    Effect.gen(function* () {
      const badGateway = {
        class: "provider_error",
        message: "Bad Gateway: Failed to connect to backend API",
        code: "502 Bad Gateway",
        retryable: true,
      } as const;
      // The agent logs the upstream error and leaves session/prompt open.
      const harness = yield* makePromptInactivityHarness({
        environment: () => ({ T3_ACP_HANG_PROMPT_FOREVER: "1" }),
        watchPromptOutcome: () =>
          Effect.succeed((_result, options) =>
            Effect.succeed(
              options?.retired === true
                ? { failure: badGateway, threadDisposition: "reusable" as const }
                : undefined,
            ),
          ),
      });
      yield* harness.startTurn(1);
      yield* TestClock.adjust("15 minutes");
      const [silent] = yield* harness.terminals(1);
      assert.equal(silent?.status, "failed");
      assert.deepEqual(silent?.failure, badGateway);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("retires a silent prompt whose outcome check dies", () =>
    Effect.gen(function* () {
      const harness = yield* makePromptInactivityHarness({
        environment: () => ({ T3_ACP_HANG_PROMPT_FOREVER: "1" }),
        watchPromptOutcome: () => Effect.succeed(() => Effect.die("session log unreadable")),
      });
      yield* harness.startTurn(1);
      yield* TestClock.adjust("15 minutes");
      const [silent] = yield* harness.terminals(1);
      assert.equal(silent?.status, "failed");
      assert.include(silent?.failure?.message, "15 minutes");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect(
    "extends the prompt inactivity deadline while background activity progresses or holds the deadline, and retires once it stops or defects",
    () =>
      Effect.gen(function* () {
        let activity: AcpPromptBackgroundActivity | undefined = {
          holdsDeadline: false,
          progressTokens: ["worker-1:10:0", "worker-2:5:0"],
        };
        const harness = yield* makePromptInactivityHarness({
          environment: () => ({ T3_ACP_HANG_PROMPT_FOREVER: "1" }),
          readPromptBackgroundActivity: () => Effect.sync(() => activity),
        });
        yield* harness.startTurn(1);

        // An advancing worker extends the deadline past 15 minutes.
        activity = { holdsDeadline: false, progressTokens: ["worker-1:40:1", "worker-2:5:0"] };
        yield* TestClock.adjust("15 minutes");
        assert.equal(yield* Queue.take(harness.inactivityChecks), "rearm");
        assert.isTrue(yield* harness.nextTurnRejected(2));

        // holdsDeadline: true keeps the turn alive even with unchanged progress.
        activity = { holdsDeadline: true, progressTokens: ["worker-1:40:1", "worker-2:5:0"] };
        yield* TestClock.adjust("15 minutes");
        assert.equal(yield* Queue.take(harness.inactivityChecks), "rearm");
        assert.isTrue(yield* harness.nextTurnRejected(2));

        // A worker that parks is not progress: the stalled one left retires after 15 minutes.
        activity = { holdsDeadline: false, progressTokens: ["worker-2:5:0"] };
        yield* TestClock.adjust("15 minutes");
        assert.equal(yield* Queue.take(harness.inactivityChecks), "retired");
        const [silent] = yield* harness.terminals(1);
        assert.equal(silent?.status, "failed");
        assert.include(silent?.failure?.message, "15 minutes");

        // A defect in readPromptBackgroundActivity fails closed and still retires at 15 minutes.
        const defectHarness = yield* makePromptInactivityHarness({
          environment: () => ({ T3_ACP_HANG_PROMPT_FOREVER: "1" }),
          readPromptBackgroundActivity: () => Effect.die("background probe crashed"),
        });
        yield* defectHarness.startTurn(1);
        yield* TestClock.adjust("15 minutes");
        assert.equal(yield* Queue.take(defectHarness.inactivityChecks), "retired");
        const [defected] = yield* defectHarness.terminals(1);
        assert.equal(defected?.status, "failed");
        assert.include(defected?.failure?.message, "15 minutes");

        // A finished reply does not make the turn completed when retirement stops stalled work.
        const stalledHarness = yield* makePromptInactivityHarness({
          environment: () => ({ T3_ACP_HANG_PROMPT_FOREVER: "1" }),
          watchPromptOutcome: () => Effect.succeed(() => Effect.succeed("completed" as const)),
          readPromptBackgroundActivity: () =>
            Effect.succeed({ holdsDeadline: false, progressTokens: ["worker-1:40:1"] }),
        });
        yield* stalledHarness.startTurn(1);
        yield* TestClock.adjust("15 minutes");
        assert.equal(yield* Queue.take(stalledHarness.inactivityChecks), "retired");
        const [stalled] = yield* stalledHarness.terminals(1);
        assert.equal(stalled?.status, "failed");
        assert.include(stalled?.failure?.message, "15 minutes");
      }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  // regression: a finished coordinator reply recycled the agent 10 seconds after usage_update,
  // killing native swarm work that the inactivity watchdog still protected.
  it.effect.each([
    { label: "keeps a parked worker's running render alive", work: "render" },
    { label: "keeps a working worker with no open tool alive", work: "worker" },
    { label: "recycles a finished prompt with no native swarm work", work: "none" },
  ] as const)("verifying a finished silent reply $label", ({ work }) =>
    Effect.gen(function* () {
      let activity: AcpPromptBackgroundActivity | undefined =
        work === "render"
          ? { holdsDeadline: true, progressTokens: [] }
          : work === "worker"
            ? { holdsDeadline: false, progressTokens: ["worker:10:0"] }
            : undefined;
      const harness = yield* makePromptInactivityHarness({
        environment: () => ({ T3_ACP_HANG_PROMPT_FOREVER: "1" }),
        unsettledReplyVerifyGrace: "10 seconds",
        watchPromptOutcome: () => Effect.succeed(() => Effect.succeed("completed" as const)),
        readPromptBackgroundActivity: () => Effect.sync(() => activity),
      });
      yield* harness.startTurn(1);
      yield* harness.emitUpdate({
        sessionId: "mock-session-1",
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done." } },
      });
      yield* harness.emitUpdate({
        sessionId: "mock-session-1",
        update: { sessionUpdate: "usage_update", used: 9000, size: 1048576 },
      });
      // The worker's progress before the early check must still count at the 15 minute check.
      if (work === "worker") activity = { holdsDeadline: false, progressTokens: ["worker:40:1"] };
      yield* TestClock.adjust("10 seconds");
      if (work === "none") {
        const [verified] = yield* harness.terminals(1);
        assert.equal(verified?.status, "completed");
        return;
      }
      assert.isTrue(yield* harness.nextTurnRejected(2), "the agent must stay alive");
      yield* TestClock.adjust("15 minutes");
      assert.equal(yield* Queue.take(harness.inactivityChecks), "rearm");
      if (work === "render") {
        // Once the render ends, the watchdog retires the finished turn.
        activity = undefined;
        yield* TestClock.adjust("15 minutes");
        assert.equal(yield* Queue.take(harness.inactivityChecks), "retired");
        const [finished] = yield* harness.terminals(1);
        assert.equal(finished?.status, "completed");
      } else {
        // A worker that stalls is retired as silent, never recycled early.
        yield* TestClock.adjust("15 minutes");
        assert.equal(yield* Queue.take(harness.inactivityChecks), "retired");
        const [stalled] = yield* harness.terminals(1);
        assert.equal(stalled?.status, "failed");
      }
      assert.lengthOf(harness.natives, 1);
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("bounds a hung background activity read and never holds Stop behind it", () =>
    Effect.gen(function* () {
      const reads = yield* Queue.unbounded<void>();
      const hungRead = () =>
        Queue.offer(reads, undefined).pipe(
          Effect.andThen(Effect.promise(() => new Promise<never>(() => {}))),
        );
      // A hung baseline delays the send by the read bound, and a hung check still retires.
      const hung = yield* makePromptInactivityHarness({
        environment: () => ({ T3_ACP_HANG_PROMPT_FOREVER: "1" }),
        readPromptBackgroundActivity: hungRead,
      });
      const sending = yield* hung.startTurn(1).pipe(Effect.forkScoped);
      yield* Queue.take(reads);
      yield* TestClock.adjust("5 seconds");
      yield* Fiber.join(sending);
      yield* TestClock.adjust("15 minutes");
      yield* Queue.take(reads);
      yield* TestClock.adjust("5 seconds");
      assert.equal(yield* Queue.take(hung.inactivityChecks), "retired");
      const [retired] = yield* hung.terminals(1);
      assert.equal(retired?.status, "failed");
      assert.include(retired?.failure?.message, "15 minutes");

      // Stop completes while the deadline check's read is still pending.
      let hangChecks = false;
      const cancelled = yield* Deferred.make<void>();
      const stoppable = yield* makePromptInactivityHarness({
        environment: () => ({}),
        cancelled,
        wrapPrompt: () => (_payload, options) =>
          (options?.dispatched === undefined
            ? Effect.void
            : Deferred.succeed(options.dispatched, undefined)
          ).pipe(
            Effect.andThen(Deferred.await(cancelled)),
            Effect.as({ stopReason: "cancelled" as const }),
          ),
        readPromptBackgroundActivity: () => (hangChecks ? hungRead() : Effect.undefined),
      });
      yield* stoppable.startTurn(1);
      const running = yield* stoppable.runtime.events.pipe(
        Stream.filter((event) => event.type === "provider_turn.updated"),
        Stream.runHead,
      );
      if (Option.isNone(running) || running.value.type !== "provider_turn.updated") {
        throw new Error("Missing active turn");
      }
      hangChecks = true;
      yield* TestClock.adjust("15 minutes");
      yield* Queue.take(reads);
      yield* stoppable.runtime.interruptTurn({
        providerThread: stoppable.providerThread,
        providerTurnId: running.value.providerTurn.id,
      });
      const [stopped] = yield* stoppable.terminals(1);
      assert.equal(stopped?.status, "interrupted");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  // regression: #34160 a turn failed as silent right after the computer woke from sleep
  it.effect.each([
    { label: "a timer due during sleep fires on wake", timerCountsSleep: true, asleep: "2 hours" },
    { label: "the host wakes before the deadline", timerCountsSleep: true, asleep: "9 minutes" },
    {
      label: "timers pause while only wall time jumps",
      timerCountsSleep: false,
      asleep: "2 hours",
    },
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

  it.effect("sends no more prompts once a follow-up waiting on a busy agent is stopped", () =>
    Effect.gen(function* () {
      let promptCalls = 0;
      const rejected = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      const harness = yield* makePromptInactivityHarness({
        environment: () => ({}),
        cancelled,
        wrapPrompt: (prompt) => (payload, options) => {
          promptCalls += 1;
          return promptCalls === 1
            ? prompt(payload, options)
            : Deferred.succeed(rejected, undefined).pipe(
                Effect.andThen(
                  Effect.fail(
                    EffectAcpErrors.AcpRequestError.internalError(
                      "Agent is already processing. Use steer() or followUp() to queue messages, or wait for completion.",
                    ),
                  ),
                ),
              );
        },
      });
      yield* harness.startTurn(1);
      yield* harness.terminals(1);

      const stopped = yield* harness.terminals(1).pipe(Effect.forkScoped);
      yield* harness.startTurn(2);
      yield* Deferred.await(rejected);
      const providerTurnId = (yield* IdAllocator.IdAllocatorV2).derive.providerTurn({
        driver: ACP_TEST_DRIVER,
        nativeTurnId: acpScopedNativeId(
          ProviderInstanceId.make("acp-prompt-inactivity"),
          "mock-session-1:turn:2",
        ),
      });
      const interrupt = yield* harness.runtime
        .interruptTurn({ providerThread: harness.providerThread, providerTurnId })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(cancelled);
      yield* TestClock.adjust("1 second");
      const [terminal] = yield* Fiber.join(stopped);
      yield* Fiber.join(interrupt);
      assert.equal(terminal?.status, "interrupted");
      assert.equal(promptCalls, 2);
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

  it.effect("ends a running T3 MCP tool call when its session closes mid-prompt", () =>
    Effect.gen(function* () {
      const sessionScope = yield* Scope.make();
      const harness = yield* makePromptInactivityHarness({
        sessionScope,
        environment: () => ({ T3_ACP_EMIT_TRACKED_TOOL_CALL_KIND_THEN_HANG: "other" }),
      });
      const trackedToolStatus = (event: ProviderAdapter.ProviderAdapterV2Event) =>
        event.type === "turn_item.updated" &&
        event.turnItem.nativeItemRef?.nativeId === "tracked-tool-call"
          ? event.turnItem.status
          : undefined;
      yield* harness.startTurn(1);
      yield* harness.runtime.events.pipe(
        Stream.filter((event) => trackedToolStatus(event) !== undefined),
        Stream.runHead,
      );
      // t3_worktree_handoff releases the live session while its own tool call is open.
      yield* Scope.close(sessionScope, Exit.void);
      // The event queue outlives the session; only events emitted by the close remain.
      const after = yield* harness.runtime.events.pipe(
        Stream.filter((event) => trackedToolStatus(event) !== undefined),
        Stream.map(trackedToolStatus),
        Stream.takeUntil((status) => status !== "pending" && status !== "running"),
        Stream.runCollect,
        Effect.map((collected) => Array.from(collected)),
        Effect.timeoutOption("1 second"),
        Effect.forkChild,
      );
      yield* TestClock.adjust("1 second");
      const statuses = Option.getOrElse(yield* Fiber.join(after), () => []);
      // regression: #39410 the handoff's tool call stayed running after the session closed.
      assert.include(["completed", "failed", "interrupted", "cancelled"], statuses.at(-1));
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("does not poll the process ledger while a cgroup lease owns teardown", () =>
    Effect.gen(function* () {
      if ((yield* HostProcess.Platform) !== "linux") return;
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      // A directory stands in for cgroupfs: the join wrapper appends the agent
      // PID to cgroup.procs and stays in this process's cgroup, which is the
      // cgroup the lease reports.
      const leasePath = yield* fileSystem.makeTempDirectoryScoped();
      const procsPath = path.join(leasePath, "cgroup.procs");
      yield* fileSystem.writeFileString(procsPath, "");
      const relativePath = AcpSessionRuntime.parseUnifiedCgroupPath(
        NodeFS.readFileSync("/proc/self/cgroup", "utf8"),
      );
      // No unified cgroup on this host means no lease is possible, so there is
      // nothing for this test to exercise.
      if (relativePath === undefined) return;
      const processTree = AcpSessionRuntime.makePosixProcessTreeController("linux");
      const leasePids = () =>
        NodeFS.readFileSync(procsPath, "utf8").split(/\s+/).filter(Boolean).map(Number);
      const isLive = (pid: number) => {
        const identity = processTree.identity(pid);
        return identity !== undefined && !AcpSessionRuntime.posixProcessIsZombie(identity);
      };
      let leaseExists = true;
      const linuxCgroupController: AcpSessionRuntime.AcpLinuxCgroupController = {
        create: () => ({
          contains: (pid) => leasePids().includes(pid),
          exists: () => leaseExists,
          path: leasePath,
          relativePath,
          kill: () => {
            for (const pid of leasePids().filter(isLive)) process.kill(pid, "SIGKILL");
          },
          populated: () => leasePids().some(isLive),
          remove: () => {
            leaseExists = false;
          },
        }),
      };
      let childListReads = 0;
      const posixProcessTreeController: AcpSessionRuntime.AcpPosixProcessTreeController = {
        ...processTree,
        childPidsOf: (pid) => {
          childListReads += 1;
          return processTree.childPidsOf(pid);
        },
      };
      const instanceId = ProviderInstanceId.make("acp-test-cgroup-ledger-idle");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            linuxCgroupController,
            posixProcessTreeController,
            mockAgentPath,
            ownDescendantProcessGroups: true,
            ownDetachedProcessGroup: true,
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-cgroup-ledger-idle");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const sessionScope = yield* Scope.fork(yield* Scope.Scope);
      const runtime = yield* adapter
        .openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-cgroup-ledger-idle"),
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.provideService(Scope.Scope, sessionScope));
      yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
      // The agent's children are listed once, to capture the root it may
      // signal at teardown, and never again while the session is open.
      assert.equal(childListReads, 1);

      const agentPid = leasePids()[0];
      assert.isDefined(agentPid);
      yield* Scope.close(sessionScope, Exit.void);
      assert.isFalse(isLive(agentPid!), "closing the session must still tear the agent down");
      assert.isFalse(leaseExists, "closing the session must remove the lease");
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
          approvalPresentation: antigravityApprovalPresentation,
          normalizeToolCall: (toolCall) => ({ ...toolCall, kind: "execute" }),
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
            rawInput: { CommandLine: "git status" },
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
      label: "preserves Antigravity CommandLine in ID-only approval",
      kind: "execute",
      granted: true,
      commandField: "CommandLine",
      fullRequest: false,
    },
    {
      label: "preserves Antigravity CommandLine in full approval",
      kind: "execute",
      granted: true,
      commandField: "CommandLine",
      fullRequest: true,
    },
    {
      label: "preserves long Antigravity command_line in full approval",
      kind: "execute",
      granted: true,
      commandField: "command_line",
      fullRequest: true,
      longCommand: true,
    },
    {
      label: "preserves long Antigravity CommandLine in ID-only approval",
      kind: "execute",
      granted: true,
      commandField: "CommandLine",
      fullRequest: false,
      longCommand: true,
    },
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
    {
      label: "does not grant execution to an approved explicit other tool",
      kind: "other",
      requestKind: "other",
      granted: false,
    },
  ] as const)("$label", ({ kind, granted, ...testCase }) =>
    Effect.gen(function* () {
      const commandField = "commandField" in testCase ? testCase.commandField : "command";
      const command =
        "longCommand" in testCase
          ? `echo start\n${"# padding\n".repeat(1_000)}echo end`
          : "commandField" in testCase
            ? "git status --short\nprintf '%s\\n' approval-probe"
            : "git status";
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
        environment: {
          T3_ACP_EMIT_TRACKED_TOOL_CALL_KIND_THEN_HANG: kind,
          T3_ACP_TRACKED_COMMAND_FIELD: commandField,
          T3_ACP_TRACKED_COMMAND: command,
        },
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
          ...("commandField" in testCase
            ? {
                approvalPresentation: antigravityApprovalPresentation,
                normalizeToolCall: normalizeAntigravityToolCall,
              }
            : {}),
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
            ...("fullRequest" in testCase && testCase.fullRequest
              ? { kind, title: "Run command", rawInput: { [commandField]: command } }
              : {}),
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
        { prompt: command, requestKind: "command", terminalCreated: granted },
      );

      yield* runtime.interruptTurn({ providerThread, providerTurnId });
      yield* Fiber.join(turnFiber);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    {
      label: "asks for a command-subject permission after a tracked edit under auto-accept-edits",
      trackedKind: "edit",
      runtimeMode: "auto-accept-edits",
    },
    {
      label: "asks for a command-subject permission after a tracked read under auto-accept-edits",
      trackedKind: "read",
      runtimeMode: "auto-accept-edits",
    },
    {
      label: "asks for a command-subject permission after a tracked edit under approval-required",
      trackedKind: "edit",
      runtimeMode: "approval-required",
    },
    {
      label: "asks for a command-subject permission after a tracked read under approval-required",
      trackedKind: "read",
      runtimeMode: "approval-required",
    },
  ] as const)("$label", ({ trackedKind, runtimeMode }) =>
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
        environment: {
          T3_ACP_EMIT_TRACKED_TOOL_CALL_KIND_THEN_HANG: trackedKind,
          T3_ACP_TRACKED_COMMAND_FIELD: "path",
          T3_ACP_TRACKED_COMMAND: "src/app.ts",
        },
        wrapRuntime: (runtime) => ({
          ...runtime,
          handleRequestPermission: (handler) =>
            Effect.sync(() => {
              requestPermission = handler;
            }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
        }),
      });
      const instanceId = ProviderInstanceId.make("acp-command-subject-policy");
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
      const threadId = ThreadId.make(`thread-acp-cmd-subject-${trackedKind}-${runtimeMode}`);
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode,
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          `provider-session-acp-cmd-subject-${trackedKind}-${runtimeMode}`,
        ),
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
        return yield* Effect.die("ACP runtime must register permission handler");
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
          subject: { type: "command", command: "rm -rf /tmp/probe", cwd: process.cwd() },
          toolCall: { toolCallId: "tracked-tool-call" },
          options: [{ optionId: "allow-once", name: "Allow once", kind: "allow_once" }],
        },
        { requestId: "command-subject-permission-request", method: "session/request_permission" },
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
        return yield* Effect.die("Expected a pending command approval request");
      }
      const approval = approvalEvent.turnItem;
      const providerTurnId = approvalEvent.turnItem.providerTurnId;
      assert.deepEqual(
        { prompt: approval.prompt, requestKind: approval.requestKind },
        { prompt: "rm -rf /tmp/probe", requestKind: "command" },
      );

      const responseFiber = yield* runtime
        .respondToRuntimeRequest({ requestId: approval.requestId, decision: "decline" })
        .pipe(Effect.forkScoped);
      yield* Fiber.join(permissionFiber);
      if (runtimeInput?.onOutgoingResponse === undefined) {
        return yield* Effect.die("ACP runtime must expose native response acknowledgements");
      }
      yield* runtimeInput.onOutgoingResponse("command-subject-permission-request");
      yield* Fiber.join(responseFiber);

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
    {
      label: "answers Always allow with the agent's option id unchanged when it has spaces",
      options: [
        { optionId: " opaque-choice ", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
      optionId: " opaque-choice ",
    },
    {
      label: "answers Always allow with a whitespace-only option id instead of cancelling",
      options: [
        { optionId: " ", name: "Allow once", kind: "allow_once" },
        { optionId: "reject-once", name: "Reject", kind: "reject_once" },
      ],
      optionId: " ",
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

  it.effect(
    "asks about an edit without a path from a session that did not start its tool call",
    () =>
      Effect.gen(function* () {
        const turn = yield* startAutoAcceptEditsTurn("edit-other-session");
        // The first request waits for the turn, so the tool call below lands in it.
        const first = yield* turn
          .requestEdit("edit-first", { target: turn.path.join(turn.workspace, "src", "a.ts") })
          .pipe(Effect.flatMap(Fiber.join));
        yield* turn.acknowledge("edit-first-request");
        assert.deepEqual(first.outcome, { outcome: "selected", optionId: "allow-once" });
        yield* turn.sessionUpdate({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "edit-shared",
            title: "Edit file",
            kind: "edit",
            status: "pending",
            locations: [{ path: turn.path.join(turn.workspace, "src", "b.ts") }],
          },
        });

        // The session that started the tool call may name it by id alone.
        const own = yield* turn.requestEdit("edit-shared").pipe(Effect.flatMap(Fiber.join));
        yield* turn.acknowledge("edit-shared-request");
        assert.deepEqual(own.outcome, { outcome: "selected", optionId: "allow-once" });

        const otherFiber = yield* turn.requestEdit("edit-shared", { sessionId: "mock-session-2" });
        yield* turn.declinePendingAndStop("edit-shared-request", otherFiber);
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

  it.effect("asks about an edit named by id whose tool call left one location blank", () =>
    editNamedByIdAsks("edit-blank-path", ({ inside }) => [
      {
        sessionUpdate: "tool_call",
        title: "Edit file",
        kind: "edit",
        status: "pending",
        locations: [{ path: inside }, { path: " " }],
      },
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
    {
      update: "a line number is not a whole number",
      later: (inside: string) => ({
        sessionUpdate: "tool_call_update",
        toolCallId: "edit-tracked",
        locations: [{ path: inside, line: -1 }],
      }),
    },
    {
      update: "tool call id cannot be read",
      later: (inside: string) => ({
        sessionUpdate: "tool_call_update",
        toolCallId: 7,
        locations: [{ path: inside }],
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

  it.effect("resends T3 notes after rollback when the replaced runtime's prompt settles late", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let firstSessionUpdate: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const firstPromptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const firstPromptCallbackDone = yield* Deferred.make<void>();
      const replacementPromptText = yield* Deferred.make<string>();
      let promptCount = 0;
      const instanceId = ProviderInstanceId.make("acp-test-late-prompt-rollback");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        testHooks: {
          afterPromptCallback: () =>
            Deferred.succeed(firstPromptCallbackDone, undefined).pipe(Effect.asVoid),
        },
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          followAgentWorkState: true,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            wrapRuntime: (runtime) => ({
              ...runtime,
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  firstSessionUpdate = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: (payload, options) => {
                promptCount += 1;
                if (promptCount === 1) return Deferred.await(firstPromptGate);
                return Deferred.succeed(
                  replacementPromptText,
                  payload.prompt
                    .flatMap((block) => (block.type === "text" ? [block.text] : []))
                    .join("\n"),
                ).pipe(Effect.andThen(runtime.prompt(payload, options)));
              },
            }),
          }),
        },
        selfInvocation,
        continuationRequests: { offer: () => Effect.void },
      });
      const threadId = ThreadId.make("thread-acp-late-prompt-rollback");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-late-prompt-rollback"),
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
      if (firstSessionUpdate === undefined) {
        return yield* Effect.die("the first runtime's session handler must be wired");
      }
      // The agent goes idle while its prompt RPC is still open, which ends the turn.
      yield* firstSessionUpdate({
        sessionId: "mock-session-1",
        update: { sessionUpdate: "user_message_chunk", content: { type: "text", text: "echo" } },
      });
      yield* firstSessionUpdate({
        sessionId: "mock-session-1",
        update: { sessionUpdate: "state_update", state: "idle", stopReason: "end_turn" },
      });
      while ((yield* Queue.take(events)).type !== "turn.terminal") {}

      const rolledBack = yield* runtime.rollbackThread({
        providerThread,
        providerThreadTurns: [],
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("checkpoint-acp-late-prompt-rollback"),
          appRunOrdinal: 0,
        },
      });
      // The replaced runtime's prompt settles late. A successful result would record delivery
      // without the generation check; a cancelled one never records it, so it proves nothing.
      // Its completion callback must finish before the next turn reads delivery state.
      yield* Deferred.succeed(firstPromptGate, { stopReason: "end_turn" });
      yield* Deferred.await(firstPromptCallbackDone);
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread: rolledBack.providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 2,
        }),
      );
      const replacementPrompt = yield* Deferred.await(replacementPromptText);
      assert.include(replacementPrompt, "AgentVela interaction mode: Default");
      assert.include(replacementPrompt, "<runtime_info>");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("quarantines callbacks from a failed rollback replacement before retrying", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      const sessionUpdateHandlers: Array<
        Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined
      > = [];
      const backgroundMutationHandlers: Array<
        AcpAdapterV2ExtensionContext["applyBackgroundTaskMutation"] | undefined
      > = [];
      const availableCommandUpdates: Array<ReadonlyArray<EffectAcpSchema.AvailableCommand>> = [];
      const runtimeInputs: Array<AcpAdapterV2RuntimeInput> = [];
      let registeredExtensionOrdinal = 0;
      let runtimeOrdinalSeen = 0;
      const baseMakeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        wrapRuntime: (runtime, runtimeOrdinal) => {
          runtimeOrdinalSeen = runtimeOrdinal;
          return {
            ...runtime,
            handleSessionUpdate: (handler) =>
              Effect.sync(() => {
                sessionUpdateHandlers[runtimeOrdinal - 1] = handler;
              }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            ...(runtimeOrdinal === 2
              ? {
                  start: () =>
                    Effect.fail(
                      new EffectAcpErrors.AcpTransportError({
                        detail: "Forced first rollback replacement failure",
                        cause: "test",
                      }),
                    ),
                }
              : runtimeOrdinal === 3
                ? {
                    start: () =>
                      Effect.suspend(() => {
                        const stagedSessionUpdate = sessionUpdateHandlers[2];
                        if (stagedSessionUpdate === undefined) {
                          return Effect.die("replacement startup must buffer session updates");
                        }
                        return stagedSessionUpdate({
                          sessionId: "mock-session-3",
                          update: {
                            sessionUpdate: "available_commands_update",
                            availableCommands: [
                              {
                                name: "staged-command",
                                description: "published while the replacement starts",
                              },
                            ],
                          },
                        }).pipe(Effect.andThen(runtime.start()));
                      }),
                  }
                : {}),
          };
        },
      });
      const instanceId = ProviderInstanceId.make("acp-test-rollback-retry-generation");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          enablePostSettleContinuation: true,
          onAvailableCommandsUpdate: (commands) =>
            Effect.sync(() => {
              availableCommandUpdates.push(commands);
            }),
          registerExtensions: (context) =>
            Effect.sync(() => {
              backgroundMutationHandlers[registeredExtensionOrdinal] =
                context.applyBackgroundTaskMutation;
              registeredExtensionOrdinal += 1;
            }),
          makeRuntime: (runtimeInput) =>
            Effect.sync(() => {
              runtimeInputs.push(runtimeInput);
            }).pipe(Effect.andThen(baseMakeRuntime(runtimeInput))),
        },
        selfInvocation,
        continuationRequests: { offer: () => Effect.void },
      });
      const threadId = ThreadId.make("thread-acp-rollback-retry-generation");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-rollback-retry-generation"),
        modelSelection,
        runtimePolicy,
      });
      if (runtime.hasPendingBackgroundWork === undefined) {
        return yield* Effect.die("ACP runtime must expose background work state");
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
      yield* runtimeInputs[0]!.onTermination!(
        new EffectAcpErrors.AcpTransportError({
          detail: "Injected termination before rollback replacement",
          cause: "test",
        }),
      );

      yield* runtime.rollbackThread({
        providerThread,
        providerThreadTurns: [],
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("checkpoint-acp-rollback-retry-generation"),
          appRunOrdinal: 0,
        },
      });

      assert.equal(runtimeOrdinalSeen, 3);
      assert.deepEqual(
        availableCommandUpdates.map((commands) => commands.map((command) => command.name)),
        [["staged-command"]],
      );
      const failedReplacementHandler = sessionUpdateHandlers[1];
      const failedBackgroundMutationHandler = backgroundMutationHandlers[1];
      assert.isDefined(failedReplacementHandler);
      assert.isDefined(failedBackgroundMutationHandler);
      while (Option.isSome(yield* Queue.poll(events))) {}
      yield* failedReplacementHandler!({
        sessionId: "failed-replacement-session",
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "stale failed replacement callback" },
        },
      });
      assert.isTrue(Option.isNone(yield* Queue.poll(events)));
      yield* failedBackgroundMutationHandler!({
        sessionId: "mock-session-3",
        taskId: "stale-failed-replacement-task",
        status: "running",
      });
      assert.isFalse(yield* hasPendingBackgroundWork);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("settles a Grok background command that completed before an ACP v2 idle error", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const mockAgentPath = yield* bundledMockAgentPath;
      const instanceId = ProviderInstanceId.make("grok-idle-error-background");
      const adapter = yield* makeGrokAdapterV2({
        instanceId,
        settings: DEFAULT_GROK_SETTINGS,
        environment: {},
        hostPlatform: yield* HostProcess.Platform,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_IDLE_ERROR: "grok-background" },
          })(input).pipe(Effect.flatMap(makeXAiPromptCompletionRuntime)),
      });
      const threadId = ThreadId.make("grok-idle-error-background");
      const modelSelection = { instanceId, model: "default" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("grok-idle-error-background"),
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
      const terminal = events.at(-1);
      assert.equal(terminal?.type === "turn.terminal" ? terminal.status : undefined, "failed");
      const command = events.findLast(
        (event) =>
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "call-idle-error-background",
      );
      assert.equal(
        command?.type === "turn_item.updated" ? command.turnItem.status : undefined,
        "completed",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps the running agent process on a conversation rollback in the same thread", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const instanceId = ProviderInstanceId.make("acp-test-rollback-keeps-process");
      const makeRuntime = makeMockRuntime({ childProcessSpawner, mockAgentPath });
      let closedRuntimes = 0;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: (runtimeInput) =>
            Effect.addFinalizer(() =>
              Effect.sync(() => {
                closedRuntimes += 1;
              }),
            ).pipe(Effect.andThen(makeRuntime(runtimeInput))),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-rollback-keeps-process");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-rollback-keeps-process"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });

      const rolledBack = yield* runtime.rollbackThread({
        providerThread,
        providerThreadTurns: [],
        target: {
          type: "thread_start",
          checkpointId: CheckpointId.make("checkpoint-acp-rollback-keeps-process"),
          appRunOrdinal: 0,
        },
      });
      // The next turn recovers the kept conversation in a fresh session.
      yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
        existingProviderThread: { ...rolledBack.providerThread, nativeThreadRef: null },
        forceNewNativeThread: true,
      });

      // Closing the agent's process closes the PTYs of the dev servers it started.
      assert.equal(closedRuntimes, 0);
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

  // Oracle: Grok incident frames. Command completion must release the turn even
  // when the CLI keeps the prompt RPC and process alive. Command polls stay visible.
  it.live(
    "completes a structured Grok background command from poll with an unanswered prompt RPC",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const mockAgentPath = yield* bundledMockAgentPath;
        const instanceId = ProviderInstanceId.make("grok-background-completion");
        const adapter = yield* makeGrokAdapterV2({
          instanceId,
          settings: DEFAULT_GROK_SETTINGS,
          environment: {},
          hostPlatform: yield* HostProcess.Platform,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_GROK_BACKGROUND_TASK_COMPLETION: "poll" },
            })(input).pipe(Effect.flatMap(makeXAiPromptCompletionRuntime)),
        });
        const threadId = ThreadId.make("grok-background-completion");
        const modelSelection = { instanceId, model: "default" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("grok-background-completion"),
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
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        );
        const observed = yield* Stream.fromQueue(events).pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        );
        const allEvents = [...observed];
        let next = yield* Queue.poll(events);
        while (Option.isSome(next)) {
          allEvents.push(next.value);
          next = yield* Queue.poll(events);
        }
        const terminals = allEvents.filter((event) => event.type === "turn.terminal");
        assert.deepEqual(
          terminals.map((event) => event.status),
          ["completed"],
        );
        const items = allEvents.flatMap((event) =>
          event.type === "turn_item.updated" ? [event.turnItem] : [],
        );
        assert.isFalse(items.some((item) => item.type === "subagent"));
        const command = items.findLast(
          (item) => item.nativeItemRef?.nativeId === "call-fb9d0000-0000-0000-0000-000000000026-29",
        );
        assert.equal(command?.type, "command_execution");
        assert.equal(command?.status, "completed");
        assert.isTrue(
          items.some((item) => item.nativeItemRef?.nativeId === "call-background-poll"),
          "command TaskOutput must retain its normal tool frame",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  // Grok expands only a leading `/name`, so a picked leading `$name`
  // must reach it in that form; anything else keeps the user's text.
  it.live.each([
    { text: "$deploy ship it", sent: "/deploy ship it", native: true },
    { text: "ship $deploy", sent: "ship $deploy", native: false },
    { text: "$other ship it", sent: "$other ship it", native: false },
  ])("Grok sends $text with a picked skill as $sent", ({ text, sent, native }) =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const fileSystem = yield* FileSystem.FileSystem;
      const mockAgentPath = yield* bundledMockAgentPath;
      const hostPlatform = yield* HostProcess.Platform;
      // Stands in for `grok inspect --json`, the catalog behind the `$` picker.
      const catalog = { skills: [{ name: "deploy", source: { path: "/s/deploy/SKILL.md" } }] };
      const grokPath = writeFakeCli({
        directory: yield* fileSystem.makeTempDirectoryScoped(),
        name: "grok",
        source: `process.stdout.write(${JSON.stringify(`${JSON.stringify(catalog)}\n`)});\n`,
        platform: hostPlatform,
      });
      const protocolEvents = yield* Queue.unbounded<EffectAcpProtocol.AcpProtocolLogEvent>();
      const instanceId = ProviderInstanceId.make("grok-skill-mention");
      const adapter = yield* makeGrokAdapterV2({
        instanceId,
        settings: { ...DEFAULT_GROK_SETTINGS, binaryPath: grokPath },
        // The fake CLI needs `node` on its PATH.
        environment: { ...process.env },
        hostPlatform,
        selfInvocation: yield* resolveSelfInvocation(),
        makeRuntime: (input) =>
          makeMockRuntime({ childProcessSpawner, mockAgentPath, protocolEvents })(input).pipe(
            Effect.flatMap(makeXAiPromptCompletionRuntime),
          ),
      });
      const threadId = ThreadId.make("grok-skill-mention");
      const modelSelection = { instanceId, model: "default" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("grok-skill-mention"),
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
          messageText: text,
        }),
      );
      const prompt = yield* Stream.fromQueue(protocolEvents).pipe(
        Stream.filter(
          (event) =>
            event.direction === "outgoing" && rawProtocolMethod(event) === "session/prompt",
        ),
        Stream.runHead,
      );
      const blocks = rawProtocolPromptTextBlocks(Option.getOrThrow(prompt));
      if (native) {
        // Same shape as a typed native command: one bare text block, no T3 instructions.
        assert.deepEqual(blocks, [{ type: "text", text: sent }]);
      } else {
        assert.isTrue(blocks.some((block) => block.text.includes(sent)));
        assert.isFalse(blocks.some((block) => block.text.trimStart().startsWith("/")));
      }
    }).pipe(Effect.provide(layerTest)),
  );

  // Command completion must release the turn even when the CLI keeps the prompt RPC and process
  // alive. Kill calls stay visible.
  it.live.each([
    { shape: "output_only", expectedCommand: { type: "command_execution", status: "completed" } },
    { shape: "variant_only", expectedCommand: { type: "command_execution", status: "completed" } },
    { shape: "killed", expectedCommand: { type: "command_execution", status: "completed" } },
    {
      shape: "already_exited",
      expectedCommand: { type: "command_execution", status: "completed" },
    },
    {
      shape: "known_failure",
      expectedCommand: { type: "command_execution", status: "failed", output: "known failure\n" },
    },
  ] as const)(
    "completes a Grok KillTask command ($shape) and preserves any known result",
    ({ shape, expectedCommand }) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const mockAgentPath = yield* bundledMockAgentPath;
        const instanceId = ProviderInstanceId.make("grok-kill-completion");
        const adapter = yield* makeGrokAdapterV2({
          instanceId,
          settings: DEFAULT_GROK_SETTINGS,
          environment: {},
          hostPlatform: yield* HostProcess.Platform,
          selfInvocation: yield* resolveSelfInvocation(),
          makeRuntime: (input) =>
            makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: { T3_ACP_GROK_KILL_TASK_SHAPE: shape },
            })(input).pipe(Effect.flatMap(makeXAiPromptCompletionRuntime)),
        });
        const threadId = ThreadId.make("grok-kill-completion");
        const modelSelection = { instanceId, model: "default" } as const;
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("grok-kill-completion"),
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
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
          }),
        );
        const observed = yield* Stream.fromQueue(events).pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runCollect,
        );
        const allEvents = [...observed];
        let next = yield* Queue.poll(events);
        while (Option.isSome(next)) {
          allEvents.push(next.value);
          next = yield* Queue.poll(events);
        }
        const terminals = allEvents.filter((event) => event.type === "turn.terminal");
        assert.deepEqual(
          terminals.map((event) => event.status),
          ["completed"],
        );
        const items = allEvents.flatMap((event) =>
          event.type === "turn_item.updated" ? [event.turnItem] : [],
        );
        assert.isFalse(items.some((item) => item.type === "subagent"));
        const command = items.findLast(
          (item) => item.nativeItemRef?.nativeId === "kill-target-command",
        );
        assert.deepInclude(command, expectedCommand);
        assert.isTrue(
          items.some((item) => item.nativeItemRef?.nativeId === "kill-command"),
          "KillTask must retain its normal tool frame",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps an agent's empty-valued default choice selectable", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test");
      let agentDescriptor: ProviderOptionDescriptor | undefined;
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_EMPTY_DEFAULT_AGENT_OPTION: "1" },
            protocolEvents,
          }),
          onSessionConfigurationUpdate: (configOptions, modeState) =>
            Effect.sync(() => {
              agentDescriptor = acpProviderOptionDescriptors({ configOptions, modeState }).find(
                (descriptor) => descriptor.id === "agent",
              );
            }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-empty-default-agent");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const customAgentSelection = {
        instanceId,
        model: "default",
        options: [{ id: "agent", value: "example" }],
      } satisfies ModelSelection;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-empty-default-agent"),
        modelSelection: customAgentSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection: customAgentSelection,
        runtimePolicy,
      });
      assert.deepEqual(agentDescriptor, {
        id: "agent",
        label: "Agent",
        type: "select",
        options: [
          { id: ACP_EMPTY_OPTION_VALUE, label: "Copilot" },
          { id: "example", label: "example" },
        ],
        currentValue: "example",
      });

      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          modelSelection: {
            instanceId,
            model: "default",
            options: [{ id: "agent", value: ACP_EMPTY_OPTION_VALUE }],
          },
          now: yield* DateTime.now,
        }),
      );
      yield* runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
      );

      assert.equal(
        agentDescriptor?.type === "select" ? agentDescriptor.currentValue : undefined,
        ACP_EMPTY_OPTION_VALUE,
      );
      const sentAgentValues = Array.from(yield* Queue.takeAll(protocolEvents))
        .filter(
          (event) =>
            event.direction === "outgoing" &&
            rawProtocolMethod(event) === "session/set_config_option" &&
            rawProtocolRequestParam(event, "configId") === "agent",
        )
        .map((event) => rawProtocolRequestParam(event, "value"));
      assert.deepEqual(sentAgentValues, ["example", ""]);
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
          normalizeToolCall: normalizeXAiAcpToolCallState,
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

      assert.deepEqual(statuses, ["running", "running", "completed"]);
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

  it.live("keeps hard teardown excluded until a permission response is enqueued", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const responseEnqueued = yield* Deferred.make<void>();
      const releaseResponseAcknowledgement = yield* Deferred.make<void>();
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
            wrapOutgoingResponse: (onOutgoingResponse) => (requestId) =>
              Deferred.succeed(responseEnqueued, undefined).pipe(
                Effect.andThen(Deferred.await(releaseResponseAcknowledgement)),
                Effect.andThen(onOutgoingResponse(requestId)),
              ),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-response-wins-permission");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-response-wins-permission"),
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
        return yield* Effect.die("Expected a pending permission request");
      }
      const responseFiber = yield* runtime
        .respondToRuntimeRequest({ requestId: pending.runtimeRequest.id, decision: "accept" })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(responseEnqueued);
      const interruptFiber = yield* runtime
        .interruptTurn({
          providerThread,
          providerTurnId: pending.runtimeRequest.providerTurnId,
          requestRuntimeRestart: true,
        })
        .pipe(Effect.forkScoped);
      yield* Effect.yieldNow;
      assert.isUndefined(responseFiber.pollUnsafe());
      assert.isUndefined(interruptFiber.pollUnsafe());

      yield* Deferred.succeed(releaseResponseAcknowledgement, undefined);
      yield* Fiber.join(responseFiber);
      yield* Fiber.join(interruptFiber);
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

  it.live("keeps explicit empty selections and checks selection counts", () =>
    Effect.gen(function* () {
      const items = { type: "string", enum: ["a", "b", "c"] };
      const requestedSchema = {
        type: "object",
        properties: {
          none: { type: "array", items, default: [] },
          all: { type: "array", items, maxItems: 3 },
          optionalNone: { type: "array", items },
          some: { type: "array", items, minItems: 1 },
          tooMany: { type: "array", items, maxItems: 1 },
          single: { type: "array", items },
          unknownOnly: { type: "array", items },
          omitted: { type: "array", items },
        },
        required: ["none", "all", "some"],
      };
      const accepted = yield* runFormElicitation({
        name: "selection-counts",
        requestedSchema,
        answer: () => ({
          none: [],
          all: ["a", "b", "c"],
          optionalNone: [],
          some: ["b"],
          // Optional and not valid selections, so they are left out.
          tooMany: ["a", "b"],
          single: "a",
          unknownOnly: ["z"],
        }),
      });
      assert.deepStrictEqual(accepted.response, {
        action: "accept",
        content: { none: [], all: ["a", "b", "c"], optionalNone: [], some: ["b"] },
      });
      const belowMinimum = yield* runFormElicitation({
        name: "selection-below-minimum",
        requestedSchema,
        answer: () => ({ none: [], all: ["a"], some: [] }),
      });
      assert.deepStrictEqual(belowMinimum.response, { action: "cancel" });
      const requiredOmitted = yield* runFormElicitation({
        name: "selection-required-omitted",
        requestedSchema,
        answer: () => ({ all: ["a"], some: ["a"] }),
      });
      assert.deepStrictEqual(requiredOmitted.response, { action: "cancel" });
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("answers a field named __proto__ like any other field", () =>
    Effect.gen(function* () {
      const { questions, response } = yield* runFormElicitation({
        name: "proto-field",
        requestedSchema: {
          type: "object",
          properties: {
            ["__proto__"]: { type: "string", enum: ["a", "b"] },
            name: { type: "string" },
          },
          required: ["__proto__", "name"],
        },
        answer: () => ({ ["__proto__"]: "b", name: "hi" }),
      });
      assert.deepStrictEqual(
        questions?.map((question) => question.id),
        ["__proto__", "name"],
      );
      assert.deepStrictEqual(response, {
        action: "accept",
        content: { ["__proto__"]: "b", name: "hi" },
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("declines a form whose selection counts the client cannot answer, without asking", () =>
    Effect.gen(function* () {
      const items = { type: "string", enum: ["a", "b"] };
      for (const [name, bounds] of [
        ["min-above-max", { minItems: 2, maxItems: 1 }],
        ["min-above-options", { minItems: 3 }],
        ["empty-only", { maxItems: 0 }],
      ] as const) {
        const { questions, response } = yield* runFormElicitation({
          name,
          requestedSchema: {
            type: "object",
            properties: { tags: { type: "array", items, ...bounds } },
          },
          answer: () => assert.fail("an impossible form must not reach the user"),
        });
        assert.isUndefined(questions);
        assert.deepStrictEqual(response, { action: "decline" });
      }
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

  it.live("fails a held native response acknowledgement before normal session close", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const responseWritten = yield* Deferred.make<void>();
      const releaseResponseAcknowledgement = yield* Deferred.make<void>();
      const responseLifecycle: Array<string> = [];
      const responseFailed = yield* Deferred.make<void>();
      const instanceId = ProviderInstanceId.make("acp-test-normal-close-held-response");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_EMIT_TOOL_CALLS: "1" },
            wrapOutgoingResponse: (onOutgoingResponse) => (requestId) =>
              Deferred.succeed(responseWritten, undefined).pipe(
                Effect.andThen(Deferred.await(releaseResponseAcknowledgement)),
                Effect.andThen(onOutgoingResponse(requestId)),
              ),
          }),
        },
        selfInvocation,
        testHooks: {
          onNativeResponseLifecycle: (event) =>
            Effect.sync(() => {
              responseLifecycle.push(event.type);
              if (event.type === "failed") Deferred.doneUnsafe(responseFailed, Effect.void);
            }),
        },
      });
      const threadId = ThreadId.make("thread-acp-normal-close-held-response");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const sessionScope = yield* Scope.make();
      const runtime = yield* adapter
        .openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-normal-close-held-response",
          ),
          modelSelection,
          runtimePolicy,
        })
        .pipe(Effect.provideService(Scope.Scope, sessionScope));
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
      const pending = Option.getOrThrow(
        yield* runtime.events.pipe(
          Stream.filter(
            (event) =>
              event.type === "runtime_request.updated" && event.runtimeRequest.status === "pending",
          ),
          Stream.runHead,
        ),
      );
      if (pending.type !== "runtime_request.updated") {
        return yield* Effect.die("Expected a pending permission request");
      }
      const responseFiber = yield* runtime
        .respondToRuntimeRequest({ requestId: pending.runtimeRequest.id, decision: "accept" })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(responseWritten);

      const closeFiber = yield* Scope.close(sessionScope, Exit.void).pipe(Effect.forkScoped);
      yield* Deferred.await(responseFailed);
      const responseExit = yield* Fiber.join(responseFiber);
      if (Exit.isSuccess(responseExit)) {
        assert.fail("normal close must fail a response whose transport acknowledgement is held");
      }
      assert.include(Cause.pretty(responseExit.cause), "ACP session transport closed");
      assert.include(responseLifecycle, "removed");
      assert.include(responseLifecycle, "failed");
      yield* Deferred.succeed(releaseResponseAcknowledgement, undefined);
      yield* Fiber.join(closeFiber);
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

  it.effect(
    "carries a live subagent lineage across an interrupt so the next turn can complete it",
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
        const threadId = ThreadId.make("thread-acp-subagent-carryover");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-subagent-carryover"),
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
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "projects a child terminal in the completed-root finalization window exactly once",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const baseClock = yield* Clock.Clock;
        const finalizationClockRead = yield* Deferred.make<void>();
        const releaseFinalizationClockRead = yield* Deferred.make<void>();
        let blockNextClockRead = false;
        const blockingClock: Clock.Clock = {
          ...baseClock,
          currentTimeMillis: Effect.suspend(() => {
            if (!blockNextClockRead) return baseClock.currentTimeMillis;
            blockNextClockRead = false;
            return Deferred.succeed(finalizationClockRead, undefined).pipe(
              Effect.andThen(Deferred.await(releaseFinalizationClockRead)),
              Effect.andThen(baseClock.currentTimeMillis),
            );
          }),
        };
        yield* Effect.gen(function* () {
          const instanceId = ProviderInstanceId.make("acp-test");
          const firstChildSessionId = "mock-child-session-finalize-window-first";
          const secondChildSessionId = "mock-child-session-finalize-window-second";
          let firstSubagentStatus: "running" | "completed" = "running";
          let secondSubagentStatus: "waiting" | "completed" = "waiting";
          type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
          let sessionUpdateHandler:
            | Parameters<RuntimeService["handleSessionUpdate"]>[0]
            | undefined;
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
              enablePostSettleContinuation: true,
              extractSubagentUpdate: (toolCall) => {
                if (toolCall.toolCallId === "tool-call-generic-1") {
                  return {
                    nativeTaskId: "task-finalize-window-first",
                    prompt: "first background subagent",
                    title: "first background subagent",
                    model: null,
                    status: firstSubagentStatus,
                    childSessionId: firstChildSessionId,
                    result: firstSubagentStatus === "completed" ? "FIRST_DONE" : null,
                    suppressNormalTool: true,
                  };
                }
                if (toolCall.toolCallId === "tool-call-generic-2") {
                  return {
                    nativeTaskId: "task-finalize-window-second",
                    prompt: "second background subagent",
                    title: "second background subagent",
                    model: null,
                    status: secondSubagentStatus,
                    childSessionId: secondChildSessionId,
                    result: secondSubagentStatus === "completed" ? "SECOND_DONE" : null,
                    suppressNormalTool: true,
                  } as AcpAdapterV2SubagentUpdate;
                }
                return undefined;
              },
              makeRuntime: makeMockRuntime({
                childProcessSpawner,
                mockAgentPath,
                environment: { T3_ACP_EMIT_GENERIC_TOOL_PLACEHOLDERS: "1" },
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
            continuationRequests: { offer: () => Effect.void },
          });
          const threadId = ThreadId.make("thread-acp-subagent-finalize-window");
          const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode: "full-access",
            interactionMode: "default",
            cwd: process.cwd(),
          });
          const modelSelection = { instanceId, model: "default" } as const;
          const runtime = yield* adapter.openSession({
            threadId,
            providerSessionId: ProviderSessionId.make(
              "provider-session-acp-subagent-finalize-window",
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
          yield* Deferred.await(promptSettled);
          yield* TestClock.adjust("1 second");
          assert.isDefined(sessionUpdateHandler, "session update handler must be wired");

          firstSubagentStatus = "completed";
          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tool-call-generic-1",
              title: "first background subagent",
              kind: "other",
              status: "completed",
              rawOutput: { content: "FIRST_DONE" },
            },
          }).pipe(Effect.provideService(Clock.Clock, blockingClock));
          for (let attempt = 0; attempt < 10; attempt += 1) {
            yield* Effect.yieldNow;
          }

          yield* sessionUpdateHandler!({
            sessionId: "mock-session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tool-call-generic-2",
              title: "second background subagent",
              kind: "other",
              status: "in_progress",
              rawOutput: {},
            },
          });
          assert.isTrue(yield* hasPendingBackgroundWork);

          while (Option.isSome(yield* Queue.poll(events))) {}

          blockNextClockRead = true;
          const adjustFiber = yield* TestClock.adjust("3 seconds").pipe(Effect.forkScoped);
          yield* Deferred.await(finalizationClockRead);
          secondSubagentStatus = "completed";
          yield* sessionUpdateHandler!({
            sessionId: secondChildSessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "tool-call-generic-2",
              title: "second background subagent",
              kind: "other",
              status: "completed",
              rawOutput: { content: "SECOND_DONE" },
            },
          });
          yield* Deferred.succeed(releaseFinalizationClockRead, undefined);
          yield* Fiber.join(adjustFiber);
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;

          const providerTurnId = idAllocator.derive.providerTurn({
            driver: ACP_TEST_DRIVER,
            nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
          });
          let completedSubagentUpdates = 0;
          let rootTerminalStatus: string | null = null;
          let polled = yield* Queue.poll(events);
          while (Option.isSome(polled)) {
            const event = polled.value;
            if (
              event.type === "turn_item.updated" &&
              event.turnItem.type === "subagent" &&
              event.turnItem.nativeItemRef?.nativeId === "task-finalize-window-second" &&
              event.turnItem.status === "completed"
            ) {
              completedSubagentUpdates += 1;
            }
            if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
              rootTerminalStatus = event.status;
            }
            polled = yield* Queue.poll(events);
          }
          assert.equal(rootTerminalStatus, "completed");
          assert.equal(completedSubagentUpdates, 1);
          assert.isFalse(
            yield* hasPendingBackgroundWork,
            "finalize-window terminal must clear the carryover pin",
          );
        }).pipe(Effect.provideService(Clock.Clock, blockingClock));
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("retains finalized ACP prompts until every wire call settles", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const prompts =
        yield* Queue.unbounded<
          Deferred.Deferred<EffectAcpSchema.PromptResponse, EffectAcpErrors.AcpError>
        >();
      const callbacks = yield* Queue.unbounded<void>();
      let reportForegroundWork: AcpAdapterV2ExtensionContext["reportForegroundWork"] | undefined;
      let requestPermission:
        | Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleRequestPermission"]>[0]
        | undefined;
      let runtimeInput: AcpAdapterV2RuntimeInput | undefined;
      const makeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        wrapRuntime: (runtime) => ({
          ...runtime,
          handleRequestPermission: (handler) =>
            Effect.sync(() => {
              requestPermission = handler;
            }).pipe(Effect.andThen(runtime.handleRequestPermission(handler))),
          prompt: () =>
            Effect.gen(function* () {
              const response = yield* Deferred.make<
                EffectAcpSchema.PromptResponse,
                EffectAcpErrors.AcpError
              >();
              yield* Queue.offer(prompts, response);
              return yield* Deferred.await(response);
            }),
        }),
      });
      const instanceId = ProviderInstanceId.make("acp-test-wire-retention");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          registerExtensions: (context) =>
            Effect.sync(() => {
              reportForegroundWork = context.reportForegroundWork;
            }),
          makeRuntime: (input) => {
            runtimeInput = input;
            return makeRuntime(input);
          },
        },
        testHooks: {
          afterPromptCallback: () => Queue.offer(callbacks, undefined).pipe(Effect.asVoid),
        },
      });
      const threadId = ThreadId.make("thread-acp-wire-retention");
      const modelSelection = { instanceId, model: "default" } as const;
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-wire-retention"),
        modelSelection,
        runtimePolicy,
      });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const now = yield* DateTime.now;
      const turnInput = (ordinal: number) =>
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal });
      const terminal = runtime.events.pipe(
        Stream.filter((event) => event.type === "turn.terminal"),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      );
      assert.isDefined(runtime.hasPendingBackgroundWork);
      const pendingWork = runtime.hasPendingBackgroundWork!;
      assert.isFalse(yield* pendingWork);
      yield* runtime.startTurn(turnInput(1));
      const firstPrompt = yield* Queue.take(prompts);
      assert.isDefined(reportForegroundWork);
      assert.isDefined(requestPermission);
      yield* reportForegroundWork!({ sessionId: "mock-session-1", state: "running" });
      assert.isFalse(yield* pendingWork);

      const approval = yield* requestPermission!(
        {
          sessionId: "mock-session-1",
          toolCall: { toolCallId: "root-command", title: "Run tests", kind: "execute" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
        { requestId: "perm-wire-retention", method: "session/request_permission" },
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
      if (pending.type !== "runtime_request.updated") {
        return yield* Effect.die("Expected a pending approval");
      }
      assert.isTrue(yield* pendingWork);
      const responseFiber = yield* runtime
        .respondToRuntimeRequest({
          requestId: pending.runtimeRequest.id,
          decision: "accept",
        })
        .pipe(Effect.forkScoped);
      yield* Fiber.join(approval);
      yield* runtimeInput!.onOutgoingResponse!("perm-wire-retention");
      yield* Fiber.join(responseFiber);
      assert.isFalse(yield* pendingWork);

      yield* reportForegroundWork!({ sessionId: "mock-session-1", state: "idle" });
      assert.equal((yield* terminal).status, "completed");
      assert.isTrue(yield* pendingWork, "foreground idle must retain the outstanding wire call");
      assert.isTrue(
        yield* runtime.hasPendingBackgroundWorkForThread!(providerThread, {
          includeSubagents: true,
        }),
      );

      yield* runtime.startTurn(turnInput(2));
      const secondPrompt = yield* Queue.take(prompts);
      yield* Deferred.fail(
        secondPrompt,
        new EffectAcpErrors.AcpRequestError({ code: -32603, errorMessage: "Prompt rejected" }),
      );
      assert.equal((yield* terminal).status, "failed");
      assert.isTrue(yield* pendingWork, "a replaced context must retain the earlier wire call");

      yield* Deferred.succeed(firstPrompt, { stopReason: "end_turn" });
      yield* Queue.take(callbacks);
      assert.isFalse(
        yield* pendingWork,
        "successful and failed wire calls must both release their pins",
      );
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
          normalizeToolCall: normalizeXAiAcpToolCallState,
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

  it.effect("projects completed-root carryover eagerly and drain cannot resurrect it", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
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
          normalizeToolCall: normalizeXAiAcpToolCallState,
          extractSubagentUpdate: (toolCall) =>
            extractXAiAcpSubagentUpdate(toolCall) ??
            (toolCall.toolCallId !== "tool-call-generic-1"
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
                  }),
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
      const threadId = ThreadId.make("thread-acp-completed-root-eager-carryover");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make(
          "provider-session-acp-completed-root-eager-carryover",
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
        if (event.type === "subagent.updated" && event.subagent.runId === continuationInput.runId) {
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
    "user attach flushes a deferred terminal but leaves wake traffic for its continuation",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        const bufferedAssistantText = "BUFFERED_WAKE_AFTER_USER_ATTACH";
        const instanceId = ProviderInstanceId.make("acp-test");
        let subagentPhase: "spawn" | "complete" = "spawn";
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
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
            enablePostSettleContinuation: true,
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
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => {
                continuationRequests.push(request);
              }),
          },
        });
        const threadId = ThreadId.make("thread-acp-carryover-root-session-continuation");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-carryover-root-session-continuation",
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
        yield* Deferred.await(promptSettled);

        const firstProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:1"),
        });
        yield* runtime.interruptTurn({ providerThread, providerTurnId: firstProviderTurnId });

        let firstTerminalStatus: string | null = null;
        while (firstTerminalStatus === null) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === firstProviderTurnId) {
            firstTerminalStatus = event.status;
          }
        }
        assert.equal(firstTerminalStatus, "interrupted");
        assert.isTrue(
          yield* hasPendingBackgroundWork,
          "carryover live subagent must pin hasPendingBackgroundWork after root settle",
        );
        const refusedReplacement = yield* runtime
          .ensureThread({
            threadId,
            modelSelection,
            runtimePolicy,
            existingProviderThread: { ...providerThread, nativeThreadRef: null },
            forceNewNativeThread: true,
          })
          .pipe(Effect.flip);
        assert.equal(refusedReplacement._tag, "ProviderAdapterEnsureThreadError");
        const preserved = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
        assert.equal(preserved.nativeThreadRef?.nativeId, providerThread.nativeThreadRef?.nativeId);
        assert.isTrue(yield* hasPendingBackgroundWork);
        assert.isDefined(sessionUpdateHandler, "session update handler must be wired");

        subagentPhase = "complete";
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-generic-1",
            title: "background subagent",
            kind: "other",
            status: "completed",
            rawOutput: { content: "SUB_DONE" },
          },
        });
        yield* sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: bufferedAssistantText },
          },
        });
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        let completedBeforeDrain = 0;
        let polled = yield* Queue.poll(events);
        while (Option.isSome(polled)) {
          const event = polled.value;
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.status === "completed"
          ) {
            completedBeforeDrain += 1;
          }
          polled = yield* Queue.poll(events);
        }
        assert.equal(
          completedBeforeDrain,
          0,
          "interrupted root-session terminal must wait for an observable attach",
        );
        assert.lengthOf(
          continuationRequests,
          1,
          "root-session post-settle subagent terminal must offer a continuation",
        );
        assert.isTrue(
          yield* hasPendingBackgroundWork,
          "interrupted unprojected terminal must pin hasPendingBackgroundWork until attach",
        );

        const userTurnNow = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: userTurnNow,
            ordinal: 2,
            messageText: "What finished while the prior turn was settling?",
          }),
        );
        yield* TestClock.adjust("3 seconds");
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        const userProviderTurnId = idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, "mock-session-1:turn:2"),
        });
        let userTurnTerminal: string | null = null;
        let completedSubagentTurnItems = 0;
        let bufferedTextSeenInUserTurn = false;
        while (userTurnTerminal === null) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.type === "subagent" &&
            event.turnItem.status === "completed"
          ) {
            completedSubagentTurnItems += 1;
          }
          if (
            event.type === "message.updated" &&
            event.message.role === "assistant" &&
            event.message.text.includes(bufferedAssistantText)
          ) {
            bufferedTextSeenInUserTurn = true;
          }
          if (event.type === "turn.terminal" && event.providerTurnId === userProviderTurnId) {
            userTurnTerminal = event.status;
          }
        }
        assert.equal(userTurnTerminal, "completed");
        assert.equal(
          completedSubagentTurnItems,
          1,
          "user attach must project the deferred terminal subagent turn item once",
        );
        assert.isFalse(bufferedTextSeenInUserTurn, "user attach must not drain wake traffic");
        assert.isTrue(
          yield* hasPendingBackgroundWork,
          "wake traffic must remain pinned for the already-dispatched continuation",
        );

        const continuationNow = yield* DateTime.now;
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: continuationNow,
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
        let continuationTerminal: string | null = null;
        let bufferedTextSeenInContinuation = false;
        while (continuationTerminal === null) {
          const event = yield* Queue.take(events);
          if (
            event.type === "message.updated" &&
            event.message.role === "assistant" &&
            event.message.text.includes(bufferedAssistantText)
          ) {
            bufferedTextSeenInContinuation = true;
          }
          if (
            event.type === "turn.terminal" &&
            event.providerTurnId === continuationProviderTurnId
          ) {
            continuationTerminal = event.status;
          }
        }
        assert.equal(continuationTerminal, "completed");
        assert.isTrue(
          bufferedTextSeenInContinuation,
          "queued continuation must drain the wake content after the user run",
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

  it.live("direct Stop quarantine drops late background task mutations from the stopped run", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
      const instanceId = ProviderInstanceId.make("acp-test");
      const capturedMutation: {
        current:
          | ((mutation: {
              readonly sessionId: string;
              readonly taskId: string;
              readonly status: "running" | "completed" | "failed";
            }) => Effect.Effect<void>)
          | null;
      } = { current: null };
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          enablePostSettleContinuation: true,
          restartRuntimeAfterInterrupt: true,
          terminateRuntimeProcessGroupOnInterrupt: true,
          preserveRuntimeOnSettledInterrupt: true,
          registerExtensions: (context) =>
            Effect.sync(() => {
              capturedMutation.current = context.applyBackgroundTaskMutation;
            }),
          makeRuntime: makeMockRuntime({
            childProcessSpawner,
            mockAgentPath,
            environment: { T3_ACP_HANG_PROMPT_FOREVER: "1" },
            ownDetachedProcessGroup: true,
            processGroupTerminationGrace: 0,
            protocolEvents,
          }),
        },
        selfInvocation,
        continuationRequests: { offer: () => Effect.void },
      });
      const threadId = ThreadId.make("thread-acp-stop-quarantine-late-task");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-stop-quarantine-late-task"),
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
      const applyMutation = capturedMutation.current;
      if (applyMutation === null) {
        return yield* Effect.die("registerExtensions must capture applyBackgroundTaskMutation");
      }
      yield* applyMutation({
        sessionId: "mock-session-1",
        taskId: "task-pre-stop",
        status: "running",
      });
      assert.isTrue(
        yield* hasPendingBackgroundWork,
        "a running background task mutation on the root session must track before Stop",
      );
      yield* applyMutation({
        sessionId: "mock-session-1",
        taskId: "task-pre-stop",
        status: "completed",
      });
      assert.isFalse(
        yield* hasPendingBackgroundWork,
        "a completed background task mutation must clear pending background work",
      );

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
      yield* runtime.interruptTurn({ providerThread, providerTurnId, requestRuntimeRestart: true });
      let terminalStatus: string | null = null;
      while (terminalStatus === null) {
        const event = yield* Queue.take(events);
        if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
          terminalStatus = event.status;
        }
      }
      assert.equal(terminalStatus, "interrupted");

      yield* applyMutation({
        sessionId: "mock-session-1",
        taskId: "task-late-after-stop",
        status: "running",
      });
      assert.isFalse(
        yield* hasPendingBackgroundWork,
        "direct Stop quarantine must drop residual background task mutations from the stopped run",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "does not pin hasPendingBackgroundWork when a late TaskOutput re-reports an in-turn-handled task",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const protocolEvents = yield* Queue.bounded<EffectAcpProtocol.AcpProtocolLogEvent>(256);
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        const native: { current?: AcpSessionRuntime.AcpSessionRuntime["Service"] } = {};
        const instanceId = ProviderInstanceId.make("acp-test");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            enablePostSettleContinuation: true,
            extractBackgroundTaskId: (toolCall) =>
              toolCall.toolCallId === "tool-call-monitor-1" ? "task-monitor-1" : undefined,
            extractBackgroundTaskCompletion: (toolCall) =>
              toolCall.toolCallId === "tool-call-fetch-1"
                ? [
                    {
                      taskId: "task-monitor-1",
                      status: toolCall.status === "completed" ? "completed" : "running",
                      appendOutput: toolCall.status === "completed" ? "MONITOR_LISTING_TOKEN" : "",
                    },
                  ]
                : [],
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              environment: {
                T3_ACP_EMIT_IN_TURN_TASKOUTPUT_THEN_LATE_DUPLICATE: "1",
              },
              protocolEvents,
              wrapRuntime: (runtime) => {
                native.current = runtime;
                return runtime;
              },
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
        const threadId = ThreadId.make("thread-acp-already-handled-wake-pin");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make(
            "provider-session-acp-already-handled-wake-pin",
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

        // The agent re-reports on its own after a 2.5s wall-clock timer; send the same update now.
        yield* native.current!.request("_test/emit-update", {
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tool-call-fetch-1",
            title: "get_command_or_subagent_output",
            kind: "other",
            status: "completed",
            rawOutput: { output: "MONITOR_LISTING_TOKEN_LATE" },
          },
        });
        yield* Stream.fromQueue(protocolEvents).pipe(
          Stream.filter(
            (event) =>
              event.direction === "incoming" &&
              event.stage === "raw" &&
              typeof event.payload === "string" &&
              event.payload.includes("MONITOR_LISTING_TOKEN_LATE"),
          ),
          Stream.runHead,
        );
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;
        yield* Effect.yieldNow;

        assert.lengthOf(
          continuationRequests,
          0,
          "already-handled late TaskOutput must not open a continuation run",
        );
        assert.isFalse(
          yield* hasPendingBackgroundWork,
          "wake buffer must not stay non-empty and pin idle release after an already-handled re-report",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("a task whose end only an interrupted wait reports no longer counts as running", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      const waiting = yield* Deferred.make<void>();
      const cancelled = yield* Deferred.make<void>();
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const update = (toolCallId: string, status: "in_progress" | "completed", first = false) =>
        sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: {
            sessionUpdate: first ? "tool_call" : "tool_call_update",
            toolCallId,
            title: toolCallId,
            kind: "other",
            status,
          },
        });
      let promptOrdinal = 0;
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          enablePostSettleContinuation: true,
          extractBackgroundTaskId: (toolCall) =>
            toolCall.toolCallId === "shell" ? "task-shell" : undefined,
          extractBackgroundTaskCompletion: (toolCall) =>
            toolCall.toolCallId === "wait" && toolCall.status === "completed"
              ? [{ taskId: "task-shell", status: "completed", appendOutput: "" }]
              : [],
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
                  if (promptOrdinal === 1) {
                    yield* update("shell", "in_progress", true).pipe(Effect.orDie);
                    return yield* runtime.prompt(payload);
                  }
                  yield* update("wait", "in_progress", true).pipe(Effect.orDie);
                  yield* Deferred.succeed(waiting, undefined);
                  yield* Deferred.await(cancelled);
                  return { stopReason: "cancelled" as const };
                }),
              cancel: Deferred.succeed(cancelled, undefined).pipe(Effect.asVoid),
            }),
          }),
        },
        selfInvocation,
        continuationRequests: {
          offer: (request) => Effect.sync(() => void continuationRequests.push(request)),
        },
      });
      const threadId = ThreadId.make("thread-acp-interrupted-wait");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-interrupted-wait"),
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
      const turnId = (ordinal: number) =>
        idAllocator.derive.providerTurn({
          driver: ACP_TEST_DRIVER,
          nativeTurnId: acpScopedNativeId(instanceId, `mock-session-1:turn:${ordinal}`),
        });
      const terminalOf = Effect.fnUntraced(function* (ordinal: number) {
        while (true) {
          const event = yield* Queue.take(events);
          if (event.type === "turn.terminal" && event.providerTurnId === turnId(ordinal))
            return event.status;
        }
      });
      yield* runtime.startTurn(
        makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now }),
      );
      assert.equal(yield* terminalOf(1), "completed");
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);

      yield* runtime
        .startTurn(
          makeTurnInput({ threadId, providerThread, instanceId, runtimePolicy, now, ordinal: 2 }),
        )
        .pipe(Effect.forkScoped);
      yield* Deferred.await(waiting);
      yield* runtime.interruptTurn({ providerThread, providerTurnId: turnId(2) });
      assert.equal(yield* terminalOf(2), "interrupted");
      assert.isTrue(yield* runtime.hasPendingBackgroundWork!);

      yield* update("wait", "completed");
      assert.isFalse(yield* runtime.hasPendingBackgroundWork!);
      assert.lengthOf(continuationRequests, 0, "the interrupted wait itself must not wake");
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

  it.effect("a wake names work that ended while the previous wake was queued", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const idAllocator = yield* IdAllocator.IdAllocatorV2;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
        [];
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      let applyMutation: AcpAdapterV2ExtensionContext["applyBackgroundTaskMutation"] | undefined;
      const promptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const instanceId = ProviderInstanceId.make("acp-test");
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          enablePostSettleContinuation: true,
          deferFinalizeForBackgroundWork: true,
          registerExtensions: (context) =>
            Effect.sync(() => {
              applyMutation = context.applyBackgroundTaskMutation;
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
      });
      const threadId = ThreadId.make("thread-acp-wake-report-while-queued");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-wake-report-while-queued"),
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
          while (true) {
            const event = yield* Queue.take(events);
            if (event.type === "turn.terminal" && event.providerTurnId === providerTurnId) {
              return event.status;
            }
          }
        });
      yield* runtime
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
      yield* Deferred.succeed(promptGate, { stopReason: "end_turn" });
      assert.equal(yield* awaitTerminal(1), "completed");
      if (applyMutation === undefined || sessionUpdateHandler === undefined) {
        return yield* Effect.die("extensions and session handler must be wired");
      }
      const endCommand = (taskId: string, label: string) =>
        applyMutation!({
          sessionId: "mock-session-1",
          taskId,
          status: "completed",
          report: { kind: "command", label },
        });
      const agentText = (text: string) =>
        sessionUpdateHandler!({
          sessionId: "mock-session-1",
          update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
        });

      yield* endCommand("task-a", "sleep a");
      yield* agentText("A_DONE");
      assert.lengthOf(continuationRequests, 1);
      assert.equal(continuationRequests[0]?.notification?.summary, 'Command "sleep a" finished');
      yield* endCommand("task-b", "sleep b");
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
      assert.equal(yield* awaitTerminal(2), "completed");

      yield* agentText("B_DONE");
      assert.lengthOf(continuationRequests, 2);
      assert.deepEqual(continuationRequests[1]?.notification, {
        source: { kind: "command", commandCount: 1 },
        outcome: "completed",
        summary: 'Command "sleep b" finished',
      });
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([
    { status: "completed" as const, exitCode: 0 },
    { status: "failed" as const, exitCode: 1 },
  ])(
    "retains early Grok $status command completion across sparse notifications and replayed ACKs",
    ({ status, exitCode }) =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
        let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
        let taskCompleted:
          | ((payload: unknown) => Effect.Effect<void, EffectAcpErrors.AcpError>)
          | undefined;
        const promptStarted = yield* Deferred.make<void>();
        const promptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
        const continuationOffered = yield* Deferred.make<void>();
        const continuationRequests: Array<ProviderContinuationRequests.ProviderContinuationRequest> =
          [];
        const instanceId = ProviderInstanceId.make("acp-test");
        const grokFlavor = makeGrokAcpAdapterFlavor(
          {
            instanceId,
            settings: DEFAULT_GROK_SETTINGS,
            environment: {},
            hostPlatform: yield* HostProcess.Platform,
            selfInvocation,
          },
          yield* HostProcess.HomeDirectory,
        );
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            enablePostSettleContinuation: true,
            deferFinalizeForBackgroundWork: true,
            normalizeToolCall: grokFlavor.normalizeToolCall!,
            extractBackgroundTaskId: grokFlavor.extractBackgroundTaskId!,
            isBackgroundCommandTool: grokFlavor.isBackgroundCommandTool!,
            registerExtensions: ({ runtime, applyBackgroundTaskMutation }) =>
              registerXAiBackgroundTaskTracking(runtime, applyBackgroundTaskMutation),
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              wrapRuntime: (runtime) => ({
                ...runtime,
                handleSessionUpdate: (handler) =>
                  Effect.sync(() => {
                    sessionUpdateHandler = handler;
                  }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
                handleExtNotification: (method, schema, handler) =>
                  Effect.sync(() => {
                    if (method === "x.ai/task_completed") {
                      taskCompleted = (payload) =>
                        handler(Schema.decodeUnknownSync(schema)(payload));
                    }
                  }).pipe(Effect.andThen(runtime.handleExtNotification(method, schema, handler))),
                prompt: () =>
                  Deferred.succeed(promptStarted, undefined).pipe(
                    Effect.andThen(Deferred.await(promptGate)),
                  ),
              }),
            }),
          },
          continuationRequests: {
            offer: (request) =>
              Effect.sync(() => continuationRequests.push(request)).pipe(
                Effect.andThen(Deferred.succeed(continuationOffered, undefined)),
                Effect.asVoid,
              ),
          },
        });
        const threadId = ThreadId.make("thread-acp-early-command");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "full-access",
          interactionMode: "default",
          cwd: process.cwd(),
        });
        const modelSelection = { instanceId, model: "default" } as const;
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-acp-early-command"),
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
        const turnInput = makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now,
          ordinal: 1,
        });
        yield* runtime.startTurn(turnInput).pipe(Effect.forkScoped);
        yield* Deferred.await(promptStarted);
        assert.isDefined(sessionUpdateHandler);
        assert.isDefined(taskCompleted);
        const update = (update: EffectAcpSchema.SessionUpdate) =>
          sessionUpdateHandler!({ sessionId: "mock-session-1", update });
        const complete = (taskId: string, snapshot?: { output?: string; exit_code?: number }) =>
          taskCompleted!({
            sessionId: "mock-session-1",
            update: { sessionUpdate: "task_completed", task_id: taskId, task_snapshot: snapshot },
          });
        for (const taskId of ["early", "blocker"]) {
          yield* update({
            sessionUpdate: "tool_call",
            toolCallId: taskId,
            title: `Run ${taskId}`,
            kind: "execute",
            status: "completed",
            rawInput: { command: `echo ${taskId}` },
            rawOutput: { type: "BackgroundTaskStarted", task_id: taskId },
          });
        }
        // Progress removes the ACK carrying the task identity before a reportless completion.
        yield* update({
          sessionUpdate: "tool_call_update",
          toolCallId: "early",
          status: "in_progress",
          rawOutput: { type: "Text", text: "Command progress" },
        });
        yield* complete("early", { exit_code: exitCode, output: "EARLY_BG_DONE\n" });
        // The real decoder treats this exit-code-free duplicate as completed, even after failure.
        yield* complete("early");
        assert.lengthOf(continuationRequests, 0);

        yield* update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "EARLY_SUCCESS_DONE" },
        });

        let backgroundItem: ProviderAdapter.ProviderAdapterV2Event | undefined;
        let checkpoint = 0;
        const assertCommand = Effect.fnUntraced(function* (expectedStatus: string, output: string) {
          const title = `Checkpoint ${++checkpoint}`;
          // A later tool event fences the emitted updates without waiting for a terminal that may never come.
          yield* update({ sessionUpdate: "tool_call_update", toolCallId: "blocker", title });
          while (true) {
            const event = yield* Queue.take(events);
            if (event.type !== "turn_item.updated") continue;
            if (event.turnItem.nativeItemRef?.nativeId === "early") backgroundItem = event;
            if (
              event.turnItem.nativeItemRef?.nativeId === "blocker" &&
              event.turnItem.title === title
            )
              break;
          }
          assert.equal(backgroundItem?.type, "turn_item.updated");
          if (backgroundItem?.type !== "turn_item.updated") return;
          assert.equal(backgroundItem.turnItem.status, expectedStatus);
          assert.equal(backgroundItem.turnItem.type, "command_execution");
          if (backgroundItem.turnItem.type === "command_execution") {
            assert.equal(backgroundItem.turnItem.output ?? "", output);
          }
        });
        yield* Deferred.succeed(promptGate, { stopReason: "end_turn" });
        while (true) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "early"
          )
            backgroundItem = event;
          if (event.type !== "turn.terminal") continue;
          assert.equal(event.status, "completed", "the running blocker does not hold the root");
          break;
        }
        yield* assertCommand(status, "EARLY_BG_DONE\n");
        assert.lengthOf(continuationRequests, 0, "the running blocker defers the wake");

        const replayAck = () =>
          update({
            sessionUpdate: "tool_call_update",
            toolCallId: "early",
            status: "completed",
            rawOutput: { type: "BackgroundTaskStarted", task_id: "early" },
          });
        yield* replayAck();
        yield* assertCommand(status, "EARLY_BG_DONE\n");
        // Sparse ACP updates must retain the command result after projection replaces the ACK.
        for (const sparseStatus of ["completed", "in_progress"] as const) {
          yield* update({
            sessionUpdate: "tool_call_update",
            toolCallId: "early",
            status: sparseStatus,
          });
          yield* assertCommand(status, "EARLY_BG_DONE\n");
        }
        if (status === "completed") {
          for (const output of ["", "UPDATED_OUTPUT\n"]) {
            yield* complete("early", { output });
            yield* replayAck();
            yield* assertCommand(status, output);
          }
        }
        yield* complete("blocker", { exit_code: 0, output: "BLOCKER_DONE\n" });
        while (true) {
          const event = yield* Queue.take(events);
          if (event.type !== "turn_item.updated") continue;
          if (event.turnItem.nativeItemRef?.nativeId !== "blocker") continue;
          if (event.turnItem.status !== "completed") continue;
          assert.equal(event.turnItem.runId, turnInput.runId, "the row stays on its run");
          if (event.turnItem.type === "command_execution") {
            assert.equal(event.turnItem.output, "BLOCKER_DONE\n");
          }
          break;
        }
        yield* complete("early");
        yield* complete("blocker");
        assert.lengthOf(
          continuationRequests,
          0,
          "a task completion without native wake output must not replace the root answer",
        );
        assert.isTrue(yield* runtime.hasPendingBackgroundWork!);

        yield* update({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Preparing the background report" },
        });
        yield* complete("early");
        assert.lengthOf(continuationRequests, 0, "reasoning alone is not a result-bearing wake");
        yield* update({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "LATE_NATIVE_ANSWER" },
        });
        yield* Deferred.await(continuationOffered);
        assert.lengthOf(
          continuationRequests,
          1,
          "duplicate completions must not offer another continuation",
        );
      }).pipe(Effect.provide(layerTest)),
  );

  // A dev server started as a background shell never exits, so it must not hold the root turn.
  const startGrokBackgroundShellTurn = Effect.fnUntraced(function* (name: string) {
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const path = yield* Path.Path;
    const selfInvocation = yield* resolveSelfInvocation();
    const mockAgentPath = yield* path.fromFileUrl(
      new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
    );
    type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
    let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
    let taskCompleted:
      | ((payload: unknown) => Effect.Effect<void, EffectAcpErrors.AcpError>)
      | undefined;
    const promptStarted = yield* Deferred.make<void>();
    const promptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
    const promptHeld = yield* Deferred.make<void>();
    const finalizeScheduled = yield* Deferred.make<Duration.Input>();
    const instanceId = ProviderInstanceId.make("acp-test");
    const grokFlavor = makeGrokAcpAdapterFlavor(
      {
        instanceId,
        settings: DEFAULT_GROK_SETTINGS,
        environment: {},
        hostPlatform: yield* HostProcess.Platform,
        selfInvocation,
      },
      yield* HostProcess.HomeDirectory,
    );
    const adapter = yield* makeAcpAdapterV2({
      instanceId,
      selfInvocation,
      testHooks: {
        afterPromptSettledWithBackgroundWork: () =>
          Deferred.succeed(promptHeld, undefined).pipe(Effect.asVoid),
        onDeferredFinalizeScheduled: (debounce) =>
          Deferred.succeed(finalizeScheduled, debounce).pipe(Effect.asVoid),
      },
      flavor: {
        driver: ACP_TEST_DRIVER,
        capabilities: AcpProviderCapabilitiesV2,
        enablePostSettleContinuation: true,
        deferFinalizeForBackgroundWork: grokFlavor.deferFinalizeForBackgroundWork!,
        normalizeToolCall: grokFlavor.normalizeToolCall!,
        extractBackgroundTaskId: grokFlavor.extractBackgroundTaskId!,
        isBackgroundCommandTool: grokFlavor.isBackgroundCommandTool!,
        isPersistentBackgroundTool: grokFlavor.isPersistentBackgroundTool!,
        registerExtensions: ({ runtime, applyBackgroundTaskMutation }) =>
          registerXAiBackgroundTaskTracking(runtime, applyBackgroundTaskMutation),
        makeRuntime: makeMockRuntime({
          childProcessSpawner,
          mockAgentPath,
          wrapRuntime: (runtime) => ({
            ...runtime,
            handleSessionUpdate: (handler) =>
              Effect.sync(() => {
                sessionUpdateHandler = handler;
              }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
            handleExtNotification: (method, schema, handler) =>
              Effect.sync(() => {
                if (method === "x.ai/task_completed") {
                  taskCompleted = (payload) => handler(Schema.decodeUnknownSync(schema)(payload));
                }
              }).pipe(Effect.andThen(runtime.handleExtNotification(method, schema, handler))),
            prompt: () =>
              Deferred.succeed(promptStarted, undefined).pipe(
                Effect.andThen(Deferred.await(promptGate)),
              ),
          }),
        }),
      },
    });
    const threadId = ThreadId.make(`thread-acp-${name}`);
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      runtimeMode: "full-access",
      interactionMode: "default",
      cwd: process.cwd(),
    });
    const modelSelection = { instanceId, model: "default" } as const;
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId: ProviderSessionId.make(`provider-session-acp-${name}`),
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
    const turnInput = makeTurnInput({
      threadId,
      providerThread,
      instanceId,
      runtimePolicy,
      now: yield* DateTime.now,
    });
    yield* runtime.startTurn(turnInput).pipe(Effect.forkScoped);
    yield* Deferred.await(promptStarted);
    assert.isDefined(sessionUpdateHandler);
    assert.isDefined(taskCompleted);
    const update = (update: EffectAcpSchema.SessionUpdate) =>
      sessionUpdateHandler!({ sessionId: "mock-session-1", update });
    const complete = (taskId: string, snapshot?: { output?: string; exit_code?: number }) =>
      taskCompleted!({
        sessionId: "mock-session-1",
        update: { sessionUpdate: "task_completed", task_id: taskId, task_snapshot: snapshot },
      });
    const startDevServer = Effect.gen(function* () {
      yield* update({
        sessionUpdate: "tool_call",
        toolCallId: "call-dev-server",
        title: "run_terminal_command",
        kind: "execute",
        status: "in_progress",
        rawInput: { command: "vp run dev" },
      });
      yield* update({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-dev-server",
        status: "completed",
        rawOutput: {
          type: "BackgroundTaskStarted",
          task_id: "call-dev-server",
          task_type: "bash",
          status: "running",
          command: "vp run dev",
        },
      });
    });
    /** Settles the prompt and returns the dev server rows emitted up to the turn terminal. */
    const settle = Effect.gen(function* () {
      const rows: Array<OrchestrationV2TurnItem> = [];
      const takeTerminal = Effect.gen(function* () {
        while (true) {
          const event = yield* Queue.take(events);
          if (
            event.type === "turn_item.updated" &&
            event.turnItem.nativeItemRef?.nativeId === "call-dev-server"
          )
            rows.push(event.turnItem);
          if (event.type === "turn.terminal") return event.status;
        }
      });
      yield* Deferred.succeed(promptGate, { stopReason: "end_turn" });
      const status = yield* Effect.raceAll([
        takeTerminal,
        Deferred.await(finalizeScheduled).pipe(
          Effect.flatMap(TestClock.adjust),
          Effect.andThen(takeTerminal),
        ),
        // The hold never ends on its own, so report it instead of waiting forever.
        Deferred.await(promptHeld).pipe(Effect.as("held open by the background shell")),
      ]);
      return { status, rows };
    });
    /** Dev server rows emitted before a usage update fences them. */
    const takeRows = Effect.gen(function* () {
      yield* update({ sessionUpdate: "usage_update", used: 10, size: 100 });
      const rows: Array<OrchestrationV2TurnItem> = [];
      while (true) {
        const event = yield* Queue.take(events);
        if (event.type === "provider_thread.updated") return rows;
        if (
          event.type === "turn_item.updated" &&
          event.turnItem.nativeItemRef?.nativeId === "call-dev-server"
        )
          rows.push(event.turnItem);
      }
    });
    return { update, complete, startDevServer, settle, takeRows, runId: turnInput.runId };
  });

  it.effect("completes a settled Grok turn while a background shell keeps running", () =>
    Effect.gen(function* () {
      const harness = yield* startGrokBackgroundShellTurn("grok-dev-server");
      yield* harness.startDevServer;
      yield* harness.update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "The dev server is running." },
      });
      assert.equal((yield* harness.settle).status, "completed");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("keeps a streaming Grok background shell running on its run after settling", () =>
    Effect.gen(function* () {
      const harness = yield* startGrokBackgroundShellTurn("grok-dev-server-progress");
      yield* harness.startDevServer;
      // Progress replaces the BackgroundTaskStarted output that carried the task identity.
      yield* harness.update({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-dev-server",
        status: "in_progress",
        rawOutput: { type: "Text", text: "VITE ready\n" },
      });
      const settled = yield* harness.settle;
      assert.equal(settled.status, "completed");
      assert.notInclude(
        settled.rows.map((row) => row.status),
        "completed",
        "the running dev server was finalized as a foreground tool",
      );

      yield* harness.update({
        sessionUpdate: "tool_call_update",
        toolCallId: "call-dev-server",
        status: "in_progress",
        rawOutput: { type: "Text", text: "VITE ready\nhmr update\n" },
      });
      yield* harness.complete("call-dev-server", { exit_code: 0, output: "DEV_SERVER_DONE\n" });
      const row = (yield* harness.takeRows).at(-1);
      assert.equal(row?.status, "completed");
      assert.equal(row?.runId, harness.runId);
      assert.equal(row?.type === "command_execution" ? row.output : undefined, "DEV_SERVER_DONE\n");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("applies a richer Grok background shell failure after a sparse completion", () =>
    Effect.gen(function* () {
      const harness = yield* startGrokBackgroundShellTurn("grok-dev-server-failure");
      yield* harness.startDevServer;
      assert.equal((yield* harness.settle).status, "completed");

      yield* harness.complete("call-dev-server");
      yield* harness.complete("call-dev-server", { exit_code: 1, output: "EADDRINUSE\n" });
      const row = (yield* harness.takeRows).at(-1);
      assert.equal(row?.status, "failed");
      assert.equal(row?.runId, harness.runId);
      assert.equal(row?.type === "command_execution" ? row.output : undefined, "EADDRINUSE\n");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
  );

  it.effect("persists context usage the agent reports after its prompt settles", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const path = yield* Path.Path;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* path.fromFileUrl(
        new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
      );
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const promptStarted = yield* Deferred.make<void>();
      const promptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const instanceId = ProviderInstanceId.make("acp-test");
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
              handleSessionUpdate: (handler) =>
                Effect.sync(() => {
                  sessionUpdateHandler = handler;
                }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
              prompt: () =>
                Deferred.succeed(promptStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(promptGate)),
                ),
            }),
          }),
        },
      });
      const threadId = ThreadId.make("thread-acp-late-usage");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-late-usage"),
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
      yield* runtime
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
      yield* Deferred.await(promptStarted);
      const update = (update: EffectAcpSchema.SessionUpdate) =>
        sessionUpdateHandler!({ sessionId: "mock-session-1", update });
      yield* update({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "OK" },
      });
      yield* Deferred.succeed(promptGate, { stopReason: "end_turn" });
      while ((yield* Queue.take(events)).type !== "turn.terminal");

      yield* update({ sessionUpdate: "usage_update", used: 13101, size: 1048576 });
      let late: ProviderAdapter.ProviderAdapterV2Event;
      do late = yield* Queue.take(events);
      while (late.type !== "provider_thread.updated");
      assert.deepInclude(late.providerThread.contextUsage, {
        usedTokens: 13101,
        updatedAt: DateTime.formatIso(yield* DateTime.now),
      });
      assert.notProperty(late.providerThread.contextUsage, "modelSelection");
      assert.isTrue(late.sessionScoped);
      assert.equal(late.providerThread.status, "idle");
    }).pipe(Effect.provide(layerTest), Effect.scoped),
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

  it.effect("leaves command_execution input empty when the tool call carries no command", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const selfInvocation = yield* resolveSelfInvocation();
      const mockAgentPath = yield* bundledMockAgentPath;
      type RuntimeService = AcpSessionRuntime.AcpSessionRuntime["Service"];
      let sessionUpdateHandler: Parameters<RuntimeService["handleSessionUpdate"]>[0] | undefined;
      const promptStarted = yield* Deferred.make<void>();
      const promptGate = yield* Deferred.make<EffectAcpSchema.PromptResponse>();
      const instanceId = ProviderInstanceId.make("acp-test-empty-command-input");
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
              prompt: () =>
                Deferred.succeed(promptStarted, undefined).pipe(
                  Effect.andThen(Deferred.await(promptGate)),
                ),
            }),
          }),
        },
        selfInvocation,
      });
      const threadId = ThreadId.make("thread-acp-empty-command-input");
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const runtime = yield* adapter.openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-acp-empty-command-input"),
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
      yield* Deferred.await(promptStarted);

      const sessionId = "mock-session-1";
      yield* sessionUpdateHandler!({
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-exec-no-cmd",
          title: "Run command",
          kind: "execute",
          status: "in_progress",
          rawInput: {},
        },
      });
      yield* sessionUpdateHandler!({
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call-monitor-no-cmd",
          title: "Monitor",
          kind: "other",
          status: "in_progress",
          rawInput: { variant: "monitor" },
        },
      });
      yield* Deferred.succeed(promptGate, { stopReason: "end_turn" });

      const commandItems: Array<{
        readonly nativeId: string | null | undefined;
        readonly status: string;
        readonly input: string;
      }> = [];
      let terminal = false;
      while (!terminal) {
        const event = yield* Queue.take(events);
        if (event.type === "turn_item.updated" && event.turnItem.type === "command_execution") {
          commandItems.push({
            nativeId: event.turnItem.nativeItemRef?.nativeId,
            status: event.turnItem.status,
            input: event.turnItem.input,
          });
        }
        if (event.type === "turn.terminal") {
          terminal = true;
        }
      }

      assert.deepEqual(commandItems, [
        { nativeId: "call-exec-no-cmd", status: "running", input: "" },
        { nativeId: "call-monitor-no-cmd", status: "running", input: "" },
        { nativeId: "call-exec-no-cmd", status: "completed", input: "" },
        { nativeId: "call-monitor-no-cmd", status: "completed", input: "" },
      ]);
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
          text: "  /tmp/build.log shows a failure.",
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

  it.live(
    "delivers changed appContext on steersWithPrompt and preserves undelivered notes on slash or failed steer",
    () =>
      Effect.gen(function* () {
        const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const selfInvocation = yield* resolveSelfInvocation();
        const mockAgentPath = yield* bundledMockAgentPath;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const prompts: Array<string> = [];
        const promptGates: Array<{
          readonly started: Deferred.Deferred<void>;
          readonly gate: Deferred.Deferred<
            EffectAcpSchema.PromptResponse,
            EffectAcpErrors.AcpError
          >;
        }> = [];
        const queueGate = () =>
          Effect.gen(function* () {
            const entry = {
              started: yield* Deferred.make<void>(),
              gate: yield* Deferred.make<
                EffectAcpSchema.PromptResponse,
                EffectAcpErrors.AcpError
              >(),
            };
            promptGates.push(entry);
            return entry;
          });
        const instanceId = ProviderInstanceId.make("acp-test-app-context-steer-prompt");
        const threadId = ThreadId.make("thread-acp-app-context-steer-prompt");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          selfInvocation,
          flavor: {
            driver: ACP_TEST_DRIVER,
            capabilities: AcpProviderCapabilitiesV2,
            steersWithPrompt: () => true,
            makeRuntime: makeMockRuntime({
              childProcessSpawner,
              mockAgentPath,
              wrapRuntime: (runtime) => ({
                ...runtime,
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
            "provider-session-acp-app-context-steer-prompt",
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
              messageId: MessageId.make(`steer-${ordinal}-${prompts.length}`),
              text,
              attachments: [],
            },
            appContext: [{ key: "mcp_app_item-1", text: note }],
          });

        const turn1Initial = yield* queueGate();
        yield* runtime.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 1,
            messageText: "Start turn 1",
          }),
          appContext: [{ key: "mcp_app_item-1", text: "Note A" }],
        });
        yield* Deferred.await(turn1Initial.started);
        assert.include(prompts.at(-1) ?? "", tag("Note A"));

        // Unchanged note does not repeat on steer.
        const steer1 = yield* queueGate();
        yield* steer(1, "Keep going", "Note A");
        yield* Deferred.await(steer1.started);
        assert.notInclude(prompts.at(-1) ?? "", "external_mcp_app_item-1");
        yield* Deferred.succeed(turn1Initial.gate, { stopReason: "end_turn" });

        // Slash steer skips appContext so the next normal steer carries the changed note.
        const steerSlash = yield* queueGate();
        yield* steer(1, "/status", "Note B");
        yield* Deferred.await(steerSlash.started);
        assert.notInclude(prompts.at(-1) ?? "", "external_mcp_app_item-1");
        yield* Deferred.succeed(steer1.gate, { stopReason: "end_turn" });

        const steerChanged = yield* queueGate();
        yield* steer(1, "Use updated note", "Note B");
        yield* Deferred.await(steerChanged.started);
        assert.include(prompts.at(-1) ?? "", tag("Note B"));
        yield* Deferred.succeed(steerSlash.gate, { stopReason: "end_turn" });

        // Second steer with the same note does not resend it.
        const steerSame = yield* queueGate();
        yield* steer(1, "One more detail", "Note B");
        yield* Deferred.await(steerSame.started);
        assert.notInclude(prompts.at(-1) ?? "", "external_mcp_app_item-1");
        yield* Deferred.succeed(steerChanged.gate, { stopReason: "end_turn" });
        yield* Deferred.succeed(steerSame.gate, { stopReason: "end_turn" });
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );

        // Turn 2 inherits delivered Note B; a failed prompt steer with Note C does not mark Note C delivered.
        const turn2Initial = yield* queueGate();
        yield* runtime.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 2,
            messageText: "Start turn 2",
          }),
          appContext: [{ key: "mcp_app_item-1", text: "Note B" }],
        });
        yield* Deferred.await(turn2Initial.started);
        assert.notInclude(prompts.at(-1) ?? "", "external_mcp_app_item-1");

        const steerFailed = yield* queueGate();
        yield* steer(2, "Try Note C", "Note C");
        yield* Deferred.await(steerFailed.started);
        assert.include(prompts.at(-1) ?? "", tag("Note C"));
        yield* Deferred.succeed(turn2Initial.gate, { stopReason: "end_turn" });
        yield* Deferred.fail(
          steerFailed.gate,
          new EffectAcpErrors.AcpRequestError({
            code: -32603,
            errorMessage: "Steer prompt rejected",
            method: "session/prompt",
          }),
        );
        const turn2Events = Array.from(
          yield* runtime.events.pipe(
            Stream.takeUntil((event) => event.type === "turn.terminal"),
            Stream.runCollect,
          ),
        );
        const turn2Terminal = turn2Events.at(-1);
        assert.equal(
          turn2Terminal?.type === "turn.terminal" ? turn2Terminal.status : null,
          "failed",
        );

        // Turn 3 must resend Note C because the failed steer did not deliver it.
        yield* runtime.startTurn({
          ...makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal: 3,
            messageText: "Start turn 3",
          }),
          appContext: [{ key: "mcp_app_item-1", text: "Note C" }],
        });
        yield* runtime.events.pipe(
          Stream.takeUntil((event) => event.type === "turn.terminal"),
          Stream.runDrain,
        );
        assert.include(prompts.at(-1) ?? "", tag("Note C"));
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
        yield* steer(1, "/src/other.ts too", "Note B");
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

  it.live("offers and withdraws an agent's text prompt suggestion while the setting is on", () =>
    Effect.gen(function* () {
      const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
      const mockAgentPath = yield* bundledMockAgentPath;
      const instanceId = ProviderInstanceId.make("acp-test-prompt-suggestions");
      const threadId = ThreadId.make("thread-acp-prompt-suggestions");
      const enabled = yield* Ref.make(true);
      let sessionUpdateHandler:
        | Parameters<AcpSessionRuntime.AcpSessionRuntime["Service"]["handleSessionUpdate"]>[0]
        | undefined;
      let initializeCapabilities: unknown;
      const baseMakeRuntime = makeMockRuntime({
        childProcessSpawner,
        mockAgentPath,
        wrapRuntime: (runtime) => ({
          ...runtime,
          handleSessionUpdate: (handler) =>
            Effect.sync(() => {
              sessionUpdateHandler = handler;
            }).pipe(Effect.andThen(runtime.handleSessionUpdate(handler))),
        }),
      });
      const adapter = yield* makeAcpAdapterV2({
        instanceId,
        selfInvocation: yield* resolveSelfInvocation(),
        flavor: {
          driver: ACP_TEST_DRIVER,
          capabilities: AcpProviderCapabilitiesV2,
          makeRuntime: (runtimeInput) => {
            initializeCapabilities = runtimeInput.clientCapabilities;
            return baseMakeRuntime(runtimeInput);
          },
        },
      });
      const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "full-access",
        interactionMode: "default",
        cwd: process.cwd(),
      });
      const modelSelection = { instanceId, model: "default" } as const;
      const sessionInput = {
        threadId,
        modelSelection,
        runtimePolicy,
        promptSuggestions: Ref.get(enabled),
      };
      yield* adapter.openSession({
        ...sessionInput,
        providerSessionId: ProviderSessionId.make("provider-session-acp-automated-turn"),
        initialTurnAllowsPromptSuggestions: false,
      });
      const promptSuggestionsCapability = () =>
        (
          initializeCapabilities as
            | { readonly session?: { readonly promptSuggestions?: unknown } }
            | undefined
        )?.session?.promptSuggestions;
      assert.isDefined(initializeCapabilities);
      assert.isUndefined(promptSuggestionsCapability());
      const runtime = yield* adapter.openSession({
        ...sessionInput,
        providerSessionId: ProviderSessionId.make("provider-session-acp-prompt-suggestions"),
        initialTurnAllowsPromptSuggestions: true,
      });
      const events = yield* Queue.unbounded<ProviderAdapter.ProviderAdapterV2Event>();
      yield* runtime.events.pipe(
        Stream.runForEach((event) => Queue.offer(events, event)),
        Effect.forkScoped,
      );
      const takeEvent = (predicate: (event: ProviderAdapter.ProviderAdapterV2Event) => boolean) =>
        Effect.gen(function* () {
          while (true) {
            const event = yield* Queue.take(events);
            if (predicate(event)) return event;
          }
        });
      const providerThread = yield* runtime.ensureThread({
        threadId,
        modelSelection,
        runtimePolicy,
      });
      const sessionId = providerThread.nativeThreadRef?.nativeId ?? "";
      assert.deepEqual(
        (initializeCapabilities as { readonly session?: unknown } | undefined)?.session,
        { promptSuggestions: {} },
      );
      const turn1 = makeTurnInput({
        threadId,
        providerThread,
        instanceId,
        runtimePolicy,
        now: yield* DateTime.now,
        ordinal: 1,
        messageText: "Add a subtract function.",
      });
      yield* runtime.startTurn(turn1);
      yield* takeEvent((event) => event.type === "turn.terminal");

      const suggest = (...prompts: ReadonlyArray<ReadonlyArray<EffectAcpSchema.ContentBlock>>) =>
        sessionUpdateHandler!({
          sessionId,
          update: {
            sessionUpdate: "prompt_suggestions_update",
            suggestions: prompts.map((prompt) => ({ prompt })),
          },
        });
      yield* suggest(
        [{ type: "resource_link", uri: "file:///a.ts", name: "a.ts" }],
        [{ type: "text", text: "  add tests for subtract\n" }],
      );
      assert.deepEqual(yield* takeEvent((event) => event.type === "prompt_suggestion.updated"), {
        type: "prompt_suggestion.updated",
        driver: ACP_TEST_DRIVER,
        threadId,
        runId: turn1.runId,
        text: "add tests for subtract",
      });
      yield* suggest([]);
      assert.deepEqual(yield* takeEvent((event) => event.type === "prompt_suggestion.updated"), {
        type: "prompt_suggestion.updated",
        driver: ACP_TEST_DRIVER,
        threadId,
        runId: turn1.runId,
        text: "",
      });
      yield* runtime.startTurn(
        makeTurnInput({
          threadId,
          providerThread,
          instanceId,
          runtimePolicy,
          now: yield* DateTime.now,
          ordinal: 2,
          messageText: "Check the logs.",
          messageCreatedBy: "agent",
          messageCreationSource: "mcp",
        }),
      );
      yield* takeEvent((event) => event.type === "turn.terminal");
      const suggestionsUntilTurnEnds = Effect.fnUntraced(function* (
        ordinal: number,
        messageText: string,
      ) {
        yield* runtime.startTurn(
          makeTurnInput({
            threadId,
            providerThread,
            instanceId,
            runtimePolicy,
            now: yield* DateTime.now,
            ordinal,
            messageText,
          }),
        );
        const suggested: Array<ProviderAdapter.ProviderAdapterV2Event> = [];
        while (true) {
          const event = yield* Queue.take(events);
          if (event.type === "prompt_suggestion.updated") suggested.push(event);
          if (event.type === "turn.terminal") return suggested;
        }
      });
      yield* suggest([{ type: "text", text: "show the logs" }]);
      assert.isEmpty(yield* suggestionsUntilTurnEnds(3, "What's next?"));
      yield* Ref.set(enabled, false);
      yield* suggest([{ type: "text", text: "run the tests" }]);
      assert.isEmpty(yield* suggestionsUntilTurnEnds(4, "Run the tests."));
    }).pipe(Effect.provide(layerTest)),
  );
});

describe("acpPostSettleContinuationOfferEvidence", () => {
  const sessionId = "session-wake-offer";

  it("does not offer on a normalized monitor start ACK despite raw completed status", () => {
    const monitorStartAck = {
      sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "call-monitor",
        title: "Tool",
        status: "completed",
        kind: "other",
        content: [],
        locations: [],
        rawInput: { variant: "Monitor", description: "stream test" },
        rawOutput: {
          type: "Monitor",
          taskId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
          timeoutMs: 60000,
        },
      },
    } as const;
    assert.isTrue(acpPostSettleContinuationOfferEvidence(monitorStartAck));
    assert.isFalse(
      acpPostSettleContinuationOfferEvidence(monitorStartAck, {
        normalizeToolCall: normalizeXAiAcpToolCallState,
      }),
    );
  });
  it("offers on a reply that only mentions monitor markup, not on monitor chatter", () => {
    const reply = (text: string) =>
      ({
        sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } },
      }) as const;
    assert.isTrue(acpPostSettleContinuationOfferEvidence(reply("<monitor-event> tags wrap it")));
    assert.isFalse(
      acpPostSettleContinuationOfferEvidence(
        reply('<monitor-event task_id="019f44a5-87d1-7640-8e35-6a4667ffc873">line</monitor-event>'),
      ),
    );
  });
});
