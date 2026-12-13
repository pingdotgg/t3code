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
  const unreachable = { name: "tracker", summary: transport.url, signIn: "unreachable" } as const;
  const withHeaders: McpServerConfig = {
    enabled: true,
    transport: { ...transport, headers: [{ name: "x-api-key", value: "k", sensitive: true }] },
  };

  it("tells a sign-in server that didn't answer from a server that didn't", () => {
    expect(mcpServerNote(unreachable, saved)?.kind).toBe("unreachable");
    expect(mcpServerNote({ ...unreachable, signInServerUnreachable: true }, withHeaders)).toEqual({
      kind: "sign-in-server-unreachable",
      tone: "error",
    });
  });
});
