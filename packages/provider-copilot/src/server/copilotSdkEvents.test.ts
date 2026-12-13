import type { SessionEvent } from "@microsoft/copilot-sdk";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type * as AcpSchema from "effect-acp/compat";

import type { AcpAdapterV2ExtensionContext } from "@t3tools/provider-acp/server/adapter";
import { makeCopilotSubagentRouting } from "@t3tools/provider-acp-registry/server/copilotAcp";

import {
  copilotPermissionDecision,
  copilotSdkClosesAssistantMessage,
  copilotSdkForkBoundary,
  copilotSdkForkFromTurn,
  copilotSdkHistoryMessage,
  copilotSdkInjectedSteerId,
  copilotSdkMcpAppDocument,
  copilotSdkMcpServers,
  copilotSdkProposedPlan,
  copilotSkillMentionCommand,
  copilotSkillSessionRoots,
  copilotSlashCommand,
  makeCopilotSdkEventTranslator,
} from "./copilotSdkEvents.ts";

const event = (type: string, data: unknown = {}, agentId?: string) =>
  ({ type, data, ...(agentId === undefined ? {} : { agentId }) }) as unknown as SessionEvent;

it("translates tool events into the ACP updates Copilot's native layer sends", () => {
  const translate = makeCopilotSdkEventTranslator();
  const path = "/repo/f1.ts";
  assert.deepEqual(
    translate(
      event("tool.execution_start", {
        toolCallId: "edit-1",
        toolName: "edit",
        toolTitle: "Editing file",
        arguments: { path, old_str: "a", new_str: "b" },
      }),
    ),
    [
      {
        sessionUpdate: "tool_call",
        toolCallId: "edit-1",
        title: "Editing file",
        kind: "edit",
        status: "pending",
        rawInput: { path, old_str: "a", new_str: "b" },
        locations: [{ path }],
      },
    ],
  );
  assert.deepEqual(
    translate(
      event("tool.execution_complete", {
        toolCallId: "edit-1",
        success: true,
        result: { content: "updated" },
      }),
    ),
    [
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "edit-1",
        status: "completed",
        content: [{ type: "diff", path, oldText: "a", newText: "b" }],
        rawOutput: { content: "updated" },
      },
    ],
  );
  assert.deepEqual(
    translate(
      event(
        "tool.execution_start",
        {
          toolCallId: "bash-1",
          toolName: "bash",
          arguments: { command: "echo hi", description: "Echo hi" },
        },
        "agent-a",
      ),
    ),
    [
      {
        sessionUpdate: "tool_call",
        toolCallId: "bash-1",
        title: "Echo hi",
        kind: "execute",
        status: "pending",
        rawInput: { command: "echo hi", description: "Echo hi" },
        _meta: { "github.com/copilot": { agentId: "agent-a" } },
      },
    ],
  );
  assert.deepEqual(
    translate(
      event("tool.execution_complete", {
        toolCallId: "bash-1",
        success: false,
        error: { message: "boom" },
      }),
    ),
    [
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "bash-1",
        status: "failed",
        content: [{ type: "content", content: { type: "text", text: "boom" } }],
        rawOutput: { message: "boom" },
      },
    ],
  );
});

it("fails the main agent's running tools on abort and leaves agent tools alone", () => {
  const translate = makeCopilotSdkEventTranslator();
  translate(event("tool.execution_start", { toolCallId: "main", toolName: "bash" }));
  translate(event("tool.execution_start", { toolCallId: "done", toolName: "bash" }));
  translate(event("tool.execution_complete", { toolCallId: "done", success: true }));
  translate(event("tool.execution_start", { toolCallId: "child", toolName: "bash" }, "agent-a"));
  translate(
    event("tool.execution_start", {
      toolCallId: "nested",
      toolName: "bash",
      parentToolCallId: "task-1",
    }),
  );

  assert.deepEqual(translate(event("abort", { reason: "user_initiated" })), [
    { sessionUpdate: "tool_call_update", toolCallId: "main", status: "failed" },
  ]);
  assert.deepEqual(translate(event("abort", { reason: "user_initiated" })), []);
});

