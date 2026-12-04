import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import {
  ClaudeSettings,
  CodexSettings,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { AcpProviderCapabilitiesV2, makeAcpAdapterV2 } from "@t3tools/provider-acp/server/adapter";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { AGENT_BASE_DIR_ENV } from "@t3tools/shared/agentEnvironment";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../../config.ts";
import * as ClaudeAdapterV2 from "../../orchestration-v2/Adapters/ClaudeAdapterV2.ts";
import * as CodexAdapterV2 from "../../orchestration-v2/Adapters/CodexAdapterV2.ts";
import * as ProviderInstallationGate from "../../provider/ProviderInstallationGate.ts";

const layerNoopEventLoggers = Layer.succeed(
  ProviderEventLoggers.ProviderEventLoggers,
  ProviderEventLoggers.NoOpProviderEventLoggers,
);
const defaultClaudeSettings = Schema.decodeSync(ClaudeSettings)({});
const defaultCodexSettings = Schema.decodeSync(CodexSettings)({});

const runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy = {
  cwd: process.cwd(),
  runtimeMode: "full-access",
  interactionMode: "default",
};

describe("uniform agent environment hygiene", () => {
  it.effect("injects T3CODE_BASE_DIR into Claude adapter query environments", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const serverConfig = yield* ServerConfig.ServerConfig;
        const capturedEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
        const adapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
          {
            instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
            displayName: undefined,
            environment: [],
            enabled: true,
            config: { ...defaultClaudeSettings, binaryPath: process.execPath },
          },
          {},
        ).pipe(
          Effect.provideService(ClaudeAdapterV2.ClaudeAgentSdkQueryRunner, {
            allocateSessionId: Effect.succeed("native-thread-claude-base-dir"),
            open: (input) =>
              Effect.sync(() => {
                capturedEnvs.push(input.options.env);
                return {
                  messages: Stream.never,
                  offer: () => Effect.void,
                  setModel: () => Effect.void,
                  applyFlagSettings: () => Effect.void,
                  setPermissionMode: () => Effect.void,
                  renameSession: () => Effect.void,
                  backgroundTasks: () => Effect.succeed(false),
                  mcpServerStatus: Effect.succeed([]),
                  readMcpResource: () => Effect.die("unused"),
                  callMcpTool: () => Effect.die("unused"),
                  mcpAuthenticate: () => Effect.die("unused"),
                  mcpSubmitOAuthCallbackUrl: () => Effect.die("unused"),
                  reconnectMcpServer: () => Effect.die("unused"),
                  listPermissionRules: Effect.die("unused"),
                  stopTask: () => Effect.void,
                  interrupt: Effect.void,
                  close: Effect.void,
                };
              }),
            forkSession: () => Effect.die("unused"),
            subagentLaunchToolUseId: () => Effect.succeed(null),
            subagentModel: () => Effect.succeed(null),
            assertComplete: Effect.void,
          }),
        );
        const threadId = ThreadId.make("thread-claude-base-dir");
        const modelSelection = {
          instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
          model: "claude-sonnet-4-6",
        };
        const runtime = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("session-claude-base-dir"),
          modelSelection,
          runtimePolicy,
        });
        const providerThread = yield* runtime.ensureThread({
          threadId,
          modelSelection,
          runtimePolicy,
        });
        const runId = RunId.make("run-claude-base-dir");
        const rootNodeId = NodeId.make("node-claude-base-dir");
        const userMessageId = MessageId.make("msg-claude-base-dir");
        yield* runtime.startTurn({
          threadId,
          providerThread,
          appThread: {
            title: "Claude baseDir test",
            lineage: { parentThreadId: null, relationshipToParent: null },
          } as never,
          runId,
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make("attempt-claude-base-dir"),
          rootNodeId,
          message: {
            messageId: userMessageId,
            text: "hello",
            attachments: [],
            createdBy: "user",
            creationSource: "web",
          },
          modelSelection,
          runtimePolicy,
        });

        assert.lengthOf(capturedEnvs, 1);
        assert.strictEqual(capturedEnvs[0]?.[AGENT_BASE_DIR_ENV], serverConfig.baseDir);
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-claude-base-dir-" }),
          IdAllocator.layer,
          McpProviderSessions.layer,
          ProviderContinuationRequests.layer,
          ProviderInstallationGate.layer,
          layerNoopEventLoggers,
        ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
    ),
  );

  it.effect(
    "injects T3CODE_BASE_DIR into shared Codex app-server sessions with and without resolveRuntime",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          assert.isTrue(
            CodexAdapterV2.CodexProviderCapabilitiesV2.sessions
              .supportsMultipleProviderThreadsPerSession,
          );
          const serverConfig = yield* ServerConfig.ServerConfig;
          const openedEnvs: Array<NodeJS.ProcessEnv> = [];
          const fakeClient = {
            request: () => Effect.die("unused"),
            respond: () => Effect.void,
            respondError: () => Effect.void,
            notify: () => Effect.void,
            handleServerNotification: () => Effect.void,
            handleServerRequest: () => Effect.void,
            events: Stream.never,
            notifications: Stream.never,
            serverRequests: Stream.never,
            awaitTermination: Effect.never,
            close: Effect.void,
          } as unknown as Parameters<
            typeof CodexAdapterV2.makeCodexAdapterV2
          >[0]["clientFactory"] extends {
            open: (...args: ReadonlyArray<never>) => Effect.Effect<infer C, infer _E, infer _R>;
          }
            ? C
            : never;

          const resolveRuntimes: ReadonlyArray<
            CodexAdapterV2.CodexAdapterV2Options["resolveRuntime"]
          > = [
            undefined,
            Effect.succeed({
              config: defaultCodexSettings,
              environment: { CUSTOM_CODEX_VAR: "1" },
              revision: "rev-1",
            }),
          ];
          for (const resolveRuntime of resolveRuntimes) {
            const adapter = yield* CodexAdapterV2.makeCodexAdapterV2({
              instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
              settings: defaultCodexSettings,
              environment: { BASE_CODEX_VAR: "1" },
              ...(resolveRuntime === undefined ? {} : { resolveRuntime }),
              clientFactory: {
                open: (openInput) =>
                  Effect.sync(() => {
                    openedEnvs.push(openInput.environment);
                    return fakeClient;
                  }),
              },
              digest: yield* Digest.Digest,
              fileSystem: yield* FileSystem.FileSystem,
              idAllocator: yield* IdAllocator.IdAllocatorV2,
              serverConfig,
            });
            yield* adapter.openSession({
              threadId: ThreadId.make("thread-codex-base-dir"),
              providerSessionId: ProviderSessionId.make("session-codex-base-dir"),
              modelSelection: {
                instanceId: CodexAdapterV2.CODEX_DEFAULT_INSTANCE_ID,
                model: "gpt-5.4",
              },
              runtimePolicy,
            });
          }

          assert.lengthOf(openedEnvs, 2);
          assert.strictEqual(openedEnvs[0]?.[AGENT_BASE_DIR_ENV], serverConfig.baseDir);
          assert.strictEqual(openedEnvs[0]?.BASE_CODEX_VAR, "1");
          assert.strictEqual(openedEnvs[1]?.[AGENT_BASE_DIR_ENV], serverConfig.baseDir);
          assert.strictEqual(openedEnvs[1]?.CUSTOM_CODEX_VAR, "1");
        }),
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-codex-base-dir-" }),
            IdAllocator.layer,
            McpProviderSessions.layer,
            layerNoopEventLoggers,
          ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
        ),
      ),
  );

  it.effect("injects T3CODE_THREAD_ID in ACP sessions even without an MCP session", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const observedProcessEnvs: Array<NodeJS.ProcessEnv | undefined> = [];
        const instanceId = ProviderInstanceId.make("antigravity");
        const adapter = yield* makeAcpAdapterV2({
          instanceId,
          flavor: {
            driver: ProviderDriverKind.make("antigravity"),
            capabilities: AcpProviderCapabilitiesV2,
            makeRuntime: (runtimeInput) =>
              Effect.sync(() => {
                observedProcessEnvs.push(runtimeInput.processEnvironment);
                const baseRuntime: Record<string, unknown> = {
                  initialize: () => Effect.succeed({ protocolVersion: 1, agentCapabilities: {} }),
                  start: () =>
                    Effect.succeed({
                      sessionId: "acp-sess-1",
                      initializeResult: { protocolVersion: 1, agentCapabilities: {} },
                      sessionSetupResult: {},
                    }),
                  drainEvents: Effect.void,
                  newSession: () => Effect.succeed({ sessionId: "acp-sess-1" }),
                  loadSession: () => Effect.die("unused"),
                  resumeSession: () => Effect.die("unused"),
                  prompt: () => Effect.die("unused"),
                  cancel: () => Effect.void,
                  setMode: () => Effect.void,
                  setModel: () => Effect.void,
                  setConfigOption: () => Effect.void,
                  getModeState: Effect.succeed(null),
                  getConfigOptions: Effect.succeed([]),
                  getEvents: () => Stream.never,
                  events: Stream.never,
                  close: Effect.void,
                };
                return new Proxy(baseRuntime, {
                  get(target, prop) {
                    if (prop in target) return target[prop as string];
                    if (typeof prop === "string" && prop.startsWith("handle")) {
                      return () => Effect.void;
                    }
                    return undefined;
                  },
                }) as never;
              }),
          },
          selfInvocation: { command: process.execPath, entrypoint: undefined },
        });

        const threadId = ThreadId.make("thread-acp-no-mcp");
        const modelSelection = { instanceId, model: "gemini-test" };

        const threadSession = yield* adapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("session-acp-thread"),
          modelSelection,
          runtimePolicy,
        });
        yield* threadSession.ensureThread({ threadId, modelSelection, runtimePolicy });

        assert.deepEqual(observedProcessEnvs, [{ T3CODE_THREAD_ID: threadId }]);
      }),
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-acp-thread-id-" }),
          IdAllocator.layer,
          McpProviderSessions.layer,
          layerNoopEventLoggers,
          Layer.effect(
            ProviderHost.ProviderHost,
            Effect.map(ServerConfig.ServerConfig, (config) =>
              ProviderHost.ProviderHost.of({
                paths: {
                  baseDir: config.baseDir,
                  stateDir: config.stateDir,
                  attachmentsDir: config.attachmentsDir,
                  providerStatusCacheDir: config.stateDir,
                },
              } as unknown as ProviderHost.ProviderHost["Service"]),
            ),
          ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-acp-host-" }))),
        ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
      ),
    ),
  );
});
