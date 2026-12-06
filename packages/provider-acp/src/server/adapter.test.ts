import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, McpServerName, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

import { acpMcpContext, acpUnnamedTextEndsInsideCode } from "./adapter.ts";

describe("acpMcpContext", () => {
  it("reaches gateway-routed servers over the stdio bridge when the agent takes no HTTP", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("fx"),
        endpoint,
        authorizationHeader: "Bearer session",
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: McpServerName.make("notes"),
              transport: {
                type: "http",
                url: `${endpoint}/up/notes`,
                headers: [{ name: "Authorization", value: "Bearer session", sensitive: true }],
              },
            },
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/t3", entrypoint: undefined },
      true,
      undefined,
      undefined,
    );
    const bridged = context.servers.find((server) => server.name === "notes");
    expect(bridged).toMatchObject({
      command: "/usr/bin/t3",
      env: expect.arrayContaining([
        { name: "T3_ACP_MCP_ENDPOINT", value: `${endpoint}/up/notes` },
        { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer session" },
      ]),
    });
    // An agent that takes HTTP gets the gateway address directly.
    expect(context.httpServers.find((server) => server.name === "notes")).toMatchObject({
      type: "http",
      url: `${endpoint}/up/notes`,
    });
  });

  it("wraps stdio, direct HTTP, and gateway-routed user servers behind deferred proxy for proxy mode", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const context = acpMcpContext(
      {
        environmentId: EnvironmentId.make("environment"),
        threadId: ThreadId.make("thread"),
        providerSessionId: "session",
        providerInstanceId: ProviderInstanceId.make("antigravity"),
        endpoint,
        authorizationHeader: "Bearer t3-session-secret",
        browserToolsAvailable: false,
        tools: {
          servers: [
            {
              name: McpServerName.make("cua-driver"),
              transport: {
                type: "stdio",
                command: "cua-driver",
                args: ["mcp", "--embedded"],
                env: [{ name: "CUA_TOKEN", value: "cua-secret", sensitive: true }],
              },
            },
            {
              name: McpServerName.make("rize"),
              transport: {
                type: "http",
                url: "https://mcp.rize.io/mcp",
                headers: [{ name: "X-Api-Key", value: "rize-secret", sensitive: true }],
              },
            },
            {
              name: McpServerName.make("linear"),
              transport: {
                type: "http",
                url: `${endpoint}/up/linear`,
                headers: [
                  { name: "Authorization", value: "Bearer t3-session-secret", sensitive: true },
                ],
              },
            },
          ],
          disabledSkills: [],
          fingerprint: "",
        },
      },
      { command: "/usr/bin/t3", entrypoint: undefined },
      true,
      "proxy",
      undefined,
      (_server, command) => `/usr/local/bin/${command}`,
    );

    for (const list of [context.servers, context.acpServers, context.httpServers]) {
      const cua = list.find((server) => server.name === "cua-driver");
      expect(cua).toMatchObject({
        name: "cua-driver",
        command: "/usr/bin/t3",
        args: ["acp-mcp-bridge"],
        env: [
          { name: "ELECTRON_RUN_AS_NODE", value: "1" },
          { name: "T3_ACP_MCP_PROXY_SERVER", value: "cua-driver" },
          { name: "T3_ACP_MCP_PROXY_COMMAND", value: "/usr/local/bin/cua-driver" },
          { name: "T3_ACP_MCP_PROXY_ARGS", value: JSON.stringify(["mcp", "--embedded"]) },
          { name: "T3_ACP_MCP_PROXY_ENV", value: JSON.stringify({ CUA_TOKEN: "cua-secret" }) },
        ],
      });

      const rize = list.find((server) => server.name === "rize");
      expect(rize).toMatchObject({
        name: "rize",
        command: "/usr/bin/t3",
        args: ["acp-mcp-bridge"],
        env: [
          { name: "ELECTRON_RUN_AS_NODE", value: "1" },
          { name: "T3_ACP_MCP_PROXY_SERVER", value: "rize" },
          { name: "T3_ACP_MCP_PROXY_ENDPOINT", value: "https://mcp.rize.io/mcp" },
          {
            name: "T3_ACP_MCP_PROXY_HEADERS",
            value: JSON.stringify({ "X-Api-Key": "rize-secret" }),
          },
        ],
      });
      // Direct user HTTP server must never receive T3's own session bearer.
      expect(JSON.stringify(rize)).not.toContain("t3-session-secret");

      const linear = list.find((server) => server.name === "linear");
      expect(linear).toMatchObject({
        name: "linear",
        command: "/usr/bin/t3",
        args: ["acp-mcp-bridge"],
        env: [
          { name: "ELECTRON_RUN_AS_NODE", value: "1" },
          { name: "T3_ACP_MCP_PROXY_SERVER", value: "linear" },
          { name: "T3_ACP_MCP_PROXY_ENDPOINT", value: `${endpoint}/up/linear` },
          {
            name: "T3_ACP_MCP_PROXY_HEADERS",
            value: JSON.stringify({ Authorization: "Bearer t3-session-secret" }),
          },
        ],
      });
    }
  });
});

describe("acpUnnamedTextEndsInsideCode", () => {
  it("treats closed code and plain text as safe to split", () => {
    expect(acpUnnamedTextEndsInsideCode("Let me check `config.json`.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Use \\`escaped\\` ticks.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho ok\n```\n")).toBe(
      false,
    );
    expect(acpUnnamedTextEndsInsideCode("I'll search **/*.ts for usages.")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("Checking")).toBe(false);
    expect(acpUnnamedTextEndsInsideCode("")).toBe(false);
  });
});
