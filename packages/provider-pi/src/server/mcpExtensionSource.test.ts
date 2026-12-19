// oxlint-disable effecttsgo/node-builtin-import -- Pi extensions run outside Effect; these tests exercise their native filesystem boundary.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeModule from "node:module";
import * as NodeVM from "node:vm";
import { assert, describe, it } from "@effect/vitest";
import { t3CodeOrchestrationSections } from "@t3tools/provider-core/server/orchestrationInstructions";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";

import { PI_T3_GATEWAY_EXTENSION_SOURCE } from "./gatewayExtensionSource.ts";
import {
  PI_T3_COMPACTION_EXTENSION_SOURCE,
  PI_T3_COMPACTION_POINT_COMMAND,
  PI_T3_COMPACTION_POINT_STATUS,
  PI_T3_MCP_EXTENSION_SOURCE,
  PI_T3_PREPARED_COMPACTION_COMMAND,
  PI_T3_SERVICE_TIER_COMMAND,
} from "./mcpExtensionSource.ts";
import { loadMcpBridge } from "./mcpBridge.testkit.ts";

type RequestHook = (
  event: { payload: unknown },
  ctx: {
    model: {
      provider: string;
      id?: string;
      api?: string;
      serviceTiers?: ReadonlyArray<{ id: string }>;
    };
  },
) => Record<string, unknown> | undefined;

type CommandHandler = (args: string) => Promise<void>;

interface SkillCommand {
  readonly name: string;
  readonly source: string;
  readonly sourceInfo: { readonly path: string };
}

type InputHook = (
  event: { text: string; images?: ReadonlyArray<unknown> },
  ctx: { ui: { notify: (message: string, level: string) => void } },
) => Promise<{ action: string; text: string; images?: ReadonlyArray<unknown> } | undefined>;

async function loadHooks(
  commands: ReadonlyArray<SkillCommand> = [],
  argv: ReadonlyArray<string> = [],
  toolPolicy?: {
    mode: string;
    cwd: string;
    tools: ReadonlyArray<{ name: string; sourceInfo?: { source: string; path: string } }>;
    fs: {
      realpath: (path: string) => Promise<string>;
      lstat: (path: string) => Promise<object>;
      stat: (path: string) => Promise<{
        isFile: () => boolean;
        nlink: number;
        isDirectory: () => boolean;
      }>;
    };
  },
) {
  const handlers = new Map<string, unknown>();
  const source = NodeModule.stripTypeScriptTypes(
    PI_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
      "export default async function",
      "async function",
    ),
  );
  await NodeVM.runInNewContext(`${source}\nt3McpExtension(pi)`, {
    process: {
      env: toolPolicy ? { T3_PI_RUNTIME_MODE: toolPolicy.mode } : {},
      argv,
      platform: NodePath.sep === "\\" ? "win32" : "posix",
      cwd: () => toolPolicy?.cwd,
    },
    Buffer,
    NodeFSP: toolPolicy?.fs ?? NodeFSP,
    NodePath,
    stripFrontmatter: (content: string) => content,
    pi: {
      on: (name: string, handler: unknown) => handlers.set(name, handler),
      registerCommand: () => {},
      getCommands: () => commands,
      getAllTools: () => toolPolicy?.tools,
    },
  });
  return handlers;
}

describe("Pi orchestration prompt section", () => {
  it.each([
    {
      name: "on Pi builds without prompt sections",
      events: [
        { systemPrompt: "base" },
        { systemPrompt: "base", systemPromptOptions: {} },
        { systemPrompt: "base", systemPromptOptions: { sections: null } },
      ],
    },
  ])("appends guidance $name", async ({ events }) => {
    const bridge = await loadMcpBridge({ browserToolsAvailable: true });
    const hook = bridge.handlers.get("before_agent_start")!;
    for (const event of events) {
      const result = await hook(event, { ui: { notify: assert.fail } });
      assert.isDefined(result);
      assert.isTrue(result!.systemPrompt.startsWith(`${event.systemPrompt}\n\n`));
      assert.include(result!.systemPrompt, "orchestrator_capabilities");
      assert.include(result!.systemPrompt, PULL_REQUEST_LINKING_INSTRUCTIONS);
      assert.include(result!.systemPrompt, "preview_status");
      const withoutBrowser = await loadMcpBridge();
      assert.notInclude(
        (await withoutBrowser.handlers.get("before_agent_start")!(event, {
          ui: { notify: assert.fail },
        }))!.systemPrompt,
        "preview_status",
      );
      const sections = {};
      await hook(
        { systemPrompt: "base", systemPromptOptions: { sections } },
        { ui: { notify: assert.fail } },
      );
      assert.include(JSON.stringify(sections), "preview_status");
    }
  });

  it("routes delegation according to the active Pi tools on each turn", async () => {
    const bridge = await loadMcpBridge({ activatesOnRegistration: true });
    const sections: Record<string, string> = {};
    const start = () =>
      bridge.handlers.get("before_agent_start")!(
        { systemPrompt: "base", systemPromptOptions: { sections } },
        { ui: { notify: assert.fail } },
      );
    assert.isUndefined(await start());
    assert.include(sections.t3_code_orchestration, t3CodeOrchestrationSections(false)[0]!);
    assert.include(sections.t3_code_orchestration, PULL_REQUEST_LINKING_INSTRUCTIONS);

    bridge.restoreActiveTools([...bridge.getActiveTools(), "subagent"]);
    await start();
    assert.include(sections.t3_code_orchestration, t3CodeOrchestrationSections(true)[0]!);
  });
});

it("bounds native bash output for the model only when Pi saved the full log", async () => {
  const handlers = (await loadHooks()) as Map<
    string,
    (event: {
      messages: unknown[];
    }) => { messages: Array<{ content: Array<{ text: string }> }> } | undefined
  >;
  const text = "x".repeat(8_000) + "Command exited with code 2";
  const result = {
    role: "toolResult",
    toolName: "bash",
    isError: true,
    content: [{ type: "text", text }],
  };
  const hook = handlers.get("context")!;
  assert.isUndefined(hook({ messages: [result] }));
  const saved = { ...result, details: { fullOutputPath: "/tmp/test-log" } };
  const excerpt = hook({ messages: [saved] })?.messages[0]?.content[0]?.text ?? "";
  assert.include(excerpt, "/tmp/test-log");
  assert.include(excerpt, "Command exited with code 2");
  assert.isBelow(excerpt.length, 2_100);
  assert.equal(saved.content[0]?.text, text);
});

