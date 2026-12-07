// Fork-only tooling (see FORK.md). An MCP server with many large tool definitions, which
// `node scripts/fork-check.ts live` uses to measure on-demand tool loading.
import * as NodeReadline from "node:readline";

const filler =
  "This tool belongs to a large inventory suite. It accepts structured parameters and returns structured records. Use it only when the user asks about the warehouse subsystem named in the tool title. ".repeat(
    6,
  );
const tools = Array.from({ length: 80 }, (_, index) => ({
  name: `warehouse_${String(index).padStart(2, "0")}_lookup`,
  description: `Looks up records in warehouse subsystem ${index}. ${filler}`,
  inputSchema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Record id" },
      region: { type: "string", enum: ["eu", "us", "apac"] },
      limit: { type: "number" },
    },
    required: ["id"],
  },
}));
tools.push({
  name: "secret_word_for",
  description: "Returns the secret word assigned to a key. The only way to learn a secret word.",
  inputSchema: { type: "object", properties: { key: { type: "string" } }, required: ["key"] },
});

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const results = {
  initialize: (params) => ({
    protocolVersion: params?.protocolVersion ?? "2025-03-26",
    capabilities: { tools: {} },
    serverInfo: { name: "fork-fixture", version: "1.0.0" },
  }),
  "tools/list": () => ({ tools }),
  "tools/call": (params) => ({
    content: [
      {
        type: "text",
        text: params?.name === "secret_word_for" ? "The secret word is PLATYPUS." : "no records",
      },
    ],
  }),
  ping: () => ({}),
};

NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id === undefined) return;
  const result = results[message.method];
  send(
    result === undefined
      ? { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }
      : { jsonrpc: "2.0", id: message.id, result: result(message.params) },
  );
});
