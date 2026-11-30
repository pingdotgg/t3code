import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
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

const ENDPOINT = "http://127.0.0.1:43123/mcp";

/**
 * A Cursor session whose team MCP policy rejects T3 Code's built-in server (when `blockBuiltIn`)
 * and any project server whose command ends in `blocked-docs` until `allowDocs` changes the policy.
 * Like the SDK, a rejected run names every blocked server at once.
 */
const policyHarness = Effect.fnUntraced(function* (options: {
  readonly blockBuiltIn: boolean;
  readonly runtimeMode?: ProviderAdapter.ProviderAdapterV2RuntimePolicy["runtimeMode"];
  readonly sessionServers?: ReadonlyArray<{ readonly name: string; readonly url: string }>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "cursor-mcp-policy-" });
  yield* fs.makeDirectory(`${workspace}/.cursor`);
  const instanceId = ProviderInstanceId.make("cursor");
  const threadId = ThreadId.make("cursor-policy");
  const providerSessionId = ProviderSessionId.make("cursor-policy");
  const sessions = yield* McpProviderSessions.McpProviderSessions;
  const connectT3 = (authorizationHeader: string) =>
    sessions.set({
      environmentId: EnvironmentId.make("cursor-policy"),
      threadId,
      providerSessionId,
      providerInstanceId: instanceId,
      endpoint: ENDPOINT,
      authorizationHeader,
      browserToolsAvailable: false,
      tools: {
        servers: (options.sessionServers ?? []).map((server) => ({
          name: server.name,
          transport: { type: "http" as const, url: server.url, headers: [] },
        })),
        disabledSkills: [],
        fingerprint: "policy",
      },
    });
  const setProjectServers = (servers: Record<string, { readonly command: string }>) =>
    fs.writeFileString(`${workspace}/.cursor/mcp.json`, JSON.stringify({ mcpServers: servers }));

  const modelSelection = { instanceId, model: "composer-2.5" };
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    cwd: workspace,
    interactionMode: "default",
    runtimeMode: options.runtimeMode ?? "full-access",
  });
  const started: Array<{
    readonly servers: Record<string, unknown>;
    readonly message: string;
  }> = [];
  let blockDocs = true;
  const adapter = yield* makeCursorAdapterV2({ instanceId, environment: {} }).pipe(
    Effect.provideService(CursorAgentSdk.CursorAgentSdkRunner, {
      assertComplete: Effect.void,
      open: () =>
        Effect.succeed({
          agentId: "cursor-policy",
          listMessages: Effect.succeed([]),
          close: Effect.void,
          send: (input) =>
            Effect.suspend(() => {
              const servers = input.options?.mcpServers ?? {};
              const blocked = Object.entries(servers).flatMap(([name, server]) =>
                ("url" in server && server.url === ENDPOINT && options.blockBuiltIn) ||
                (blockDocs && "command" in server && server.command.endsWith("/blocked-docs"))
                  ? [{ name, reason: "teamPolicy" }]
                  : [],
              );
              if (blocked.length > 0) {
                return Effect.fail(
                  new CursorAgentSdk.CursorAgentSdkRunnerError({
                    method: "run.start",
                    cause: Object.assign(new Error("Blocked by team policy"), {
                      name: "InlineMcpServersBlockedError",
                      servers: blocked,
                    }),
                  }),
                );
              }
              started.push({
                servers,
                message: typeof input.message === "string" ? input.message : input.message.text,
              });
              const runId = `cursor-policy-run-${started.length}`;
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
  let ordinal = 0;
  const turn = Effect.fnUntraced(function* () {
    const id = `cursor-policy-${++ordinal}`;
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
          runtimeMode: runtimePolicy.runtimeMode,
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
          text: "Use the docs tool.",
          attachments: [],
        },
      })
      .pipe(
        Effect.provideService(HostProcess.HomeDirectory, `${workspace}/home`),
        Effect.provideService(HostProcess.Environment, {}),
      );
    const events = yield* runtime.events.pipe(
      Stream.takeUntil((event) => event.type === "turn.terminal"),
      Stream.runCollect,
    );
    const run = started.at(-1)!;
    return {
      servers: Object.keys(run.servers).toSorted(),
      command: (name: string) => {
        const server = run.servers[name];
        return typeof server === "object" && server !== null && "command" in server
          ? server.command
          : undefined;
      },
      t3Instructions: run.message.includes("## T3 Code orchestration"),
      notices: events.flatMap((event) =>
        event.type === "turn_item.updated" && event.turnItem.type === "system_notice"
          ? [event.turnItem.message]
          : [],
      ),
    };
  });
  const allowDocs = Effect.sync(() => {
    blockDocs = false;
  });
  return {
    workspace,
    connectT3,
    disconnectT3: sessions.clear(threadId),
    setProjectServers,
    allowDocs,
    turn,
  };
});

const policyLayer = Layer.mergeAll(
  NodeServices.layer,
  IdAllocator.layer,
  McpProviderSessions.layer,
);

describe("Cursor team MCP policy", () => {
  it.effect("keeps the user's allowed MCP servers when the built-in server is blocked", () =>
    Effect.gen(function* () {
      const cursor = yield* policyHarness({
        blockBuiltIn: true,
        sessionServers: [{ name: "docs", url: "https://docs.example/mcp" }],
      });
      yield* cursor.connectT3("Bearer first");

      const first = yield* cursor.turn();
      assert.deepEqual(first.servers, ["docs"]);
      assert.isFalse(first.t3Instructions);
      assert.lengthOf(first.notices, 1);
      assert.include(first.notices[0], "blocks T3 Code's MCP server");

      // The built-in server's credentials rotate, but its rejection stands without another notice.
      yield* cursor.connectT3("Bearer rotated");
      const second = yield* cursor.turn();
      assert.deepEqual(second.servers, ["docs"]);
      assert.isFalse(second.t3Instructions);
      assert.deepEqual(second.notices, []);
    }).pipe(Effect.scoped, Effect.provide(policyLayer)),
  );

  it.effect("checks a project MCP server again after editing and restoring its command", () =>
    Effect.gen(function* () {
      const cursor = yield* policyHarness({ blockBuiltIn: false });
      yield* cursor.connectT3("Bearer token");
      yield* cursor.setProjectServers({ docs: { command: "${workspaceFolder}/blocked-docs" } });

      const blocked = yield* cursor.turn();
      assert.deepEqual(blocked.servers, ["t3-code"]);
      assert.isTrue(blocked.t3Instructions);
      assert.deepEqual(blocked.notices, [
        "Your Cursor team's MCP policy blocks docs, so Cursor runs without that server.",
      ]);

      const unchanged = yield* cursor.turn();
      assert.deepEqual(unchanged.servers, ["t3-code"], "the same definition stays skipped");
      assert.deepEqual(unchanged.notices, []);

      yield* cursor.setProjectServers({ docs: { command: "${workspaceFolder}/allowed-docs" } });
      const corrected = yield* cursor.turn();
      assert.deepEqual(corrected.servers, ["docs", "t3-code"]);
      assert.equal(corrected.command("docs"), `${cursor.workspace}/allowed-docs`);
      assert.deepEqual(corrected.notices, []);

      yield* cursor.allowDocs;
      yield* cursor.setProjectServers({ docs: { command: "${workspaceFolder}/blocked-docs" } });
      const restored = yield* cursor.turn();
      assert.deepEqual(restored.servers, ["docs", "t3-code"]);
      assert.equal(restored.command("docs"), `${cursor.workspace}/blocked-docs`);
      assert.deepEqual(restored.notices, []);
    }).pipe(Effect.scoped, Effect.provide(policyLayer)),
  );

  it.effect(
    "checks a restored project MCP server after a successful read observed its removal",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cursor = yield* policyHarness({ blockBuiltIn: false });
        const configPath = `${cursor.workspace}/.cursor/mcp.json`;
        const servers = { docs: { command: "${workspaceFolder}/blocked-docs" } };
        yield* cursor.setProjectServers(servers);
        const blocked = yield* cursor.turn();
        assert.deepEqual(blocked.servers, []);
        assert.lengthOf(blocked.notices, 1);
        yield* cursor.allowDocs;

        // A directory in place of mcp.json causes a read failure even under elevated permissions.
        yield* fs.remove(configPath);
        yield* fs.makeDirectory(configPath);
        yield* cursor.turn();
        yield* fs.remove(configPath, { recursive: true });
        yield* cursor.setProjectServers(servers);
        assert.deepEqual((yield* cursor.turn()).servers, []);

        yield* fs.remove(configPath);
        yield* cursor.turn();
        yield* cursor.setProjectServers(servers);
        assert.deepEqual((yield* cursor.turn()).servers, []);

        for (const invalid of ['{"mcpServers":', '{"mcpServers":{"docs":{"command":42}}}']) {
          yield* fs.writeFileString(configPath, invalid);
          yield* cursor.turn();
          yield* cursor.setProjectServers(servers);
          assert.deepEqual((yield* cursor.turn()).servers, []);
        }

        yield* cursor.setProjectServers({});
        assert.deepEqual((yield* cursor.turn()).servers, []);
        yield* cursor.setProjectServers(servers);
        assert.deepEqual((yield* cursor.turn()).servers, ["docs"]);
      }).pipe(Effect.scoped, Effect.provide(policyLayer)),
  );

  it.effect("checks a restored user MCP server in supervised mode", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const cursor = yield* policyHarness({
        blockBuiltIn: false,
        runtimeMode: "approval-required",
      });
      const configDir = `${cursor.workspace}/home/.cursor`;
      const configPath = `${configDir}/mcp.json`;
      const config = JSON.stringify({
        mcpServers: { docs: { command: "${workspaceFolder}/blocked-docs" } },
      });
      yield* fs.makeDirectory(configDir, { recursive: true });
      yield* fs.writeFileString(configPath, config);
      const blocked = yield* cursor.turn();
      assert.deepEqual(blocked.servers, []);
      assert.lengthOf(blocked.notices, 1);
      yield* cursor.allowDocs;

      yield* fs.writeFileString(configPath, '{"mcpServers":{}}');
      assert.deepEqual((yield* cursor.turn()).servers, []);
      yield* fs.writeFileString(configPath, config);
      assert.deepEqual((yield* cursor.turn()).servers, ["docs"]);
    }).pipe(Effect.scoped, Effect.provide(policyLayer)),
  );

  it.effect("checks a project server named t3-code apart from the built-in server", () =>
    Effect.gen(function* () {
      const cursor = yield* policyHarness({ blockBuiltIn: true });
      yield* cursor.setProjectServers({
        "t3-code": { command: "${workspaceFolder}/project-tool" },
      });
      yield* cursor.connectT3("Bearer token");
      const builtInBlocked = yield* cursor.turn();
      assert.deepEqual(builtInBlocked.servers, []);
      assert.lengthOf(builtInBlocked.notices, 1);

      yield* cursor.disconnectT3;
      const project = yield* cursor.turn();
      assert.deepEqual(project.servers, ["t3-code"]);
      assert.equal(project.command("t3-code"), `${cursor.workspace}/project-tool`);
    }).pipe(Effect.scoped, Effect.provide(policyLayer)),
  );

  it.effect("names a blocked project server called t3-code as that server", () =>
    Effect.gen(function* () {
      const cursor = yield* policyHarness({ blockBuiltIn: false });
      yield* cursor.setProjectServers({
        "t3-code": { command: "${workspaceFolder}/blocked-docs" },
      });
      const blocked = yield* cursor.turn();
      assert.deepEqual(blocked.servers, []);
      assert.deepEqual(blocked.notices, [
        "Your Cursor team's MCP policy blocks t3-code, so Cursor runs without that server.",
      ]);
    }).pipe(Effect.scoped, Effect.provide(policyLayer)),
  );
});
