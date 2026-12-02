// @effect-diagnostics nodeBuiltinImport:off -- Pi extensions run outside Effect; these tests exercise their native filesystem boundary.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeOS from "node:os";
import * as NodeModule from "node:module";
import * as NodeVM from "node:vm";
import { assert, describe, it } from "@effect/vitest";
import { PULL_REQUEST_LINKING_INSTRUCTIONS } from "@t3tools/provider-core/server/runtimeInstructions";

import {
  PI_T3_MCP_EXTENSION_SOURCE,
  PI_T3_SERVICE_TIER_COMMAND,
  T3_PI_PROVIDER_FAMILY_ENV,
} from "./mcpExtensionSource.ts";
import { loadMcpBridge } from "./mcpBridge.testkit.ts";
import {
  CODEY_TASK_LIST_ENV,
  CODEY_TASK_LIST_SOURCE,
  CODEY_TASK_LIST_SOURCE_FIELD,
} from "./codeyTaskList.ts";

type RequestHook = (
  event: { payload: unknown },
  ctx: { model: { provider: string; serviceTiers?: ReadonlyArray<{ id: string }> } },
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
  options: {
    environment?: Record<string, string>;
    taskList?: { source: string; enabled: boolean };
  } = {},
) {
  const { environment, taskList } = options;
  const handlers = new Map<string, unknown>();
  const source = NodeModule.stripTypeScriptTypes(
    PI_T3_MCP_EXTENSION_SOURCE.replace(/^import .*;$/gm, "").replace(
      "export default async function",
      "async function",
    ),
  );
  await NodeVM.runInNewContext(`${source}\nt3McpExtension(pi)`, {
    process: {
      env: {
        T3_PI_RUNTIME_MODE: taskList ? "approval-required" : undefined,
        [CODEY_TASK_LIST_ENV]: taskList?.enabled ? "1" : undefined,
        ...environment,
      },
      argv,
    },
    NodeFSP,
    NodePath,
    stripFrontmatter: (content: string) => content,
    pi: {
      on: (name: string, handler: unknown) => handlers.set(name, handler),
      registerCommand: () => {},
      getCommands: () => commands,
      getAllTools: () =>
        taskList ? [{ name: "update_plan", sourceInfo: { path: taskList.source } }] : [],
    },
  });
  return handlers;
}

it.each([
  { enabled: true, source: CODEY_TASK_LIST_SOURCE, trusted: true },
  { enabled: true, source: "/project/pretender.ts", trusted: false },
  { enabled: false, source: CODEY_TASK_LIST_SOURCE, trusted: false },
])(
  "only attests the Codey builtin and skips its read-only approval ($source, enabled=$enabled)",
  async (fixture) => {
    const hooks = await loadHooks([], [], { taskList: fixture });
    const call = hooks.get("tool_call") as (
      event: { toolName: string; input: unknown },
      context: { ui: { confirm: () => Promise<boolean> } },
    ) => Promise<{ block: boolean } | undefined>;
    const result = hooks.get("tool_result") as (event: {
      toolName: string;
      isError: boolean;
      details: unknown;
    }) => { details: Record<string, unknown> } | undefined;
    const context = { ui: { confirm: async () => false } };
    const event = { toolName: "update_plan", input: { plan: [] } };
    assert.equal((await call(event, context))?.block ?? false, !fixture.trusted);
    assert.isTrue(
      (await call({ toolName: "bash", input: { command: "echo fixture" } }, context))?.block,
    );
    const details = { codeyTaskList: { version: 1, plan: [] } };
    const tested = result({ ...event, isError: false, details });
    assert.equal(
      tested?.details[CODEY_TASK_LIST_SOURCE_FIELD],
      fixture.trusted ? CODEY_TASK_LIST_SOURCE : undefined,
    );
    if (fixture.enabled && !fixture.trusted) {
      const spoofed = result({
        ...event,
        isError: false,
        details: { ...details, [CODEY_TASK_LIST_SOURCE_FIELD]: CODEY_TASK_LIST_SOURCE },
      });
      assert.notProperty(spoofed?.details, CODEY_TASK_LIST_SOURCE_FIELD);
    }
    assert.isUndefined(result({ ...event, isError: true, details }));
  },
);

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
    {
      name: "when an earlier extension forces the system prompt",
      events: [
        {
          systemPrompt: "forced",
          systemPromptOptions: { sections: {}, forceSystemPrompt: "forced" },
        },
      ],
    },
  ])("appends guidance $name", async ({ events }) => {
    const bridge = await loadMcpBridge();
    const hook = bridge.handlers.get("before_agent_start")!;
    for (const event of events) {
      const result = await hook(event, { ui: { notify: assert.fail } });
      assert.isDefined(result);
      assert.isTrue(result!.systemPrompt.startsWith(`${event.systemPrompt}\n\n`));
      assert.include(result!.systemPrompt, "orchestrator_capabilities");
      assert.include(result!.systemPrompt, PULL_REQUEST_LINKING_INSTRUCTIONS);
    }
  });

  it("sets the guidance section on Pi builds with prompt sections", async () => {
    const bridge = await loadMcpBridge();
    const sections: Record<string, string> = {};
    const result = await bridge.handlers.get("before_agent_start")!(
      { systemPrompt: "base", systemPromptOptions: { sections } },
      { ui: { notify: assert.fail } },
    );
    assert.isUndefined(result);
    assert.include(sections.t3_code_orchestration, "orchestrator_capabilities");
    assert.include(sections.t3_code_orchestration, PULL_REQUEST_LINKING_INSTRUCTIONS);
  });
});

