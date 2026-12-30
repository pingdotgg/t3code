#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";

import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Deferred from "effect/Deferred";

import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";

import * as EffectAcpAgent from "effect-acp/agent";
import * as AcpError from "effect-acp/errors";
import type * as AcpSchema from "effect-acp/schema";
import type * as AcpCompat from "effect-acp/compat";

const requestLogPath = process.env.T3_ACP_REQUEST_LOG_PATH;
const listedAdditionalDirectory = process.env.T3_ACP_LIST_ADDITIONAL_DIRECTORY;
const antigravityProfile = process.env.T3_ACP_ANTIGRAVITY === "1";
const antigravityThoughtLevel = process.env.T3_ACP_ANTIGRAVITY_THOUGHT_LEVEL === "1";
const antigravityDefaultWithoutThoughtLevel =
  process.env.T3_ACP_ANTIGRAVITY_DEFAULT_WITHOUT_THOUGHT_LEVEL === "1";
const antigravityResumeThoughtLevel = process.env.T3_ACP_RESUME_THOUGHT_LEVEL;
// JSON list of the MCP calls each prompt makes. In their text, `{own}` is the name this session's
// first MCP server got and `{other}` the one an earlier session's got.
const antigravityMcpCalls =
  process.env.T3_ACP_ANTIGRAVITY_MCP_CALLS === undefined
    ? undefined
    : Schema.decodeSync(
        Schema.fromJsonString(
          Schema.Array(
            Schema.Struct({
              id: Schema.String,
              title: Schema.String,
              rawInput: Schema.Json,
              rawOutput: Schema.optionalKey(Schema.Json),
            }),
          ),
        ),
      )(process.env.T3_ACP_ANTIGRAVITY_MCP_CALLS);
const emitForeignSessionUpdates = process.env.T3_ACP_EMIT_FOREIGN_SESSION_UPDATES === "1";
const completeFirstPromptOnCancel = process.env.T3_ACP_COMPLETE_FIRST_PROMPT_ON_CANCEL === "1";
const floodStderr = process.env.T3_ACP_FLOOD_STDERR === "1";
const hangPromptForever = process.env.T3_ACP_HANG_PROMPT_FOREVER === "1";
const agentVersion = process.env.T3_ACP_AGENT_VERSION ?? "0.0.0";
const geminiApiKey = process.env.GEMINI_API_KEY;
const failLoadSession = process.env.T3_ACP_FAIL_LOAD_SESSION === "1";
const emitLoadReplay = process.env.T3_ACP_EMIT_LOAD_REPLAY === "1";
const loadReplyDelayMs = Number(process.env.T3_ACP_LOAD_REPLY_DELAY_MS ?? "0");
const rejectPromptUntilLoaded = process.env.T3_ACP_REJECT_PROMPT_UNTIL_LOADED === "1";
// JSON for the `data` of an "Internal error" response to `session/new`, as
// Antigravity sends when its runtime cannot reach its local harness.
const newSessionErrorData =
  process.env.T3_ACP_NEW_SESSION_ERROR_DATA === undefined
    ? undefined
    : Schema.decodeSync(Schema.fromJsonString(Schema.Unknown))(
        process.env.T3_ACP_NEW_SESSION_ERROR_DATA,
      );
const promptResponseText = process.env.T3_ACP_PROMPT_RESPONSE_TEXT;
const initializeDelayMs = Number(process.env.T3_ACP_INITIALIZE_DELAY_MS ?? "0");
const supportsSessionLifecycle = process.env.T3_ACP_SESSION_LIFECYCLE === "1";
const supportsAcpMcp = process.env.T3_ACP_MCP_ACP === "1";
const supportsHttpMcp = process.env.T3_ACP_MCP_HTTP === "1";
const supportsV2Management = process.env.T3_ACP_V2_MANAGEMENT === "1";
const failDeleteSession = process.env.T3_ACP_FAIL_DELETE_SESSION === "1";
const advertisedAuthMethodId = process.env.T3_ACP_AUTH_METHOD_ID?.trim();
const initializeAuthMethodId =
  advertisedAuthMethodId ?? (supportsSessionLifecycle ? "test" : undefined);