// regression: a reply stayed hidden until a background agent let the turn end
it("closes the text segment only when the main agent finishes a message", () => {
  const translate = makeCopilotSdkEventTranslator();
  const closes = (data: unknown) =>
    translate(event("assistant.message", data)).some((update) =>
      copilotSdkClosesAssistantMessage({ sessionId: "s", update }),
    );
  assert.isTrue(closes({ content: "reply" }));
  assert.isFalse(closes({ content: "agent reply", parentToolCallId: "task-1" }));
});

it("surfaces a finished plan as a proposal", () => {
  const [update] = makeCopilotSdkEventTranslator()(
    event("exit_plan_mode.requested", {
      requestId: "r1",
      summary: "Add a file",
      planContent: "# Plan",
      actions: [],
      recommendedAction: "interactive",
    }),
  );
  assert.strictEqual(copilotSdkProposedPlan({ sessionId: "s", update: update! }), "# Plan");
  const [ordinaryTool] = makeCopilotSdkEventTranslator()(
    event("tool.execution_start", {
      toolCallId: "t1",
      toolName: "edit",
      arguments: { planContent: "not a plan" },
    }),
  );
  assert.isUndefined(copilotSdkProposedPlan({ sessionId: "s", update: ordinaryTool! }));
});

it("reads a slash command from behind T3's instruction prefix", () => {
  assert.deepEqual(copilotSlashCommand("/usage"), { name: "usage", input: undefined });
  assert.deepEqual(copilotSlashCommand("/review the auth code"), {
    name: "review",
    input: "the auth code",
  });
  assert.deepEqual(
    copilotSlashCommand("<t3_code_instructions>\nrules\n</t3_code_instructions>\n\n/usage"),
    {
      name: "usage",
      input: undefined,
    },
  );
  assert.isUndefined(copilotSlashCommand("use /usage please"));
  assert.isUndefined(copilotSlashCommand("/etc/hosts is a file"));
});

// `toEventId` is exclusive: stopping at the turn's own message would drop the turn from the fork.
it("forks a turn at the next user message, or at the head after the last turn", () => {
  const history = [
    { id: "u1", type: "user.message" },
    { id: "a1", type: "assistant.message" },
    { id: "u2", type: "user.message" },
    { id: "a2", type: "assistant.message" },
  ] as ReadonlyArray<Pick<SessionEvent, "id" | "type">>;
  assert.strictEqual(copilotSdkForkBoundary(history, "u1"), "u2");
  assert.isUndefined(copilotSdkForkBoundary(history, "u2"));
  const [update] = makeCopilotSdkEventTranslator()({
    ...event("user.message", { messageId: "m-1" }),
    id: "u1",
  } as SessionEvent);
  assert.strictEqual(
    copilotSdkForkFromTurn.nativeTurnId({ sessionId: "s", update: update! }),
    "u1",
  );
});

it.effect("reports a stopped subagent as cancelled, not completed", () =>
  Effect.gen(function* () {
    const finished: Array<string> = [];
    let onEvent: (payload: unknown) => Effect.Effect<void, never> = () => Effect.void;
    yield* makeCopilotSubagentRouting().registerExtensions({
      runtime: {
        handleExtNotification: (_method: string, _schema: unknown, handler: typeof onEvent) =>
          Effect.sync(() => {
            onEvent = handler;
          }),
      },
      finishSubagent: (notice: { readonly status: string }) =>
        Effect.sync(() => {
          finished.push(notice.status);
        }),
    } as unknown as AcpAdapterV2ExtensionContext);

    const end = (data: Record<string, unknown>) =>
      onEvent({ sessionId: "s", type: "subagent.completed", data: { toolCallId: "t", ...data } });
    yield* end({ cancelled: true });
    yield* end({});

    assert.deepEqual(finished, ["cancelled", "completed"]);
  }),
);

