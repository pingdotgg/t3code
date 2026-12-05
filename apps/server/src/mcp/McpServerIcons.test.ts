import { assert, it } from "@effect/vitest";

import { advertisedIcon, faviconCandidates } from "./McpServerIcons.ts";

it("reads the icon an initialize answer advertises, as JSON or an SSE event", () => {
  const answer = {
    jsonrpc: "2.0",
    id: 1,
    result: { serverInfo: { name: "notes", icons: [{ src: "/icon.png", sizes: ["48x48"] }] } },
  };
  assert.strictEqual(advertisedIcon(JSON.stringify(answer)), "/icon.png");
  assert.strictEqual(
    advertisedIcon(`event: message\ndata: ${JSON.stringify(answer)}\n\n`),
    "/icon.png",
  );
  assert.isUndefined(advertisedIcon(JSON.stringify({ jsonrpc: "2.0", id: 1, result: {} })));
});

it("looks for a favicon on the server's host, then its parent domain", () => {
  assert.deepStrictEqual(faviconCandidates(new URL("https://mcp.axiom.co/mcp")), [
    "https://mcp.axiom.co/favicon.ico",
    "https://axiom.co/favicon.ico",
  ]);
});