const requiresAuthentication = process.env.T3_ACP_REQUIRE_AUTH === "1";
const sessionId = "mock-session-1";

let currentModeId = antigravityProfile ? (process.env.T3_ACP_INITIAL_MODE ?? "default") : "ask";
let currentModelId = antigravityProfile ? "gemini-test-low" : "default";
let currentAntigravityThoughtLevel = "high";
let authenticated = !requiresAuthentication;
let promptCount = 0;
const sessionsLoading = new Set<string>();
let configuredProvider: AcpSchema.ProviderCurrentConfig | null = null;

const mcpConfigsByName = new Map<string, string>();
const mcpServerBySession = new Map<string, string>();

/** agy keeps a server name for the first config it sees; another config under it gets a suffix. */
function bindFirstMcpServer(
  targetSessionId: string,
  mcpServers: ReadonlyArray<unknown> | undefined,
): void {
  const [server] = mcpServers ?? [];
  if (typeof server !== "object" || server === null) return;
  const name = String(Reflect.get(server, "name"));
  const config = JSON.stringify(server);
  if (!mcpConfigsByName.has(name)) mcpConfigsByName.set(name, config);
  const hash = NodeCrypto.createHash("sha256").update(config).digest("hex").slice(0, 8);
  mcpServerBySession.set(
    targetSessionId,
    mcpConfigsByName.get(name) === config ? name : `${name}_${hash}`,
  );
}

function writeJsonRpcNotification(method: string, params: unknown): void {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", method, params })}\n`);
}

process.once("SIGTERM", () => {
  process.exit(0);
});

process.once("SIGINT", () => {
  process.exit(0);
});

function configOptions(): ReadonlyArray<AcpSchema.SessionConfigOption> {
  if (process.env.T3_ACP_OMIT_MODEL_OPTIONS === "1") {
    return [];
  }
  if (antigravityProfile) {
    const hasThoughtLevel =
      antigravityThoughtLevel &&
      (!antigravityDefaultWithoutThoughtLevel || currentModelId !== "gemini-test-low");
    return [
      {
        configId: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: currentModelId,
        options: antigravityModels.map((model) => ({ value: model.modelId, name: model.name })),
      },
      {
        configId: "mode",
        name: "Mode",
        category: "mode",
        type: "select",
        currentValue: currentModeId,
        options: availableModes.map((mode) => ({ value: mode.id, name: mode.name })),
      },
      ...(hasThoughtLevel
        ? [
            {
              configId: "thought_level",
              name: "Thinking Level",
              category: "thought_level",
              type: "select" as const,
              currentValue: currentAntigravityThoughtLevel,
              options:
                currentModelId === "gemini-test-high"
                  ? [
                      { value: "low", name: "Low" },
                      { value: "medium", name: "Medium" },
                      { value: "high", name: "High" },
                    ]
                  : [
                      { value: "low", name: "Low" },
                      { value: "medium", name: "Medium" },
                      { value: "high", name: "High" },
                      { value: "xhigh", name: "Extra" },
                    ],
            },
          ]
        : []),
    ];
  }

  return [
    {
      configId: "mode",
      name: "Mode",
      category: "mode",
      type: "select" as const,
      currentValue: currentModeId,
      options: availableModes.map((mode) => ({
        value: mode.id,
        name: mode.name,
        ...(mode.description ? { description: mode.description } : {}),
      })),
    },
    {
      configId: "model",
      name: "Model",
      category: "model",
      type: "select" as const,
      currentValue: currentModelId,
      options: [
        { value: "default", name: "Auto" },
        { value: "composer-2", name: "Composer 2" },
        { value: "composer-2[fast=true]", name: "Composer 2 Fast" },
        { value: "gpt-5.3-codex[reasoning=medium,fast=false]", name: "Codex 5.3" },
      ],
    },
  ];
}

