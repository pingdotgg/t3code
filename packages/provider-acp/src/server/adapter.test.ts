import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, McpServerName, ProviderInstanceId, ThreadId } from "@t3tools/contracts";

import {
  acpMcpContext,
  acpPostSettleContinuationOfferEvidence,
  acpPostSettleWakeEvidence,
  acpUnnamedTextEndsInsideCode,
} from "./adapter.ts";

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

describe("acpUnnamedTextEndsInsideCode", () => {
  it("detects text ending inside an unclosed inline code span or code fence", () => {
    expect(
      acpUnnamedTextEndsInsideCode("Permissions (config `umask 027` app `0750` & keyring `0"),
    ).toBe(true);
    expect(acpUnnamedTextEndsInsideCode("Use ``git status`` and ``npm test")).toBe(true);
    expect(acpUnnamedTextEndsInsideCode("Look at `foo.")).toBe(true);
    expect(acpUnnamedTextEndsInsideCode("Here is the script:\n```bash\necho 'done.'\n")).toBe(true);
    expect(acpUnnamedTextEndsInsideCode("~~~\nls\n")).toBe(true);
  });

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

describe("acpPostSettleWakeEvidence", () => {
  it("excludes forwarded child-session tool calls while preserving root tool wake evidence", () => {
    const flavor = {
      isChildSessionToolCall: (toolCallId: string, rootSessionId: string) =>
        toolCallId.startsWith("child-1:") && rootSessionId !== "child-1",
    };
    const childTool = {
      sessionId: "root-1",
      update: {
        sessionUpdate: "tool_call" as const,
        toolCallId: "child-1:call_edit",
        title: "Edit helper.sh",
        kind: "edit" as const,
        status: "completed" as const,
      },
    };
    const rootTool = {
      sessionId: "root-1",
      update: {
        sessionUpdate: "tool_call" as const,
        toolCallId: "root_call_1",
        title: "Edit helper.sh",
        kind: "edit" as const,
        status: "completed" as const,
      },
    };

    expect(acpPostSettleWakeEvidence(childTool, flavor)).toBe(false);
    expect(acpPostSettleContinuationOfferEvidence(childTool, flavor)).toBe(false);
    expect(acpPostSettleWakeEvidence(rootTool, flavor)).toBe(true);
    expect(acpPostSettleContinuationOfferEvidence(rootTool, flavor)).toBe(true);
  });
});