describe("Pi image media types", () => {
  it("relabels a mislabelled image already in history before each model call", async () => {
    const handlers = (await loadHooks()) as Map<
      string,
      (event: {
        messages: ReadonlyArray<unknown>;
      }) => { messages: ReadonlyArray<unknown> } | undefined
    >;
    const png = "iVBORw0KGgoAAAANSUhEUg==";
    const jpeg = "/9j/4AAQSkZJRg==";
    const history = [
      {
        role: "user",
        content: [
          { type: "text", text: "What colours are in this image?" },
          { type: "image", data: png, mimeType: "image/jpeg" },
          { type: "image", data: jpeg, mimeType: "image/jpeg" },
        ],
      },
      { role: "assistant", content: [{ type: "text", text: "Provider error" }] },
      { role: "user", content: [{ type: "text", text: "Say hi." }] },
    ];

    const result = handlers.get("context")!({ messages: history });

    assert.deepEqual(result?.messages, [
      {
        role: "user",
        content: [
          { type: "text", text: "What colours are in this image?" },
          { type: "image", data: png, mimeType: "image/png" },
          { type: "image", data: jpeg, mimeType: "image/jpeg" },
        ],
      },
      history[1],
      history[2],
    ]);
    assert.isUndefined(handlers.get("context")!({ messages: [history[1], history[2]] }));
  });
});

describe("Pi MCP tool results", () => {
  it("returns mixed screenshot blocks and typed script output without repeating structured text", async () => {
    const content = [
      { type: "text", text: "Browser screenshot" },
      { type: "image", data: "AAAA", mimeType: "image/png", _meta: { private: true } },
      { type: "text", text: "Screenshot captured" },
    ] as const;
    const result = { content, structuredContent: { count: 2 }, _meta: { private: true } };
    const bridge = await loadMcpBridge({ modern: true, result });
    const tool = bridge.tools.find((tool) => tool.name === "mcp__mncode__preview_snapshot")!;
    const output = await tool.execute("snapshot", {});
    assert.deepEqual(output.content, [
      content[0],
      { type: "image", data: "AAAA", mimeType: "image/png" },
      content[2],
    ]);
    assert.deepEqual(output.structuredContent, { content, structuredContent: { count: 2 } });
    assert.deepEqual(tool.outputSchema, {
      type: "object",
      properties: {
        content: { type: "array", items: { type: "object" } },
        structuredContent: { type: "object", properties: { count: { type: "number" } } },
        isError: { type: "boolean" },
        _meta: { type: "object" },
      },
      required: ["content"],
    });
  });

  it.each([true])("preserves image-only results and error status, isError=%s", async (isError) => {
    const image = { type: "image", data: "AAAA", mimeType: "image/png" };
    const result = { content: [image], isError };
    const bridge = await loadMcpBridge({ result });
    const output = await bridge.tools[0]!.execute("image", {});
    assert.deepEqual(output.content[0], image);
    assert.equal(output.content.length, isError ? 2 : 1);
    if (isError) assert.include(output.content[1]?.text ?? "", "returned an error");
    assert.equal(output.isError, isError ? true : undefined);
    assert.deepEqual(output.structuredContent, result);
  });

  it("uses structured output as model text when content is empty", async () => {
    const result = { content: [], structuredContent: { count: 2 } };
    const bridge = await loadMcpBridge({ result });
    const output = await bridge.tools[0]!.execute("structured", {});
    assert.deepEqual(output.content, [{ type: "text", text: '{"count":2}' }]);
    assert.deepEqual(output.structuredContent, result);
  });
});

