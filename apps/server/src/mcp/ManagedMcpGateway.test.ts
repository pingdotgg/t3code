import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  type ManagedMcpServer,
  ProviderInstanceId,
  type ServerSettings,
  ThreadId,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import { McpProtocol, McpServer, McpTest } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { FetchHttpClient } from "effect/http";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { expandManagedHeaders, managedToolName } from "./ManagedMcpGateway.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { layerManagedMcp, layerToolSearch } from "./McpHttpServer.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";

// A newline-delimited JSON-RPC MCP server with one `echo` tool.
const ECHO_SERVER = `
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") {
    send({ id, result: {
      protocolVersion: params.protocolVersion,
      capabilities: { tools: {} },
      serverInfo: { name: "echo", version: "1" },
    } });
  } else if (method === "tools/list") {
    send({ id, result: { tools: [{
      name: "echo",
      description: "Echo the text",
      inputSchema: { type: "object", properties: { text: { type: "string" } } },
    }] } });
  } else if (method === "tools/call") {
    send({ id, result: { content: [{ type: "text", text: process.env.PREFIX + params.arguments.text }] } });
  } else {
    send({ id, result: {} });
  }
});
`;

const echoServer = (prefix: string): ManagedMcpServer => ({
  id: "local",
  enabled: true,
  transport: { type: "stdio", command: process.execPath, args: ["-e", ECHO_SERVER] },
  environment: [{ name: "PREFIX", value: prefix, sensitive: true }],
});

const liveThread = ThreadId.make("thread");
const endedThread = ThreadId.make("ended");

const threadCaller: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "provider:thread",
  thread: {
    threadId: liveThread,
    providerSessionId: "provider:thread",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};

const endedRunCaller: McpInvocationContext.McpInvocationScope = {
  ...threadCaller,
  requestNamespace: "provider:ended",
  thread: {
    threadId: endedThread,
    providerSessionId: "provider:ended",
    providerInstanceId: ProviderInstanceId.make("codex"),
  },
};

const readOnlyClient: McpInvocationContext.McpInvocationScope = {
  ...threadCaller,
  requestNamespace: "client:read-only",
  thread: undefined,
  client: { sessionId: "session", label: "Outside", access: "read-only" },
};

const outsideClient: McpInvocationContext.McpInvocationScope = {
  ...readOnlyClient,
  requestNamespace: "client:full-access",
  client: { sessionId: "session", label: "Outside", access: "full-access" },
};

describe("ManagedMcpGateway", () => {
  it.live("relays a managed server's tools to a thread's live provider session only", () =>
    Effect.gen(function* () {
      let caller = threadCaller;
      // Stands in for the /mcp auth middleware, which resolves the caller per request.
      const layerCaller = McpServer.middleware<{
        provides: McpInvocationContext.McpInvocationContext;
      }>()(
        (effect) =>
          Effect.provideService(effect, McpInvocationContext.McpInvocationContext, caller),
        { global: true },
      );
      const settings = yield* ServerSettingsService.pipe(
        Effect.provide(
          ServerSettingsService.layerTest({ managedMcpServers: [echoServer("echo:")] }),
        ),
      );
      const changes = yield* Queue.unbounded<ServerSettings>();
      const updateServers = (managedMcpServers: ReadonlyArray<ManagedMcpServer>) =>
        settings
          .updateSettings({ managedMcpServers })
          .pipe(Effect.flatMap((next) => Queue.offer(changes, next)));
      const client = yield* McpTest.makeClient(
        Layer.merge(layerManagedMcp, layerToolSearch).pipe(Layer.provide(layerCaller)),
        {
          protocols: [McpProtocol.v2025_06_18],
        },
      ).pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.succeed(ServerSettingsService, {
              ...settings,
              streamChanges: Stream.fromQueue(changes),
            }),
            Layer.mock(ThreadManagement.ThreadManagementService)({
              getThreadShell: (threadId) =>
                Effect.succeed(
                  liveThreadShell(threadId, threadId === endedThread ? { activeRunId: null } : {}),
                ),
            }),
            NodeServices.layer,
            FetchHttpClient.layer,
          ),
        ),
      );
      const callEcho = client.callTool({ name: "local__echo", arguments: { text: "hi" } });
      // The server notifies once the managed tools are listed.
      yield* Queue.take(client.notifications);

      const { tools } = yield* client.listTools();
      assert.deepStrictEqual(
        tools.map((tool) => tool.name),
        ["local__echo"],
      );
      assert.deepStrictEqual((yield* callEcho).content, [{ type: "text", text: "echo:hi" }]);
      const searchEcho = client.callTool({
        name: "tool_search",
        arguments: { query: "local__echo" },
      });
      assert.deepStrictEqual((yield* searchEcho).structuredContent, {
        tools: [{ name: "local__echo", description: "Echo the text" }],
      });
      yield* Queue.take(client.notifications);

      for (const refusedCaller of [readOnlyClient, outsideClient, endedRunCaller]) {
        caller = refusedCaller;
        assert.isTrue((yield* callEcho).isError, refusedCaller.requestNamespace);
      }
      caller = threadCaller;

      // A changed server reconnects: one notice for the removal, one once it lists again.
      yield* updateServers([echoServer("again:")]);
      yield* Queue.take(client.notifications);
      yield* Queue.take(client.notifications);
      assert.deepStrictEqual((yield* callEcho).content, [{ type: "text", text: "again:hi" }]);

      yield* updateServers([{ ...echoServer("again:"), enabled: false }]);
      yield* Queue.take(client.notifications);
      assert.deepStrictEqual((yield* client.listTools()).tools, []);
      assert.deepStrictEqual((yield* searchEcho).structuredContent, { tools: [] });
      assert.deepStrictEqual((yield* callEcho).content, [
        { type: "text", text: "MCP server local is not connected." },
      ]);
    }).pipe(Effect.scoped),
  );

  it("names tools by server and keeps them within the provider limit", () => {
    assert.strictEqual(managedToolName("github", "search"), "github__search");
    assert.strictEqual(managedToolName("s", "x".repeat(80)).length, 64);
  });

  it("reads header placeholders from the server environment", () => {
    assert.deepStrictEqual(
      expandManagedHeaders(
        { Authorization: "Bearer ${TOKEN}", "X-Missing": "${NOPE}" },
        new Map([["TOKEN", "secret"]]),
      ),
      { Authorization: "Bearer secret", "X-Missing": "" },
    );
  });
});