// The document can reach 5 MiB, and tool output is stored on the turn item.
it("hands an MCP tool's UI document over without keeping it in the tool output", () => {
  const translate = makeCopilotSdkEventTranslator();
  const started = translate(
    event("tool.execution_start", {
      toolCallId: "app-1",
      toolName: "weather-show_weather",
      mcpServerName: "weather",
      mcpToolName: "show_weather",
      arguments: { city: "Paris" },
    }),
  )[0] as { readonly _meta?: unknown };
  assert.deepEqual(started._meta, { serverId: "weather", toolName: "show_weather" });

  const uiResource = { uri: "ui://weather/card", mimeType: "text/html", text: "<h1>Hi</h1>" };
  const finished = translate(
    event("tool.execution_complete", {
      toolCallId: "app-1",
      success: true,
      result: { content: "Sunny", structuredContent: { sky: "sunny" }, uiResource },
    }),
  )[0] as { readonly _meta?: unknown; readonly rawOutput?: unknown };

  assert.deepEqual(finished.rawOutput, { content: "Sunny", structuredContent: { sky: "sunny" } });
  assert.deepEqual(copilotSdkMcpAppDocument(finished._meta, finished.rawOutput), {
    resourceUri: "ui://weather/card",
    contents: [uiResource],
    result: {
      content: [{ type: "text", text: "Sunny" }],
      structuredContent: { sky: "sunny" },
    },
  });
  assert.isUndefined(copilotSdkMcpAppDocument({}, finished.rawOutput));
});

it("marks each user message so the adapter can confirm a steer landed", () => {
  const [update] = makeCopilotSdkEventTranslator()(event("user.message", { messageId: "m-1" }));
  assert.strictEqual(
    copilotSdkInjectedSteerId({ sessionId: "s", update: update! } as AcpSchema.SessionNotification),
    "m-1",
  );
});

it("maps HTTP, SSE, and stdio MCP servers and skips unsupported transports", () => {
  assert.deepEqual(
    copilotSdkMcpServers([
      {
        type: "http",
        name: "t3-code",
        url: "http://127.0.0.1/mcp",
        headers: [{ name: "Authorization", value: "Bearer token" }],
      },
      {
        name: "user-stdio",
        command: "node",
        args: ["server.js"],
        env: [{ name: "API_KEY", value: "secret" }],
      },
      {
        type: "acp",
        name: "unsupported-acp",
        id: "acp-1",
      },
    ] as ReadonlyArray<AcpSchema.McpServer>),
    {
      "t3-code": {
        type: "http",
        url: "http://127.0.0.1/mcp",
        headers: { Authorization: "Bearer token" },
        tools: ["*"],
      },
      "user-stdio": {
        type: "stdio",
        command: "node",
        args: ["server.js"],
        env: { API_KEY: "secret" },
        tools: ["*"],
      },
    },
  );
});

it("rejects a permission unless an allow option was selected", () => {
  const selected = (optionId: string) =>
    copilotPermissionDecision({ outcome: { outcome: "selected", optionId } });
  assert.deepEqual(selected("allow_once"), { kind: "approve-once" });
  assert.deepEqual(selected("allow_always"), { kind: "approve-for-session" });
  assert.deepEqual(selected("reject_once"), { kind: "reject" });
  assert.deepEqual(
    copilotPermissionDecision({
      outcome: { outcome: "selected", optionId: "reject_once" },
      _meta: { feedback: "use pnpm instead" },
    }),
    { kind: "reject", feedback: "use pnpm instead" },
  );
  assert.deepEqual(copilotPermissionDecision({ outcome: { outcome: "cancelled" } }), {
    kind: "reject",
  });
});

it("replays complete messages from history, leaving out sub-agents", () => {
  assert.deepEqual(
    copilotSdkHistoryMessage(
      event("user.message", {
        content: "<t3_code_instructions>\nrules\n</t3_code_instructions>\n\nhi",
      }),
    ),
    { sessionUpdate: "user_message_chunk", content: { type: "text", text: "hi" } },
  );
  assert.deepEqual(copilotSdkHistoryMessage(event("user.message", { content: "hi" })), {
    sessionUpdate: "user_message_chunk",
    content: { type: "text", text: "hi" },
  });
  assert.deepEqual(
    copilotSdkHistoryMessage(event("assistant.message", { content: "yo", messageId: "m1" })),
    {
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "yo" },
      messageId: "m1",
    },
  );
  assert.deepEqual(
    copilotSdkHistoryMessage(event("assistant.reasoning", { content: "hm", reasoningId: "r1" })),
    {
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "hm" },
      messageId: "r1",
    },
  );
  for (const hidden of [
    event("assistant.message", { content: "", messageId: "m2" }),
    event("assistant.message", { content: "x", messageId: "m3", parentToolCallId: "t" }),
    event("user.message", { content: "task" }, "agent-1"),
  ]) {
    assert.isUndefined(copilotSdkHistoryMessage(hidden));
  }
});