describe("Pi MCP tool exposure", () => {
  const discoveryContext = {
    model: { api: "anthropic-messages" },
    ui: { notify: () => undefined },
  };

  it("keeps orchestration direct and optional bridge tools discoverable on modern Pi", async () => {
    const bridge = await loadMcpBridge({
      modern: true,
      toolSearchAvailable: true,
      activatesOnRegistration: true,
    });
    await bridge.handlers.get("session_start")!({ systemPrompt: "" }, discoveryContext);
    const start = bridge.handlers.get("before_agent_start");
    assert.isDefined(start);
    const prompt = await start!({ systemPrompt: "Pi system prompt" }, discoveryContext);
    assert.include(prompt?.systemPrompt ?? "", "orchestrator_capabilities");
    assert.equal(bridge.servers.length, 0);
    assert.equal(bridge.tools.length, 8);
    const aliases = [
      "mcp__mn_code__orchestrator_capabilities",
      "mcp__mn_code__delegate_task",
      "mcp__mn_code__task_status",
      "mcp__mn_code__preview_snapshot",
    ];
    const publicDirect = [
      "mcp__mncode__orchestrator_capabilities",
      "mcp__mncode__delegate_task",
      "mcp__mncode__task_status",
    ];
    assert.sameMembers(bridge.getActiveTools(), [
      "read",
      "tool_search",
      ...publicDirect,
      "mcp__mn_code__preview_snapshot",
    ]);
    assert.deepEqual(bridge.declaredTools(), publicDirect);
    assert.deepEqual(
      bridge.tools
        .filter((tool) => tool.name.startsWith("mcp__mncode__"))
        .map((tool) => [tool.name, tool.exposure]),
      [
        ["mcp__mncode__orchestrator_capabilities", "direct"],
        ["mcp__mncode__delegate_task", "direct"],
        ["mcp__mncode__task_status", "direct"],
        ["mcp__mncode__preview_snapshot", "deferred"],
      ],
    );
    assert.deepEqual(
      bridge.tools
        .filter((tool) => tool.name.startsWith("mcp__mn_code__"))
        .map((tool) => [tool.name, tool.exposure]),
      aliases.map((name) => [name, "model-only"]),
    );
    const result = await bridge.tools
      .find((tool) => tool.name === "mcp__mncode__preview_snapshot")!
      .execute("call-1", { depth: 2 });
    assert.equal(result.content[0]?.text, "browser snapshot");
    assert.equal(bridge.requests.at(-1)?.method, "tools/call");
  });

  it("restores gateway declarations after model switches and older tree loadouts without excluded tools", async () => {
    const bridge = await loadMcpBridge({
      modern: true,
      toolSearchAvailable: true,
      allowsTool: (name) => name !== "mcp__mncode__delegate_task",
      activatesOnRegistration: true,
    });
    const event = { systemPrompt: "" };
    const gatewayContext = { model: { api: "openai-completions" }, ui: { notify: assert.fail } };
    await bridge.handlers.get("session_start")!(event, gatewayContext);
    await bridge.handlers.get("model_select")!(event, discoveryContext);
    await bridge.handlers.get("before_agent_start")!(event, discoveryContext);
    assert.notInclude(bridge.declaredTools(), "mcp__mncode__preview_snapshot");
    assert.notInclude(bridge.getActiveTools(), "mcp__mn_code__delegate_task");
    const alias = "mcp__mn_code__preview_snapshot";
    assert.include(bridge.getActiveTools(), alias);
    await bridge.handlers.get("model_select")!(event, gatewayContext);
    assert.notInclude(bridge.getActiveTools(), alias);
    // Pi projects historical additions and removals through the current loadout.
    assert.deepEqual(bridge.projectDeclarations([alias, "mcp__mncode__preview_snapshot"]), [
      "mcp__mncode__preview_snapshot",
    ]);
    bridge.restoreActiveTools(["read", "mcp__mncode__task_status"]);
    await bridge.handlers.get("session_tree")!(event, gatewayContext);
    assert.deepEqual(bridge.getActiveTools(), [
      "read",
      "mcp__mncode__task_status",
      "tool_search",
      "mcp__mncode__orchestrator_capabilities",
      "mcp__mncode__preview_snapshot",
    ]);
    await bridge.handlers.get("model_select")!(event, discoveryContext);
    assert.equal(
      bridge.tools.find((tool) => tool.name === "mcp__mncode__preview_snapshot")?.exposure,
      "deferred",
    );
    assert.include(bridge.getActiveTools(), "mcp__mncode__preview_snapshot");
  });

  it("keeps Pi's canonical MCP tool names callable by the model without declaring them twice", async () => {
    const bridge = await loadMcpBridge({
      modern: true,
      toolSearchAvailable: true,
      activatesOnRegistration: true,
    });
    const canonicalNames = [
      "mcp__mn_code__orchestrator_capabilities",
      "mcp__mn_code__delegate_task",
      "mcp__mn_code__task_status",
      "mcp__mn_code__preview_snapshot",
    ];
    const unreachableCanonicalNames = async () => {
      const unreachable: string[] = [];
      for (const name of canonicalNames) {
        const result = await bridge.callModelTool(name, {});
        if (result.isError === true) unreachable.push(name);
      }
      return unreachable;
    };
    const declaredCanonicalNames = () =>
      bridge.declaredTools().filter((name) => name.startsWith("mcp__mn_code__"));
    const event = { systemPrompt: "" };

    await bridge.handlers.get("session_start")!(event, discoveryContext);
    assert.deepEqual(
      await unreachableCanonicalNames(),
      [],
      "model calls to these names fail with Tool not found after session start",
    );
    assert.deepEqual(declaredCanonicalNames(), [], "declared twice after session start");
    assert.equal(bridge.requests.at(-1)?.method, "tools/call");

    bridge.restoreActiveTools([
      "read",
      "mcp__mncode__orchestrator_capabilities",
      "mcp__mncode__delegate_task",
      "mcp__mncode__task_status",
    ]);
    await bridge.handlers.get("session_tree")!(event, discoveryContext);
    assert.deepEqual(
      await unreachableCanonicalNames(),
      [],
      "model calls to these names fail with Tool not found after an older tree loadout",
    );
    assert.deepEqual(declaredCanonicalNames(), [], "declared twice after an older tree loadout");
    assert.isFalse(
      bridge.callableTools().some((name) => name.startsWith("mcp__mn_code__")),
      "aliases duplicate the codemode catalog",
    );

    const requestCount = bridge.requests.length;
    bridge.restoreActiveTools(
      bridge.getActiveTools().filter((name) => name !== "mcp__mncode__delegate_task"),
    );
    const late = await bridge.callModelTool("mcp__mn_code__delegate_task", {});
    assert.isTrue(late.isError, "an alias runs after its public tool was switched off");
    assert.equal(bridge.requests.length, requestCount);

    bridge.restoreActiveTools(["read", "mcp__mncode__task_status"]);
    await bridge.handlers.get("session_tree")!(event, discoveryContext);
    assert.deepEqual(
      await unreachableCanonicalNames(),
      ["mcp__mn_code__orchestrator_capabilities", "mcp__mn_code__delegate_task"],
      "an alias stays callable while its direct public tool is off",
    );
  });

  it.each(["legacy Pi", "disabled tool search"])(
    "keeps tool execution available with %s",
    async (mode) => {
      const bridge = await loadMcpBridge({
        modern: mode !== "legacy Pi",
        toolSearchAvailable: mode === "disabled tool search",
        toolSearchDisabled: mode === "disabled tool search",
      });
      if (mode !== "legacy Pi") {
        const start = bridge.handlers.get("session_start");
        await start!({ systemPrompt: "Pi system prompt" }, discoveryContext);
      }
      const publicTools = bridge.tools.filter((tool) => tool.name.startsWith("mcp__mncode__"));
      assert.equal(publicTools.length, 4);
      assert.isTrue(
        publicTools.every((tool) => tool.exposure === undefined || tool.exposure === "direct"),
      );
      assert.deepEqual(
        bridge.tools
          .filter((tool) => tool.name.startsWith("mcp__mn_code__"))
          .map((tool) => tool.exposure),
        mode === "legacy Pi" ? [] : ["model-only", "model-only", "model-only", "model-only"],
      );
      const tool = bridge.tools.find((tool) => tool.name === "mcp__mncode__preview_snapshot");
      assert.isDefined(tool);
      const controller = new AbortController();
      const result = await tool!.execute("call-1", { depth: 2 }, controller.signal);
      assert.equal(result.content[0]?.text, "browser snapshot");
      assert.strictEqual(bridge.transports.at(-1)?.signal, controller.signal);
      assert.equal(bridge.transports.at(-1)?.url, "http://fixture.invalid/mcp");
      assert.equal(bridge.transports.at(-1)?.authorization, "Bearer fixture-token");
      assert.deepEqual(JSON.parse(JSON.stringify(bridge.requests.at(-1))), {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "preview_snapshot", arguments: { depth: 2 } },
      });
      assert.isUndefined(tool?.promptSnippet);
      assert.isUndefined(tool?.promptGuidelines);
    },
  );
});

