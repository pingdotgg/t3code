// @effect-diagnostics nodeBuiltinImport:off -- Exercises the shipped Pi extension inside Node VM.
import * as NodeCrypto from "node:crypto";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeVM from "node:vm";

import { assert, describe, it } from "@effect/vitest";
import { EnvironmentId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { chatModeInstructions } from "@t3tools/provider-core/server/fork/chatModePrompt";

import { PI_T3_MCP_EXTENSION_SOURCE, T3_PI_CHAT_MODE_ENV } from "../mcpExtensionSource.ts";
import { buildPiRpcLaunch } from "../mcpInjection.ts";

const mcpSession = {
  environmentId: EnvironmentId.make("environment-pi-chat-mode"),
  threadId: ThreadId.make("thread-pi-chat-mode"),
  providerSessionId: "mcp-session-pi-chat",
  providerInstanceId: ProviderInstanceId.make("pi"),
  endpoint: "http://127.0.0.1:43123/mcp",
  authorizationHeader: "Bearer secret-pi-token",
  browserToolsAvailable: false,
};

async function loadPiChatBridge(options: {
  readonly chatModeEnv?: string | undefined;
  readonly modern?: boolean;
}) {
  const handlers = new Map<
    string,
    (
      event: {
        systemPrompt: string;
        systemPromptOptions?: {
          sections?: Record<string, string> | null;
          forceSystemPrompt?: string;
        };
      },
      ctx: { ui: { notify: (message: string, severity: string) => void } },
    ) => Promise<{ systemPrompt: string } | undefined> | { systemPrompt: string } | undefined
  >();
  const tools: Array<{ readonly name: string; readonly exposure?: string }> = [];
  let activeTools = ["read"];
  const catalog = [
    { name: "orchestrator_capabilities", description: "Discover models." },
    { name: "chat_reply", description: "Send a chat reply." },
    { name: "chat_reply_edit", description: "Edit a chat reply." },
    { name: "preview_snapshot", description: "Inspect browser." },
  ].map((tool) => ({ ...tool, inputSchema: { type: "object", properties: {} } }));

  const source = NodeModule.stripTypeScriptTypes(
    PI_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
      "export default async function",
      "async function",
    ),
  );
  await NodeVM.runInNewContext(`${source}\nt3McpExtension(pi)`, {
    process: {
      env: {
        T3_MCP_URL: "http://fixture.invalid/mcp",
        T3_MCP_BEARER_TOKEN: "fixture-token",
        T3_PI_MCP_EXTENSION_PATH: "/fixture/pi-t3-extension.ts",
        ...(options.chatModeEnv === undefined
          ? {}
          : { [T3_PI_CHAT_MODE_ENV]: options.chatModeEnv }),
      },
    },
    AbortSignal,
    NodeCrypto,
    NodePath,
    Type: { Unsafe: (schema: unknown) => schema },
    fetch: async (_url: string, transport: { body: string }) => {
      const request = JSON.parse(transport.body) as { id: number; method: string };
      const result = request.method === "tools/list" ? { tools: catalog } : {};
      return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }), {
        headers: { "content-type": "application/json" },
      });
    },
    pi: {
      on: (name: string, handler: never) => handlers.set(name, handler),
      registerCommand: () => {},
      registerTool: (tool: { readonly name: string; readonly exposure?: string }) => {
        const index = tools.findIndex((current) => current.name === tool.name);
        if (index === -1) tools.push(tool);
        else tools[index] = tool;
      },
      getActiveTools: () => activeTools,
      setActiveTools: (names: string[]) => {
        activeTools = names;
      },
      getAllTools: () => [
        ...tools.map((tool) => ({
          name: tool.name,
          sourceInfo: { path: "/fixture/pi-t3-extension.ts" },
        })),
        { name: "tool_search", sourceInfo: { path: "builtin:tool-search" } },
      ],
      ...(options.modern ? { registerMcpServer: () => {}, unregisterMcpServer: () => {} } : {}),
    },
  });
  return { handlers, tools };
}

