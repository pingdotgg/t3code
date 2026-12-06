import * as NodeServices from "@effect/platform-node/NodeServices";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import { McpProtocol, McpServer, McpTest } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import { FetchHttpClient } from "effect/http";

import { ServerSettingsService } from "../serverSettings.ts";
import { expandManagedHeaders, managedToolName } from "./ManagedMcpGateway.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { layerManagedMcp } from "./McpHttpServer.ts";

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

const threadCaller: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment"),
  requestNamespace: "provider:thread",
  thread: {
    threadId: ThreadId.make("thread"),
    providerSessionId: "provider:thread",
    providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  },
  client: undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
};

const readOnlyClient: McpInvocationContext.McpInvocationScope = {
  ...threadCaller,
  requestNamespace: "client:session",
  thread: undefined,
  client: { sessionId: "session", label: "Outside", access: "read-only" },
};

describe("ManagedMcpGateway", () => {
  it.live("relays a managed server's tools to a thread's provider session only", () =>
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
      const client = yield* McpTest.makeClient(Layer.merge(layerManagedMcp, layerCaller), {
        protocols: [McpProtocol.v2025_06_18],
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ServerSettingsService.layerTest({
              managedMcpServers: [
                {
                  id: "local",
                  enabled: true,
                  transport: {
                    type: "stdio",
                    command: process.execPath,
                    args: ["-e", ECHO_SERVER],
                  },
                  environment: [{ name: "PREFIX", value: "echo:", sensitive: true }],
                },
              ],
            }),
            NodeServices.layer,
            FetchHttpClient.layer,
          ),
        ),
      );
      // The server notifies once the managed tools are listed.
      yield* Queue.take(client.notifications);

      const { tools } = yield* client.listTools();
      assert.deepStrictEqual(
        tools.map((tool) => tool.name),
        ["local__echo"],
      );
      const relayed = yield* client.callTool({ name: "local__echo", arguments: { text: "hi" } });
      assert.deepStrictEqual(relayed.content, [{ type: "text", text: "echo:hi" }]);

      caller = readOnlyClient;
      const refused = yield* client.callTool({ name: "local__echo", arguments: { text: "hi" } });
      assert.isTrue(refused.isError);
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