describe("Pi MCP tool schemas", () => {
  it.each([{ type: "object" }])(
    "declares empty properties on object schemas that omit them: %j",
    async (inputSchema) => {
      const bridge = await loadMcpBridge({ inputSchema });
      assert.isAbove(bridge.tools.length, 0);
      for (const tool of bridge.tools) {
        assert.deepEqual(tool.parameters, { type: "object", properties: {} });
      }
    },
  );

  it("records each T3 schema once on Pi, which keeps hidden alias declarations in the transcript", async () => {
    const inputSchema = {
      type: "object",
      properties: { depth: { type: "number", description: "Snapshot depth" } },
      required: ["depth"],
    };
    const bridge = await loadMcpBridge({
      modern: true,
      inputSchema,
      activatesOnRegistration: true,
    });
    await bridge.handlers.get("session_start")!(
      { systemPrompt: "" },
      { model: { api: "openai-completions" }, ui: { notify: assert.fail } },
    );
    const aliases = bridge.tools.filter((tool) => tool.name.startsWith("mcp__mn_code__"));
    assert.isAbove(aliases.length, 0);
    for (const alias of aliases) {
      const label = alias.name.slice("mcp__mn_code__".length);
      const publicTool = bridge.tools.find((tool) => tool.name === "mcp__mncode__" + label)!;
      assert.deepEqual(publicTool.parameters, inputSchema);
      assert.deepEqual(alias.parameters, { type: "object", properties: {} });
      assert.equal(alias.description, "Same as mcp__mncode__" + label + ".");
    }
    await bridge.callModelTool("mcp__mn_code__preview_snapshot", { depth: 2 });
    assert.deepEqual(JSON.parse(JSON.stringify(bridge.requests.at(-1))).params, {
      name: "preview_snapshot",
      arguments: { depth: 2 },
    });
  });
});

