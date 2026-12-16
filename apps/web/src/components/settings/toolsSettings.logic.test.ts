import {
  suggestMcpServerName,
  type AgentMcpServer,
  type McpServerConfig,
  type McpServerTransport,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { groupAgentMcpServers, isAgentMcpServerInT3 } from "./toolsSettings.logic";

const transport = { type: "http", url: "https://tracker.example/mcp", headers: [] } as const;
const agentServer = (
  name: string,
  serverTransport: McpServerTransport | null = transport,
): AgentMcpServer => ({
  name,
  ...(serverTransport === null ? { unsupported: "sse" } : { transport: serverTransport }),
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

describe("groupAgentMcpServers", () => {
  const npx: McpServerTransport = {
    type: "stdio",
    command: "npx",
    args: ["-y", "some-server"],
    env: [],
  };

  it("orders names by what T3 can add, then holds, then can't run, and keeps variants under their name", () => {
    const configs: Readonly<Record<string, McpServerConfig>> = { alpha: saved, beta: saved };
    const groups = groupAgentMcpServers(
      [
        agentServer("gran", null),
        agentServer("beta"),
        agentServer("alpha"),
        agentServer("alpha", npx),
        agentServer("zeta"),
      ],
      configs,
    );
    expect(
      groups.map((group) => group.map((server) => [server.name, server.transport?.type])),
    ).toEqual([
      [
        ["alpha", "stdio"],
        ["alpha", "http"],
      ],
      [["zeta", "http"]],
      [["beta", "http"]],
      [["gran", undefined]],
    ]);
  });

  it("groups one name's different ways together and leaves a single way alone", () => {
    const remote: McpServerTransport = {
      type: "http",
      url: "https://mcp.context7.com/mcp",
      headers: [],
    };
    const groups = groupAgentMcpServers(
      [
        agentServer("context7", npx),
        agentServer("browser", remote),
        agentServer("context7", remote),
      ],
      {},
    );
    expect(
      groups.map((group) => group.map(({ name, transport }) => [name, transport?.type])),
    ).toEqual([
      [["browser", "http"]],
      [
        ["context7", "stdio"],
        ["context7", "http"],
      ],
    ]);
  });
});
