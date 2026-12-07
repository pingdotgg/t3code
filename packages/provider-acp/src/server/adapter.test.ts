import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, McpServerName, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

import { acpMcpContext, acpUnnamedTextEndsInsideCode } from "./adapter.ts";
import { withForkMeta } from "./AcpSessionRuntime.ts";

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
});

describe("the thread's skill switches", () => {
  const session = (disabledSkills?: ReadonlyArray<string>) => ({
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
    providerSessionId: "session",
    providerInstanceId: ProviderInstanceId.make("context-agent"),
    endpoint: "http://127.0.0.1:3773/mcp",
    authorizationHeader: "Bearer session",
    browserToolsAvailable: false,
    ...(disabledSkills === undefined
      ? {}
      : { tools: { servers: [], disabledSkills, fingerprint: "" } }),
  });
  const contextOf = (config: ReturnType<typeof session> | undefined) =>
    acpMcpContext(
      config,
      { command: "/usr/bin/t3", entrypoint: undefined },
      true,
      undefined,
      undefined,
    );

  it("carries the skills turned off for the thread, and none when T3 resolved no tools", () => {
    expect(contextOf(session(["deploy"])).disabledSkills).toEqual(["deploy"]);
    expect(contextOf(session()).disabledSkills).toEqual([]);
    // Without a thread there is nothing to say, so the agent keeps what it has.
    expect(contextOf(undefined).disabledSkills).toBeUndefined();
  });

  it("a fork keeps the session's own meta and adds its own within each namespace", () => {
    expect(
      withForkMeta(
        { "context-agent": { permissionMode: "ask", disabledSkills: ["deploy"] }, other: 1 },
        { "context-agent": { throughMessageId: "message-1" } },
      ),
    ).toEqual({
      "context-agent": {
        permissionMode: "ask",
        disabledSkills: ["deploy"],
        throughMessageId: "message-1",
      },
      other: 1,
    });
    expect(withForkMeta(undefined, { kiro: { turn: "t" } })).toEqual({ kiro: { turn: "t" } });
    expect(withForkMeta({ kiro: "old" }, { kiro: { turn: "t" } })).toEqual({ kiro: { turn: "t" } });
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