describe("Pi project trust", () => {
  it.each([
    { name: "a trusted folder", trusted: true, argv: [], notices: 0 },
    { name: "an untrusted folder", trusted: false, argv: [], notices: 1 },
    { name: "--no-approve", trusted: false, argv: ["--approve", "-na"], notices: 0 },
  ])("sends $notices trust notice per session for $name", async ({ trusted, argv, notices }) => {
    const sent: string[] = [];
    const ctx = {
      cwd: "/repo",
      isProjectTrusted: () => trusted,
      ui: { notify: (message: string) => sent.push(message) },
    };
    // Pi reruns extension factories on session replacement without asking about trust again.
    for (const _session of [1, 2]) {
      const handlers = (await loadHooks([], ["node", "pi", ...argv])) as Map<
        string,
        (event: unknown, ctx: unknown) => unknown
      >;
      for (const _turn of [1, 2]) await handlers.get("before_agent_start")!({}, ctx);
    }
    assert.equal(sent.length, notices * 2);
    for (const message of sent)
      assert.include(message, "for /repo because the folder is not trusted");
  });

  it("uses the Codey name, data directory and Y3 guidance for Codey only", async () => {
    const run = async (environment: Record<string, string>) => {
      const messages: string[] = [];
      const handlers = await loadHooks([], ["node", "launcher"], { environment });
      const hook = handlers.get("before_agent_start") as (event: unknown, ctx: unknown) => unknown;
      await hook(
        {},
        {
          cwd: "/example/worktree",
          isProjectTrusted: () => false,
          ui: { notify: (message: string) => messages.push(message) },
        },
      );
      assert.lengthOf(messages, 1);
      return messages[0]!;
    };
    const codey = await run({ [T3_PI_PROVIDER_FAMILY_ENV]: "codey" });
    assert.include(codey, "Codey did not load project settings");
    assert.include(codey, "~/.codey/agent");
    assert.include(codey, "CODEY_CODING_AGENT_DIR");
    assert.include(codey, "Y3 Code");
    assert.notMatch(codey, /\bPi\b|PI_CODING_AGENT_DIR|T3 Code|--approve/);
    const pi = await run({});
    assert.include(pi, "Pi did not load project settings");
    assert.include(pi, "PI_CODING_AGENT_DIR");
    assert.include(pi, "Y3 Code");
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
    const tool = bridge.tools.find((tool) => tool.name === "mcp__t3-code__preview_snapshot")!;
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

  it.each([false, true])(
    "preserves image-only results and error status, isError=%s",
    async (isError) => {
      const image = { type: "image", data: "AAAA", mimeType: "image/png" };
      const result = { content: [image], isError };
      const bridge = await loadMcpBridge({ result });
      const output = await bridge.tools[0]!.execute("image", {});
      assert.deepEqual(output.content[0], image);
      assert.equal(output.content.length, isError ? 2 : 1);
      if (isError) assert.include(output.content[1]?.text ?? "", "returned an error");
      assert.equal(output.isError, isError ? true : undefined);
      assert.deepEqual(output.structuredContent, result);
    },
  );

  it("uses structured output as model text when content is empty", async () => {
    const result = { content: [], structuredContent: { count: 2 } };
    const bridge = await loadMcpBridge({ result });
    const output = await bridge.tools[0]!.execute("structured", {});
    assert.deepEqual(output.content, [{ type: "text", text: '{"count":2}' }]);
    assert.deepEqual(output.structuredContent, result);
  });
});

describe("Codey Computer Use MCP catalog", () => {
  const toolNames = [
    "computer_use_request_access",
    "computer_use_get_window_state",
    "computer_use_click_control",
    "computer_use_enter_text",
  ];
  const stateTool = "mcp__t3-code__computer_use_get_window_state";
  const regularTool = "mcp__t3-code__preview_snapshot";

  async function loadComputerUseBridge(result?: unknown, api = "openai-completions") {
    type Tool = Awaited<ReturnType<typeof loadMcpBridge>>["tools"][number];
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const tools = new Map<string, Tool>();
    const diagnostics: unknown[][] = [];
    const log = (...args: unknown[]) => diagnostics.push(args);
    const calls: string[] = [];
    let active = new Set<string>();
    let availability: "disabled" | "eligible" | "failed" = "disabled";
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
          [T3_PI_PROVIDER_FAMILY_ENV]: "codey",
        },
      },
      AbortSignal,
      Type: { Unsafe: (schema: unknown) => schema },
      console: { log, info: log, debug: log, warn: log, error: log },
      fetch: async (_url: string, transport: { body: string }) => {
        const request = JSON.parse(transport.body) as {
          id?: number;
          method: string;
          params?: { name: string };
        };
        let output: unknown = {};
        if (request.method === "tools/list") {
          if (availability === "failed") return new Response("temporary outage", { status: 503 });
          output = {
            tools: ["preview_snapshot", ...(availability === "eligible" ? toolNames : [])].map(
              (name) => ({ name, inputSchema: { type: "object" } }),
            ),
          };
        } else if (request.method === "tools/call") {
          const name = request.params!.name;
          calls.push(name);
          if (name === "computer_use_get_window_state" && result instanceof Response) return result;
          output = name === "computer_use_get_window_state" ? result : { content: [] };
        }
        return Response.json({ jsonrpc: "2.0", id: request.id, result: output });
      },
      pi: {
        on: (name: string, handler: (event: unknown, ctx: unknown) => unknown) =>
          handlers.set(name, handler),
        registerCommand: () => {},
        registerMcpServer: () => {},
        registerTool: (tool: Tool) => {
          const autoActive = (entry: Tool | undefined) =>
            entry?.exposure === "direct" || entry?.exposure === "model-only";
          if (tool.exposure === "hidden") active.delete(tool.name);
          if (autoActive(tool) && !autoActive(tools.get(tool.name))) active.add(tool.name);
          tools.set(tool.name, tool);
        },
        getAllTools: () => [
          ...tools.values(),
          { name: "tool_search", sourceInfo: { path: "builtin:tool-search" } },
        ],
        getActiveTools: () => [...active],
        setActiveTools: (names: string[]) => {
          active = new Set(names.filter((name) => tools.get(name)?.exposure !== "hidden"));
        },
      },
    });
    const context = { model: { api }, ui: { notify: log } };
    const event = { systemPrompt: "base" };
    await handlers.get("session_start")!(event, context);
    return {
      tools,
      calls,
      diagnostics,
      active: () => [...active],
      searchable: () =>
        [...tools.values()].filter((tool) => tool.exposure === "deferred").map((tool) => tool.name),
      turn: async (next: typeof availability) => {
        availability = next;
        await handlers.get("before_agent_start")!(event, context);
      },
    };
  }

  it("discovers Computer Use on the first eligible turn of an existing session", async () => {
    const bridge = await loadComputerUseBridge();
    assert.deepEqual(bridge.searchable(), [regularTool]);
    assert.isFalse(bridge.active().some((name) => name.includes("__computer_use_")));
    await bridge.turn("eligible");
    const publicNames = toolNames.map((name) => "mcp__t3-code__" + name);
    assert.includeMembers(bridge.active(), publicNames);
    assert.sameMembers(bridge.searchable(), [regularTool, ...publicNames]);
  });

  it.each([
    { availability: "disabled", api: "openai-completions" },
    { availability: "failed", api: "anthropic-messages" },
  ] as const)(
    "deactivates both names and removes search exposure when the catalog is $availability",
    async ({ availability, api }) => {
      const bridge = await loadComputerUseBridge(undefined, api);
      await bridge.turn("eligible");
      const previouslyLoaded = bridge.tools.get(stateTool)!;
      const alias = "mcp__t3_code__computer_use_get_window_state";
      const previouslyActive = api === "openai-completions" ? stateTool : alias;
      assert.include(bridge.active(), previouslyActive);
      await bridge.turn(availability);
      assert.isFalse(bridge.active().some((name) => name.includes("__computer_use_")));
      assert.deepEqual(bridge.searchable(), [regularTool]);
      assert.equal(bridge.tools.get(alias)?.exposure, "hidden");
      assert.isTrue((await previouslyLoaded.execute("stale", {})).isError);
      assert.deepEqual(bridge.calls, []);
      assert.notExists((await bridge.tools.get(regularTool)!.execute("regular", {})).isError);
      await bridge.turn("eligible");
      assert.include(bridge.active(), previouslyActive);
      assert.include(bridge.searchable(), stateTool);
    },
  );

  it("forwards window state and PNG content without including payloads in diagnostics", async () => {
    const content = [
      { type: "text", text: "private-computer-use-model-ax-26f1a4" },
      {
        type: "image",
        data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGN4ftH7PwAHqQMDf6TyagAAAABJRU5ErkJggg==",
        mimeType: "image/png",
      },
    ];
    const bridge = await loadComputerUseBridge({ content });
    await bridge.turn("eligible");
    const output = await bridge.tools.get(stateTool)!.execute("screenshot", {});
    assert.deepEqual(output.content, content);
    assert.deepEqual(bridge.diagnostics, []);
  });

  it("does not expose private response bodies in Computer Use transport errors", async () => {
    const bridge = await loadComputerUseBridge(new Response("private AX text", { status: 502 }));
    await bridge.turn("eligible");
    const error: unknown = await bridge.tools
      .get(stateTool)!
      .execute("screenshot", {})
      .catch((err: unknown) => err);
    assert.equal(String(error), "Error: Computer Use MCP request failed.");
    assert.deepEqual(bridge.diagnostics, []);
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
      "mcp__t3_code__orchestrator_capabilities",
      "mcp__t3_code__delegate_task",
      "mcp__t3_code__task_status",
      "mcp__t3_code__preview_snapshot",
    ];
    const publicDirect = [
      "mcp__t3-code__orchestrator_capabilities",
      "mcp__t3-code__delegate_task",
      "mcp__t3-code__task_status",
    ];
    assert.sameMembers(bridge.getActiveTools(), [
      "read",
      "tool_search",
      ...publicDirect,
      "mcp__t3_code__preview_snapshot",
    ]);
    assert.deepEqual(bridge.declaredTools(), publicDirect);
    assert.deepEqual(
      bridge.tools
        .filter((tool) => tool.name.startsWith("mcp__t3-code__"))
        .map((tool) => [tool.name, tool.exposure]),
      [
        ["mcp__t3-code__orchestrator_capabilities", "direct"],
        ["mcp__t3-code__delegate_task", "direct"],
        ["mcp__t3-code__task_status", "direct"],
        ["mcp__t3-code__preview_snapshot", "deferred"],
      ],
    );
    assert.deepEqual(
      bridge.tools
        .filter((tool) => tool.name.startsWith("mcp__t3_code__"))
        .map((tool) => [tool.name, tool.exposure]),
      aliases.map((name) => [name, "model-only"]),
    );
    const result = await bridge.tools
      .find((tool) => tool.name === "mcp__t3-code__preview_snapshot")!
      .execute("call-1", { depth: 2 });
    assert.equal(result.content[0]?.text, "browser snapshot");
    assert.equal(bridge.requests.at(-1)?.method, "tools/call");
  });

  it.each(["anthropic-messages", "openai-responses", "openai-completions"])(
    "declares the secret card for %s after a timeout and a restored loadout without tool search",
    async (api) => {
      const toolName = "mcp__t3-code__request_secret";
      const bridge = await loadMcpBridge({
        modern: true,
        toolSearchAvailable: true,
        activatesOnRegistration: true,
        includeSecretRequest: true,
        result: { structuredContent: { status: "timed_out" } },
      });
      const context = { ...discoveryContext, model: { api } };
      const event = { systemPrompt: "" };
      await bridge.handlers.get("session_start")!(event, context);
      assert.include(bridge.declaredTools(), toolName);
      const first = await bridge.callModelTool(toolName, {
        label: "Test token",
        clientRequestId: "first-card",
      });
      assert.deepEqual(first.structuredContent, { structuredContent: { status: "timed_out" } });
      bridge.restoreActiveTools(["read", "tool_search"]);
      await bridge.handlers.get("session_tree")!(event, context);
      await bridge.handlers.get("before_agent_start")!(event, context);
      assert.include(bridge.declaredTools(), toolName);
      assert.notInclude(bridge.declaredTools(), "mcp__t3_code__request_secret");
      const retry = { label: "Test token", clientRequestId: "retry-card" };
      assert.notEqual((await bridge.callModelTool(toolName, retry)).isError, true);
      assert.deepEqual(
        bridge.requests.filter(({ method }) => method === "tools/call").at(-1)?.params,
        { name: "request_secret", arguments: retry },
      );
    },
  );

  it("does not re-enable an explicitly excluded secret request", async () => {
    const bridge = await loadMcpBridge({
      modern: true,
      toolSearchAvailable: true,
      activatesOnRegistration: true,
      includeSecretRequest: true,
      allowsTool: (name) => name !== "mcp__t3-code__request_secret",
    });
    const event = { systemPrompt: "" };
    await bridge.handlers.get("session_start")!(event, discoveryContext);
    await bridge.handlers.get("session_tree")!(event, discoveryContext);
    assert.notInclude(bridge.declaredTools(), "mcp__t3-code__request_secret");
    assert.isTrue((await bridge.callModelTool("mcp__t3_code__request_secret", {})).isError);
    assert.isFalse(bridge.requests.some(({ method }) => method === "tools/call"));
  });

  it("restores gateway declarations after model switches and older tree loadouts without excluded tools", async () => {
    const bridge = await loadMcpBridge({
      modern: true,
      toolSearchAvailable: true,
      allowsTool: (name) => name !== "mcp__t3-code__delegate_task",
      activatesOnRegistration: true,
    });
    const event = { systemPrompt: "" };
    await bridge.handlers.get("session_start")!(event, discoveryContext);
    assert.notInclude(bridge.getActiveTools(), "mcp__t3_code__delegate_task");
    const gatewayContext = { model: { api: "openai-completions" }, ui: { notify: assert.fail } };
    await bridge.handlers.get("model_select")!(event, gatewayContext);
    bridge.restoreActiveTools(["read", "mcp__t3-code__task_status"]);
    await bridge.handlers.get("session_tree")!(event, gatewayContext);
    assert.deepEqual(bridge.getActiveTools(), [
      "read",
      "mcp__t3-code__task_status",
      "tool_search",
      "mcp__t3-code__orchestrator_capabilities",
      "mcp__t3-code__preview_snapshot",
    ]);
    await bridge.handlers.get("model_select")!(event, discoveryContext);
    assert.equal(
      bridge.tools.find((tool) => tool.name === "mcp__t3-code__preview_snapshot")?.exposure,
      "deferred",
    );
    assert.include(bridge.getActiveTools(), "mcp__t3-code__preview_snapshot");
  });

  it("keeps Pi's canonical MCP tool names callable by the model without declaring them twice", async () => {
    const bridge = await loadMcpBridge({
      modern: true,
      toolSearchAvailable: true,
      activatesOnRegistration: true,
    });
    const canonicalNames = [
      "mcp__t3_code__orchestrator_capabilities",
      "mcp__t3_code__delegate_task",
      "mcp__t3_code__task_status",
      "mcp__t3_code__preview_snapshot",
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
      bridge.declaredTools().filter((name) => name.startsWith("mcp__t3_code__"));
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
      "mcp__t3-code__orchestrator_capabilities",
      "mcp__t3-code__delegate_task",
      "mcp__t3-code__task_status",
    ]);
    await bridge.handlers.get("session_tree")!(event, discoveryContext);
    assert.deepEqual(
      await unreachableCanonicalNames(),
      [],
      "model calls to these names fail with Tool not found after an older tree loadout",
    );
    assert.deepEqual(declaredCanonicalNames(), [], "declared twice after an older tree loadout");
    assert.isFalse(
      bridge.callableTools().some((name) => name.startsWith("mcp__t3_code__")),
      "aliases duplicate the codemode catalog",
    );

    const requestCount = bridge.requests.length;
    bridge.restoreActiveTools(
      bridge.getActiveTools().filter((name) => name !== "mcp__t3-code__delegate_task"),
    );
    const late = await bridge.callModelTool("mcp__t3_code__delegate_task", {});
    assert.isTrue(late.isError, "an alias runs after its public tool was switched off");
    assert.equal(bridge.requests.length, requestCount);

    bridge.restoreActiveTools(["read", "mcp__t3-code__task_status"]);
    await bridge.handlers.get("session_tree")!(event, discoveryContext);
    assert.deepEqual(
      await unreachableCanonicalNames(),
      ["mcp__t3_code__orchestrator_capabilities", "mcp__t3_code__delegate_task"],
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
      const publicTools = bridge.tools.filter((tool) => tool.name.startsWith("mcp__t3-code__"));
      assert.equal(publicTools.length, 4);
      assert.isTrue(
        publicTools.every((tool) => tool.exposure === undefined || tool.exposure === "direct"),
      );
      assert.deepEqual(
        bridge.tools
          .filter((tool) => tool.name.startsWith("mcp__t3_code__"))
          .map((tool) => tool.exposure),
        mode === "legacy Pi" ? [] : ["model-only", "model-only", "model-only", "model-only"],
      );
      const tool = bridge.tools.find((tool) => tool.name === "mcp__t3-code__preview_snapshot");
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
  it.each([{ type: "object" }, {}])(
    "declares empty properties on object schemas that omit them: %j",
    async (inputSchema) => {
      const bridge = await loadMcpBridge({ inputSchema });
      assert.isAbove(bridge.tools.length, 0);
      for (const tool of bridge.tools) {
        assert.deepEqual(tool.parameters, { type: "object", properties: {} });
      }
    },
  );

  it("keeps both PR-link names callable when the host description says Y3 Code", async () => {
    const name = "link_pull_request";
    const description = "Link a PR so Y3 Code can show its status.";
    const bridge = await loadMcpBridge({ modern: true, additionalTools: [{ name, description }] });
    await bridge.handlers.get("session_start")!(
      { systemPrompt: "" },
      { model: { api: "openai-completions" }, ui: { notify: assert.fail } },
    );
    assert.equal(
      bridge.tools.find((tool) => tool.name === "mcp__t3-code__" + name)?.description,
      description,
    );
    for (const prefix of ["mcp__t3-code__", "mcp__t3_code__"]) {
      const args = { url: "https://github.com/acme/app/pull/1" };
      const result = await bridge.callModelTool(prefix + name, args);
      assert.notExists(result.isError);
      assert.deepEqual(bridge.requests.at(-1)?.params, { name, arguments: args });
    }
  });

  it("keeps declared properties and other schema keywords", async () => {
    const inputSchema = {
      type: "object",
      properties: { depth: { type: "number" } },
      required: ["depth"],
      additionalProperties: false,
    };
    const bridge = await loadMcpBridge({ inputSchema });
    for (const tool of bridge.tools) {
      assert.deepEqual(tool.parameters, inputSchema);
    }
  });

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
    const aliases = bridge.tools.filter((tool) => tool.name.startsWith("mcp__t3_code__"));
    assert.isAbove(aliases.length, 0);
    for (const alias of aliases) {
      const label = alias.name.slice("mcp__t3_code__".length);
      const publicTool = bridge.tools.find((tool) => tool.name === "mcp__t3-code__" + label)!;
      assert.deepEqual(publicTool.parameters, inputSchema);
      assert.deepEqual(alias.parameters, { type: "object", properties: {} });
      assert.equal(alias.description, "Same as mcp__t3-code__" + label + ".");
    }
    await bridge.callModelTool("mcp__t3_code__preview_snapshot", { depth: 2 });
    assert.deepEqual(JSON.parse(JSON.stringify(bridge.requests.at(-1))).params, {
      name: "preview_snapshot",
      arguments: { depth: 2 },
    });
  });
});

