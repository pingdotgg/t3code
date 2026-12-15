import {
  suggestMcpServerName,
  type AgentMcpServer,
  type McpGatewayServer,
  type McpServerConfig,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { isAgentMcpServerInT3, projectMcpServerRow } from "./toolsSettings.logic";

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

describe("projectMcpServerRow", () => {
  const headers = [{ name: "Authorization", value: "Bearer token", sensitive: true }];
  const config: McpServerConfig = { enabled: true, transport: { ...transport, headers } };
  const server: McpGatewayServer = {
    name: "tracker",
    summary: transport.url,
    signIn: "no-sign-in",
  };
  const off: McpGatewayServer = { ...server, signIn: "signed-out", unavailable: "turned-off" };
  const kindOf = (...args: Parameters<typeof projectMcpServerRow>) => {
    const { note, source } = projectMcpServerRow(...args);
    return [note?.kind ?? null, source];
  };

  it("keeps how an inherited server authenticates", () => {
    expect(kindOf(server, config, [undefined], true)).toEqual(["headers", "environment"]);
    expect(kindOf(server, { enabled: true, transport }, [undefined, undefined], true)).toEqual([
      "no-sign-in",
      "environment",
    ]);
  });

  it("shows the project's switch over the environment's", () => {
    expect(kindOf(off, { ...config, enabled: false }, [{ enabled: true }], true)).toEqual([
      "project-on",
      "project",
    ]);
    expect(kindOf(server, config, [{ enabled: false }], true)).toEqual(["turned-off", "project"]);
    expect(
      kindOf(
        { ...off, signIn: "no-sign-in" },
        { ...config, enabled: false },
        [{ enabled: true }],
        true,
      ),
    ).toEqual(["headers", "project"]);
  });

  it("marks checkouts that disagree as mixed", () => {
    expect(kindOf(server, config, [{ enabled: false }, undefined], true)).toEqual([
      "mixed",
      "mixed",
    ]);
  });

  it("drops the environment's sign-in for a replaced address", () => {
    const url = "https://staging.example/mcp";
    const row = projectMcpServerRow(
      { ...server, signIn: "signed-in", icon: "data:image/png;base64,AA==" },
      config,
      [{ enabled: true, transport: { ...transport, url } }],
      true,
    );
    expect(row).toEqual({
      server: { name: "tracker", summary: url, signIn: "no-sign-in" },
      note: null,
      source: "project",
      environmentTransport: false,
      command: false,
    });
  });
});
