import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ThreadId,
  BotId,
  EventId,
  RunId,
  NodeId,
  MessageId,
} from "@t3tools/contracts/baseSchemas";
import {
  McpCapabilityUnavailableError,
  PreviewAutomationUnavailableError,
} from "@t3tools/contracts/previewAutomation";
import { ProviderInstanceId, ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as BotInstructions from "../bots/BotInstructions.ts";
import * as BotMemory from "../bots/BotMemory.ts";
import * as BotSkills from "../bots/BotSkills.ts";
import * as BotThreads from "../bots/BotThreads.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpHttpServer from "./McpHttpServer.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import * as McpSessionRegistry from "./McpSessionRegistry.ts";
import * as McpToolAccessTestkit from "./McpToolAccess.testkit.ts";
import * as BotMemoryHandlers from "./toolkits/botMemory/handlers.ts";
import { BotMemoryToolkit } from "./toolkits/botMemory/tools.ts";
import * as BotSkillsHandlers from "./toolkits/botSkills/handlers.ts";
import { BotSkillsToolkit } from "./toolkits/botSkills/tools.ts";

it.effect("reports other missing capabilities with the neutral error", () => {
  const invocation: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "provider-session-1",
    thread: {
      threadId: ThreadId.make("thread-1"),
      providerSessionId: "provider-session-1",
      providerInstanceId: ProviderInstanceId.make("codex"),
    },
    client: undefined,
    capabilities: new Set(["preview"]),
    issuedAt: 1,
  };

  return Effect.gen(function* () {
    const error = yield* McpInvocationContext.requireMcpCapability("pull-requests").pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.flip,
    );

    expect(error).toBeInstanceOf(McpCapabilityUnavailableError);
    expect(error).toMatchObject({
      capability: "pull-requests",
      threadId: invocation.thread?.threadId,
    });

    const scope = yield* McpInvocationContext.requireMcpCapability("preview").pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
    );
    expect(scope).toBe(invocation);
  });
});

it.effect("refuses thread-owned capabilities to a caller signed in from outside a thread", () => {
  const invocation: McpInvocationContext.McpInvocationScope = {
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "client:session-1",
    thread: undefined,
    client: { sessionId: "session-1", label: "Claude Code", access: "auto" },
    capabilities: new Set(["preview", "orchestration"]),
    issuedAt: 1,
  };

  return Effect.gen(function* () {
    const error = yield* McpInvocationContext.requireThreadMcpCapability("preview").pipe(
      Effect.provideService(McpInvocationContext.McpInvocationContext, invocation),
      Effect.flip,
    );
    expect(error).toBeInstanceOf(PreviewAutomationUnavailableError);
    expect(error).toMatchObject({ capability: "preview", environmentId: "environment-1" });
    expect(error.threadId).toBeUndefined();
  });
});

it("acts at an administrator's ceiling for a client approved above it", () => {
  const scope = (
    access: McpInvocationContext.McpClientCaller["access"],
    narrowedTo?: McpInvocationContext.ClientModes,
  ): McpInvocationContext.McpInvocationScope => ({
    environmentId: EnvironmentId.make("environment-1"),
    requestNamespace: "client:session-1",
    thread: undefined,
    client: { sessionId: "session-1", label: "Claude Code", access, narrowedTo },
    capabilities: new Set(["orchestration"]),
    issuedAt: 1,
  });
  const modes = (invocation: McpInvocationContext.McpInvocationScope, ceiling?: "auto") =>
    McpInvocationContext.clientModeCeiling(
      McpInvocationContext.withRuntimeModeCeiling(invocation, ceiling).client,
    );

  expect(modes(scope("full-access"), "auto")).toEqual({
    runtimeMode: "auto",
    interactionMode: "default",
  });
  // A narrower request and the approved mode still win below the ceiling.
  expect(
    modes(
      scope("full-access", { runtimeMode: "approval-required", interactionMode: "plan" }),
      "auto",
    ),
  ).toEqual({ runtimeMode: "approval-required", interactionMode: "plan" });
  expect(modes(scope("auto-accept-edits"), "auto").runtimeMode).toBe("auto-accept-edits");
  expect(modes(scope("full-access")).runtimeMode).toBe("full-access");
  // The scope says what the ceiling is, for a thread caller too.
  expect(
    McpInvocationContext.withRuntimeModeCeiling(scope("full-access"), "auto").runtimeModeCeiling,
  ).toBe("auto");
  expect(
    McpInvocationContext.withRuntimeModeCeiling(
      { ...scope("full-access"), client: undefined },
      "auto",
    ).runtimeModeCeiling,
  ).toBe("auto");
});

