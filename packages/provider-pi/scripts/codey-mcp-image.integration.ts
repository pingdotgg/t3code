import * as NodeAssert from "node:assert/strict";
import * as NodeEvents from "node:events";
import * as NodeHttp from "node:http";
import { withCodeyMcpFixture } from "./codey-mcp-fixture.ts";

const [binary] = process.argv.slice(2);
NodeAssert.ok(binary, "Usage: test:native-codey-mcp-image /absolute/path/to/codey");

const tool = "fixture_image";
const toolId = `mcp__t3-code__${tool}`;
const png =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgWPAfAAJDAaDaYUceAAAAAElFTkSuQmCC";
const mimeType = "image/png";
const token = "Bearer synthetic-mcp-token";
const mcp = NodeHttp.createServer(async (req, res) => {
  if (req.url !== "/mcp" || req.headers.authorization !== token) {
    res.writeHead(403).end();
    return;
  }
  const { id, method, params } = JSON.parse(
    Buffer.concat(await Array.fromAsync(req)).toString(),
  ) as {
    id?: number;
    method: string;
    params?: { name?: string };
  };
  if (id === undefined) {
    res.writeHead(202).end();
    return;
  }
  const result =
    method === "initialize"
      ? {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "fixture", version: "1" },
        }
      : method === "tools/list"
        ? {
            tools: [
              {
                name: tool,
                description: "Returns a fixture PNG.",
                inputSchema: { type: "object" },
              },
            ],
          }
        : method === "tools/call" && params?.name === tool
          ? { content: [{ type: "image", data: png, mimeType }] }
          : undefined;
  res.writeHead(200, { "content-type": "application/json" }).end(
    JSON.stringify({
      jsonrpc: "2.0",
      id,
      ...(result === undefined
        ? { error: { code: -32601, message: "Method not found" } }
        : { result }),
    }),
  );
});

try {
  mcp.listen(0, "127.0.0.1");
  await NodeEvents.once(mcp, "listening");
  const address = mcp.address();
  NodeAssert.ok(address && typeof address !== "string");
  await withCodeyMcpFixture(
    {
      binary,
      endpoint: `http://127.0.0.1:${address.port}/mcp`,
      authorizationHeader: token,
    },
    async (run) => {
      await run([
        [
          () => ({ tool: "tool_search", input: { query: tool, limit: 1 } }),
          () => ({ tool: toolId, input: {} }),
          (request) => {
            const result = request.messages.at(-1)?.content[0];
            NodeAssert.ok(
              result && !result.is_error && Array.isArray(result.content),
              "Expected a multimodal tool result",
            );
            NodeAssert.deepEqual(
              result.content.find(
                (part) =>
                  part && typeof part === "object" && "type" in part && part.type === "image",
              ),
              { type: "image", source: { type: "base64", media_type: mimeType, data: png } },
              "Expected the fixture PNG bytes in the image-capable model's tool result",
            );
          },
        ],
      ]);
    },
  );
} finally {
  mcp.closeAllConnections();
  mcp.close();
}
