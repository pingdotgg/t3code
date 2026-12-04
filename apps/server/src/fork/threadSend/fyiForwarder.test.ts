import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  AuthSessionId,
  CommandId,
  EnvironmentId,
  EventId,
  isSilentTriggerMessageId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as CheckpointStore from "../../checkpointing/CheckpointStore.ts";
import * as ServerConfig from "../../config.ts";
import { advertisedJsonSchema } from "../../mcp/advertisedJsonSchema.ts";
import type { McpInvocationScope } from "../../mcp/McpInvocationContext.ts";
import * as McpSessionRegistryTestkit from "../../mcp/McpSessionRegistry.testkit.ts";
import * as OrchestratorMcpService from "../../mcp/OrchestratorMcpService.ts";
import { OrchestratorToolkit } from "../../mcp/toolkits/orchestrator/tools.ts";
import { CodexProviderCapabilitiesV2 } from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import { threadShellFromProjection } from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderTurnStartServiceTestkit from "../../orchestration-v2/ProviderTurnStartService.testkit.ts";
import * as RuntimeLayer from "../../orchestration-v2/runtimeLayer.ts";
import * as ThreadCommandExecutor from "../../orchestration-v2/ThreadCommandExecutor.ts";
import * as ThreadLaunchService from "../../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../../peer/PeerForwarding.ts";
import * as PeerLinks from "../../peer/PeerLinks.ts";
import * as PeerMcpClient from "../../peer/PeerMcpClient.ts";
import * as RemoteDelegation from "../../peer/RemoteDelegation.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as ProcessLauncher from "../../process/ProcessLauncher.ts";
import * as SpawnWorker from "../../process/SpawnWorker.ts";
import * as ProcessRunner from "../../processRunner.ts";
import * as ProjectEnrichmentService from "../../project/ProjectEnrichmentService.ts";
import * as ProjectService from "../../project/ProjectService.ts";
import * as WorktreeSetupTracker from "../../project/WorktreeSetupTracker.ts";
import * as ModelManifest from "../../provider/ModelManifest.ts";
import * as ProviderInstanceRegistry from "../../provider/ProviderInstanceRegistry.ts";
import * as ProviderRegistry from "../../provider/ProviderRegistry.ts";
import * as ScheduledTaskService from "../../scheduledTasks/ScheduledTaskService.ts";
import * as SecretRequests from "../../secrets/SecretRequests.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as SourceControlProviderRegistry from "../../sourceControl/SourceControlProviderRegistry.ts";
import * as GitVcsDriver from "../../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../../workspace/WorkspacePaths.ts";
import {
  captureAndStripFyiForwardCommand,
  captureAndStripFyiForwardCommandFromEnv,
  customizeAdvertisedTool,
  customizeThreadSendToolMetadata,
  FYI_FORWARD_COMMAND_ENV,
  FyiForwardCommand,
  forwardFyi,
  normalizeForwardedThreadSendArgsOrFail,
  type FyiForwardPayload,
} from "./fyiForwarder.ts";
import { McpSchema } from "effect/ai";

const codex = ProviderInstanceId.make("codex");
const envId = EnvironmentId.make("env-fyi-forwarder-test");

const externalScope: McpInvocationScope = {
  environmentId: envId,
  capabilities: new Set(["orchestration"]),
  requestNamespace: "test:fyi-forwarder",
  issuedAt: 1,
  thread: undefined,
  client: {
    sessionId: AuthSessionId.make("session-fyi-forwarder-test"),
    label: "fyi test client",
    access: "full-access",
  },
};

const providerInstance: ProviderInstance = {
  instanceId: codex,
  driverKind: ProviderDriverKind.make("codex"),
  continuationIdentity: {
    driverKind: ProviderDriverKind.make("codex"),
    continuationKey: "codex:fyi-forwarder-test",
  },
  displayName: "codex",
  enabled: true,
  snapshot: { getSnapshot: Effect.succeed({}) } as unknown as ProviderInstance["snapshot"],
  orchestrationAdapter: {
    instanceId: codex,
    driver: ProviderDriverKind.make("codex"),
    getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
    planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
    openSession: () => Effect.die("runs here never reach a provider"),
  } as ProviderAdapter.ProviderAdapterV2["Service"],
  textGeneration: {} as ProviderInstance["textGeneration"],
};

const makeProcessRunnerStub = (
  impl: (
    input: ProcessRunner.ProcessRunInput,
  ) => Effect.Effect<ProcessRunner.ProcessRunOutput, ProcessRunner.ProcessRunError>,
): ProcessRunner.ProcessRunner["Service"] => ({
  run: impl,
});