it.effect(
  "hides bot memory and skill-proposal tools from bot subagents on list and call while keeping parent access",
  () => {
    const environmentId = EnvironmentId.make("environment-1");
    const botId = BotId.make("bot:mcp-visibility");
    const parentThreadId = ThreadId.make("thread:bot:parent");
    const subagentThreadId = ThreadId.make("thread:bot:subagent");
    const plainThreadId = ThreadId.make("thread:plain");
    const parentRunId = RunId.make("run:bot:parent");
    const parentMessageId = MessageId.make("msg:bot:parent");
    const providerInstanceId = ProviderInstanceId.make("codex");
    const now = "2026-12-09T00:00:00.000Z";

    const environmentLayer = Layer.succeed(
      ServerEnvironment.ServerEnvironment,
      ServerEnvironment.ServerEnvironment.of({
        getEnvironmentId: Effect.succeed(environmentId),
        getDescriptor: Effect.die("unused"),
      }),
    );
    const depsLayer = Layer.mergeAll(
      SqlitePersistence.layerMemory,
      ServerSettings.layerTest({ botsEnabled: true }),
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-bot-visibility-" }),
      environmentLayer,
      McpToolAccessTestkit.liveThreadsLayer,
      NodeCrypto.layer,
    ).pipe(Layer.provideMerge(NodeServices.layer));
    const servicesLayer = Layer.mergeAll(
      BotInstructions.layer,
      BotMemory.layer,
      BotSkills.layer,
      McpSessionRegistry.layer,
    ).pipe(
      Layer.provideMerge(BotThreads.layer),
      Layer.provideMerge(ProjectionStore.layer),
      Layer.provideMerge(depsLayer),
      Layer.provideMerge(NodeHttpServer.layerTest),
    );
    const serverLayer = McpHttpServer.layerMcpTransport(
      Layer.mergeAll(
        McpHttpServer.toolkitRegistration(BotMemoryToolkit, BotMemoryHandlers.layer),
        McpHttpServer.toolkitRegistration(BotSkillsToolkit, BotSkillsHandlers.layer),
      ),
    );

    return Effect.scoped(
      Effect.gen(function* () {
        const outsideClientScope: McpInvocationContext.McpInvocationScope = {
          environmentId,
          requestNamespace: "client:session-1",
          thread: undefined,
          client: { sessionId: "session-1", label: "Outside", access: "auto" },
          capabilities: new Set(["bot", "orchestration"]),
          issuedAt: 1,
        };
        expect(
          yield* Effect.sync(() => McpInvocationContext.botThreadsOnly()).pipe(
            Effect.provideService(McpInvocationContext.McpInvocationContext, outsideClientScope),
          ),
        ).toBe(false);

        const sql = yield* SqlClient.SqlClient;
        yield* sql`
          INSERT INTO bot (bot_id, name, kind, owner, instructions, rules_rev, model_selection_json,
            runtime_mode, project_id, workspace_strategy_json, tool_policy_json, wake_json, enabled,
            created_at, updated_at)
          VALUES (${botId}, 'Helper', 'personal', 'owner', '', 1, '{}', 'full-access', 'p',
            '{"type":"root"}', '{"mcpServers":[],"allow":["mcp__t3-code__*"],"deny":[]}',
            '{"mentions":true,"directMessages":true,"routines":true}', 1, ${now}, ${now})
        `;
        yield* sql`
          INSERT INTO bot_conversation (bot_id, channel, conversation_key, thread_id, asker_json,
            created_at)
          VALUES
            (${botId}, 't3', 'main', ${parentThreadId},
              '{"channel":"t3","id":"owner","displayName":"T3 Code user"}', ${now}),
            (${botId}, 'delegate', ${subagentThreadId}, ${subagentThreadId},
              '{"channel":"t3","id":"owner","displayName":"T3 Code user"}', ${now})
        `;
        const store = yield* ProjectionStore.ProjectionStoreV2;
        const { thread: parentThread } = McpToolAccessTestkit.idleThreadProjection(
          McpToolAccessTestkit.liveThreadShell(parentThreadId),
        );
        const parentNodeId = NodeId.make("node:bot:parent");
        yield* store.apply({
          id: EventId.make("create:bot:parent"),
          threadId: parentThreadId,
          type: "thread.created",
          occurredAt: parentThread.createdAt,
          payload: parentThread,
        });
        yield* store.apply({
          id: EventId.make("run:bot:parent"),
          threadId: parentThreadId,
          runId: parentRunId,
          nodeId: parentNodeId,
          type: "run.created",
          occurredAt: parentThread.createdAt,
          driver: ProviderDriverKind.make("codex"),
          providerInstanceId,
          payload: {
            id: parentRunId,
            threadId: parentThreadId,
            ordinal: 1,
            providerInstanceId,
            modelSelection: parentThread.modelSelection,
            providerThreadId: null,
            userMessageId: parentMessageId,
            rootNodeId: parentNodeId,
            activeAttemptId: null,
            status: "running",
            requestedAt: parentThread.createdAt,
            startedAt: parentThread.createdAt,
            completedAt: null,
            checkpointId: null,
            contextHandoffId: null,
          },
        });

        yield* HttpRouter.serve(serverLayer, { disableListenLog: true, disableLogger: true }).pipe(
          Layer.build,
        );
        const registry = yield* McpSessionRegistry.McpSessionRegistry;
        const parentAuth = (yield* registry.issue({
          threadId: parentThreadId,
          providerInstanceId,
          capabilities: new Set(["bot", "orchestration"]),
          subagent: false,
        })).config.authorizationHeader;
        const subagentAuth = (yield* registry.issue({
          threadId: subagentThreadId,
          providerInstanceId,
          capabilities: new Set(["bot", "orchestration"]),
          subagent: true,
        })).config.authorizationHeader;
        const plainAuth = (yield* registry.issue({
          threadId: plainThreadId,
          providerInstanceId,
          capabilities: new Set(["orchestration"]),
        })).config.authorizationHeader;

        const httpClient = yield* HttpClient.HttpClient;
        const rpc = (authorization: string, method: string, params: Record<string, unknown>) =>
          Effect.gen(function* () {
            const headers = {
              accept: "application/json, text/event-stream",
              authorization,
            };
            const initialize = yield* httpClient.post("/mcp", {
              headers,
              body: HttpBody.text(
                `{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"probe","version":"1.0.0"}}}`,
                "application/json",
              ),
            });
            const response = yield* httpClient.post("/mcp", {
              headers: {
                ...headers,
                "mcp-session-id": initialize.headers["mcp-session-id"]!,
                "mcp-protocol-version": "2025-06-18",
              },
              body: HttpBody.text(
                JSON.stringify({ jsonrpc: "2.0", id: 2, method, params }),
                "application/json",
              ),
            });
            return (yield* response.json) as {
              readonly result?: {
                readonly tools?: ReadonlyArray<{ readonly name: string }>;
                readonly isError?: boolean;
                readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>;
              };
              readonly error?: { readonly code: number; readonly message: string };
            };
          });
        const listed = (authorization: string) =>
          rpc(authorization, "tools/list", {}).pipe(
            Effect.map((body) => body.result?.tools?.map((tool) => tool.name).toSorted()),
          );
        const callJson = (authorization: string, name: string, args: Record<string, unknown>) =>
          rpc(authorization, "tools/call", { name, arguments: args }).pipe(
            Effect.map((body) => {
              expect(body.error).toBeUndefined();
              expect(body.result?.isError).not.toBe(true);
              const text = (body.result?.content ?? [])
                .map((part) => (part.type === "text" ? (part.text ?? "") : ""))
                .join("");
              return JSON.parse(text) as unknown;
            }),
          );

        const botTools = [
          "t3_bot_forget",
          "t3_bot_instructions_read",
          "t3_bot_recall",
          "t3_bot_remember",
          "t3_bot_skill_propose",
        ];
        expect(yield* listed(parentAuth)).toEqual(botTools);
        expect(yield* listed(subagentAuth)).toEqual([]);
        expect(yield* listed(plainAuth)).toEqual([]);

        const toolCalls = [
          ["t3_bot_remember", { key: "pref", fact: "Keep it brief" }],
          ["t3_bot_recall", { query: "pref" }],
          ["t3_bot_forget", { key: "pref" }],
          ["t3_bot_instructions_read", {}],
          [
            "t3_bot_skill_propose",
            {
              name: "weekly-report",
              description: "Writes the weekly report.",
              body: "Keep it short.",
              files: [],
            },
          ],
        ] as const;

        for (const [name, args] of toolCalls) {
          expect(yield* rpc(subagentAuth, "tools/call", { name, arguments: args })).toMatchObject({
            error: { code: -32602, message: `Tool '${name}' not found` },
          });
        }

        expect(
          yield* callJson(parentAuth, "t3_bot_remember", { key: "pref", fact: "Keep it brief" }),
        ).toEqual({ saved: true });
        expect(yield* callJson(parentAuth, "t3_bot_recall", { query: "pref" })).toEqual({
          memories: [{ key: "pref", fact: "Keep it brief" }],
        });
        yield* sql`
          INSERT INTO bot_memory (bot_id, scope, key, fact, updated_at)
          SELECT bot_id, scope, ' pref ', 'Legacy preference', updated_at FROM bot_memory WHERE key = 'pref'
        `;
        expect(yield* callJson(parentAuth, "t3_bot_recall", { query: "Legacy" })).toEqual({
          memories: [{ key: " pref ", fact: "Legacy preference" }],
        });
        expect(yield* callJson(parentAuth, "t3_bot_forget", { key: " pref " })).toEqual({
          deleted: true,
        });
        expect(yield* callJson(parentAuth, "t3_bot_forget", { key: " pref " })).toEqual({
          deleted: false,
        });
        expect(yield* callJson(parentAuth, "t3_bot_forget", { key: "pref" })).toEqual({
          deleted: true,
        });
        // The calling thread's own bot, and whether it changed since this thread last saw it.
        const first = (yield* callJson(parentAuth, "t3_bot_instructions_read", {})) as {
          readonly revision: string;
        };
        expect(first).toMatchObject({
          instructions: "",
          rulesRev: 1,
          changed: false,
          previousRevision: null,
        });
        yield* sql`UPDATE bot SET instructions = 'Answer in French.', rules_rev = 2`;
        expect(yield* callJson(parentAuth, "t3_bot_instructions_read", {})).toMatchObject({
          instructions: "Answer in French.",
          rulesRev: 2,
          changed: true,
          previousRevision: first.revision,
        });
        expect(yield* callJson(parentAuth, "t3_bot_instructions_read", {})).toMatchObject({
          instructions: "Answer in French.",
          changed: false,
        });
        expect(
          yield* callJson(parentAuth, "t3_bot_skill_propose", {
            name: "weekly-report",
            description: "Writes the weekly report.",
            body: "Keep it short.",
            files: [],
          }),
        ).toEqual({
          name: "weekly-report",
          version: 1,
          status: "pending",
        });
      }),
    ).pipe(Effect.provide(servicesLayer));
  },
);