describe("Pi tool discovery permissions", () => {
  it("auto-accepts only built-in edits with a verified workspace destination", async () => {
    const cwd = NodePath.resolve("fixture-workspace");
    const existing = NodePath.join(cwd, "existing file.ts");
    const unverified = NodePath.join(cwd, "unverified.ts");
    const unresolved = NodePath.join(cwd, "unresolved.ts");
    const outside = NodePath.resolve("fixture-outside", "file.ts");
    const missing = () => Object.assign(new Error("Fixture path missing"), { code: "ENOENT" });
    const tools = [
      { name: "edit", sourceInfo: { source: "builtin", path: "<builtin:edit>" } },
      { name: "write", sourceInfo: { source: "builtin", path: "builtin:write" } },
      { name: "read", sourceInfo: { source: "builtin", path: "builtin:read" } },
    ];
    const handlers = await loadHooks([], [], {
      mode: "auto-accept-edits",
      cwd,
      tools,
      fs: {
        realpath: async (path: string) => {
          if (path === cwd || path === existing) return path;
          if (path === unverified) return outside;
          throw missing();
        },
        lstat: async (path) => {
          if (path === unresolved) return {};
          throw missing();
        },
        stat: async () => ({ isFile: () => true, nlink: 1, isDirectory: () => true }),
      },
    });
    const hook = handlers.get("tool_call") as (
      event: { toolName: string; input: unknown },
      ctx: { cwd: string; ui: { confirm: () => Promise<boolean> } },
    ) => Promise<{ block: true } | undefined>;
    let confirmations = 0;
    const ctx = {
      cwd,
      ui: {
        confirm: async () => {
          confirmations++;
          return false;
        },
      },
    };
    assert.isUndefined(
      await hook({ toolName: "edit", input: { path: "@existing\u00a0file.ts" } }, ctx),
    );
    assert.isUndefined(await hook({ toolName: "write", input: { path: "new/nested.ts" } }, ctx));
    assert.isUndefined(await hook({ toolName: "read", input: { path: existing } }, ctx));
    assert.equal(confirmations, 0);
    assert.isTrue((await hook({ toolName: "edit", input: { path: unverified } }, ctx))?.block);
    assert.isTrue((await hook({ toolName: "write", input: {} }, ctx))?.block);
    assert.isTrue((await hook({ toolName: "write", input: { path: unresolved } }, ctx))?.block);
    tools[0] = { name: "edit", sourceInfo: { source: "local", path: "replacement.ts" } };
    assert.isTrue((await hook({ toolName: "edit", input: { path: existing } }, ctx))?.block);
    assert.equal(confirmations, 4);
  });

  it.each(["approval-required", "auto-accept-edits"])(
    "allows annotated T3 reads in %s while gating mutations and replacements",
    async (runtimeMode) => {
      const bridge = await loadMcpBridge({ modern: true, runtimeMode });
      const hook = bridge.handlers.get("tool_call") as unknown as (
        event: { toolName: string; input: unknown },
        ctx: { ui: { confirm: (title: string) => Promise<boolean> } },
      ) => Promise<{ block: true; reason: string } | undefined>;
      const confirmations: string[] = [];
      const ctx = {
        ui: {
          confirm: async (title: string) => {
            confirmations.push(title);
            return false;
          },
        },
      };
      for (const prefix of ["mcp__mncode__", "mcp__mn_code__"]) {
        assert.isUndefined(
          await hook({ toolName: prefix + "orchestrator_capabilities", input: {} }, ctx),
        );
        assert.equal(
          (await hook({ toolName: prefix + "delegate_task", input: {} }, ctx))?.block,
          true,
        );
        assert.equal(
          (await hook({ toolName: prefix + "task_status", input: {} }, ctx))?.block,
          true,
        );
      }
      assert.equal(confirmations.length, 4);
      bridge.setBridgeSourcePath("/user/extensions/replacement.ts");
      assert.equal(
        (await hook({ toolName: "mcp__mncode__orchestrator_capabilities", input: {} }, ctx))?.block,
        true,
      );
      assert.equal(
        (await hook({ toolName: "mcp__other__orchestrator_capabilities", input: {} }, ctx))?.block,
        true,
      );
      assert.equal(confirmations.length, 6);
    },
  );

  it("allows discovery without confirmation and still gates the discovered tool", async () => {
    type ToolCallHook = (
      event: { toolName: string; input: unknown },
      ctx: {
        signal: AbortSignal;
        ui: {
          confirm: (
            title: string,
            detail: string,
            options: { signal: AbortSignal },
          ) => Promise<boolean>;
        };
      },
    ) => Promise<{ block: true; reason: string } | undefined>;
    let toolCall: ToolCallHook | undefined;
    let searchPath = "builtin:tool-search";
    const source = NodeModule.stripTypeScriptTypes(
      PI_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
        "export default async function",
        "async function",
      ),
    );
    await NodeVM.runInNewContext(`${source}\nt3McpExtension(pi)`, {
      process: { env: { T3_PI_RUNTIME_MODE: "approval-required" } },
      pi: {
        on: (name: string, handler: ToolCallHook) => {
          if (name === "tool_call") toolCall = handler;
        },
        registerCommand: () => {},
        getAllTools: () => [{ name: "tool_search", sourceInfo: { path: searchPath } }],
      },
    });
    assert.isDefined(toolCall);
    const confirmations: string[] = [];
    const controller = new AbortController();
    const ctx = {
      signal: controller.signal,
      ui: {
        confirm: async (title: string, _detail: string, options: { signal: AbortSignal }) => {
          assert.strictEqual(options.signal, controller.signal);
          confirmations.push(title);
          return false;
        },
      },
    };
    for (const builtinPath of ["builtin:tool-search", "<builtin:tool-search>"]) {
      searchPath = builtinPath;
      assert.isUndefined(
        await toolCall!({ toolName: "tool_search", input: { query: "preview_snapshot" } }, ctx),
      );
    }
    assert.equal(confirmations.length, 0);
    const result = await toolCall!({ toolName: "mcp__mncode__preview_snapshot", input: {} }, ctx);
    assert.equal(result?.block, true);
    assert.deepEqual(confirmations, ["Allow mcp__mncode__preview_snapshot?"]);

    searchPath = "/extensions/custom-search.ts";
    const replaced = await toolCall!({ toolName: "tool_search", input: {} }, ctx);
    assert.equal(replaced?.block, true);
    assert.equal(confirmations.at(-1), "Allow tool_search?");
  });

  it("gives long inputs that differ past the shown text different confirmation details", async () => {
    const bridge = await loadMcpBridge({ runtimeMode: "approval-required" });
    const hook = bridge.handlers.get("tool_call") as unknown as (
      event: { toolName: string; input: unknown },
      ctx: { ui: { confirm: (title: string, detail: string) => Promise<boolean> } },
    ) => Promise<{ block: true; reason: string } | undefined>;
    const details: string[] = [];
    const ctx = {
      ui: {
        confirm: async (_title: string, detail: string) => {
          details.push(detail);
          return true;
        },
      },
    };
    const filler = "a".repeat(4_100);
    await hook({ toolName: "bash", input: { command: filler + "\necho one" } }, ctx);
    await hook({ toolName: "bash", input: { command: filler + "\necho two" } }, ctx);
    await hook({ toolName: "bash", input: { command: "ls" } }, ctx);
    const [first, second, short] = details;
    assert.equal(first!.slice(0, 4_000), second!.slice(0, 4_000));
    assert.notEqual(first, second);
    assert.match(first!, /\n\.\.\. \d+ more characters not shown \(sha256 [0-9a-f]{64}\)$/);
    assert.equal(short, JSON.stringify({ command: "ls" }, null, 2));
  });

  it("fails closed to approval-required when T3_PI_RUNTIME_MODE is unset or invalid", async () => {
    for (const runtimeMode of [undefined, "", "bogus"]) {
      const bridge = await loadMcpBridge({ runtimeMode });
      const hook = bridge.handlers.get("tool_call") as unknown as (
        event: { toolName: string; input: unknown },
        ctx: { cwd: string; ui: { confirm: (title: string) => Promise<boolean> } },
      ) => Promise<{ block: true; reason: string } | undefined>;
      const confirmations: string[] = [];
      const ctx = {
        cwd: process.cwd(),
        ui: {
          confirm: async (title: string) => {
            confirmations.push(title);
            return false;
          },
        },
      };
      assert.equal(
        (await hook({ toolName: "write", input: { path: "inside.txt" } }, ctx))?.block,
        true,
      );
      assert.deepEqual(confirmations, ["Allow write?"]);
    }
  });

  it("auto-accepts edits strictly within cwd or T3_PI_EXTRA_ROOTS and asks for escapes, symlinks, and .git", async () => {
    const tempBase = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-pi-contain-"));
    try {
      const realBase = await NodeFSP.realpath(tempBase);
      const workspace = NodePath.join(realBase, "workspace");
      const extraRoot = NodePath.join(realBase, "extra-root");
      const outside = NodePath.join(realBase, "outside");
      await NodeFSP.mkdir(NodePath.join(workspace, "src"), { recursive: true });
      await NodeFSP.mkdir(NodePath.join(workspace, ".git", "hooks"), { recursive: true });
      await NodeFSP.mkdir(extraRoot, { recursive: true });
      await NodeFSP.mkdir(outside, { recursive: true });
      await NodeFSP.writeFile(NodePath.join(workspace, "src", "app.ts"), "");
      await NodeFSP.writeFile(NodePath.join(workspace, ".gitignore"), "");
      await NodeFSP.writeFile(NodePath.join(outside, "secret.txt"), "x");
      await NodeFSP.symlink(
        NodePath.join(outside, "secret.txt"),
        NodePath.join(workspace, "escape-link.txt"),
      );
      await NodeFSP.symlink(
        NodePath.join(outside, "dangling-target.txt"),
        NodePath.join(workspace, "dangling-link.txt"),
      );
      await NodeFSP.symlink(outside, NodePath.join(workspace, "outside-dir-link"));

      const bridge = await loadMcpBridge({
        runtimeMode: "auto-accept-edits",
        cwd: workspace,
        builtins: ["edit", "write"],
        extraRoots: [extraRoot],
      });
      const hook = bridge.handlers.get("tool_call") as unknown as (
        event: { toolName: string; input: unknown },
        ctx: { cwd?: unknown; ui: { confirm: (title: string) => Promise<boolean> } },
      ) => Promise<{ block: true; reason: string } | undefined>;
      const confirmations: string[] = [];
      const ctx = {
        cwd: workspace,
        ui: {
          confirm: async (title: string) => {
            confirmations.push(title);
            return false;
          },
        },
      };

      for (const allowed of [
        { toolName: "edit", input: { path: "src/app.ts" } },
        { toolName: "write", input: { file_path: NodePath.join(workspace, "src", "new.ts") } },
        { toolName: "write", input: { filePath: NodePath.join(extraRoot, "shared.ts") } },
        { toolName: "edit", input: { path: ".gitignore" } },
      ]) {
        assert.isUndefined(await hook(allowed, ctx), JSON.stringify(allowed));
      }
      assert.equal(confirmations.length, 0);

      for (const mustConfirm of [
        { toolName: "write", input: { path: "../outside/new.txt" } },
        { toolName: "write", input: { path: NodePath.join(outside, "secret.txt") } },
        { toolName: "edit", input: { path: "escape-link.txt" } },
        { toolName: "write", input: { path: "dangling-link.txt" } },
        { toolName: "write", input: { path: "outside-dir-link/nested.txt" } },
        { toolName: "edit", input: { path: ".git/config" } },
        { toolName: "write", input: { path: ".git/hooks/pre-commit" } },
        { toolName: "write", input: { path: "sub/.GIT/config" } },
        { toolName: "write", input: { path: workspace } },
        { toolName: "write", input: { path: "src/a\0b.ts" } },
        { toolName: "write", input: { path: "~/outside.txt" } },
        { toolName: "write", input: { path: 123 } },
        { toolName: "edit", input: {} },
        { toolName: "bash", input: { command: "echo hi" } },
      ]) {
        assert.equal((await hook(mustConfirm, ctx))?.block, true);
      }
      assert.equal(confirmations.length, 14);
    } finally {
      await NodeFSP.rm(tempBase, { recursive: true, force: true });
    }
  });
});