const okRunOutput = (code = 0, timedOut = false): ProcessRunner.ProcessRunOutput => ({
  stdout: "",
  stderr: "",
  code: code as ProcessRunner.ProcessRunOutput["code"],
  timedOut,
  stdoutTruncated: false,
  stderrTruncated: false,
  stdoutInvalidUtf8: false,
  stderrInvalidUtf8: false,
});

describe("fyiForwarder unit helpers", () => {
  it.effect("captures and strips every case-variant of T3CODE_FYI_FORWARD_COMMAND from env", () =>
    Effect.gen(function* () {
      const emptyEnv: NodeJS.ProcessEnv = { PATH: "/usr/bin" };
      expect(captureAndStripFyiForwardCommandFromEnv(emptyEnv)).toBeUndefined();
      expect(emptyEnv).toEqual({ PATH: "/usr/bin" });

      const blankEnv: NodeJS.ProcessEnv = {
        [FYI_FORWARD_COMMAND_ENV]: "   \t\n ",
        PATH: "/usr/bin",
      };
      expect(captureAndStripFyiForwardCommandFromEnv(blankEnv)).toBeUndefined();
      expect(blankEnv).toEqual({ PATH: "/usr/bin" });

      const lowerOnlyEnv: NodeJS.ProcessEnv = {
        t3code_fyi_forward_command: "  /usr/local/bin/forward-lower  ",
        PATH: "/usr/bin",
      };
      expect(captureAndStripFyiForwardCommandFromEnv(lowerOnlyEnv)).toBe(
        "/usr/local/bin/forward-lower",
      );
      expect(lowerOnlyEnv).toEqual({ PATH: "/usr/bin" });

      const mixedEnv: NodeJS.ProcessEnv = {
        t3code_fyi_forward_command: "  /usr/local/bin/forward-lower  ",
        [FYI_FORWARD_COMMAND_ENV]: "  /usr/local/bin/forward-fyi  ",
        PATH: "/usr/bin",
      };
      const captured = yield* captureAndStripFyiForwardCommand.pipe(
        Effect.provideService(HostProcess.Environment, mixedEnv),
      );
      expect(captured).toBe("/usr/local/bin/forward-fyi");
      expect(mixedEnv).toEqual({ PATH: "/usr/bin" });
    }),
  );

  it.effect(
    "captures and strips T3CODE_FYI_FORWARD_COMMAND before ProcessLauncher.layerServer spawns",
    () =>
      Effect.gen(function* () {
        const bootEnv: NodeJS.ProcessEnv = {
          ...(yield* HostProcess.Environment),
          [FYI_FORWARD_COMMAND_ENV]: "/usr/local/bin/forward-fyi",
        };
        const fs = yield* FileSystem.FileSystem;
        const platform = yield* HostProcess.Platform;
        const captured = yield* captureAndStripFyiForwardCommand.pipe(
          Effect.provideService(HostProcess.Environment, bootEnv),
        );
        expect(captured).toBe("/usr/local/bin/forward-fyi");
        expect(bootEnv[FYI_FORWARD_COMMAND_ENV]).toBeUndefined();

        yield* Effect.gen(function* () {
          const launcher = yield* ProcessLauncher.ProcessLauncher;
          const proxyPid = yield* launcher.currentPid;
          if (platform === "linux" && proxyPid !== undefined) {
            const environ = yield* fs.readFileString(`/proc/${proxyPid}/environ`);
            const leaked = environ
              .split("\0")
              .filter((entry) => entry.toUpperCase().startsWith(`${FYI_FORWARD_COMMAND_ENV}=`));
            expect(leaked).toEqual([]);
          }
        }).pipe(
          Effect.provide(
            ProcessLauncher.layerServer.pipe(
              Layer.provide(SpawnWorker.layerServer.pipe(Layer.provide(NodeServices.layer))),
              Layer.provide(Layer.succeed(HostProcess.Environment, bootEnv)),
            ),
          ),
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect(
    "customizeThreadSendToolMetadata and customizeAdvertisedTool hide fyi when unconfigured and advertise it when configured",
    () =>
      Effect.gen(function* () {
        const sendTool = OrchestratorToolkit.tools.t3_thread_send;
        const baseSchema = advertisedJsonSchema(sendTool);

        const unconfigured = yield* customizeThreadSendToolMetadata(
          sendTool.name,
          sendTool.description,
          baseSchema,
        );

        assert.strictEqual(unconfigured.description, sendTool.description);
        assert.notInclude(unconfigured.description ?? "", "fyi");
        const unconfiguredMode = (
          unconfigured.inputSchema as { properties?: { mode?: { enum?: ReadonlyArray<string> } } }
        ).properties?.mode?.enum;
        assert.deepEqual(unconfiguredMode, ["auto", "queue", "steer", "restart"]);

        const configured = yield* customizeThreadSendToolMetadata(
          sendTool.name,
          sendTool.description,
          baseSchema,
        ).pipe(Effect.provideService(FyiForwardCommand, "custom-fyi-handler"));

        assert.include(configured.description ?? "", "`fyi`: non-urgent note; starts no turn.");
        const configuredMode = (
          configured.inputSchema as { properties?: { mode?: { enum?: ReadonlyArray<string> } } }
        ).properties?.mode?.enum;
        assert.deepEqual(configuredMode, ["auto", "queue", "steer", "restart", "fyi"]);

        const advertised = yield* customizeAdvertisedTool(
          {
            tool: new McpSchema.Tool({
              name: sendTool.name,
              ...(sendTool.description === undefined ? {} : { description: sendTool.description }),
              inputSchema: baseSchema,
            }),
          },
          baseSchema,
        ).pipe(Effect.provideService(FyiForwardCommand, "custom-fyi-handler"));
        assert.include(
          advertised.tool.description ?? "",
          "`fyi`: non-urgent note; starts no turn.",
        );

        // Other tools are never altered.
        const other = yield* customizeThreadSendToolMetadata(
          "t3_thread_read",
          "Read a thread.",
          baseSchema,
        );
        assert.strictEqual(other.description, "Read a thread.");
        assert.strictEqual(other.inputSchema, baseSchema);
      }),
  );

  it.effect(
    "normalizeForwardedThreadSendArgsOrFail validates options and rewrites mode fyi to auto only for t3_thread_send",
    () =>
      Effect.gen(function* () {
        const fyiArgs: Record<string, unknown> = { threadId: "t-1", message: "note", mode: "fyi" };
        yield* normalizeForwardedThreadSendArgsOrFail("t3_thread_send", fyiArgs);
        expect(fyiArgs.mode).toBe("auto");

        const queueArgs: Record<string, unknown> = {
          threadId: "t-1",
          message: "note",
          mode: "queue",
        };
        yield* normalizeForwardedThreadSendArgsOrFail("t3_thread_send", queueArgs);
        expect(queueArgs.mode).toBe("queue");

        const invalidFresh: Record<string, unknown> = {
          threadId: "t-1",
          message: "note",
          mode: "fyi",
          freshContext: true,
        };
        const freshErr = yield* Effect.flip(
          normalizeForwardedThreadSendArgsOrFail("t3_thread_send", invalidFresh),
        );
        assert.strictEqual(freshErr.code, "invalid_request");
        assert.include(freshErr.message, 'mode "fyi" cannot be combined');
        expect(invalidFresh.mode).toBe("fyi");

        const invalidIdle: Record<string, unknown> = {
          threadId: "t-1",
          message: "note",
          mode: "fyi",
          idleOnly: true,
        };
        const idleErr = yield* Effect.flip(
          normalizeForwardedThreadSendArgsOrFail("t3_thread_send", invalidIdle),
        );
        assert.strictEqual(idleErr.code, "invalid_request");
        assert.include(idleErr.message, 'idleOnly cannot be combined with mode "fyi"');
        expect(invalidIdle.mode).toBe("fyi");

        const otherTool: Record<string, unknown> = { mode: "fyi", freshContext: true };
        yield* normalizeForwardedThreadSendArgsOrFail("t3_thread_read", otherTool);
        expect(otherTool.mode).toBe("fyi");
      }),
  );

  it.effect(
    "forwardFyi handles exit 0, non-zero exit, timeout, spawn error, and existing receipts",
    () =>
      Effect.gen(function* () {
        const calls = yield* Ref.make<Array<ProcessRunner.ProcessRunInput>>([]);
        let nextResult: Effect.Effect<
          ProcessRunner.ProcessRunOutput,
          ProcessRunner.ProcessRunError
        > = Effect.succeed(okRunOutput(0));

        const processRunner = makeProcessRunnerStub((input) =>
          Ref.update(calls, (prev) => [...prev, input]).pipe(Effect.andThen(nextResult)),
        );

        const baseInput = {
          baseDir: "/tmp/t3-base-dir",
          processRunner,
          threadId: ThreadId.make("thread:target"),
          link: "[Target](t3-thread://v2/env/thread:target)",
          driverKind: ProviderDriverKind.make("claudeAgent"),
          messageId: MessageId.make("message:1"),
          message: "Heads up",
          sender: {
            threadId: ThreadId.make("thread:sender"),
            title: "Sender",
          },
          hasFallbackReceipt: () => Effect.succeed(false),
        };

        // 1. Unconfigured -> skips without spawning or checking receipt.
        let receiptChecked = false;
        const unconfigured = yield* forwardFyi({
          ...baseInput,
          hasFallbackReceipt: () =>
            Effect.sync(() => {
              receiptChecked = true;
              return false;
            }),
        });
        assert.isUndefined(unconfigured);
        assert.isFalse(receiptChecked);
        assert.lengthOf(yield* Ref.get(calls), 0);

        const env = { PATH: "/usr/bin" };
        const provideConfigured = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.provideService(FyiForwardCommand, "/usr/bin/fyi-handler"),
            Effect.provideService(HostProcess.Environment, env),
          );

        // 2. Existing fallback receipt -> skips without spawning.
        const replayed = yield* provideConfigured(
          forwardFyi({
            ...baseInput,
            hasFallbackReceipt: () => Effect.succeed(true),
          }),
        );
        assert.isUndefined(replayed);
        assert.lengthOf(yield* Ref.get(calls), 0);

        // 3. Exit 0 -> returns held result and sends minimal v1 JSON over stdin with empty args.
        const held = yield* provideConfigured(forwardFyi(baseInput));
        assert.deepEqual(held, {
          threadId: baseInput.threadId,
          link: baseInput.link,
          messageId: baseInput.messageId,
          delivery: "held",
        });
        const recorded = yield* Ref.get(calls);
        assert.lengthOf(recorded, 1);
        assert.strictEqual(recorded[0]!.command, "/usr/bin/fyi-handler");
        assert.deepEqual(recorded[0]!.args, []);
        assert.strictEqual(recorded[0]!.env, env);
        assert.strictEqual(recorded[0]!.timeout, "5 seconds");
        assert.strictEqual(recorded[0]!.timeoutBehavior, "timedOutResult");
        assert.strictEqual(recorded[0]!.maxOutputBytes, 4096);
        assert.strictEqual(recorded[0]!.outputMode, "truncate");
        const parsed = JSON.parse(recorded[0]!.stdin ?? "{}") as FyiForwardPayload;
        assert.deepEqual(parsed, {
          version: 1,
          threadId: baseInput.threadId,
          baseDir: baseInput.baseDir,
          driverKind: ProviderDriverKind.make("claudeAgent"),
          messageId: baseInput.messageId,
          message: baseInput.message,
          sender: baseInput.sender,
        });

        // 4. Non-zero exit -> undefined (fallback).
        nextResult = Effect.succeed(okRunOutput(1));
        assert.isUndefined(yield* provideConfigured(forwardFyi(baseInput)));

        // 5. Timeout -> undefined (fallback).
        nextResult = Effect.succeed(okRunOutput(0, true));
        assert.isUndefined(yield* provideConfigured(forwardFyi(baseInput)));

        // 6. Spawn error -> undefined (fallback).
        nextResult = Effect.fail(
          new ProcessRunner.ProcessSpawnError({
            command: "/usr/bin/fyi-handler",
            argumentCount: 0,
            cause: new Error("ENOENT"),
          }),
        );
        assert.isUndefined(yield* provideConfigured(forwardFyi(baseInput)));
      }),
  );

  it.effect("forwardFyi spawns a real external executable with stdin JSON and empty argv", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const processRunner = yield* ProcessRunner.ProcessRunner;
        const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-fyi-real-" });
        const outFile = path.join(dir, "captured.json");
        const scriptPath = path.join(dir, "handler.mjs");
        yield* fs.writeFileString(
          scriptPath,
          [
            `#!${process.execPath}`,
            `import { readFileSync, writeFileSync } from "node:fs";`,
            `const body = JSON.parse(readFileSync(0, "utf8"));`,
            `writeFileSync(${JSON.stringify(outFile)}, JSON.stringify({ argv: process.argv.slice(2), body }));`,
            `process.exit(body.driverKind === "codex" && body.message !== "reject" ? 0 : 1);`,
            "",
          ].join("\n"),
        );
        yield* fs.chmod(scriptPath, 0o700);

        const threadId = ThreadId.make("thread:real");
        const messageId = MessageId.make("message:real-1");
        const held = yield* forwardFyi({
          baseDir: dir,
          processRunner,
          threadId,
          link: "[Real](t3-thread://v2/env/thread:real)",
          driverKind: ProviderDriverKind.make("codex"),
          messageId,
          message: "Real note",
          hasFallbackReceipt: () => Effect.succeed(false),
        }).pipe(Effect.provideService(FyiForwardCommand, scriptPath));

        assert.strictEqual(held?.delivery, "held");
        const captured = JSON.parse(yield* fs.readFileString(outFile)) as {
          argv: Array<string>;
          body: FyiForwardPayload;
        };
        assert.deepEqual(captured.argv, []);
        assert.strictEqual(captured.body.version, 1);
        assert.strictEqual(captured.body.threadId, threadId);
        assert.strictEqual(captured.body.baseDir, dir);
        assert.strictEqual(captured.body.driverKind, "codex");
        assert.strictEqual(captured.body.message, "Real note");

        const rejectedDriver = yield* forwardFyi({
          baseDir: dir,
          processRunner,
          threadId,
          link: "[Real](t3-thread://v2/env/thread:real)",
          driverKind: ProviderDriverKind.make("cursor"),
          messageId: MessageId.make("message:real-2"),
          message: "Unsupported driver",
          hasFallbackReceipt: () => Effect.succeed(false),
        }).pipe(Effect.provideService(FyiForwardCommand, scriptPath));
        assert.isUndefined(rejectedDriver);
      }),
    ).pipe(Effect.provide(ProcessRunner.layer.pipe(Layer.provideMerge(NodeServices.layer)))),
  );

  it.effect("PeerForwarding rewrites mode fyi to auto before forwarding to a linked peer", () =>
    Effect.gen(function* () {
      const forwardedCalls = yield* Ref.make<
        Array<{ readonly tool: string; readonly arguments: Record<string, unknown> }>
      >([]);
      const remoteEnvId = EnvironmentId.make("env-remote-peer");
      const targetThreadId = ThreadId.make("thread:remote-target");

      const layer = PeerForwarding.layer.pipe(
        Layer.provide(
          Layer.mock(PeerMcpClient.PeerMcpClient)({
            call: (input) =>
              Ref.update(forwardedCalls, (prev) => [
                ...prev,
                { tool: input.tool, arguments: { ...input.arguments } },
              ]).pipe(
                Effect.as({
                  threadId: targetThreadId,
                  messageId: MessageId.make("message:remote-1"),
                  runId: "run:remote-1",
                  status: "running",
                  delivery: "started",
                } as never),
              ),
          }),
        ),
        Layer.provide(
          Layer.mock(PeerLinks.PeerLinks)({
            enabled: Effect.succeed(true),
            get: () => Effect.succeedNone,
          }),
        ),
        Layer.provide(Layer.mock(ThreadManagementService.ThreadManagementService)({})),
        Layer.provide(NodeCrypto.layerDigest),
      );

      yield* Effect.gen(function* () {
        const peerForwarding = yield* PeerForwarding.PeerForwarding;
        yield* peerForwarding.call(
          externalScope,
          OrchestratorToolkit.tools.t3_thread_send,
          remoteEnvId,
          {
            environmentId: remoteEnvId,
            threadId: targetThreadId,
            message: "Remote FYI note",
            mode: "fyi",
          },
        );

        for (const forbidden of [
          { mode: "fyi" as const, freshContext: true },
          { mode: "fyi" as const, outputSchema: { type: "object" } },
          { mode: "fyi" as const, idleOnly: true },
        ]) {
          const err = yield* Effect.flip(
            peerForwarding.call(
              externalScope,
              OrchestratorToolkit.tools.t3_thread_send,
              remoteEnvId,
              {
                environmentId: remoteEnvId,
                threadId: targetThreadId,
                message: "Forbidden remote FYI",
                ...forbidden,
              },
            ),
          );
          assert.strictEqual(err.code, "invalid_request");
        }
      }).pipe(Effect.provide(layer));

      const calls = yield* Ref.get(forwardedCalls);
      assert.lengthOf(calls, 1);
      assert.strictEqual(calls[0]!.tool, "t3_thread_send");
      assert.strictEqual(calls[0]!.arguments.mode, "auto");
    }),
  );
});