const antigravityModels = [
  { modelId: "gemini-test-low", name: "Gemini Test Low" },
  { modelId: "gemini-test-high", name: "Gemini Test High" },
] satisfies ReadonlyArray<AcpCompat.ModelInfo>;

const availableModes: ReadonlyArray<AcpCompat.SessionMode> = antigravityProfile
  ? [
      { id: "default", name: "Default" },
      { id: "auto_edit", name: "Auto edit" },
      { id: "yolo", name: "YOLO" },
    ]
  : [
      {
        id: "ask",
        name: "Ask",
        description: "Request permission before making any changes",
      },
      {
        id: "architect",
        name: "Architect",
        description: "Design and plan software systems without implementation",
      },
      {
        id: "code",
        name: "Code",
        description: "Write and modify code with full tool access",
      },
    ];

function modeState(): AcpCompat.SessionModeState {
  return {
    currentModeId,
    availableModes,
  };
}

// Grok ACP advertises versioned model ids, never the CLI product name.
const grokAcpModels: ReadonlyArray<AcpCompat.ModelInfo> = [
  {
    modelId: "grok-4.6",
    name: "Grok 4.6",
    _meta: {
      totalContextTokens: 500_000,
      contextWindows: [256_000, 500_000],
      supportsReasoningEffort: true,
      reasoningEffort: "high",
      reasoningEfforts: [
        { id: "xhigh", value: "xhigh", label: "Extra High Effort", default: false },
        { id: "high", value: "high", label: "High Effort", default: true },
        { id: "low", value: "low", label: "Low Effort", default: false },
      ],
    },
  },
  { modelId: "grok-mock-alt", name: "Grok Mock Alt" },
];

function modelState(): AcpCompat.SessionModelState {
  if (antigravityProfile) {
    return { currentModelId, availableModels: antigravityModels };
  }
  const modelId = grokAcpModels.some((model) => model.modelId === currentModelId)
    ? currentModelId
    : "grok-4.6";
  return {
    currentModelId: modelId,
    availableModels: grokAcpModels,
  };
}

