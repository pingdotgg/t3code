import { describe, expect, it } from "vite-plus/test";

import { relayEndpoint } from "./AcpMcpRelay.ts";

describe("relayEndpoint", () => {
  const base = "http://127.0.0.1:3773/mcp";

  it("relays only to this server's own MCP routes", () => {
    expect(relayEndpoint(base, base)).toBe(base);
    expect(relayEndpoint(base, `${base}/up/linear`)).toBe(`${base}/up/linear`);
    for (const requested of [
      "http://127.0.0.1:3773/api/orchestration",
      "http://127.0.0.1:3773/mcp/up/../../api",
      "http://127.0.0.1:3774/mcp",
      "http://169.254.169.254/mcp",
      `${base}x`,
      "not a url",
    ]) {
      expect(relayEndpoint(base, requested)).toBeUndefined();
    }
  });
});
