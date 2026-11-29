import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { makeCursorAdapterV2 } from "./adapter.ts";
import * as CursorAgentSdk from "./CursorAgentSdk.ts";

it.effect("offers a project t3-code server after the built-in server was blocked", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const workspace = yield* fs.makeTempDirectoryScoped();
    yield* fs.makeDirectory(`${workspace}/.cursor`);
    yield* fs.writeFileString(
      `${workspace}/.cursor/mcp.json`,
      JSON.stringify({ mcpServers: { "t3-code": { command: "${workspaceFolder}/project-tool" } } }),
    );
    const instanceId = ProviderInstanceId.make("cursor");
    const threadId = ThreadId.make("cursor-policy");
    const providerSessionId = ProviderSessionId.make("cursor-policy");
    const sessions = yield* McpProviderSessions.McpProviderSessions;
    yield* sessions.set({
      environmentId: EnvironmentId.make("cursor-policy"),
      threadId,
      providerSessionId,
      providerInstanceId: instanceId,
      endpoint: "http://127.0.0.1:43123/mcp",
      authorizationHeader: "Bearer synthetic-token",
      browserToolsAvailable: false,
    });

    const modelSelection = { instanceId, model: "composer-2.5" };
    const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
      cwd: workspace,
      interactionMode: "default",
      runtimeMode: "full-access",
    });
    const sentCommands: Array<string | undefined> = [];
    let attempt = 0;
    const adapter = yield* makeCursorAdapterV2({ instanceId, environment: {} }).pipe(
      Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
        assertComplete: Effect.void,
        open: () =>
          Effect.succeed({
            agentId: "cursor-policy",
            listMessages: Effect.succeed([]),
            close: Effect.void,
            send: ({ options }) =>
              Effect.suspend(() => {
                const server = options?.mcpServers?.["t3-code"];
                if (server && "url" in server) {
                  return Effect.fail(
                    new CursorAgentSdk.CursorAgentSdkRunnerError({
                      method: "run.start",
                      cause: Object.assign(new Error("Blocked by team policy"), {
                        name: "InlineMcpServersBlockedError",
                        servers: [{ name: "t3-code", reason: "teamPolicy" }],
                      }),
                    }),
                  );
                }
                sentCommands.push(server && "command" in server ? server.command : undefined);
                const runId = `cursor-policy-${++attempt}`;
                return Effect.succeed({
                  agentId: "cursor-policy",
                  runId,
                  wait: Effect.succeed({
                    id: runId,
                    requestId: runId,
                    status: "finished" as const,
                    model: { id: "composer-2.5" },
                    durationMs: 1,
                  }),
                  cancel: Effect.void,
                });
              }),
          }),
      }),
      Effect.provide(TestProviderHost.layer({ cwd: workspace })),
    );
    const runtime = yield* adapter.openSession({
      threadId,
      providerSessionId,
      modelSelection,
      runtimePolicy,
    });
    const providerThread = yield* runtime.ensureThread({ threadId, modelSelection, runtimePolicy });
    const now = yield* DateTime.now;
    const send = Effect.fnUntraced(function* (ordinal: number) {
      const id = `cursor-policy-${ordinal}`;
      yield* runtime
        .startTurn({
          threadId,
          providerThread,
          modelSelection,
          runtimePolicy,
          runId: RunId.make(id),
          runOrdinal: ordinal,
          providerTurnOrdinal: ordinal,
          attemptId: RunAttemptId.make(id),
          rootNodeId: NodeId.make(id),
          appThread: {
            id: threadId,
            projectId: ProjectId.make("cursor-policy"),
            createdBy: "user",
            creationSource: "web",
            title: "Cursor MCP policy",
            providerInstanceId: instanceId,
            modelSelection,
            runtimeMode: "full-access",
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
          message: {
            messageId: MessageId.make(id),
            createdBy: "user",
            creationSource: "web",
            text: "Use the project tool.",
            attachments: [],
          },
        })
        .pipe(
          Effect.provideService(HostProcess.HomeDirectory, `${workspace}/home`),
          Effect.provideService(HostProcess.Environment, {}),
        );
      yield* runtime.events.pipe(
        Stream.takeUntil((event) => event.type === "turn.terminal"),
        Stream.runDrain,
      );
    });
    yield* send(1);
    yield* sessions.clear(threadId);
    yield* send(2);
    assert.deepEqual(sentCommands, [undefined, `${workspace}/project-tool`]);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(NodeServices.layer, IdAllocator.layer, McpProviderSessions.layer),
    ),
  ),
);