describe("Pi tool discovery permissions", () => {
  it.each(["approval-required", "auto-accept-edits", "auto"])(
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
      for (const prefix of ["mcp__t3-code__", "mcp__t3_code__"]) {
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
        (await hook({ toolName: "mcp__t3-code__orchestrator_capabilities", input: {} }, ctx))
          ?.block,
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
    const result = await toolCall!({ toolName: "mcp__t3-code__preview_snapshot", input: {} }, ctx);
    assert.equal(result?.block, true);
    assert.deepEqual(confirmations, ["Allow mcp__t3-code__preview_snapshot?"]);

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

    await hook.setServiceTier("");
    assert.isUndefined(hook({ payload }, { model: sol }));
  });
});

describe("Pi upstream output-budget workaround", () => {
  it.each(["max_tokens", "max_completion_tokens"])(
    "caps %s without changing the conversation or tools",
    async (key) => {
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
    },
  );

  it("preserves smaller budgets and other providers' payloads", async () => {
    const hook = await loadRequestHook();
    for (const payload of [{ max_tokens: 8192 }, { max_completion_tokens: 32_768 }, {}, null]) {
      assert.isUndefined(hook({ payload }, { model: { provider: "openrouter" } }));
    }
    assert.isUndefined(
      hook({ payload: { max_tokens: 231_969 } }, { model: { provider: "anthropic" } }),
    );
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
        "Please use the $alpha philosophy, then $beta and $alpha\n```ts\n  const x = 1;\n```";
      const images = [{ type: "image", data: "fixture" }];
      const result = await hook({ text, images }, { ui: { notify: assert.fail } });
      assert.equal(result?.action, "transform");
      assert.isTrue(result?.text.startsWith(text + "\n\n"));
      assert.equal(result?.text.split("ALPHA_INSTRUCTIONS").length, 2);
      assert.equal(result?.text.split("BETA_INSTRUCTIONS").length, 2);
      assert.include(result?.text ?? "", `References are relative to ${directory}.`);
      assert.strictEqual(result?.images, images);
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
      "Use $alpha, then continue",
      "Use ($alpha)",
    ]) {
      assert.isUndefined(await hook({ text }, { ui: { notify: assert.fail } }));
    }
  });

  it("loads additional chips without duplicating a leading native skill", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pi-skill-mentions-"));
    try {
      const path = NodePath.join(directory, "beta.md");
      await NodeFSP.writeFile(path, "BETA_INSTRUCTIONS");
      const hook = await loadInputHook([
        { name: "skill:alpha", source: "skill", sourceInfo: { path: "/unused" } },
        { name: "skill:beta", source: "skill", sourceInfo: { path } },
      ]);
      const text = "/skill:alpha use $alpha and $beta";
      const result = await hook({ text }, { ui: { notify: assert.fail } });
      assert.isTrue(result?.text.startsWith(text + "\n\n"));
      assert.notInclude(result?.text ?? "", '<skill name="alpha"');
      assert.include(result?.text ?? "", "BETA_INSTRUCTIONS");
    } finally {
      await NodeFSP.rm(directory, { recursive: true });
    }
  });

  it("reports an unreadable skill without deleting its reference or other selected instructions", async () => {
    const directory = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "pi-skill-mentions-"));
    try {
      const path = NodePath.join(directory, "readable.md");
      await NodeFSP.writeFile(path, "READABLE_INSTRUCTIONS");
      const hook = await loadInputHook([
        {
          name: "skill:missing",
          source: "skill",
          sourceInfo: { path: NodePath.join(directory, "missing.md") },
        },
        { name: "skill:readable", source: "skill", sourceInfo: { path } },
      ]);
      const notices: string[] = [];
      const text = "Use $missing and $readable";
      const result = await hook(
        { text },
        {
          ui: {
            notify: (message) => {
              notices.push(message);
            },
          },
        },
      );
      assert.isTrue(result?.text.startsWith(text + "\n\n"));
      assert.include(result?.text ?? "", "READABLE_INSTRUCTIONS");
      assert.equal(notices.length, 1);
      assert.include(notices[0] ?? "", "Could not load skill missing");
    } finally {
      await NodeFSP.rm(directory, { recursive: true });
    }
  });
});