it("clears MCP tool identity on abort and ignores prototype-key tool names", () => {
  const translate = makeCopilotSdkEventTranslator();
  translate(
    event("tool.execution_start", {
      toolCallId: "mcp-1",
      toolName: "toString",
      mcpServerName: "t3",
      mcpToolName: "search",
    }),
  );
  const aborted = translate(event("abort"));
  assert.deepEqual(aborted, [
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "mcp-1",
      status: "failed",
      _meta: { serverId: "t3", toolName: "search" },
    },
  ]);
  // After abort, the MCP identity is cleared rather than leaked on late output.
  assert.deepEqual(translate(event("tool.shell_output", { toolCallId: "mcp-1", text: "late" })), [
    {
      sessionUpdate: "tool_call_update",
      toolCallId: "mcp-1",
      content: [{ type: "content", content: { type: "text", text: "late" } }],
    },
  ]);
});

it("parses colon-namespaced slash commands and $skill mentions after T3 instructions", () => {
  const skills = [{ name: "grill-me" }, { name: "winui:winui-code-review" }];
  assert.deepEqual(copilotSlashCommand("/winui:winui-code-review MainPage.xaml"), {
    name: "winui:winui-code-review",
    input: "MainPage.xaml",
  });
  assert.deepEqual(
    copilotSkillMentionCommand(
      "<t3_code_instructions>\nrules\n</t3_code_instructions>\n\n<user_request>\n$grill-me about my plan\n</user_request>\n\n<runtime_info>env</runtime_info>",
      skills,
    ),
    { kind: "leading", name: "grill-me", input: "about my plan" },
  );
  assert.deepEqual(
    copilotSkillMentionCommand(
      "$grill-me about my plan\n\n<runtime_info>env</runtime_info>",
      skills,
    ),
    { kind: "leading", name: "grill-me", input: "about my plan" },
  );
  assert.deepEqual(copilotSkillMentionCommand("$grill-me repeat $grill-me", skills), {
    kind: "leading",
    name: "grill-me",
    input: "repeat $grill-me",
  });
  assert.deepEqual(copilotSkillMentionCommand("€winui:winui-code-review", skills), {
    kind: "leading",
    name: "winui:winui-code-review",
    input: undefined,
  });
  assert.deepEqual(
    copilotSkillMentionCommand(
      "Review with $winui:winui-code-review and $grill-me for $100",
      skills,
    ),
    { kind: "inline", names: ["winui:winui-code-review", "grill-me"] },
  );
  assert.isUndefined(copilotSkillMentionCommand("Costs $100 for $unknown", skills));
});

it("extracts explicit skill and plugin roots without builtins", () => {
  assert.deepEqual(
    copilotSkillSessionRoots([
      {
        name: "review",
        description: "",
        source: "project",
        userInvocable: true,
        enabled: true,
        path: "/repo/.agents/skills/review/SKILL.md",
      },
      {
        name: "grill-me",
        description: "",
        source: "personal-copilot",
        userInvocable: true,
        enabled: true,
        path: "C:\\Users\\dev\\.copilot\\skills\\grill-me\\SKILL.md",
      },
      {
        name: "winui-code-review",
        commandName: "winui:winui-code-review",
        description: "",
        source: "plugin",
        userInvocable: true,
        enabled: true,
        path: "C:\\Users\\dev\\.copilot\\installed-plugins\\_direct\\winui\\skills\\winui-code-review\\SKILL.md",
      },
      {
        name: "pr-stack",
        description: "",
        source: "builtin",
        userInvocable: true,
        enabled: true,
      },
    ]),
    {
      skillDirectories: ["/repo/.agents/skills", "C:\\Users\\dev\\.copilot\\skills"],
      pluginDirectories: ["C:\\Users\\dev\\.copilot\\installed-plugins\\_direct\\winui"],
    },
  );
});