const makeIntegrationLayer = (processRunnerRef: {
  run: (
    input: ProcessRunner.ProcessRunInput,
  ) => Effect.Effect<ProcessRunner.ProcessRunOutput, ProcessRunner.ProcessRunError>;
}) => {
  const layerPlatformTest = Layer.merge(
    Layer.mergeAll(NodeServices.layer, NodeCrypto.layer),
    Layer.mock(SourceControlProviderRegistry.SourceControlProviderRegistry)({
      resolveLink: () => Effect.die("unused title link"),
    }),
  );
  const layerServerConfig = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-fyi-forwarder-test-",
  }).pipe(Layer.provide(layerPlatformTest));
  const settingsLayer = ServerSettings.layerTest();
  const base = Layer.mergeAll(
    RuntimeLayer.layer,
    RuntimeLayer.layerEventSink,
    ThreadCommandExecutor.layer,
  ).pipe(
    Layer.provideMerge(Layer.merge(RuntimeLayer.layerProjectService, WorktreeSetupTracker.layer)),
    Layer.provide(
      Layer.mock(WorkspacePaths.WorkspacePaths)({
        normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot),
      }),
    ),
    Layer.provide(ProviderTurnStartServiceTestkit.layer),
    Layer.provide(
      Layer.mock(ProjectEnrichmentService.ProjectEnrichmentService)({
        getAvailable: () =>
          Effect.succeed({
            repositoryIdentity: null,
            faviconPath: null,
            repositoryIdentityResolved: false,
          }),
        invalidate: () => Effect.void,
      }),
    ),
    Layer.provide(McpSessionRegistryTestkit.layer),
    Layer.provide(McpProviderSessions.layer),
    Layer.provideMerge(ProjectionStore.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(
      CheckpointStore.layer.pipe(
        Layer.provide(
          VcsDriverRegistry.layer.pipe(
            Layer.provide(VcsProcess.layer),
            Layer.provide(layerServerConfig),
            Layer.provide(layerPlatformTest),
          ),
        ),
      ),
    ),
    Layer.provideMerge(layerServerConfig),
    Layer.provideMerge(settingsLayer),
    Layer.provide(ModelManifest.layerTest),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (instanceId) =>
          Effect.succeed(instanceId === codex ? providerInstance : undefined),
        listInstances: Effect.succeed([providerInstance]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(layerPlatformTest),
  );

  return OrchestratorMcpService.layer.pipe(
    Layer.provide(Layer.mock(ThreadLaunchService.ThreadLaunchService)({})),
    Layer.provide(Layer.mock(GitVcsDriver.GitVcsDriver)({})),
    Layer.provide(
      Layer.mock(ProviderRegistry.ProviderRegistry)({
        getProviders: Effect.succeed([
          { instanceId: codex, driver: ProviderDriverKind.make("codex") } as never,
        ]),
      }),
    ),
    Layer.provide(
      Layer.mock(ProviderAdapterRegistry.ProviderAdapterRegistryV2)({
        list: () => Effect.succeed([]),
      }),
    ),
    Layer.provide(Layer.mock(SecretRequests.SecretRequests)({})),
    Layer.provide(Layer.mock(RemoteDelegation.RemoteDelegation)({})),
    Layer.provide(
      Layer.mock(ScheduledTaskService.ScheduledTaskService)({
        list: () => Effect.succeed({ tasks: [] }),
      }),
    ),
    Layer.provide(
      Layer.succeed(ProcessRunner.ProcessRunner, {
        run: (input) => processRunnerRef.run(input),
      }),
    ),
    Layer.provide(layerPlatformTest),
    Layer.provideMerge(base),
  );
};

