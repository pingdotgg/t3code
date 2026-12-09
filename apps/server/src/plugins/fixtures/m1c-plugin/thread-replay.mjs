import * as NodeCrypto from "node:crypto";
import * as NodeReadline from "node:readline";
import { McpClient, McpProtocol } from "effect/ai";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { FetchHttpClient } from "effect/http";

const [fixtureOrigin, fixtureToken] = process.argv.slice(2);
const send = (message) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
const update = (sessionId, update) =>
  send({ method: "session/update", params: { sessionId, update } });

// This recording reports usage and submits output through the same MCP tool a live agent uses.
async function submitOutput() {
  const result = await Effect.runPromise(
    McpClient.McpClient.pipe(
      Effect.flatMap((client) =>
        client.callTool({
          tool: { name: "t3_submit_output", inputSchema: { type: "object" } },
          arguments: { json: '{"verdict":"pass"}' },
        }),
      ),
      Effect.provide(
        McpClient.layerHttp({
          name: "Plugin thread replay",
          version: "1.0.0",
          protocol: McpProtocol.v2026_07_28,
          url: process.env.T3_ACP_MCP_ENDPOINT,
          headers: { Authorization: process.env.T3_ACP_MCP_AUTHORIZATION },
        }).pipe(Layer.provide(FetchHttpClient.layer)),
      ),
    ),
  );
  if (result.isError) throw new Error(JSON.stringify(result.content));
}

const handlers = {
  initialize: () => ({ protocolVersion: 1, agentCapabilities: {}, authMethods: [] }),
  "session/new": () => ({
    sessionId: NodeCrypto.randomUUID(),
    models: {
      currentModelId: "plugin-turn",
      availableModels: [{ modelId: "plugin-turn", name: "Plugin turn" }],
    },
  }),
  "session/prompt": async ({ sessionId }) => {
    const released = await fetch(`${fixtureOrigin}/api/plugins/fixture.m1c/hold-replay`, {
      headers: { Authorization: `Bearer ${fixtureToken}` },
    });
    if (!released.ok) throw new Error(`Replay gate returned ${released.status}.`);
    await released.text();
    update(sessionId, {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Review complete." },
    });
    await submitOutput();
    return {
      stopReason: "end_turn",
      usage: { totalTokens: 1200, inputTokens: 1000, outputTokens: 200 },
    };
  },
};

for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined) continue;
  try {
    send({ id, result: (await handlers[method]?.(params)) ?? {} });
  } catch (error) {
    send({ id, error: { code: -32603, message: error.message } });
  }
}
