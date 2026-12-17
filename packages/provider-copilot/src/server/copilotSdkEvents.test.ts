import type { PermissionRequest, SessionEvent } from "@microsoft/copilot-sdk";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import type * as AcpSchema from "effect-acp/compat";

import type { AcpAdapterV2ExtensionContext } from "@t3tools/provider-acp/server/adapter";
import { makeCopilotSubagentRouting } from "@t3tools/provider-acp-registry/server/copilotAcp";

import {
  copilotApprovalPresentation,
  copilotPermissionDecision,
  copilotSdkClosesAssistantMessage,
  copilotSdkForkBoundary,
  COPILOT_STEER_TURN_ID,
  copilotSdkForkFromTurn,
  copilotSdkHistoryMessage,
  copilotSdkInjectedSteerId,
  copilotSdkMcpAppDocument,
  copilotSdkMcpServers,
  copilotSdkProposedPlan,
  copilotSdkTodoPlan,
  copilotSessionApproval,
  copilotSkillCommandNames,
  copilotSkillCommandText,
  copilotSlashCommand,
  makeCopilotAutopilotSummary,
  makeCopilotSdkEventTranslator,
  makeCopilotTodoScope,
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

it("shows the files a patch changed, created, moved and deleted", () => {
  const edits = [
    { path: "C:\\repo\\a.txt", kind: "edit" },
    { path: "C:\\repo\\my dir\\new.txt", kind: "create" },
    { path: "C:\\repo\\to.txt", kind: "create" },
    { path: "C:\\repo\\from.txt", kind: "delete" },
    { path: "C:\\repo\\gone.txt", kind: "delete" },
  ];
  // As Copilot CLI 1.0.125 writes it.
  const detailedContent = [
    "\ndiff --git a/C:/repo/a.txt b/C:/repo/a.txt\nindex 0000000..0000000 100644\n--- a/C:/repo/a.txt\n+++ b/C:/repo/a.txt\n@@ -1,2 +1,2 @@\n one\n--- two\n+++ TWO\n\n",
    "\ndiff --git a/C:/repo/my dir/new.txt b/C:/repo/my dir/new.txt\ncreate file mode 100644\nindex 0000000..0000000\n--- a/dev/null\n+++ b/C:/repo/my dir/new.txt\ncopilot:whole-file-v1\n@@ -1,0 +1,1 @@\n+hi\n\n",
    "\ndiff --git a/C:/repo/from.txt b/C:/repo/to.txt\nindex 0000000..0000000 100644\n--- a/C:/repo/from.txt\n+++ b/C:/repo/to.txt\n@@ -0,0 +0,0 @@\n\n",
    "\ndiff --git a/C:/repo/gone.txt b/dev/null\nindex 0000000..0000000 100644\n--- a/C:/repo/gone.txt\n+++ b/dev/null\ncopilot:whole-file-v1\n@@ -1,1 +0,0 @@\n-bye\n\n",
  ].join("");
  const patched = (detailed: string, root = "C:\\") => {
    const translate = makeCopilotSdkEventTranslator();
    translate(event("tool.execution_start", { toolCallId: "p", toolName: "apply_patch" }));
    const [done] = translate(
      event("tool.execution_complete", {
        toolCallId: "p",
        success: true,
        fileEdits: edits.map((edit) => ({
          ...edit,
          path: root === "/" ? edit.path.slice(2).replaceAll("\\", "/") : edit.path,
        })),
        result: { content: "Modified", detailedContent: detailed },
      }),
    );
    return done;
  };
  assert.deepInclude(patched(detailedContent), {
    content: [
      {
        type: "diff",
        changes: [{ operation: "modify", path: "C:\\repo\\a.txt" }],
        patch: { format: "git_patch", text: "@@ -1,2 +1,2 @@\n one\n--- two\n+++ TWO\n" },
      },
      {
        type: "diff",
        changes: [{ operation: "add", path: "C:\\repo\\my dir\\new.txt" }],
        patch: { format: "git_patch", text: "@@ -1,0 +1,1 @@\n+hi\n" },
      },
      {
        type: "diff",
        changes: [{ operation: "move", path: "C:\\repo\\to.txt", oldPath: "C:\\repo\\from.txt" }],
        patch: {
          format: "git_patch",
          text: [
            'diff --git "a/C:\\\\repo\\\\from.txt" "b/C:\\\\repo\\\\to.txt"',
            "similarity index 100%",
            'rename from "C:\\\\repo\\\\from.txt"',
            'rename to "C:\\\\repo\\\\to.txt"',
            "",
          ].join("\n"),
        },
      },
      {
        type: "diff",
        changes: [{ operation: "delete", path: "C:\\repo\\gone.txt" }],
        patch: { format: "git_patch", text: "@@ -1,1 +0,0 @@\n-bye\n" },
      },
    ],
    rawOutput: { content: "Modified" },
  });
  // On macOS and Linux, whether or not the path keeps its leading slash.
  for (const root of ["", "/"]) {
    const posix = JSON.stringify(patched(detailedContent.replaceAll("C:/", root), "/"));
    assert.include(posix, '"path":"/repo/to.txt","oldPath":"/repo/from.txt"');
    assert.include(posix, '"operation":"add","path":"/repo/my dir/new.txt"');
  }
  const cut = `${detailedContent.slice(0, 400)}\n\n[Truncated — full output (89.0 KB) temporarily saved to C:\\Temp\\x.txt]`;
  assert.deepInclude(patched(cut), {
    content: edits.map(({ path, kind }) => ({
      type: "diff" as const,
      changes: [
        { operation: { edit: "modify", create: "add", delete: "delete" }[kind] as "add", path },
      ],
      patch: { format: "omitted", text: "" },
    })),
  });

  const { prompt = "" } = copilotApprovalPresentation(
    {
      kind: "write",
      fileName: "C:\\repo\\my dir\\new.txt",
      intention: "Create file",
      canOfferSessionApproval: true,
      diff: detailedContent.replace("+hi", `+hi${"x".repeat(9_000)}`),
    },
    undefined,
  );
  assert.include(prompt, "+++ TWO");
  assert.include(prompt, "more characters");
  assert.isBelow(prompt.length, 6_000);
});

it("streams a command's output as it comes, then its exit code", () => {
  const translate = makeCopilotSdkEventTranslator();
  const output = (toolCallId: string, text: string) =>
    translate(event("tool.shell_output", { toolCallId, text }));
  translate(event("tool.execution_start", { toolCallId: "a", toolName: "bash" }));
  translate(event("tool.execution_start", { toolCallId: "b", toolName: "bash" }));
  translate(event("tool.execution_start", { toolCallId: "child", toolName: "bash" }, "agent-a"));
  assert.deepEqual(output("a", "\n"), [
    {
      sessionUpdate: "tool_call_content_chunk",
      toolCallId: "a",
      content: { type: "content", content: { type: "text", text: "\n" } },
    },
  ]);
  assert.deepEqual(output("child", "stored with its result"), []);

  const marker = "<shellId: 0 completed with exit code 3>";
  const [done] = translate(
    event("tool.execution_complete", {
      toolCallId: "a",
      success: true,
      shellExecution: { exitCode: 3 },
      // The command printed the same line itself.
      result: { content: `${marker}\n${marker}` },
    }),
  );
  assert.deepInclude(done, { rawOutput: { content: marker, exitCode: 3 } });
  assert.deepEqual(output("a", "late"), []);

  translate(event("tool.execution_start", { toolCallId: "long", toolName: "bash" }));
  output("long", `${"line\n".repeat(5_000)}FINAL ERROR\n`);
  const sandboxNote = "<this failure may be caused by the active sandbox policy.>";
  const note = "Output too large to read at once (24 KB). Saved to: /tmp/out.txt";
  const [long] = translate(
    event("tool.execution_complete", {
      toolCallId: "long",
      success: true,
      shellExecution: { exitCode: 3 },
      result: {
        content: `${note}\nConsider grep.\n\nPreview (first 500 chars):\nline\n${marker}\n${sandboxNote}`,
      },
    }),
  );
  const longOutput = (long as { rawOutput: { content: string } }).rawOutput.content;
  assert.isTrue(longOutput.startsWith(`${note}\n${sandboxNote}\n`));
  assert.isTrue(longOutput.endsWith("line\nFINAL ERROR\n"));
  assert.strictEqual(longOutput.length, 8_000);

  const [noted] = translate(
    event("tool.execution_complete", {
      toolCallId: "noted",
      success: true,
      shellExecution: { exitCode: 3 },
      result: { content: `denied\n${marker}\n${sandboxNote}` },
    }),
  );
  assert.deepInclude(noted, {
    rawOutput: { content: `denied\n${sandboxNote}`, exitCode: 3 },
  });

  const [failed] = translate(
    event("tool.execution_complete", {
      toolCallId: "b",
      success: false,
      shellExecution: { exitCode: 4 },
      error: { message: "It broke." },
    }),
  );
  assert.deepInclude(failed, { rawOutput: { message: "It broke.", exitCode: 4 } });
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

  assert.deepEqual(translate(event("assistant.idle")), []);
  assert.deepEqual(translate(event("abort", { reason: "user_initiated" }, "agent-a")), []);
  // Copilot can go idle first, and the turn ends there.
  assert.deepEqual(translate(event("assistant.idle", { aborted: true })), [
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
  const proposal = (summary: string, planContent: string) => {
    const [update] = makeCopilotSdkEventTranslator()(
      event("exit_plan_mode.requested", {
        requestId: "r1",
        summary,
        planContent,
        actions: [],
        recommendedAction: "interactive",
      }),
    );
    return copilotSdkProposedPlan({ sessionId: "s", update: update! });
  };
  assert.strictEqual(proposal("Add a file", "# Plan"), "# Plan");
  assert.strictEqual(proposal("Add a file", " "), "Add a file");
  assert.isUndefined(proposal("", ""));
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
  assert.deepEqual(copilotSlashCommand("/dotnet:csharp-expert tidy this file"), {
    name: "dotnet:csharp-expert",
    input: "tidy this file",
  });
  assert.isUndefined(copilotSlashCommand("use /usage please"));
  assert.isUndefined(copilotSlashCommand("/etc/hosts is a file"));
});

it("turns a picked skill into the command Copilot runs, and nothing else", () => {
  const isSkill = (name: string) => name === "grilling" || name === "dotnet:csharp-expert";
  assert.equal(copilotSkillCommandText("$grilling this plan", isSkill), "/grilling this plan");
  assert.equal(copilotSkillCommandText("$dotnet:csharp-expert", isSkill), "/dotnet:csharp-expert");
  assert.deepEqual(
    [
      ...copilotSkillCommandNames([
        { name: "grilling", kind: "skill" },
        { name: "review", kind: "builtin" },
        { name: "Review", kind: "skill" },
        { name: "exit", kind: "builtin", aliases: ["quit"] },
        { name: "quit", kind: "skill" },
        { name: "legacy" },
      ]),
    ],
    ["grilling"],
  );
  for (const text of [
    "$session is undefined here",
    "$100 is too much",
    "try $grilling",
    "$grillings",
  ]) {
    assert.equal(copilotSkillCommandText(text, isSkill), text);
  }
});

// `toEventId` is exclusive: stopping at the turn's own message would drop the turn from the fork.
it("forks a turn at the next user message, or at the head after the last turn", () => {
  const history = [
    { id: "u1", type: "user.message" },
    { id: "a1", type: "assistant.message" },
    { ...event("user.message", { delivery: "steering" }), id: "steer" },
    { ...event("user.message", { clientTurnId: COPILOT_STEER_TURN_ID }), id: "t3-steer" },
    { id: "child", type: "user.message", agentId: "child" },
    { ...event("user.message", { source: "schedule", parentAgentTaskId: "t" }), id: "injected" },
    { ...event("user.message", { isAutopilotContinuation: true }), id: "continue" },
    { id: "final", type: "assistant.message" },
    { ...event("user.message", { delivery: "queued", parentAgentTaskId: "t" }), id: "u2" },
    { id: "a2", type: "assistant.message" },
  ] as ReadonlyArray<SessionEvent>;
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

it("takes a retried message back once its new output arrives", () => {
  const translate = makeCopilotSdkEventTranslator();
  // Each step is a message's text as [id, added text], or [id] when the text is taken back.
  const shown = (...events: ReadonlyArray<SessionEvent>) =>
    events.flatMap(translate).flatMap((update): ReadonlyArray<ReadonlyArray<unknown>> => {
      if (update.sessionUpdate === "agent_message") {
        assert.deepEqual(update.content, []);
        return [[update.messageId]];
      }
      if (update.sessionUpdate === "agent_thought_chunk") return [["thought"]];
      return update.sessionUpdate === "agent_message_chunk" && update.content.type === "text"
        ? [[update.messageId, update.content.text]]
        : [];
    });
  const delta = (deltaContent: string, agentId?: string) =>
    event("assistant.message_delta", { deltaContent }, agentId);
  const thought = event("assistant.reasoning_delta", { deltaContent: "Hm" });
  const retry = (reason = "streaming_error", agentId?: string) =>
    event("assistant.turn_retry", { reason }, agentId);
  const message = (content: string) => event("assistant.message", { content });

  assert.deepEqual(
    shown(delta("Wr"), thought, delta("ong"), retry("streaming_error", "child"), retry("other")),
    [["copilot-reply-0", "Wr"], ["thought"], ["copilot-reply-1", "ong"]],
  );
  // A child's output is not the new output, and a thought can come first.
  assert.deepEqual(
    shown(retry(), delta("Child", "child"), thought, delta("Ri"), delta("ght"), message("Right")),
    [
      [undefined, "Child"],
      ["copilot-reply-0"],
      ["copilot-reply-1"],
      ["thought"],
      ["copilot-reply-2", "Ri"],
      ["copilot-reply-2", "ght"],
    ],
  );
  // A retry can answer without streaming, with a tool call only, or not at all.
  assert.deepEqual(shown(delta("Cut"), retry(), thought, message("Full")), [
    ["copilot-reply-3", "Cut"],
    ["copilot-reply-3"],
    ["thought"],
    ["copilot-reply-4", "Full"],
  ]);
  assert.deepEqual(shown(delta("Cut"), retry(), message("")), [
    ["copilot-reply-5", "Cut"],
    ["copilot-reply-5"],
  ]);
  assert.deepEqual(shown(delta("Cut"), retry(), event("abort"), delta("Next")), [
    ["copilot-reply-6", "Cut"],
    ["copilot-reply-7", "Next"],
  ]);
});

it("keeps Autopilot's summary only when no reply says what it did", () => {
  const text = event("assistant.message", { content: "Text." });
  const silent = event("assistant.message", { content: "" });
  // Compaction keeps these requests and drops `tool.execution_start`.
  const call = (name: string, query?: string, content = "") =>
    event("assistant.message", { content, toolRequests: [{ name, arguments: { query } }] });
  const work = call("bash");
  const finish = call("task_complete");
  const nudge = event("user.message", { source: "autopilot" });
  const done = (success = true) => event("session.task_complete", { success, summary: "Did it." });
  const summary = (...events: ReadonlyArray<SessionEvent>) => {
    const autopilot = makeCopilotAutopilotSummary();
    for (const next of [event("user.message"), ...events]) autopilot.observe(next);
    return autopilot.take().length === 1;
  };
  assert.isTrue(summary(silent, finish, done()));
  assert.isTrue(summary(text, work, silent, finish, done()));
  assert.isTrue(summary(text, nudge, work, silent, finish, done()));
  assert.isFalse(summary(text, finish, done()));
  assert.isTrue(summary(call("bash", undefined, "Progress."), finish, done()));
  const sql = (query: string) => call("sql", query);
  assert.isFalse(summary(text, sql("UPDATE todos SET status = 'done'"), finish, done()));
  assert.isTrue(summary(text, sql("-- open\nSELECT count(*) FROM todos"), finish, done()));
  assert.isTrue(summary(text, sql("INSERT INTO results VALUES (1)"), finish, done()));
  assert.isFalse(summary(text, nudge, silent, finish, done()));
  assert.isFalse(summary(silent, finish, done(), text));
  assert.isFalse(summary(silent, finish, done(false)));
  assert.isFalse(summary(silent, finish, done(), event("abort")));
  assert.isFalse(summary(silent, { ...done(), agentId: "child" } as SessionEvent));
});

it("keeps a todo from before a rewind or fork only when a call still in the history wrote it", () => {
  const at = (time: string, type: string, data: object, agentId?: string) =>
    ({ ...event(type, data, agentId), timestamp: `2026-01-01T10:00:${time}Z` }) as SessionEvent;
  const call = (toolCallId: string, from: string, to: string, query: string, agentId?: string) => [
    at(
      from,
      "assistant.message",
      { content: "", toolRequests: [{ toolCallId, name: "sql", arguments: { query } }] },
      agentId,
    ),
    at(to, "tool.execution_complete", { toolCallId }, agentId),
  ];
  const todo = (id: string, second: string) => ({ id, createdAt: `2026-01-01 10:00:${second}` });
  const todos = [todo("kept", "02"), todo("old", "20"), todo("new", "50"), { id: "undated" }];
  const shown = (...calls: ReadonlyArray<ReadonlyArray<SessionEvent>>) =>
    todos
      .filter(makeCopilotTodoScope(calls.flat(), Date.parse("2026-01-01T10:00:40.500Z")).includes)
      .map(({ id }) => id);
  const unnamed = "INSERT INTO todos (id) SELECT lower(hex(randomblob(4)))";
  assert.deepEqual(shown(call("a", "01.900", "02.100", unnamed)), ["kept", "new", "undated"]);
  // Other activity in the same second says nothing about the row.
  assert.deepEqual(
    shown(
      call("a", "01.900", "02.100", unnamed, "child"),
      [at("20.100", "tool.execution_start", { toolCallId: "x", toolName: "bash" })],
      call("b", "20.100", "20.200", "-- look\nSELECT * FROM todos WHERE id = 'old'"),
    ),
    ["kept", "new", "undated"],
  );
  // A later turn took the discarded one up again.
  assert.deepEqual(
    shown(
      call(
        "c",
        "39.000",
        "39.100",
        "SELECT * FROM todos; UPDATE todos SET status = 'done' WHERE id = 'old'",
      ),
    ),
    ["old", "new", "undated"],
  );
});

it("lists Copilot's todos as tasks", () => {
  assert.deepEqual(
    copilotSdkTodoPlan([
      { id: "a", title: "Read", status: "done" },
      { id: "b", title: "Test", status: "blocked" },
      { id: "c", status: "in_progress" },
      {},
    ]),
    {
      sessionUpdate: "plan",
      entries: [
        { content: "Read", priority: "medium", status: "completed" },
        { content: "Test (blocked)", priority: "medium", status: "pending" },
        { content: "c", priority: "medium", status: "in_progress" },
        { content: "Task", priority: "medium", status: "pending" },
      ],
    },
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

it("shows only the main agent's context window", () => {
  const translate = makeCopilotSdkEventTranslator();
  const usage = { currentTokens: 10, tokenLimit: 100 };
  assert.deepEqual(translate(event("session.usage_info", usage)), [
    { sessionUpdate: "usage_update", used: 10, size: 100 },
  ]);
  assert.deepEqual(translate(event("session.usage_info", usage, "agent-1")), []);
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
        deferTools: "never",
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
  assert.deepEqual(selected("allow_always"), { kind: "approve-once" });
  // Without a reason Copilot ends the turn.
  assert.deepEqual(selected("reject_once"), {
    kind: "reject",
    feedback: "Permission was denied.",
  });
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

const shellRequest = (fields: object = {}) =>
  ({
    kind: "shell",
    fullCommandText: "git commit -m a",
    intention: "Save the work",
    canOfferSessionApproval: true,
    hasWriteFileRedirection: false,
    commandSegments: [{ identifier: "git commit", fullCommandText: "git commit -m a" }],
    ...fields,
  }) as unknown as PermissionRequest;
const shellPrompt = (fields: object = {}) =>
  ({
    kind: "commands",
    fullCommandText: "git commit -m a",
    commandIdentifiers: ["git commit"],
    canOfferSessionApproval: true,
    ...fields,
  }) as unknown as Parameters<typeof copilotSessionApproval>[1];

it("remembers no more than the one scope an approval names", () => {
  assert.deepEqual(copilotSessionApproval(shellRequest(), shellPrompt()), {
    label: 'Always allow "git commit" commands',
    decision: {
      kind: "approve-for-session",
      approval: { kind: "commands", commandIdentifiers: ["git commit"] },
    },
  });
  const segment = { identifier: "git commit", fullCommandText: "git commit" };
  for (const [request, prompt] of [
    // The CLI can name one identifier for a longer line.
    [shellRequest({ commandSegments: [segment, segment] }), shellPrompt()],
    [shellRequest({ commandSegments: undefined }), shellPrompt()],
    [shellRequest(), shellPrompt({ commandIdentifiers: ["git commit", "rm"] })],
    [shellRequest({ hasWriteFileRedirection: true }), shellPrompt()],
    [shellRequest({ canOfferSessionApproval: false }), shellPrompt()],
    [shellRequest(), shellPrompt({ canOfferSessionApproval: false })],
    [shellRequest(), shellPrompt({ kind: "path", accessKind: "read", paths: ["/etc"] })],
    [shellRequest(), undefined],
  ] as const) {
    assert.isUndefined(copilotSessionApproval(request, prompt));
  }
  const decisionFor = (request: object) => {
    const typed = request as PermissionRequest;
    return copilotSessionApproval(typed, typed as Parameters<typeof copilotSessionApproval>[1])
      ?.decision;
  };
  assert.deepEqual(decisionFor({ kind: "url", url: "https://a.example:8443/x?y" }), {
    kind: "approve-for-session",
    domain: "https://a.example:8443",
  });
  assert.isUndefined(decisionFor({ kind: "url", url: "file:///etc/passwd" }));
  assert.deepEqual(decisionFor({ kind: "mcp", serverName: "fx", toolName: "deploy" }), {
    kind: "approve-for-session",
    approval: { kind: "mcp", serverName: "fx", toolName: "deploy" },
  });
  assert.isUndefined(decisionFor({ kind: "read", path: "/repo/a" }));
});

it("shows the action an approval runs, with secrets hidden", () => {
  const command = "git status; git push --force";
  assert.deepEqual(
    copilotApprovalPresentation(shellRequest({ fullCommandText: command }), undefined),
    { requestKind: "command", prompt: command },
  );
  const escalation = copilotApprovalPresentation(
    shellRequest({ fullCommandText: command, requestSandboxBypass: true }),
    { kind: "path", accessKind: "write", paths: [`/logs/${command}.txt`] },
  ).prompt;
  assert.include(escalation, "outside the sandbox");
  assert.include(escalation, `\n${command}\n`);
  assert.include(
    copilotApprovalPresentation(shellRequest({ fullCommandText: command }), {
      kind: "hook",
      toolName: "bash",
      toolArgs: { command },
    }).prompt,
    command,
  );
  const { prompt = "" } = copilotApprovalPresentation(
    {
      kind: "mcp",
      serverName: "fx",
      toolName: "deploy",
      args: {
        env: "prod",
        list: [{ "API.Key": "s3cret", access__key: "s3cret" }],
        Authorization: { bearer: "s3cret" },
        password: 90210,
      },
    } as unknown as PermissionRequest,
    undefined,
  );
  assert.include(prompt, "fx: deploy");
  assert.include(prompt, "prod");
  assert.notMatch(prompt, /s3cret|90210/);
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
  assert.deepEqual(
    translate(event("tool.shell_output", { toolCallId: "mcp-1", text: "late" })),
    [],
  );
});