const program = Effect.gen(function* () {
  // While the load reply is delayed, send one more replay update this often, like a long history.
  const loadReplayIntervalMs = yield* Config.Number("T3_ACP_LOAD_REPLAY_INTERVAL_MS").pipe(
    Config.withDefault(0),
  );
  const agent = yield* EffectAcpAgent.AcpAgent;
  const nativeCancelRequested = yield* Deferred.make<void>();
  const nativeCancelRelease = yield* Deferred.make<void>();
  const publishAntigravityCommands = (targetSessionId: string) =>
    agent.client.sessionUpdate({
      sessionId: targetSessionId,
      update: {
        sessionUpdate: "available_commands_update",
        availableCommands: [
          { name: "plan", description: "Plan a task", input: { hint: "task" } },
          { name: "logout", description: "Sign out" },
        ],
      },
    });

  const finishPrompt = (
    targetSessionId: string,
    stopReason: AcpSchema.StopReason,
    _meta?: NonNullable<AcpSchema.PromptResponse["_meta"]>,
  ) =>
    agent.client
      .sessionUpdate({
        sessionId: targetSessionId,
        update: {
          sessionUpdate: "state_update",
          state: "idle",
          stopReason,
          ...(_meta === undefined ? {} : { _meta }),
        },
      })
      .pipe(Effect.as(_meta === undefined ? {} : { _meta }));

  yield* agent.handleInitialize(() =>
    Effect.gen(function* () {
      if (Number.isFinite(initializeDelayMs) && initializeDelayMs > 0) {
        yield* Effect.sleep(`${initializeDelayMs} millis`);
      }
      if (floodStderr) {
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve) => {
              process.stderr.write("stderr".repeat(350_000), () => resolve());
            }),
        );
      }
      return {
        protocolVersion: 2,
        info: { name: "t3-acp-mock-agent", version: agentVersion },
        _meta: { modelState: modelState() },
        capabilities: {
          session: {
            ...(supportsSessionLifecycle ? { fork: {}, additionalDirectories: {} } : {}),
            ...(supportsV2Management ? { delete: {} } : {}),
            ...(supportsAcpMcp || supportsHttpMcp
              ? {
                  mcp: {
                    ...(supportsAcpMcp ? { acp: {} } : {}),
                    ...(supportsHttpMcp ? { http: {} } : {}),
                  },
                }
              : {}),
          },
          ...(supportsV2Management ? { providers: {} } : {}),
        },
        ...(initializeAuthMethodId
          ? {
              authMethods: [
                {
                  type: "agent" as const,
                  methodId: initializeAuthMethodId,
                  name: "Mock agent authentication",
                },
              ],
            }
          : {}),
      };
    }),
  );

  // Antigravity requires GEMINI_API_KEY for API key authentication.
  yield* agent.handleAuthenticate((request) =>
    Effect.gen(function* () {
      if (antigravityProfile) {
        if (
          request.methodId !== "oauth-personal" &&
          !(request.methodId === "gemini-api-key" && geminiApiKey)
        ) {
          return yield* AcpError.AcpRequestError.invalidParams(
            `Mock Antigravity rejected auth method ${request.methodId}.`,
          );
        }
      } else if (advertisedAuthMethodId && request.methodId !== advertisedAuthMethodId) {
        return yield* AcpError.AcpRequestError.invalidParams(
          `Unknown mock authentication method: ${request.methodId}`,
        );
      }
      authenticated = true;
      return {};
    }),
  );

  yield* agent.handleLogout(() =>
    Effect.sync(() => {
      authenticated = false;
      return {};
    }),
  );

  const requireAuthentication = Effect.fn("acpMockAgent.requireAuthentication")(function* () {
    if (!authenticated) {
      return yield* AcpError.AcpRequestError.authRequired();
    }
  });

  yield* agent.handleCreateSession((request) =>
    Effect.gen(function* () {
      yield* requireAuthentication();
      if (newSessionErrorData !== undefined) {
        return yield* AcpError.AcpRequestError.internalError("Internal error", newSessionErrorData);
      }
      const createdSessionId =
        antigravityMcpCalls === undefined
          ? sessionId
          : `mock-session-${mcpServerBySession.size + 1}`;
      bindFirstMcpServer(createdSessionId, request.mcpServers);
      if (antigravityProfile) {
        yield* publishAntigravityCommands(createdSessionId);
      }
      return {
        sessionId: createdSessionId,
        configOptions: configOptions(),
      };
    }),
  );

  yield* agent.handleResumeSession((request) =>
    Effect.gen(function* () {
      yield* requireAuthentication();
      bindFirstMcpServer(request.sessionId, request.mcpServers);
      yield* agent.client.sessionUpdate({
        sessionId: request.sessionId,
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text: "native-resume-started" },
        },
      });
      if (antigravityProfile) {
        if (antigravityResumeThoughtLevel) {
          currentAntigravityThoughtLevel = antigravityResumeThoughtLevel;
        }
        yield* publishAntigravityCommands(request.sessionId);
      }
      return {
        modes: modeState(),
        models: modelState(),
        configOptions: configOptions(),
        _meta: { nativeResume: true },
      };
    }),
  );

  yield* agent.handleLoadSession((request) =>
    Effect.gen(function* () {
      const requestedSessionId = String(request.sessionId ?? sessionId);
      sessionsLoading.add(requestedSessionId);
      if (failLoadSession) {
        return yield* AcpError.AcpRequestError.internalError("Mock load session failure");
      }
      if (emitLoadReplay) {
        writeJsonRpcNotification("session/update", {
          _meta: { isReplay: true },
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "replay-tool-1",
            title: "Replay tool",
            kind: "search",
            status: "completed",
          },
        });
        writeJsonRpcNotification("session/update", {
          _meta: { isReplay: true },
          sessionId: requestedSessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            messageId: "mock-agent-message",
            content: { type: "text", text: "replayed assistant text" },
          },
        });
      }
      yield* agent.client.sessionUpdate({
        sessionId: requestedSessionId,
        update: {
          sessionUpdate: "user_message_chunk",
          messageId: "mock-user-message",
          content: { type: "text", text: "replay" },
        },
      });
      if (Number.isFinite(loadReplyDelayMs) && loadReplyDelayMs > 0) {
        if (loadReplayIntervalMs > 0) {
          for (let sent = 0; sent * loadReplayIntervalMs < loadReplyDelayMs; sent++) {
            yield* Effect.sleep(`${loadReplayIntervalMs} millis`);
            writeJsonRpcNotification("session/update", {
              _meta: { isReplay: true },
              sessionId: requestedSessionId,
              update: {
                sessionUpdate: "agent_message_chunk",
                messageId: `mock-replay-${sent}`,
                content: { type: "text", text: "replayed history" },
              },
            });
          }
        } else {
          yield* Effect.sleep(`${loadReplyDelayMs} millis`);
        }
      }
      sessionsLoading.delete(requestedSessionId);
      return { configOptions: configOptions() };
    }),
  );

  yield* agent.handleListSessions((request) =>
    Effect.gen(function* () {
      yield* requireAuthentication();
      return {
        sessions: [
          {
            sessionId,
            cwd: request.cwd ?? process.cwd(),
            ...(listedAdditionalDirectory === undefined
              ? {}
              : { additionalDirectories: [listedAdditionalDirectory] }),
            title: "Mock session",
            updatedAt: "1970-01-01T00:00:00.000Z",
          },
        ],
      };
    }),
  );

  yield* agent.handleForkSession((request) =>
    Effect.gen(function* () {
      yield* requireAuthentication();
      return {
        sessionId: `${request.sessionId}-fork`,
        configOptions: configOptions(),
      };
    }),
  );

  yield* agent.handleCloseSession(() =>
    Effect.gen(function* () {
      yield* requireAuthentication();
      return {};
    }),
  );

  yield* agent.handleDeleteSession(() =>
    Effect.gen(function* () {
      yield* requireAuthentication();
      if (failDeleteSession) {
        return yield* AcpError.AcpRequestError.internalError("delete failed");
      }
      return {};
    }),
  );

  yield* agent.handleListProviders(() =>
    Effect.gen(function* () {
      yield* requireAuthentication();
      return {
        providers: [
          {
            providerId: "mock-provider",
            supported: ["openai", "anthropic"],
            required: false,
            current: configuredProvider,
          },
        ],
      };
    }),
  );

  yield* agent.handleSetProvider((request) =>
    Effect.gen(function* () {
      yield* requireAuthentication();
      configuredProvider = { apiType: request.apiType, baseUrl: request.baseUrl };
      return {};
    }),
  );

  yield* agent.handleDisableProvider(() =>
    Effect.gen(function* () {
      yield* requireAuthentication();
      configuredProvider = null;
      return {};
    }),
  );

  yield* agent.handleSetSessionConfigOption((request) =>
    Effect.sync(() => {
      if (request.configId === "mode" && typeof request.value === "string") {
        currentModeId = request.value;
      }
      if (request.configId === "model" && typeof request.value === "string") {
        currentModelId = request.value;
        if (antigravityProfile && antigravityThoughtLevel) {
          currentAntigravityThoughtLevel = request.value === "gemini-test-high" ? "medium" : "high";
        }
      }
      if (request.configId === "thought_level" && typeof request.value === "string") {
        currentAntigravityThoughtLevel = request.value;
      }
      return {
        configOptions: configOptions(),
      };
    }),
  );

  yield* agent.handleCancel(({ sessionId }) =>
    Effect.gen(function* () {
      const cancelledSessionId = String(sessionId ?? "mock-session-1");
      if (completeFirstPromptOnCancel) {
        yield* Deferred.succeed(nativeCancelRequested, undefined);
        yield* agent.client.sessionUpdate({
          sessionId: cancelledSessionId,
          update: {
            sessionUpdate: "agent_thought_chunk",
            content: { type: "text", text: "native-cancel-received" },
          },
        });
      }
    }),
  );

  yield* agent.handlePrompt((request) =>
    Effect.gen(function* () {
      const requestedSessionId = String(request.sessionId ?? sessionId);
      const send = (update: AcpSchema.SessionUpdate) =>
        agent.client.sessionUpdate({ sessionId: requestedSessionId, update });
      if (rejectPromptUntilLoaded && sessionsLoading.has(requestedSessionId)) {
        return yield* new AcpError.AcpRequestError({
          code: -32002,
          errorMessage: `Resource not found: ${requestedSessionId}`,
        });
      }
      promptCount += 1;

      if (completeFirstPromptOnCancel && promptCount === 1) {
        yield* send({
          sessionUpdate: "tool_call_update",
          toolCallId: "native-cancel-tool",
          title: "Long command",
          kind: "execute",
          status: "in_progress",
        });
        yield* send({
          sessionUpdate: "tool_call_update",
          toolCallId: "native-failed-tool",
          title: "Failing command",
          kind: "execute",
          status: "in_progress",
        });
        yield* Deferred.await(nativeCancelRequested);
        yield* Deferred.await(nativeCancelRelease);
        yield* send({
          sessionUpdate: "tool_call_update",
          toolCallId: "native-failed-tool",
          status: "failed",
          content: [{ type: "content", content: { type: "text", text: "Permission denied" } }],
        });
        yield* send({
          sessionUpdate: "tool_call_update",
          toolCallId: "native-cancel-tool",
          status: "failed",
          content: [{ type: "content", content: { type: "text", text: "Cancelled." } }],
        });
        yield* send({
          sessionUpdate: "tool_call_update",
          toolCallId: "native-unseen-cancel-tool",
          title: "Cancelled command",
          kind: "execute",
          status: "failed",
          content: [{ type: "content", content: { type: "text", text: "Cancelled." } }],
        });
        // A later output-only update must not undo the interrupted status.
        yield* send({
          sessionUpdate: "tool_call_update",
          toolCallId: "native-cancel-tool",
          content: [{ type: "content", content: { type: "text", text: "Cancelled. exit 130" } }],
        });
        yield* send({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Request cancelled." },
        });
        return yield* finishPrompt(requestedSessionId, "cancelled", { nativeCancel: true });
      }

      if (hangPromptForever) {
        return yield* Effect.never;
      }

      const own = mcpServerBySession.get(requestedSessionId) ?? "";
      const other = [...mcpServerBySession.values()].find((name) => name !== own) ?? "";
      const named = <Value>(value: Value): Value =>
        JSON.parse(JSON.stringify(value).replaceAll("{own}", own).replaceAll("{other}", other));
      for (const call of antigravityMcpCalls ?? []) {
        const { title, rawInput, rawOutput } = named(call);
        const toolCall = { toolCallId: `${requestedSessionId}:${promptCount}:${call.id}`, title };
        yield* send({
          sessionUpdate: "tool_call_update",
          ...toolCall,
          kind: "other",
          status: "in_progress",
          rawInput,
        });
        const { outcome } = yield* agent.client.requestPermission({
          sessionId: requestedSessionId,
          title,
          subject: { type: "tool_call", toolCall: { ...toolCall, kind: "other", rawInput } },
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
        });
        yield* send({
          sessionUpdate: "tool_call_update",
          toolCallId: toolCall.toolCallId,
          status:
            outcome.outcome === "selected" && outcome.optionId === "allow" ? "completed" : "failed",
          ...(rawOutput === undefined ? {} : { rawOutput }),
        });
      }

      if (emitForeignSessionUpdates) {
        for (const [target, name] of [
          ["mock-child-session-1", "child"],
          [requestedSessionId, "root"],
        ] as const) {
          yield* agent.client.sessionUpdate({
            sessionId: target,
            update: {
              sessionUpdate: "available_commands_update",
              availableCommands: [{ name, description: name }],
            },
          });
        }
        return yield* finishPrompt(requestedSessionId, "end_turn");
      }

      yield* send({
        sessionUpdate: "plan_update",
        plan: {
          type: "items",
          planId: "mock-plan",
          entries: [
            {
              content: "Inspect mock ACP state",
              priority: "high",
              status: "completed",
            },
            {
              content: "Implement the requested change",
              priority: "high",
              status: "in_progress",
            },
          ],
        },
      });

      yield* send({
        sessionUpdate: "agent_message_chunk",
        messageId: "mock-agent-message",
        content: { type: "text", text: promptResponseText ?? "hello from mock" },
      });

      return yield* finishPrompt(requestedSessionId, "end_turn");
    }),
  );

  yield* agent.handleUnknownExtRequest((method) => {
    if (method === "_test/environment") {
      return Effect.succeed({
        inherited: process.env.T3_ACP_RUNTIME_AMBIENT === "sentinel",
        explicit: process.env.T3_ACP_RUNTIME_EXPLICIT === "kept",
      });
    }
    if (method === "_test/finish-cancel") {
      return Deferred.succeed(nativeCancelRelease, undefined).pipe(Effect.as({}));
    }
    if (method === "_test/startup-metadata") {
      return Effect.gen(function* () {
        for (const [metadataSessionId, commandName, modeId] of [
          [sessionId, "plan", "code"],
          ["child-session", "foreign-command", "ask"],
        ] as const) {
          yield* agent.client.sessionUpdate({
            sessionId: metadataSessionId,
            update: {
              sessionUpdate: "available_commands_update",
              availableCommands: [{ name: commandName, description: "Native command" }],
            },
          });
          currentModeId = modeId;
          yield* agent.client.sessionUpdate({
            sessionId: metadataSessionId,
            update: {
              sessionUpdate: "config_option_update",
              configOptions: configOptions().map((option) =>
                option.type === "select" && option.category === "model"
                  ? {
                      ...option,
                      currentValue: metadataSessionId === sessionId ? "gpt-5.4" : "default",
                    }
                  : option,
              ),
            },
          });
          yield* agent.client.sessionUpdate({
            sessionId: metadataSessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "Startup transcript must not replay." },
            },
          });
        }
        return {};
      });
    }
    return Effect.fail(AcpError.AcpRequestError.methodNotFound(method));
  });

  yield* agent.handleUnknownExtNotification((method, params) =>
    method === "_test/exit"
      ? Effect.sync(() => {
          const code =
            typeof params === "object" && params !== null ? Reflect.get(params, "code") : undefined;
          process.exit(typeof code === "number" ? code : 19);
        })
      : Effect.void,
  );

  // Exit when stdin closes so a parent that dies without killing us doesn't leave an orphan.
  return yield* Effect.callback<void>((resume) => {
    const done = () => resume(Effect.void);
    if (process.stdin.readableEnded || process.stdin.destroyed) {
      done();
      return;
    }
    process.stdin.once("end", done);
    process.stdin.once("close", done);
    return Effect.sync(() => {
      process.stdin.off("end", done);
      process.stdin.off("close", done);
    });
  });
}).pipe(
  Effect.provide(
    EffectAcpAgent.layerStdio(
      requestLogPath
        ? {
            logIncoming: true,
            logger: (event) => {
              if (event.direction !== "incoming" || event.stage !== "raw") {
                return Effect.void;
              }
              if (typeof event.payload !== "string") {
                return Effect.void;
              }
              const payload = event.payload;
              return Effect.sync(() => {
                NodeFS.appendFileSync(
                  requestLogPath,
                  payload.endsWith("\n") ? payload : `${payload}\n`,
                  "utf8",
                );
              });
            },
          }
        : {},
    ),
  ),
  Effect.scoped,
  Effect.provide(NodeServices.layer),
);

NodeRuntime.runMain(program);