describe("Pi Chat Mode launch env and extension instructions", () => {
  it("sets T3_PI_CHAT_MODE only when chatMode is true and strips inherited env otherwise", () => {
    const chatLaunch = buildPiRpcLaunch({
      launchArgs: [],
      environment: { PATH: "/usr/bin" },
      mcpSession,
      extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
      runtimeMode: "full-access",
      chatMode: true,
    });
    assert.equal(chatLaunch.env[T3_PI_CHAT_MODE_ENV], "1");

    const classicFalseLaunch = buildPiRpcLaunch({
      launchArgs: [],
      environment: { PATH: "/usr/bin", [T3_PI_CHAT_MODE_ENV]: "1" },
      mcpSession,
      extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
      runtimeMode: "full-access",
      chatMode: false,
    });
    assert.isUndefined(classicFalseLaunch.env[T3_PI_CHAT_MODE_ENV]);

    const classicUnsetLaunch = buildPiRpcLaunch({
      launchArgs: [],
      environment: { PATH: "/usr/bin", [T3_PI_CHAT_MODE_ENV]: "1" },
      mcpSession,
      extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
      runtimeMode: "full-access",
    });
    assert.isUndefined(classicUnsetLaunch.env[T3_PI_CHAT_MODE_ENV]);

    const disabledExtensionLaunch = buildPiRpcLaunch({
      launchArgs: [],
      environment: { [T3_PI_CHAT_MODE_ENV]: "1" },
      mcpSession,
      extensionPath: "/tmp/cache/pi-t3-mcp-extension.ts",
      disableExtensions: true,
      chatMode: true,
    });
    assert.isUndefined(disabledExtensionLaunch.env[T3_PI_CHAT_MODE_ENV]);
  });

  it("appends <t3_chat_mode> instructions and marks chat_reply tools direct when T3_PI_CHAT_MODE=1", async () => {
    const expected = chatModeInstructions(true);
    const bridge = await loadPiChatBridge({ chatModeEnv: "1", modern: true });
    const hook = bridge.handlers.get("before_agent_start")!;

    const plainResult = await hook({ systemPrompt: "base" }, { ui: { notify: assert.fail } });
    assert.isDefined(plainResult);
    assert.include(plainResult!.systemPrompt, expected);

    const sections: Record<string, string> = {};
    const sectionsResult = await hook(
      { systemPrompt: "base", systemPromptOptions: { sections } },
      { ui: { notify: assert.fail } },
    );
    assert.isUndefined(sectionsResult);
    assert.include(sections.t3_code_orchestration, expected);

    const chatReplyTool = bridge.tools.find((tool) => tool.name === "mcp__t3-code__chat_reply");
    const chatReplyEditTool = bridge.tools.find(
      (tool) => tool.name === "mcp__t3-code__chat_reply_edit",
    );
    const optionalTool = bridge.tools.find(
      (tool) => tool.name === "mcp__t3-code__preview_snapshot",
    );
    assert.equal(chatReplyTool?.exposure, "direct");
    assert.equal(chatReplyEditTool?.exposure, "direct");
    assert.equal(optionalTool?.exposure, "deferred");
  });

  it("omits <t3_chat_mode> instructions when T3_PI_CHAT_MODE is unset or not 1", async () => {
    for (const chatModeEnv of [undefined, "0", "false"]) {
      const bridge = await loadPiChatBridge({ chatModeEnv });
      const hook = bridge.handlers.get("before_agent_start")!;

      const plainResult = await hook({ systemPrompt: "base" }, { ui: { notify: assert.fail } });
      assert.isDefined(plainResult);
      assert.notInclude(plainResult!.systemPrompt, "<t3_chat_mode>");

      const sections: Record<string, string> = {};
      await hook(
        { systemPrompt: "base", systemPromptOptions: { sections } },
        { ui: { notify: assert.fail } },
      );
      assert.notInclude(sections.t3_code_orchestration, "<t3_chat_mode>");
    }
  });
});
