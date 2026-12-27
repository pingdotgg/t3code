import { describe, expect, it } from "vite-plus/test";

import { McpServerName } from "@t3tools/contracts/agentTools";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";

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
  it("passes non-blank Windows SystemRoot only to T3-generated stdio bridges", () => {
    const endpoint = "http://127.0.0.1:3773/mcp";
    const build = (platform: NodeJS.Platform, environment: NodeJS.ProcessEnv) =>
      acpMcpContext(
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
              {
                name: McpServerName.make("local"),
                transport: {
                  type: "stdio",
                  command: "C:\\tools\\local-mcp.exe",
                  args: ["--stdio"],
                  env: [{ name: "CUSTOM_FLAG", value: "1", sensitive: false }],
                },
              },
            ],
            disabledSkills: [],
            fingerprint: "",
          },
        },
        { command: "C:\\Program Files\\T3\\T3.exe", entrypoint: undefined },
        true,
        undefined,
        undefined,
        undefined,
        { platform, environment },
      );

    const winContext = build("win32", { SYSTEMROOT: "C:\\Windows" });
    expect(winContext.servers.find((server) => server.name === "t3-code")).toMatchObject({
      env: expect.arrayContaining([{ name: "SystemRoot", value: "C:\\Windows" }]),
    });
    expect(winContext.servers.find((server) => server.name === "notes")).toMatchObject({
      env: expect.arrayContaining([{ name: "SystemRoot", value: "C:\\Windows" }]),
    });
    expect(winContext.servers.find((server) => server.name === "local")).toMatchObject({
      env: [{ name: "CUSTOM_FLAG", value: "1" }],
    });

    for (const context of [
      build("linux", { SystemRoot: "C:\\Windows" }),
      build("win32", {}),
      build("win32", { SystemRoot: "   " }),
    ]) {
      for (const name of ["t3-code", "notes"]) {
        const server = context.servers.find((candidate) => candidate.name === name);
        const env = server && "env" in server ? server.env : [];
        expect(env).not.toEqual(
          expect.arrayContaining([expect.objectContaining({ name: "SystemRoot" })]),
        );
      }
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