async function loadRequestHook() {
  const handlers = new Map<string, RequestHook>();
  const commands = new Map<string, CommandHandler>();
  const source = NodeModule.stripTypeScriptTypes(
    PI_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
      "export default async function",
      "async function",
    ),
  );
  await NodeVM.runInNewContext(`${source}\nt3McpExtension(pi)`, {
    process: { env: {} },
    pi: {
      on: (name: string, handler: RequestHook) => handlers.set(name, handler),
      registerCommand: (name: string, options: { handler: CommandHandler }) =>
        commands.set(name, options.handler),
    },
  });
  const hook = handlers.get("before_provider_request");
  const setServiceTier = commands.get(PI_T3_SERVICE_TIER_COMMAND);
  assert.isDefined(hook);
  assert.isDefined(setServiceTier);
  return Object.assign(hook!, { setServiceTier: setServiceTier! });
}

describe("Pi service tier", () => {
  it("sends only a tier the active model advertises, until Standard clears it", async () => {
    const hook = await loadRequestHook();
    const sol = {
      provider: "columbia-codex",
      serviceTiers: [{ id: "priority" }, { id: "ultrafast" }],
    };
    const payload = { model: "gpt-6.1-sol", reasoning: { effort: "high" } };
    assert.isUndefined(hook({ payload }, { model: sol }));

    await hook.setServiceTier("priority");
    assert.deepEqual(hook({ payload }, { model: sol }), { ...payload, service_tier: "priority" });

    await hook.setServiceTier("ultrafast");
    assert.equal(hook({ payload }, { model: sol })?.service_tier, "ultrafast");
    const fastOnly = { provider: "columbia-codex", serviceTiers: [{ id: "priority" }] };
    assert.isUndefined(hook({ payload }, { model: fastOnly }));
    assert.isUndefined(hook({ payload }, { model: { provider: "anthropic" } }));

    await hook.setServiceTier("fast");
    const opus = { provider: "anthropic", id: "claude-opus-5-5", api: "anthropic-messages" };
    assert.deepEqual(hook({ payload }, { model: opus }), { ...payload, speed: "fast" });
    assert.isUndefined(hook({ payload }, { model: { ...opus, serviceTiers: [] } }));
    assert.isUndefined(
      hook({ payload }, { model: { ...opus, serviceTiers: [{ id: "priority" }] } }),
    );
    const sonnet = { provider: "anthropic", id: "claude-sonnet-4", api: "anthropic-messages" };
    assert.isUndefined(hook({ payload }, { model: sonnet }));
    const advertisedFast = { ...sonnet, serviceTiers: [{ id: "fast" }] };
    assert.deepEqual(hook({ payload }, { model: advertisedFast }), { ...payload, speed: "fast" });

    await hook.setServiceTier("");
    assert.isUndefined(hook({ payload }, { model: sol }));
    assert.isUndefined(hook({ payload }, { model: opus }));
  });
});

