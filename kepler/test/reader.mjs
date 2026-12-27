import * as NodeFS from "node:fs";
// Test-only ACP responder. Always returns synthetic material via the fork's own entrypoint.
import * as NodeReadline from "node:readline";
import * as NodeChildProcess from "node:child_process";
import * as NodePath from "node:path";
const binary = NodePath.resolve(
  import.meta.dirname,
  NodeFS.existsSync(NodePath.resolve(import.meta.dirname, "../../apps/server/src/bin.ts"))
    ? "../../apps/server/src/bin.ts"
    : "../../apps/server/dist/bin.mjs",
);
let endpoint;
for await (const line of NodeReadline.createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (id == null) continue;
  let result = {};
  if (method === "initialize")
    result = {
      protocolVersion: 1,
      agentCapabilities: {},
      authMethods: [],
      agentInfo: { name: "fixture", version: "1" },
    };
  if (method === "session/new") {
    const model = process.argv.includes("--chat") ? "default" : "mock";
    endpoint = params.mcpServers.find((server) => server.name === "t3-code");
    result = {
      sessionId: crypto.randomUUID(),
      models: { currentModelId: model, availableModels: [{ modelId: model, name: "Mock" }] },
    };
  }
  if (method === "session/prompt" && process.argv.includes("--chat")) {
    console.log(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "Independent fixture response" },
          },
        },
      }),
    );
    result = { stopReason: "end_turn" };
  } else if (method === "session/prompt") {
    const vars = Object.fromEntries(endpoint.env.map((x) => [x.name, x.value]));
    const url = new URL(vars.T3_ACP_MCP_ENDPOINT);
    if (url.hostname !== "127.0.0.1" || url.port !== "4467")
      throw new Error("Expected the local test server");
    const output = { claim: "Fixture answer", quote: "synthetic", limitation: "Test only" };
    NodeChildProcess.execFileSync(
      process.execPath,
      [
        binary,
        "acp-mcp-call",
        "t3_submit_output",
        JSON.stringify({ json: JSON.stringify(output) }),
      ],
      {
        env: {
          ...process.env,
          T3_ACP_MCP_ENDPOINT: url.href,
          T3_ACP_MCP_AUTHORIZATION: vars.T3_ACP_MCP_AUTHORIZATION,
        },
        timeout: 15000,
      },
    );
    result = { stopReason: "end_turn" };
  }
  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
}
