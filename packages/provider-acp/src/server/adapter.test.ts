import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, McpServerName, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

import type { McpProviderSessionConfig } from "@t3tools/provider-core/server/mcpSession";

import { acpMcpContext, acpUnnamedTextEndsInsideCode } from "./adapter.ts";

describe("acpMcpContext", () => {
  const endpoint = "http://127.0.0.1:3773/mcp";
  const session: McpProviderSessionConfig = {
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
  };

  it("reaches gateway-routed servers over the stdio bridge when the agent takes no HTTP", () => {
    const context = acpMcpContext(
      session,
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

  it("bridges every stdio server through the host's light relay when it has one", () => {
    const stdioBridge = { command: "/usr/bin/perl", args: ["-e", "relay", "/tmp/s"] };
    const context = acpMcpContext(
      { ...session, stdioBridge },
      { command: "/usr/bin/t3", entrypoint: undefined },
      true,
      undefined,
      undefined,
    );
    for (const name of ["t3-code", "notes"]) {
      const server = context.servers.find((entry) => entry.name === name);
      expect(server).toMatchObject(stdioBridge);
      expect(server && "env" in server ? server.env : []).not.toContainEqual(
        expect.objectContaining({ name: "ELECTRON_RUN_AS_NODE" }),
      );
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