describe("Pi background compaction", () => {
  type Handler = (event: unknown, ctx: unknown) => unknown;
  const load = async (settings?: Record<string, unknown>) => {
    const handlers = new Map<string, Handler>();
    const commands = new Map<string, CommandHandler>();
    const source = NodeModule.stripTypeScriptTypes(
      PI_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
        "export default async function",
        "async function",
      ),
    );
    await NodeVM.runInNewContext(`${source}\nt3McpExtension(pi)`, {
      process: { env: {} },
      Buffer,
      pi: {
        on: (name: string, handler: Handler) => handlers.set(name, handler),
        registerCommand: (name: string, options: { handler: CommandHandler }) =>
          commands.set(name, options.handler),
        ...(settings === undefined ? {} : { getSettings: () => settings }),
      },
    });
    return { handlers, commands };
  };

  it("reports where Pi compacts for the current model", async () => {
    const big = { provider: "openai", id: "big", contextWindow: 500_000 };
    const reported = async (settings: Record<string, unknown> | undefined) => {
      const { handlers, commands } = await load(settings);
      const statuses: Array<[string, string | undefined]> = [];
      const ctx = {
        model: big,
        ui: { setStatus: (key: string, text?: string) => statuses.push([key, text]) },
      };
      // Silent until T3 asks, so a session with background compaction off sees nothing new.
      handlers.get("agent_start")!({}, ctx);
      assert.deepEqual(statuses, []);
      await (
        commands.get(PI_T3_COMPACTION_POINT_COMMAND) as (args: string, ctx: unknown) => unknown
      )("", ctx);
      // A native /model or an extension switching models mid-session moves the point.
      handlers.get("model_select")!(
        { model: { provider: "openai", id: "small", contextWindow: 32_000 } },
        { ui: { setStatus: (key: string, text?: string) => statuses.push([key, text]) } },
      );
      assert.isTrue(statuses.every(([key]) => key === PI_T3_COMPACTION_POINT_STATUS));
      return statuses.map(([, text]) => (text === undefined ? undefined : JSON.parse(text)));
    };
    assert.deepEqual(await reported({}), [
      { model: "openai/big", tokens: 500_000 - 16_384 },
      { model: "openai/small", tokens: 32_000 - 16_384 },
    ]);
    assert.deepEqual(await reported({ compaction: { reserveTokens: 8_000 } }), [
      { model: "openai/big", tokens: 492_000 },
      { model: "openai/small", tokens: 24_000 },
    ]);
    assert.deepEqual(
      await reported({
        compaction: {
          reserveTokens: 8_000,
          modelOverrides: { "openai/big": { reserveTokens: 400_000 } },
        },
      }),
      [
        { model: "openai/big", tokens: 100_000 },
        { model: "openai/small", tokens: 24_000 },
      ],
    );
    assert.deepEqual(await reported({ compaction: { enabled: false } }), [undefined, undefined]);
    // Pi before getSettings cannot say where it compacts.
    assert.deepEqual(await reported(undefined), [undefined, undefined]);

    // Turned off again when the setting is: the status is cleared and stays silent.
    const { handlers, commands } = await load({});
    const statuses: Array<[string, string | undefined]> = [];
    const ctx = {
      model: big,
      ui: { setStatus: (key: string, text?: string) => statuses.push([key, text]) },
    };
    const command = commands.get(PI_T3_COMPACTION_POINT_COMMAND) as (
      args: string,
      ctx: unknown,
    ) => unknown;
    await command("", ctx);
    // A foreground fallback must leave the full tool output for other extensions.
    const text = "x".repeat(3000) + "last";
    const messagesToSummarize = [{ role: "toolResult", content: [{ type: "text", text }] }];
    const preparation = { messagesToSummarize, turnPrefixMessages: [] };
    handlers.get("session_before_compact")!({ preparation, reason: "threshold" }, ctx);
    assert.equal(preparation.messagesToSummarize[0]!.content[0]!.text, text);
    await command("off", ctx);
    handlers.get("agent_start")!({}, ctx);
    assert.deepEqual(statuses.at(-1), [PI_T3_COMPACTION_POINT_STATUS, undefined]);
    assert.equal(statuses.length, 2);
  });

  it("waits for a useful cut and shows both ends of long results to the summarizer", () => {
    const source = NodeModule.stripTypeScriptTypes(
      PI_T3_COMPACTION_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
        "export default function",
        "function",
      ),
    );
    const handlers = new Map<string, Handler>();
    NodeVM.runInNewContext(`${source}\nt3Compaction(pi)`, {
      pi: { on: (name: string, handler: Handler) => handlers.set(name, handler) },
      Pi: {
        estimateTokens: (message: { content: { text: string }[] }) =>
          message.content[0]!.text.length / 4,
      },
    });
    const hook = handlers.get("session_before_compact")!;
    const result = (text: string) => ({ role: "toolResult", content: [{ type: "text", text }] });
    const output = "start" + "x".repeat(1_500) + "required flag" + "y".repeat(11_000) + "done";
    const original = result(output);
    const preparation = {
      settings: { keepRecentTokens: 3000 },
      tokensBefore: 30_000,
      messagesToSummarize: [result("short")],
      turnPrefixMessages: [] as Array<typeof original>,
    };
    assert.deepEqual(hook({ preparation }, {}), { cancel: true });
    preparation.turnPrefixMessages.push(original);
    assert.isUndefined(hook({ preparation }, {}));
    // Pi serializes only the first 2,000 characters of each tool result.
    const visible = preparation.turnPrefixMessages
      .map((message) => message.content[0]!.text.slice(0, 2000))
      .join("\n");
    assert.match(visible, /^start.*required flag.*done$/s);
    assert.isAtMost(visible.length, 2800);
    assert.equal(original.content[0]!.text, output);
    assert.deepEqual(preparation.messagesToSummarize, [result("short")]);
  });

  it("uses a prepared compaction only while its cut is still current", async () => {
    const { handlers, commands } = await load({});
    const prepared = {
      sessionFile: "/s/live.jsonl",
      model: "openai/big",
      leafId: "e3",
      summary: "Earlier work",
      firstKeptEntryId: "e2",
      tokensBefore: 100_000,
      estimatedTokensAfter: 20_000,
      usage: { input: 90_000, output: 2_000, cost: { total: 0.4 } },
      details: { readFiles: [] },
    };
    const hand = (value?: unknown) =>
      commands.get(PI_T3_PREPARED_COMPACTION_COMMAND)!(
        value === undefined ? "" : Buffer.from(JSON.stringify(value)).toString("base64"),
      );
    const entry = (id: string, type = "message") => ({ id, type });
    const branch = [entry("e1"), entry("e2"), entry("e3"), entry("e4")];
    const compact = (
      overrides: {
        branchEntries?: ReadonlyArray<ReturnType<typeof entry>>;
        customInstructions?: string;
        sessionFile?: string;
        tokensBefore?: number;
        settings?: { reserveTokens?: number; keepRecentTokens?: number };
        modelId?: string;
      } = {},
    ) =>
      handlers.get("session_before_compact")!(
        {
          preparation: {
            firstKeptEntryId: "e4",
            tokensBefore: overrides.tokensBefore ?? 150_000,
            settings: overrides.settings ?? { reserveTokens: 16_384 },
          },
          branchEntries: overrides.branchEntries ?? branch,
          customInstructions: overrides.customInstructions,
          reason: "threshold",
        },
        {
          model: { provider: "openai", id: overrides.modelId ?? "big", contextWindow: 200_000 },
          sessionManager: { getSessionFile: () => overrides.sessionFile ?? prepared.sessionFile },
        },
      );

    assert.isUndefined(compact());
    await hand(prepared);
    for (const stale of [
      { sessionFile: "/s/other.jsonl" },
      { branchEntries: [entry("e1"), entry("e2"), entry("e5")] },
      { branchEntries: [...branch, entry("c1", "compaction")] },
      {
        branchEntries: [
          ...branch,
          { ...entry("edit", "context_edit"), targetId: "e1", replacement: null },
        ],
      },
      { customInstructions: "Focus on tests" },
      { modelId: "small" },
      // 20k after the copy's compaction plus 170k since its cut does not fit under 183,616.
      { tokensBefore: 270_000 },
      // It would fit once, but leave less than one retained step for the next tool call.
      { tokensBefore: 262_000, settings: { reserveTokens: 16_384, keepRecentTokens: 3000 } },
      // A size Pi could not compute never counts as fitting.
      { tokensBefore: Number.NaN },
      { settings: {} },
    ]) {
      assert.isUndefined(compact(stale), JSON.stringify(stale));
    }
    assert.deepEqual(compact(), {
      compaction: {
        summary: "Earlier work",
        firstKeptEntryId: "e2",
        tokensBefore: 150_000,
        // Pi records it on the compaction entry, so its session totals bill the copy's call.
        usage: prepared.usage,
        details: { readFiles: [] },
      },
    });
    handlers.get("session_compact")!({}, {});
    assert.isUndefined(compact());
    await hand(prepared);
    await hand();
    assert.isUndefined(compact());
    // A native /model drops it and tells the scheduler to allow a new preparation.
    let status: string | undefined;
    const ui = {
      setStatus: (_key: string, text?: string) => {
        status = text;
      },
    };
    await (commands.get(PI_T3_COMPACTION_POINT_COMMAND) as (args: string, ctx: unknown) => unknown)(
      "",
      { ui },
    );
    await hand(prepared);
    handlers.get("model_select")!(
      { model: { provider: "openai", id: "small", contextWindow: 32_000 } },
      { ui },
    );
    assert.isTrue(JSON.parse(status!).cleared);
    assert.isUndefined(compact());
    await hand(prepared);
    handlers.get("session_shutdown")!({ reason: "reload" }, { ui });
    assert.deepEqual(JSON.parse(status!), { tokens: 0, cleared: true });
    assert.isUndefined(compact());
  });
});

