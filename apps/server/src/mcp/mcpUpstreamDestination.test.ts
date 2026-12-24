import { expect, it } from "vite-plus/test";

import { parseCredentialDestination } from "./mcpUpstreamDestination.ts";

it.each([
  ["https://mcp.example/mcp", true],
  ["http://127.0.0.2:4000/mcp", true],
  ["http://[::1]:4000/mcp", true],
  ["http://[::ffff:127.0.0.1]:4000/mcp", true],
  ["http://app.localhost:4000/mcp", true],
  ["http://[::ffff:192.168.1.1]:4000/mcp", false],
  ["http://plain.example/mcp", false],
  ["http://127.0.0.1e0:4000/mcp", false],
  ["http://localhost.example/mcp", false],
  ["https://user:secret@mcp.example/mcp", false],
])("credential destination %s: %s", (url, allowed) => {
  expect(parseCredentialDestination(url) !== undefined).toBe(allowed);
});
