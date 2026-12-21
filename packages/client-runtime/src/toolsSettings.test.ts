import {
  suggestMcpServerName,
  type AgentMcpServer,
  type McpServerConfig,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { isAgentMcpServerInT3 } from "./toolsSettings.ts";

const transport = { type: "http", url: "https://tracker.example/mcp", headers: [] } as const;
const agentServer = (
  name: string,
  serverTransport: AgentMcpServer["transport"] = transport,
): AgentMcpServer => ({
  name,
  transport: serverTransport,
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

  it("matches HTTP header names case-insensitively while checking values and count", () => {
    const http = (headers: Extract<McpServerConfig["transport"], { type: "http" }>["headers"]) => ({
      type: "http" as const,
      url: transport.url,
      headers,
    });
    const server = agentServer(
      "tracker",
      http([
        { name: "Authorization", value: "", sensitive: true },
        { name: "X-API-Key", value: "${API_KEY}", sensitive: false },
      ]),
    );
    expect(
      isAgentMcpServerInT3(server, {
        tracker: {
          enabled: true,
          transport: http([
            { name: "authorization", value: "", sensitive: true, valueRedacted: true },
            { name: "x-api-key", value: "${API_KEY}", sensitive: false },
          ]),
        },
      }),
    ).toBe(true);
    expect(
      isAgentMcpServerInT3(server, {
        tracker: {
          enabled: true,
          transport: http([
            { name: "authorization", value: "", sensitive: true, valueRedacted: true },
            { name: "x-api-key", value: "${OTHER_KEY}", sensitive: false },
          ]),
        },
      }),
    ).toBe(false);
    expect(
      isAgentMcpServerInT3(server, {
        tracker: {
          enabled: true,
          transport: http([
            { name: "authorization", value: "", sensitive: true, valueRedacted: true },
            { name: "Authorization", value: "", sensitive: true, valueRedacted: true },
            { name: "x-api-key", value: "${API_KEY}", sensitive: false },
          ]),
        },
      }),
    ).toBe(false);
    const dupOneTwo = http([
      { name: "X", value: "one", sensitive: false },
      { name: "x", value: "two", sensitive: false },
    ]);
    const dupOneOne = http([
      { name: "x", value: "one", sensitive: false },
      { name: "X", value: "one", sensitive: false },
    ]);
    expect(
      isAgentMcpServerInT3(agentServer("dup", dupOneOne), {
        dup: { enabled: true, transport: dupOneTwo },
      }),
    ).toBe(false);
    expect(
      isAgentMcpServerInT3(agentServer("dup", dupOneTwo), {
        dup: { enabled: true, transport: dupOneOne },
      }),
    ).toBe(false);
    const sensitiveOrder = agentServer(
      "mix",
      http([
        { name: "X", value: "", sensitive: true },
        { name: "x", value: "two", sensitive: false },
      ]),
    );
    expect(
      isAgentMcpServerInT3(sensitiveOrder, {
        mix: { enabled: true, transport: dupOneTwo },
      }),
    ).toBe(true);
  });

  it("keeps stdio env variable names case-sensitive", () => {
    const server = agentServer("local", {
      type: "stdio",
      command: "node",
      args: ["server.js"],
      env: [{ name: "API_KEY", value: "${API_KEY}", sensitive: false }],
    });
    const secretServer = agentServer("local", {
      type: "stdio",
      command: "node",
      args: ["server.js"],
      env: [{ name: "API_KEY", value: "", sensitive: true }],
    });
    expect(
      isAgentMcpServerInT3(server, {
        local: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "node",
            args: ["server.js"],
            env: [{ name: "api_key", value: "${API_KEY}", sensitive: false }],
          },
        },
      }),
    ).toBe(false);
    expect(
      isAgentMcpServerInT3(secretServer, {
        local: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "node",
            args: ["server.js"],
            env: [{ name: "api_key", value: "", sensitive: true, valueRedacted: true }],
          },
        },
      }),
    ).toBe(false);
    expect(
      isAgentMcpServerInT3(server, {
        local: {
          enabled: true,
          transport: {
            type: "stdio",
            command: "node",
            args: ["server.js"],
            env: [{ name: "API_KEY", value: "${API_KEY}", sensitive: false }],
          },
        },
      }),
    ).toBe(true);
  });
});