describe("Pi upstream output-budget workaround", () => {
  it.each(["max_tokens"])("caps %s without changing the conversation or tools", async (key) => {
    const hook = await loadRequestHook();
    const payload = {
      model: "moonshotai/kimi-k2.6",
      messages: [{ role: "user", content: "hello" }],
      tools: [{ type: "function", function: { name: "read" } }],
      [key]: 231_969,
    };
    const result = hook({ payload }, { model: { provider: "openrouter" } });
    assert.equal(result?.[key], 32_768);
    assert.strictEqual(result?.messages, payload.messages);
    assert.strictEqual(result?.tools, payload.tools);
    assert.equal(result?.model, payload.model);
    assert.equal(payload[key], 231_969);
  });
});

async function loadInputHook(commands: ReadonlyArray<SkillCommand>) {
  const handlers = await loadHooks(commands);
  const hook = handlers.get("input");
  assert.isDefined(hook);
  return hook as InputHook;
}

describe("Pi skill references", () => {
  it("loads every selected skill once while preserving inline prose, whitespace, and images", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pi-skill-mentions-"));
    try {
      const alpha = NodePath.join(directory, "alpha.md");
      const beta = NodePath.join(directory, "beta.md");
      await NodeFSP.writeFile(alpha, "ALPHA_INSTRUCTIONS");
      await NodeFSP.writeFile(beta, "BETA_INSTRUCTIONS");
      const hook = await loadInputHook([
        { name: "skill:alpha", source: "skill", sourceInfo: { path: alpha } },
        { name: "skill:beta", source: "skill", sourceInfo: { path: beta } },
      ]);
      const text =
        "Please use the $alpha philosophy，＄beta。 And $alpha.\n```ts\n  const x = 1;\n```";
      const images = [{ type: "image", data: "fixture" }];
      const result = await hook({ text, images }, { ui: { notify: assert.fail } });
      assert.equal(result?.action, "transform");
      assert.isTrue(result?.text.startsWith(text + "\n\n"));
      assert.equal(result?.text.split("ALPHA_INSTRUCTIONS").length, 2);
      assert.equal(result?.text.split("BETA_INSTRUCTIONS").length, 2);
      assert.include(result?.text ?? "", `References are relative to ${directory}.`);
      assert.strictEqual(result?.images, images);
      const fullWidthOnly = await hook({ text: "＄beta" }, { ui: { notify: assert.fail } });
      assert.include(fullWidthOnly?.text ?? "", "BETA_INSTRUCTIONS");
      const bold = await hook({ text: "Use **$beta** now" }, { ui: { notify: assert.fail } });
      assert.include(bold?.text ?? "", "BETA_INSTRUCTIONS");
    } finally {
      await NodeFSP.rm(directory, { recursive: true });
    }
  });

  it("leaves unknown references and native skill commands for Pi", async () => {
    const hook = await loadInputHook([
      { name: "skill:alpha", source: "skill", sourceInfo: { path: "/unused" } },
    ]);
    for (const text of [
      "Explain $HOME",
      "/skill:alpha use $alpha",
      "Hello",
      "$missing",
      "Use ($alpha)",
      "Use the formula $alpha$ here.",
    ]) {
      assert.isUndefined(await hook({ text }, { ui: { notify: assert.fail } }));
    }
  });
});

describe("Pi MCP tool profiles", () => {
  it.each([
    ["lean", ["orchestrator_capabilities", "delegate_task", "task_status"]],
    ["full", ["orchestrator_capabilities", "delegate_task", "task_status", "preview_snapshot"]],
    ["unset", ["orchestrator_capabilities", "delegate_task", "task_status", "preview_snapshot"]],
  ] as const)("the %s tool profile registers only its tools", async (toolProfile, expected) => {
    const bridge = await loadMcpBridge({
      modern: true,
      toolSearchAvailable: true,
      ...(toolProfile === "unset" ? {} : { toolProfile }),
    });
    const gatewayContext = { model: { api: "openai-completions" }, ui: { notify: assert.fail } };
    await bridge.handlers.get("session_start")!({ systemPrompt: "" }, gatewayContext);
    await bridge.handlers.get("model_select")!({ systemPrompt: "" }, gatewayContext);
    const prefixed = expected.map((name) => `mcp__mncode__${name}`);
    assert.deepEqual(
      bridge.tools.filter((tool) => tool.name.startsWith("mcp__mncode__")).map((tool) => tool.name),
      prefixed,
    );
    assert.deepEqual(bridge.getActiveTools(), ["read", "tool_search", ...prefixed]);
    const prompt = await bridge.handlers.get("before_agent_start")!(
      { systemPrompt: "Pi system prompt" },
      gatewayContext,
    );
    assert.equal((prompt?.systemPrompt ?? "").includes("html_preview"), toolProfile !== "lean");
  });
});

describe("Pi T3 gateway provider registration", () => {
  const registrations = async (source: string, env: Record<string, string>) => {
    const registered: Array<[string, unknown]> = [];
    const runnable = NodeModule.stripTypeScriptTypes(
      source
        .replace(/^import .*;$/gm, "")
        .replace(/export default (async )?function (\w+)/, "async function $2"),
    );
    const entry = /async function (t3McpExtension|t3GatewayExtension)/.exec(runnable)![1];
    await NodeVM.runInNewContext(`${runnable}\n${entry}(pi)`, {
      process: { env, argv: [] },
      NodeFSP,
      NodePath,
      stripFrontmatter: (content: string) => content,
      pi: {
        on: () => undefined,
        getCommands: () => [],
        registerCommand: () => undefined,
        registerTool: () => undefined,
        registerProvider: (name: string, config: unknown) => registered.push([name, config]),
      },
    });
    return registered;
  };
  const env = {
    T3_GATEWAY_URL: "http://127.0.0.1:1/inference/rtx/v1",
    T3_GATEWAY_TOKEN: "gateway-secret",
    T3_GATEWAY_PROVIDER: "t3-rtx",
    T3_GATEWAY_MODELS: JSON.stringify([{ id: "GLM-5.3-Flash" }]),
  };

  it.each([
    ["T3's full extension", PI_T3_MCP_EXTENSION_SOURCE],
    ["the gateway-only extension", PI_T3_GATEWAY_EXTENSION_SOURCE],
  ])("%s registers the gateway with the token read from the environment", async (_, source) => {
    assert.deepEqual(await registrations(source, env), [
      [
        "t3-rtx",
        {
          baseUrl: "http://127.0.0.1:1/inference/rtx/v1",
          apiKey: "$T3_GATEWAY_TOKEN",
          api: "openai-completions",
          models: [{ id: "GLM-5.3-Flash" }],
        },
      ],
    ]);
    const { T3_GATEWAY_TOKEN: _token, ...withoutToken } = env;
    assert.deepEqual(await registrations(source, withoutToken), []);
  });
});
