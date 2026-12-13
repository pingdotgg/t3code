import {
  suggestMcpServerName,
  type AgentMcpServer,
  type McpServerConfig,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { isAgentMcpServerInT3, mcpServerNote } from "./toolsSettings.logic";

const transport = { type: "http", url: "https://tracker.example/mcp", headers: [] } as const;
const agentServer = (name: string): AgentMcpServer => ({
  name,
  transport,
  valuesToEnter: [],
  dropped: [],
  sources: [],
});
const saved: McpServerConfig = { enabled: true, transport };

describe("isAgentMcpServerInT3", () => {
  it("recognizes the numbered name an import picks for a long or reserved name", () => {
    for (const [name, taken] of [
      ["a".repeat(60), new Set(["a".repeat(48)])],
      ["t3-code", new Set(["t3-code-2"])],
    ] as const) {
      const server = agentServer(name);
      const imported = suggestMcpServerName(name, taken);
      expect(isAgentMcpServerInT3(server, { [imported]: saved })).toBe(true);
      expect(
        isAgentMcpServerInT3(server, {
          [imported]: { ...saved, transport: { ...transport, url: "https://other.example/mcp" } },
        }),
      ).toBe(false);
    }
  });
});

describe("mcpServerNote", () => {
  it("says which sign-in check failed, even for a server that uses headers", () => {
    const withHeaders: McpServerConfig = {
      enabled: true,
      transport: { ...transport, headers: [{ name: "X-Key", value: "v", sensitive: false }] },
    };
    const server = { name: "bc", summary: transport.url, signIn: "unreachable" } as const;
    expect(
      mcpServerNote({ ...server, signInCheckFailed: "authorization-server" }, withHeaders)?.kind,
    ).toBe("authorization-server-check-failed");
    expect(mcpServerNote({ ...server, signInCheckFailed: "resource" }, withHeaders)?.kind).toBe(
      "resource-check-failed",
    );
    expect(mcpServerNote(server, withHeaders)?.kind).toBe("unreachable");
  });
});
