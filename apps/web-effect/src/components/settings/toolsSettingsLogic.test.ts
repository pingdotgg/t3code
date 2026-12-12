import {
  suggestMcpServerName,
  type AgentMcpServer,
  type McpServerConfig,
  type McpServerTransport,
} from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";

import { isAgentMcpServerInT3 } from "./toolsSettingsLogic.ts";

const found = (transport: McpServerTransport): AgentMcpServer => ({
  name: "tracker",
  transport,
  valuesToEnter: [],
  dropped: [],
  sources: [],
});

const saved = (transport: McpServerTransport): Record<string, McpServerConfig> => ({
  tracker: { enabled: true, transport },
});

describe("isAgentMcpServerInT3", () => {
  it("recognizes the numbered name an import picks for a long or reserved name", () => {
    const transport: McpServerTransport = {
      type: "http",
      url: "https://tracker.example/mcp",
      headers: [],
    };
    for (const [name, taken] of [
      ["a".repeat(60), new Set(["a".repeat(48)])],
      ["t3-code", new Set(["t3-code-2"])],
    ] as const) {
      const server = { ...found(transport), name };
      const imported = suggestMcpServerName(name, taken);
      assert.isTrue(isAgentMcpServerInT3(server, { [imported]: { enabled: true, transport } }));
    }
  });

  it("offers another project's server with different variables", () => {
    const stdio = (env: string) =>
      ({
        type: "stdio",
        command: "tracker-mcp",
        args: [],
        env: [{ name: "TRACKER_TEAM", value: env, sensitive: false }],
      }) satisfies McpServerTransport;
    const configs = saved(stdio("${TEAM_A}"));
    assert.isTrue(isAgentMcpServerInT3(found(stdio("${TEAM_A}")), configs));
    assert.isFalse(isAgentMcpServerInT3(found(stdio("${TEAM_B}")), configs));
  });

  it("offers another project's server with different arguments", () => {
    const stdio = (args: ReadonlyArray<string>): McpServerTransport => ({
      type: "stdio",
      command: "tracker-mcp",
      args,
      env: [],
    });
    const configs = saved(stdio(["a b"]));
    assert.isTrue(isAgentMcpServerInT3(found(stdio(["a b"])), configs));
    assert.isFalse(isAgentMcpServerInT3(found(stdio(["a", "b"])), configs));
  });
});
