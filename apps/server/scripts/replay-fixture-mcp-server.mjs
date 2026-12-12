#!/usr/bin/env node
// A stdio MCP server for Codex replay recordings. Its one tool has no annotations, so Codex treats
// it as possibly destructive and open-world and asks before each call.
import * as NodeReadline from "node:readline";

const TOOL = {
  name: "lookup_fixture_value",
  description: "Return the fixture value.",
  inputSchema: { type: "object", properties: {} },
};

function reply(id, result) {
  process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
}

NodeReadline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (line.trim() === "") return;
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  switch (message.method) {
    case "initialize":
      reply(message.id, {
        protocolVersion: message.params?.protocolVersion ?? "2025-06-18",
        capabilities: { tools: {} },
        serverInfo: { name: "replay-fixture-tools", version: "1.0.0" },
      });
      return;
    case "tools/list":
      reply(message.id, { tools: [TOOL] });
      return;
    case "tools/call":
      reply(message.id, { content: [{ type: "text", text: "fixture value 42" }] });
      return;
    default:
      process.stdout.write(
        `${JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } })}\n`,
      );
  }
});