const createThreadFixture = (suffix: string) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const projects = yield* ProjectService.ProjectService;
    const projectId = ProjectId.make(`project:fyi-${suffix}`);
    const threadId = ThreadId.make(`thread:fyi-${suffix}`);
    yield* projects.create({
      commandId: CommandId.make(`create-proj:fyi-${suffix}`),
      projectId,
      title: `Project ${suffix}`,
      workspaceRoot: `/workspace/fyi-${suffix}`,
    });
    yield* orchestrator.dispatch({
      type: "thread.create",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make(`create-thread:fyi-${suffix}`),
      threadId,
      projectId,
      title: `Thread ${suffix}`,
      modelSelection: { instanceId: codex, model: "gpt-5.4" },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
    });
    return { projectId, threadId };
  });

describe("t3_thread_send mode fyi external forwarder integration", () => {
  it.effect(
    "forwards to configured command returning held with zero DB writes, and falls back to auto on error, unconfigured, archived, and receipt replay",
    () =>
      Effect.gen(function* () {
        const forwardedPayloads: Array<FyiForwardPayload> = [];
        let handlerBehavior: "ok" | "fail" = "ok";
        const runner = {
          run: (input: ProcessRunner.ProcessRunInput) => {
            forwardedPayloads.push(JSON.parse(input.stdin ?? "{}") as FyiForwardPayload);
            return Effect.succeed(okRunOutput(handlerBehavior === "ok" ? 0 : 1));
          },
        };

        yield* Effect.gen(function* () {
          const orchestrator = yield* Orchestrator.OrchestratorV2;
          const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
          const serverConfig = yield* ServerConfig.ServerConfig;
          const sink = yield* EventSink.EventSinkV2;
          const { threadId } = yield* createThreadFixture("forward-and-fallback");

          const configuredCommand = "/usr/bin/fyi-forward";

          // 1. Validation rejects freshContext and outputSchema with mode: "fyi".
          const freshErr = yield* Effect.flip(
            mcp.sendToThread(externalScope, {
              threadId,
              message: "Bad",
              mode: "fyi",
              freshContext: true,
            }),
          ).pipe(Effect.provideService(FyiForwardCommand, configuredCommand));
          assert.strictEqual(freshErr.code, "invalid_request");

          const schemaErr = yield* Effect.flip(
            mcp.sendToThread(externalScope, {
              threadId,
              message: "Bad",
              mode: "fyi",
              outputSchema: { type: "object" },
            }),
          ).pipe(Effect.provideService(FyiForwardCommand, configuredCommand));
          assert.strictEqual(schemaErr.code, "invalid_request");

          // 2. Configured forwarder exits 0 -> returns held with zero DB runs/messages.
          const held = yield* mcp
            .sendToThread(externalScope, {
              threadId,
              message: "FYI: build green",
              mode: "fyi",
              silent: true,
              clientRequestId: "req-held-1",
            })
            .pipe(Effect.provideService(FyiForwardCommand, configuredCommand));
          assert.strictEqual(held.delivery, "held");
          assert.lengthOf(forwardedPayloads, 1);
          if (held.delivery === "held") {
            assert.isTrue(isSilentTriggerMessageId(held.messageId));
            assert.deepEqual(forwardedPayloads[0], {
              version: 1,
              threadId,
              baseDir: serverConfig.baseDir,
              driverKind: ProviderDriverKind.make("codex"),
              messageId: held.messageId,
              message: "FYI: build green",
            });
          }

          const afterHeld = yield* orchestrator.getThreadProjection(threadId);
          assert.lengthOf(afterHeld.runs, 0);
          assert.lengthOf(afterHeld.messages, 0);

          // 3. Unconfigured on idle thread -> falls back to auto (starts turn, no NoSteerableRunError).
          const unconfiguredSent = yield* mcp.sendToThread(externalScope, {
            threadId,
            message: "Fallback when unconfigured",
            mode: "fyi",
          });
          assert.strictEqual(unconfiguredSent.delivery, "started");
          assert.lengthOf(forwardedPayloads, 1);

          // Complete that run so thread is idle again.
          const firstProjection = yield* orchestrator.getThreadProjection(threadId);
          const firstRun = firstProjection.runs[0]!;
          const now = yield* DateTime.now;
          yield* sink.write({
            events: [
              {
                id: EventId.make("ev:complete:fyi-1"),
                type: "run.updated",
                threadId,
                runId: firstRun.id,
                providerInstanceId: codex,
                occurredAt: now,
                payload: { ...firstRun, status: "completed", completedAt: now },
              },
            ],
          });

          // 4. Configured forwarder exits non-zero on idle thread -> falls back to auto (started).
          handlerBehavior = "fail";
          const fallbackSent = yield* mcp
            .sendToThread(externalScope, {
              threadId,
              message: "Fallback on handler error",
              mode: "fyi",
              clientRequestId: "req-fallback-replay",
            })
            .pipe(Effect.provideService(FyiForwardCommand, configuredCommand));
          assert.strictEqual(fallbackSent.delivery, "started");
          assert.lengthOf(forwardedPayloads, 2);

          // 5. Retrying the same clientRequestId after fallback skips forwarder and replays receipt.
          handlerBehavior = "ok";
          const replayed = yield* mcp
            .sendToThread(externalScope, {
              threadId,
              message: "Fallback on handler error",
              mode: "fyi",
              clientRequestId: "req-fallback-replay",
            })
            .pipe(Effect.provideService(FyiForwardCommand, configuredCommand));
          assert.strictEqual(replayed.delivery, "started");
          if (fallbackSent.delivery === "started" && replayed.delivery === "started") {
            assert.strictEqual(replayed.runId, fallbackSent.runId);
          }
          // Forwarder was NOT called again on replay.
          assert.lengthOf(forwardedPayloads, 2);

          // 6. Archived target thread skips forwarder and returns thread_archived.
          const { threadId: archivedThreadId } = yield* createThreadFixture("archived");
          yield* orchestrator.dispatch({
            type: "thread.archive",
            commandId: CommandId.make("archive:fyi-archived"),
            threadId: archivedThreadId,
          });
          const archivedErr = yield* Effect.flip(
            mcp.sendToThread(externalScope, {
              threadId: archivedThreadId,
              message: "Note to archived thread",
              mode: "fyi",
            }),
          ).pipe(Effect.provideService(FyiForwardCommand, configuredCommand));
          assert.strictEqual(archivedErr.code, "thread_not_sendable");
          assert.include(archivedErr.message.toLowerCase(), "archived");
          assert.lengthOf(forwardedPayloads, 2);

          // 7. Departing, departed, and provider-native subagent threads skip forwarder and reject.
          for (const state of ["departing", "departed"] as const) {
            const { threadId: movedId } = yield* createThreadFixture(`moved-${state}`);
            const moved = yield* orchestrator.getThreadProjection(movedId);
            yield* sink.write({
              events: [
                {
                  id: EventId.make(`ev:moved-${state}`),
                  type: "thread.metadata-updated",
                  threadId: movedId,
                  occurredAt: now,
                  payload: {
                    ...moved.thread,
                    handoff: {
                      state,
                      handoffId: `handoff-${state}`,
                      environmentId: EnvironmentId.make("env-remote-box"),
                      label: "Remote Box",
                      threadId: ThreadId.make(`thread:remote-${state}`),
                    },
                    updatedAt: now,
                  },
                },
              ],
            });
            const movedErr = yield* Effect.flip(
              mcp.sendToThread(externalScope, {
                threadId: movedId,
                message: "Note to moved thread",
                mode: "fyi",
              }),
            ).pipe(Effect.provideService(FyiForwardCommand, configuredCommand));
            assert.strictEqual(movedErr.code, "orchestration_error");
            assert.include(movedErr.message.toLowerCase(), "moved");
          }

          const { threadId: nativeId } = yield* createThreadFixture("native-subagent");
          const native = yield* orchestrator.getThreadProjection(nativeId);
          yield* sink.write({
            events: [
              {
                id: EventId.make("ev:native-subagent"),
                type: "thread.metadata-updated",
                threadId: nativeId,
                occurredAt: now,
                payload: {
                  ...native.thread,
                  creationSource: "provider",
                  lineage: {
                    ...native.thread.lineage,
                    parentThreadId: threadId,
                    relationshipToParent: "subagent",
                  },
                  updatedAt: now,
                },
              },
            ],
          });
          const nativeErr = yield* Effect.flip(
            mcp.sendToThread(externalScope, {
              threadId: nativeId,
              message: "Note to provider-native subagent",
              mode: "fyi",
            }),
          ).pipe(Effect.provideService(FyiForwardCommand, configuredCommand));
          assert.strictEqual(nativeErr.code, "orchestration_error");
          assert.include(nativeErr.message.toLowerCase(), "subagent");
          assert.lengthOf(forwardedPayloads, 2);

          // 8. Historical source.kind = 'fyi' wake runs agree between SQL shell and TS projection.
          const sql = yield* SqlClient.SqlClient;
          const store = yield* ProjectionStore.ProjectionStoreV2;
          const { threadId: legacyWakeId } = yield* createThreadFixture("legacy-fyi-wake");
          const legacyWakeMessageId = MessageId.make("message:legacy-fyi-wake:1");
          yield* orchestrator.dispatch({
            type: "message.dispatch",
            commandId: CommandId.make("cmd:legacy-fyi-wake:1"),
            threadId: legacyWakeId,
            messageId: legacyWakeMessageId,
            text: "Wake",
            attachments: [],
            notification: {
              source: { kind: "background_task" },
              outcome: "updated",
              summary: "Idle wake",
              detail: "Wake",
            },
            dispatchMode: { type: "queue_after_active" },
            createdBy: "agent",
            creationSource: "server",
          });
          const legacyWakeProj = yield* orchestrator.getThreadProjection(legacyWakeId);
          const legacyWakeRun = legacyWakeProj.runs[0]!;
          yield* sink.write({
            events: [
              {
                id: EventId.make("ev:legacy-fyi-wake-complete"),
                type: "run.updated",
                threadId: legacyWakeId,
                runId: legacyWakeRun.id,
                providerInstanceId: codex,
                occurredAt: now,
                payload: {
                  ...legacyWakeRun,
                  status: "completed",
                  completedAt: now,
                },
              },
            ],
          });
          yield* sql`
            UPDATE orchestration_v2_projection_messages
            SET payload_json = json_set(payload_json, '$.notification.source.kind', 'fyi')
            WHERE message_id = ${legacyWakeMessageId}
          `;
          const sqlShell = yield* store.getThreadShell(legacyWakeId);
          const tsShell = threadShellFromProjection(
            yield* orchestrator.getThreadProjection(legacyWakeId),
          );
          assert.isTrue(sqlShell?.latestRunBackgroundWake);
          assert.strictEqual(sqlShell?.latestRunBackgroundWake, tsShell.latestRunBackgroundWake);
        }).pipe(Effect.provide(makeIntegrationLayer(runner)));
      }),
  );
});
