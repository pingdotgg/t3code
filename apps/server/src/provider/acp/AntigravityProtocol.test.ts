import { describe, expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as AcpWireSchema from "effect-acp/schema-v1";

import {
  extractAntigravityCommand,
  extractAntigravityElicitationForm,
  extractAntigravityUserInputQuestion,
  antigravityApprovalOptions,
  antigravityApprovalPresentation,
  antigravitySubagentOutput,
  antigravityToolOutlivesPrompt,
  classifyAntigravitySubagentToolCall,
  createAntigravityPromptSteerBoundary,
  isAntigravityForwardedChildToolUpdate,
  isAntigravityUserInputRequest,
  makeAntigravityUpdateStepsPlans,
  makeAntigravityUserInputResponse,
  normalizeAntigravitySessionUpdate,
  normalizeAntigravityToolCall,
  sanitizeAntigravityToolPayload,
  makeAntigravityReadRepair,
} from "./AntigravityProtocol.ts";
import {
  mergeToolCallState,
  parsePermissionRequest,
  parseSessionUpdateEvent,
  withTrackedPermissionToolCall,
} from "@t3tools/provider-acp/server/runtimeModel";
import { acpToolCallDiffPatch } from "@t3tools/provider-acp/server/adapter";
import { acpChangedPathsOfToolCall } from "@t3tools/provider-acp/server/clientPolicy";
import { MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH, toolOutputImages } from "@t3tools/shared/toolOutput";

const isSessionNotification = Schema.is(AcpWireSchema.SessionNotification);

describe("native Antigravity subagent tools", () => {
  it("recognizes only native invocation titles and excludes MCP tools", () => {
    const toolCall = { toolCallId: "trajectory:4", kind: "other", data: {} };
    for (const title of [
      "Running start_subagent",
      "Run start_subagent?",
      "Running invoke_subagent",
      "Run invoke_subagent?",
    ]) {
      expect(classifyAntigravitySubagentToolCall({ ...toolCall, title }, {})).toBe("subagent");
      expect(
        classifyAntigravitySubagentToolCall(
          { ...toolCall, title },
          { update: { _meta: { is_mcp_tool_call: true } } },
        ),
      ).toBe("mcp");
    }
    for (const title of [
      "Running subagent",
      "start_subagent",
      "Run command",
      "Running manage_task",
    ]) {
      expect(classifyAntigravitySubagentToolCall({ ...toolCall, title }, {})).toBeUndefined();
    }
    expect(
      classifyAntigravitySubagentToolCall(
        { ...toolCall, title: "Running start_subagent", kind: "execute" },
        {},
      ),
    ).toBeUndefined();
  });

  it("recognizes history starts and bounds the launch output", () => {
    expect(
      antigravitySubagentOutput({
        toolCallId: "trajectory:4",
        data: { rawOutput: "  Finished review.  " },
      }),
    ).toBe("Finished review.");
    const result = antigravitySubagentOutput({
      toolCallId: "trajectory:4",
      data: { rawOutput: `${"x".repeat(16_000)}The result.` },
    });
    expect(result?.length).toBeLessThan(8_100);
    expect(result?.endsWith("The result.")).toBe(true);
    expect(
      antigravitySubagentOutput({ toolCallId: "trajectory:4", data: { rawOutput: {} } }),
    ).toBeUndefined();
  });
});

const questionRequest = {
  sessionId: "session-1",
  toolCall: {
    toolCallId: "interaction_9960062f",
    status: "pending",
    title: "Which result label should be used for the verification?",
    rawInput: {},
  },
  options: [
    { optionId: "1", name: "Verified", kind: "allow_once" },
    { optionId: "2", name: "Needs review", kind: "allow_once" },
  ],
} satisfies EffectAcpSchema.RequestPermissionRequest;

const commandStarted = {
  sessionId: "session-1",
  update: {
    sessionUpdate: "tool_call",
    toolCallId: "fc28d0af6ad14be8bbba20f4258d4d3e",
    title: "run_command",
    kind: "execute",
    status: "in_progress",
    rawInput: { CommandLine: "cat probe.txt", Cwd: "/workspace" },
  },
} satisfies EffectAcpSchema.SessionNotification;

const commandCompleted = {
  sessionId: "session-1",
  update: {
    toolCallId: commandStarted.update.toolCallId,
    status: "completed",
    rawOutput: {
      commandLine: "cat probe.txt",
      workingDir: "/workspace",
      exitCode: 0,
      exit_code: 0,
      combinedOutput: "after\n",
      formatted_output: "after\n",
    },
    sessionUpdate: "tool_call_update",
  },
} satisfies EffectAcpSchema.SessionNotification;

function parseToolUpdate(notification: EffectAcpSchema.SessionNotification) {
  const result = parseSessionUpdateEvent(normalizeAntigravitySessionUpdate(notification));
  const event = result.events[0];
  if (event?._tag !== "ToolCallUpdated") {
    throw new Error("Expected a tool update.");
  }
  return event;
}

describe("Antigravity permissions and questions", () => {
  const permissionRequest = {
    sessionId: "session-1",
    toolCall: { toolCallId: "command-1", kind: "execute", title: "Run command" },
    options: [
      { optionId: "remember-this-command", name: "Allow always", kind: "allow_always" },
      { optionId: "run-this-time", name: "Allow", kind: "allow_once" },
      { optionId: "stop-this-command", name: "Deny", kind: "reject_once" },
    ],
  } satisfies EffectAcpSchema.RequestPermissionRequest;

  it("surfaces the agent's prompt injection warning on the remembered approval", () => {
    const risky = {
      ...permissionRequest,
      options: [
        {
          optionId: "remember-this-command",
          name: "Allow Always (risky)",
          kind: "allow_always",
          _meta: {
            "agy.security.warning": {
              severity: "high",
              risk: "prompt_injection",
              title: "Allowing always can be risky",
              message: "Untrusted files could re-run this action without asking.",
            },
          },
        },
        { optionId: "run-this-time", name: "Allow", kind: "allow_once" },
        { optionId: "stop-this-command", name: "Deny", kind: "reject_once" },
      ],
    } satisfies EffectAcpSchema.RequestPermissionRequest;
    expect(antigravityApprovalOptions(risky)).toEqual([
      { decision: "accept", label: "Allow once" },
      {
        decision: "acceptForSession",
        label: "Allow for this thread",
        warning: "Untrusted files could re-run this action without asking.",
      },
      { decision: "decline", label: "Deny" },
      { decision: "cancel", label: "Cancel" },
    ]);
    expect(antigravityApprovalOptions(permissionRequest)[1]).not.toHaveProperty("warning");
  });

  it("extracts Antigravity native command and file-path approval prompts verbatim", () => {
    const longCommand = `echo start\n${"# padding\n".repeat(1_000)}echo end`;
    const present = (toolCall: EffectAcpSchema.ToolCallUpdate) => {
      const request = {
        ...permissionRequest,
        toolCall,
      } satisfies EffectAcpSchema.RequestPermissionRequest;
      return antigravityApprovalPresentation(request, parsePermissionRequest(request));
    };

    expect(
      present({
        toolCallId: "cmd-1",
        kind: "execute",
        title: "Run command",
        rawInput: { CommandLine: " ", command_line: "git status --short\r", cwd: null },
      }),
    ).toEqual({ prompt: "git status --short\r" });

    expect(
      present({
        toolCallId: "cmd-long",
        kind: "execute",
        title: "Run command",
        rawInput: { CommandLine: longCommand },
      }),
    ).toEqual({ prompt: longCommand });

    expect(
      present({
        toolCallId: "edit-native",
        kind: "edit",
        title: "Run write_to_file?",
        rawInput: { TargetFile: "/repo/src/app.ts", CodeContent: "x".repeat(20_000) },
      }),
    ).toEqual({ prompt: "/repo/src/app.ts" });

    expect(
      present({
        toolCallId: "edit-standard",
        kind: "edit",
        title: "Run edit_file?",
        locations: [{ path: "/repo/src/a.ts" }],
        rawInput: { TargetFile: "/repo/src/a.ts" },
      }),
    ).toBeUndefined();

    expect(
      present({
        toolCallId: "read-native",
        kind: "read",
        title: "Run view_file?",
        rawInput: { AbsolutePath: "/repo/README.md" },
      }),
    ).toEqual({ prompt: "Read /repo/README.md" });

    expect(
      present({
        toolCallId: "read-native-edges",
        kind: "read",
        title: "Run view_file?",
        rawInput: { AbsolutePath: "/repo/README.md \r" },
      }),
    ).toEqual({ prompt: "Read /repo/README.md \r" });

    const trackedLong = normalizeAntigravityToolCall(
      parseToolUpdate(
        normalizeAntigravitySessionUpdate({
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "cmd-long-id-only",
            kind: "execute",
            status: "pending",
            title: "Run command",
            rawInput: { CommandLine: longCommand },
          },
        }),
      ).toolCall,
    );
    expect((trackedLong.data.rawInput as { CommandLine: string }).CommandLine).toContain(
      "[Command truncated]",
    );
    const idOnlyLongRequest = withTrackedPermissionToolCall(
      {
        ...permissionRequest,
        toolCall: { toolCallId: "cmd-long-id-only" },
      },
      trackedLong,
    );
    expect(
      antigravityApprovalPresentation(
        idOnlyLongRequest,
        parsePermissionRequest(idOnlyLongRequest),
        trackedLong,
      ),
    ).toEqual({ prompt: longCommand });

    const trackedLongUpdated = normalizeAntigravityToolCall(
      mergeToolCallState(
        trackedLong,
        parseToolUpdate({
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-long-id-only",
            status: "in_progress",
          },
        }).toolCall,
      ),
    );
    const idOnlyLongUpdatedRequest = withTrackedPermissionToolCall(
      {
        ...permissionRequest,
        toolCall: { toolCallId: "cmd-long-id-only" },
      },
      trackedLongUpdated,
    );
    expect(
      antigravityApprovalPresentation(
        idOnlyLongUpdatedRequest,
        parsePermissionRequest(idOnlyLongUpdatedRequest),
        trackedLongUpdated,
      ),
    ).toEqual({ prompt: longCommand });

    const trackedClearedInitial = normalizeAntigravityToolCall(
      parseToolUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "cmd-cleared-id-only",
          kind: "execute",
          status: "pending",
          title: "Run command",
          rawInput: { CommandLine: "git status" },
        },
      }).toolCall,
    );
    const trackedCleared = normalizeAntigravityToolCall(
      mergeToolCallState(
        trackedClearedInitial,
        parseToolUpdate({
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-cleared-id-only",
            rawInput: null,
          },
        }).toolCall,
      ),
    );
    expect(trackedCleared.command).toBe("git status");
    expect(trackedCleared.approvalCommand).toBeUndefined();
    const idOnlyClearedRequest = withTrackedPermissionToolCall(
      {
        ...permissionRequest,
        toolCall: { toolCallId: "cmd-cleared-id-only", title: "Approve operation" },
      },
      trackedCleared,
    );
    const parsedClearedRequest = parsePermissionRequest(idOnlyClearedRequest);
    expect(
      antigravityApprovalPresentation(idOnlyClearedRequest, parsedClearedRequest, trackedCleared),
    ).toBeUndefined();
    expect(parsedClearedRequest.detail).toBe("Approve operation");

    // An intervening tool_call_update that replaces rawInput without a command must clear approvalCommand.
    const trackedReplacedInput = normalizeAntigravityToolCall(
      mergeToolCallState(
        trackedClearedInitial,
        parseToolUpdate({
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "cmd-cleared-id-only",
            kind: "edit",
            rawInput: { TargetFile: "/repo/src/replaced.ts" },
          },
        }).toolCall,
      ),
    );
    expect(trackedReplacedInput.approvalCommand).toBeUndefined();
    const idOnlyReplacedRequest = withTrackedPermissionToolCall(
      {
        ...permissionRequest,
        toolCall: { toolCallId: "cmd-cleared-id-only" },
      },
      trackedReplacedInput,
    );
    expect(
      antigravityApprovalPresentation(
        idOnlyReplacedRequest,
        parsePermissionRequest(idOnlyReplacedRequest),
        trackedReplacedInput,
      ),
    ).toEqual({ prompt: "/repo/src/replaced.ts" });

    // Explicit non-null rawInput on the permission request must not fall back to stale tracked.approvalCommand.
    const explicitNonCommandRequest = withTrackedPermissionToolCall(
      {
        ...permissionRequest,
        toolCall: {
          toolCallId: "cmd-cleared-id-only",
          kind: "edit",
          title: "Run write_to_file?",
          rawInput: { TargetFile: "/repo/src/explicit.ts" },
        },
      },
      trackedClearedInitial,
    );
    expect(
      antigravityApprovalPresentation(
        explicitNonCommandRequest,
        parsePermissionRequest(explicitNonCommandRequest),
        trackedClearedInitial,
      ),
    ).toEqual({ prompt: "/repo/src/explicit.ts" });

    // Non-blank ACP v2 subject.command takes precedence over tracked.approvalCommand and native rawInput.
    const subjectCommandRequest: EffectAcpSchema.RequestPermissionRequest = {
      ...permissionRequest,
      subject: { type: "command", command: "git diff --stat", cwd: "/repo" },
      toolCall: {
        toolCallId: "cmd-cleared-id-only",
        kind: "execute",
        rawInput: { CommandLine: "git status" },
      },
    };
    const parsedSubjectCommand = parsePermissionRequest(subjectCommandRequest);
    expect(
      antigravityApprovalPresentation(
        subjectCommandRequest,
        parsedSubjectCommand,
        trackedClearedInitial,
      ),
    ).toBeUndefined();
    expect(parsedSubjectCommand.detail).toBe("git diff --stat");

    expect(
      extractAntigravityCommand({
        data: { rawInput: { CommandLine: "  ", commandLine: "ls -la" } },
      }),
    ).toBe("ls -la");
  });

  it("routes the captured native question to single-choice input, not approval", () => {
    expect(isAntigravityUserInputRequest(questionRequest)).toBe(true);
    expect(extractAntigravityUserInputQuestion(questionRequest)).toEqual({
      id: "interaction_9960062f",
      header: "Question",
      question: "Which result label should be used for the verification?",
      multiSelect: false,
      allowCustomAnswer: false,
      options: [
        { value: "1", label: "Verified", description: "Verified" },
        { value: "2", label: "Needs review", description: "Needs review" },
      ],
    });
    expect(extractAntigravityUserInputQuestion(permissionRequest)).toBeUndefined();
  });

  it("returns exact opaque IDs and accepts a unique label from an older client", () => {
    for (const answer of ["1", ["1"], "Verified"]) {
      expect(
        makeAntigravityUserInputResponse(questionRequest, { interaction_9960062f: answer }),
      ).toEqual({ outcome: { outcome: "selected", optionId: "1" } });
    }
    const request = {
      ...questionRequest,
      options: [{ optionId: " choice: opaque ", name: "Keep", kind: "allow_once" as const }],
    };
    expect(
      makeAntigravityUserInputResponse(request, { interaction_9960062f: " choice: opaque " }),
    ).toEqual({ outcome: { outcome: "selected", optionId: " choice: opaque " } });
  });

  it.each(["arbitrary answer"])(
    "keeps the question open for an unsupported answer: %j",
    (answer) => {
      expect(
        makeAntigravityUserInputResponse(questionRequest, { interaction_9960062f: answer }),
      ).toBeUndefined();
    },
  );

  // The ask_question form agy sends: `qN` choices, each with a `qN_other` "Other" field.
  const singleChoiceField = {
    type: "string",
    title: "Which deploy target should we use?",
    oneOf: [
      { const: "1", title: "staging" },
      { const: "2", title: "production" },
    ],
  };
  const multiChoiceField = {
    type: "array",
    title: "Which verification stages should run automatically?",
    items: {
      anyOf: [
        { const: "1", title: "Type checking" },
        { const: "2", title: "Unit tests" },
        { const: "3", title: "Fuzzing" },
      ],
    },
  };
  const otherField = { type: "string", title: "Other", description: "Optional free-form answer" };
  const askQuestion = (properties: Record<string, unknown>) =>
    extractAntigravityElicitationForm({
      sessionId: "session-1",
      mode: "form",
      message: "The agent has 3 questions.",
      requestedSchema: { type: "object", properties },
    } as EffectAcpSchema.CreateElicitationRequest);

  it("asks each ask_question question once, in numeric order, with typed text to qN_other", () => {
    const form = askQuestion({
      q1: singleChoiceField,
      q1_other: otherField,
      q10: { type: "string", title: "Ship it?", oneOf: [{ const: "1", title: "Yes" }] },
      q10_other: otherField,
      q2: multiChoiceField,
      q2_other: otherField,
    });

    expect(
      form?.questions.map(({ id, header, question, allowCustomAnswer }) => ({
        id,
        header,
        question,
        allowCustomAnswer,
      })),
    ).toEqual([
      { id: "q1", header: "Question 1", question: singleChoiceField.title },
      {
        id: "q2",
        header: "Question 2",
        question: multiChoiceField.title,
        allowCustomAnswer: true,
      },
      { id: "q10", header: "Question 3", question: "Ship it?" },
    ]);
    expect(
      form?.respond({ q1: "production", q2: ["Type checking", "Fuzzing"], q10: "Yes" }),
    ).toEqual({
      action: "accept",
      content: { q1: "2", q2: ["1", "3"], q10: "1" },
    });
    // q10 is optional in agy's schema, so skipping it still sends the other answers.
    expect(form?.respond({ q1: "Use canary", q2: "Only integration checks" })).toEqual({
      action: "accept",
      content: { q1_other: "Use canary", q2_other: "Only integration checks" },
    });
    const fileRef = 'Attached file "spec.txt": "/tmp/spec.txt"';
    expect(form?.respond({ q2: ["Type checking", "Fuzzing", fileRef] })).toEqual({
      action: "accept",
      content: { q2: ["1", "3"], q2_other: fileRef },
    });
  });
});

describe("Antigravity tool results", () => {
  it("normalizes the captured command and completed output for the existing clients", () => {
    const initial = parseToolUpdate(commandStarted).toolCall;
    const completed = parseToolUpdate(commandCompleted).toolCall;
    const toolCall = normalizeAntigravityToolCall(mergeToolCallState(initial, completed));

    expect(toolCall).toMatchObject({
      kind: "execute",
      status: "completed",
      command: "cat probe.txt",
      detail: "cat probe.txt",
      data: {
        command: "cat probe.txt",
        cwd: "/workspace",
        item: {
          command: "cat probe.txt",
          cwd: "/workspace",
          aggregatedOutput: "after\n",
          exitCode: 0,
        },
      },
    });
    expect(toolCall.data.rawOutput).not.toHaveProperty("formatted_output");
    expect(commandCompleted.update.rawOutput.formatted_output).toBe("after\n");
  });

  it("keeps the captured edit location through approval and completion", () => {
    const path = "/workspace/app.ts";
    const replace = {
      TargetContent: "const target = 10;",
      ReplacementContent: "const target = 100;",
      TargetFile: path,
    };
    const frame = (rawInput: Record<string, unknown>, line?: number) =>
      ({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "edit-1",
          title: "Run edit_file?",
          kind: "edit",
          status: "pending",
          content: [
            {
              type: "diff",
              path,
              oldText: replace.TargetContent,
              newText: replace.ReplacementContent,
            },
          ],
          locations: [line === undefined ? { path } : { path, line }],
          rawInput,
        },
      }) satisfies EffectAcpSchema.SessionNotification;
    const running = parseToolUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "edit-1",
        kind: "edit",
        status: "in_progress",
        title: "Running edit_file",
        locations: [{ path }],
        rawInput: { file_path: path },
      },
    }).toolCall;
    const completed = parseToolUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "edit-1",
        status: "completed",
        rawOutput: "Tool execution",
      },
    }).toolCall;
    const preEdit = Array.from({ length: 12 }, (_, i) =>
      i === 9 ? replace.TargetContent : `line ${i + 1}`,
    ).join("\n");
    const postEdit = preEdit.replace(replace.TargetContent, replace.ReplacementContent);
    for (const [pending, readFile] of [
      [frame({ ...replace, StartLine: 5, EndLine: 12 }, 5), () => preEdit],
      [frame(replace), () => preEdit],
    ] as const) {
      let toolCall = normalizeAntigravityToolCall(parseToolUpdate(pending).toolCall, readFile);
      for (const next of [running, completed]) {
        toolCall = normalizeAntigravityToolCall(mergeToolCallState(toolCall, next), () => postEdit);
      }
      expect(toolCall.status).toBe("completed");
      expect(acpToolCallDiffPatch(toolCall.data.content)).toBe(
        `--- ${path}\n+++ ${path}\n@@ -10,1 +10,1 @@\n-const target = 10;\n+const target = 100;\n`,
      );
    }
    // Full-access edits arrive path-only; no hunk is offered instead of the tool's status text.
    let pathOnly = normalizeAntigravityToolCall(
      parseToolUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "edit-2",
          kind: "edit",
          status: "in_progress",
          title: "Running edit_file",
          locations: [{ path }],
          rawInput: { file_path: path },
        },
      }).toolCall,
    );
    pathOnly = normalizeAntigravityToolCall(mergeToolCallState(pathOnly, completed));
    expect(pathOnly.data.content).toEqual([{ type: "diff", patch: { format: "omitted" } }]);
    expect(acpToolCallDiffPatch(pathOnly.data.content)).toBeUndefined();
    // Do not display a patch that already arrived truncated or incomplete.
    for (const patch of [{ text: "[Earlier output truncated]\n\n@@ -80,1 +80,1 @@" }, {}]) {
      const kept = normalizeAntigravityToolCall({
        toolCallId: "edit-cut",
        kind: "edit",
        status: "completed",
        data: { content: [{ type: "diff", path, patch }] },
      });
      expect(kept.data.content).toEqual([{ type: "diff", path, patch: { format: "omitted" } }]);
    }
    // A whole-file write whose old text was cut to its tail must not show the cut as deletions.
    const overwrite = normalizeAntigravityToolCall({
      toolCallId: "edit-overwrite",
      kind: "edit",
      status: "completed",
      data: {
        rawInput: { TargetFile: path, CodeContent: "one line\n" },
        content: [
          {
            type: "diff",
            path,
            oldText: "[Earlier output truncated]\n\nrow 999\n",
            newText: "one line\n",
          },
        ],
      },
    });
    expect(acpToolCallDiffPatch(overwrite.data.content)).toBeUndefined();
    // A patch too long to keep, or input cut to its tail, must not fall back to line-1 snippets.
    for (const width of [60, 120]) {
      const block = (value: string) =>
        Array.from({ length: 120 }, (_, i) => `${value} ${i} `.padEnd(width, "x")).join("\n");
      const long = {
        TargetContent: block("old"),
        ReplacementContent: block("new"),
        TargetFile: path,
      };
      const toolCall = normalizeAntigravityToolCall(
        parseToolUpdate(frame({ ...long, StartLine: 80, EndLine: 199 }, 80)).toolCall,
      );
      expect(toolCall.data.content).toMatchObject([{ patch: { format: "omitted" } }]);
      expect(acpToolCallDiffPatch(toolCall.data.content)).toBeUndefined();
    }
    // Older runtimes send the edit's snippets as the diff. Over 8 KB they are cut, and a patch
    // made from them would number the hunk from the snippet's first line instead of the file's.
    const rows = (changed: string) =>
      Array.from({ length: 150 }, (_, i) =>
        (i === 75 ? changed : `row ${i + 1} `).padEnd(82, "x"),
      ).join("\n");
    const snippets = {
      TargetContent: rows("old "),
      ReplacementContent: rows("new "),
      TargetFile: path,
      StartLine: 201,
      EndLine: 350,
    };
    const snippetCompleted = normalizeAntigravityToolCall(
      parseToolUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "edit-legacy-large",
          kind: "edit",
          status: "completed",
          title: "File app.ts",
          locations: [{ path, line: 201 }],
          rawInput: snippets,
          content: [
            {
              type: "diff",
              path,
              oldText: snippets.TargetContent,
              newText: snippets.ReplacementContent,
            },
          ],
        },
      }).toolCall,
    );
    expect(snippetCompleted.data.content).toMatchObject([{ patch: { format: "omitted" } }]);
    expect(acpToolCallDiffPatch(snippetCompleted.data.content)).toBeUndefined();
    // Some runtimes send the arguments only on the first frame.
    const announced = normalizeAntigravityToolCall(
      parseToolUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "edit-legacy-large",
          kind: "edit",
          title: "File app.ts",
          status: "in_progress",
          rawInput: snippets,
        },
      }).toolCall,
    );
    const completion = parseToolUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "edit-legacy-large",
        status: "completed",
        content: [
          {
            type: "diff",
            path,
            oldText: snippets.TargetContent,
            newText: snippets.ReplacementContent,
          },
        ],
      },
    }).toolCall;
    const merged = normalizeAntigravityToolCall(mergeToolCallState(announced, completion));
    expect(acpToolCallDiffPatch(merged.data.content)).toBeUndefined();
  });

  it("shows diffs for agy 1.5+ edit_file while pending, running, and over 8 KB on completion", () => {
    const path = "/workspace/big.ts";
    const fileOf = (lines: number, anchor: string) =>
      Array.from({ length: lines }, (_, i) =>
        i === lines - 3 ? anchor : `const line${i + 1} = ${i + 1}; // padding padding`,
      ).join("\n") + "\n";

    for (const rawInput of [
      {
        Path: path,
        Target: "const target = 10;",
        Replacement: "const target = 100;",
      },
      {
        Path: path,
        target: "const target = 10;",
        replacement: "const target = 100;",
      },
    ]) {
      const target = "Target" in rawInput ? rawInput.Target : rawInput.target;
      const replacement = "Replacement" in rawInput ? rawInput.Replacement : rawInput.replacement;
      const before = fileOf(400, target);
      const after = fileOf(400, replacement);

      // Pending approval: disk still holds the pre-edit file, so the hunk is located.
      const pending = normalizeAntigravityToolCall(
        parseToolUpdate({
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "edit-large",
            kind: "edit",
            status: "pending",
            title: "File big.ts",
            locations: [{ path }],
            rawInput,
          },
        }).toolCall,
        () => before,
      );
      expect(acpToolCallDiffPatch(pending.data.content)).toBe(
        `--- ${path}\n+++ ${path}\n@@ -398,1 +398,1 @@\n-const target = 10;\n+const target = 100;\n`,
      );

      const announcement = parseToolUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "edit-large-run",
          kind: "edit",
          status: "in_progress",
          title: "File big.ts",
          locations: [{ path }],
          rawInput,
        },
      }).toolCall;
      const onDisk = fileOf(203, target) + "tail\n".repeat(100);
      expect(onDisk.length).toBeGreaterThan(8_000);
      const located = normalizeAntigravityToolCall(announcement, () => onDisk);
      expect(acpToolCallDiffPatch(located.data.content)).toContain("@@ -201,1 +201,1 @@");

      // A target left elsewhere after the write must not become the preview location.
      for (const ambiguous of [onDisk + target, after + target, undefined]) {
        const preview = normalizeAntigravityToolCall(announcement, () => ambiguous);
        expect(preview.data.content).toMatchObject([{ patch: { format: "snippet" } }]);
      }
      const running = normalizeAntigravityToolCall(announcement, () => after);
      expect(running.data.content).toMatchObject([
        {
          type: "diff",
          path,
          oldText: target,
          newText: replacement,
          patch: { format: "snippet" },
        },
      ]);

      // Completed with whole-file oldText/newText over 8 KB: patch is built before bounding.
      const completed = normalizeAntigravityToolCall(
        mergeToolCallState(
          running,
          parseToolUpdate({
            sessionId: "session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "edit-large-run",
              kind: "edit",
              status: "completed",
              locations: [{ path }],
              rawInput,
              rawOutput: {},
              content: [{ type: "diff", path, oldText: before, newText: after }],
            },
          }).toolCall,
        ),
      );
      const patch = acpToolCallDiffPatch(completed.data.content);
      expect(patch).toContain("@@ -395,6 +395,6 @@\n");
      expect(patch).toContain("\n-const target = 10;\n+const target = 100;\n");

      // A failed edit must drop both located approval previews and running snippets.
      for (const preview of [running, pending]) {
        const failed = normalizeAntigravityToolCall(
          mergeToolCallState(
            preview,
            parseToolUpdate({
              sessionId: "session-1",
              update: {
                sessionUpdate: "tool_call_update",
                toolCallId: preview.toolCallId,
                kind: "edit",
                status: "failed",
                rawOutput: "Target not found",
              },
            }).toolCall,
          ),
        );
        expect(failed.data.content).toEqual([]);
        expect(failed.data.rawOutput).toBe("Target not found");
      }
    }
  });

  function completedEditPatch(
    content: Array<{ type: "diff"; path: string; oldText?: string; newText: string }>,
  ) {
    const created = normalizeAntigravityToolCall(
      parseToolUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "completed-edits",
          kind: "edit",
          status: "completed",
          content,
        },
      }).toolCall,
    );
    return acpToolCallDiffPatch(created.data.content);
  }

  it("keeps successive diffs for the same path in order in one update", () => {
    const path = "/workspace/repeated.ts";
    const prefix = "a\n".repeat(4500);
    const patch = completedEditPatch([
      { type: "diff", path, oldText: prefix + "one\n", newText: prefix + "two\n" },
      { type: "diff", path, oldText: prefix + "two\n", newText: prefix + "three\n" },
    ]);
    expect(patch).toMatch(/-one\n\+two\n[\s\S]*-two\n\+three\n/);
  });

  it("keeps Git section boundaries and counts headers when a large edit accompanies a creation", () => {
    const prefix = "a\n".repeat(4500);
    const edit = {
      type: "diff" as const,
      path: "/old.ts",
      oldText: prefix + "one\n",
      newText: prefix + "two\n",
    };
    const create = { type: "diff" as const, path: "/new.ts", newText: "new\n" };
    expect(completedEditPatch([edit])).toMatch(/^--- /);
    for (const entries of [
      [edit, create],
      [create, edit],
    ]) {
      const patch = completedEditPatch(entries);
      expect(patch?.match(/^diff --git .+$/gm)).toEqual(
        entries.map(({ path }) => `diff --git "a/${path}" "b/${path}"`),
      );
      expect(patch).toContain("-one\n+two\n");
    }
    const combined = (n: number) =>
      completedEditPatch([edit, { ...create, newText: "x".repeat(n) + "\n" }]);
    const exact = 9000 + 32 * 1024 - Buffer.byteLength(combined(9000) ?? "");
    expect(combined(exact)?.length).toBe(32 * 1024);
    expect(combined(exact + 1)).toBeUndefined();
  });

  it("charges short edits and section separators alongside a large existing-file edit", () => {
    const large = { type: "diff" as const, path: "/big.ts", oldText: "a".repeat(16_000) + "\n" };
    const small = {
      type: "diff" as const,
      path: "/small.ts",
      oldText: "old\n",
      newText: "я".repeat(600) + "\n",
    };
    const combined = (length: number, smallFirst: boolean) => {
      const edit = { ...large, newText: "b".repeat(length) + "\n" };
      return completedEditPatch(smallFirst ? [small, edit] : [edit, small]);
    };
    const sample = combined(14_000, false);
    expect(sample?.match(/^--- /gm)).toHaveLength(2);
    const exact = 14_000 + 32 * 1024 - Buffer.byteLength(sample ?? "");
    for (const smallFirst of [true, false]) {
      expect(Buffer.byteLength(combined(exact, smallFirst) ?? "")).toBe(32 * 1024);
      expect(combined(exact + 1, smallFirst)).toBeUndefined();
    }
    // The ACP fallback would render all deleted lines, even past the usual edit-distance cap.
    expect(
      completedEditPatch([
        { ...large, newText: "b".repeat(exact) + "\n" },
        { ...small, oldText: "x\n".repeat(1100), newText: "" },
      ]),
    ).toBeUndefined();
  });

  it("counts UTF-8 bytes including headers at the patch limit", () => {
    const create = (newText: string) =>
      completedEditPatch([{ type: "diff", path: "/workspace/unicode.ts", newText }]);
    const body = "я".repeat(16_000);
    const initial = create(body + "\n");
    expect(initial).toBeDefined();
    const padding = 32 * 1024 - Buffer.byteLength(initial ?? "");
    const exact = body + "x".repeat(padding);
    expect(Buffer.byteLength(create(exact + "\n") ?? "")).toBe(32 * 1024);
    expect(create(exact + "x\n")).toBeUndefined();
  });

  it("keeps a 30 KiB creation when diff headers and line prefixes push it past 32,000 characters", () => {
    const path = "/workspace/patch-test-sandbox/size_30kb.ts";
    const newText = ("x".repeat(41) + "\n").repeat(741);
    const created = normalizeAntigravityToolCall(
      parseToolUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "write-near-limit",
          status: "completed",
          kind: "edit",
          title: "File size_30kb.ts",
          locations: [{ path }],
          rawInput: { Path: path, Content: newText },
          content: [{ type: "diff", path, newText }],
        },
      }).toolCall,
    );
    const patch = acpToolCallDiffPatch(created.data.content);
    expect(patch?.length).toBeGreaterThan(32_000);
    expect(patch).toContain("@@ -0,0 +1,741 @@\n" + ("+" + "x".repeat(41) + "\n").repeat(741));
  });

  it("preserves a near-limit patch across large outputs before and after completion", () => {
    const path = "/workspace/big.ts";
    const newText = "z".repeat(32_000) + "\n";
    const toolCallId = "write-with-output";
    const output = { a: "a".repeat(8000), b: "b".repeat(8000) };
    const completion = parseToolUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "completed",
        content: [{ type: "diff", path, newText }],
      },
    }).toolCall;
    const expected = completedEditPatch([{ type: "diff", path, newText }]);
    expect(expected?.length).toBeGreaterThan(32_000);
    for (const rawOutput of [{}, output]) {
      const initial = normalizeAntigravityToolCall(
        parseToolUpdate({
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId,
            title: "File big.ts",
            kind: "edit",
            status: "in_progress",
            rawInput: { Path: path, Content: newText },
            rawOutput,
          },
        }).toolCall,
      );
      const done = normalizeAntigravityToolCall(mergeToolCallState(initial, completion));
      expect(acpToolCallDiffPatch(done.data.content)).toBe(expected);
      const followUp = parseToolUpdate({
        sessionId: "session-1",
        update: { sessionUpdate: "tool_call_update", toolCallId, rawOutput: output },
      }).toolCall;
      const retained = normalizeAntigravityToolCall(mergeToolCallState(done, followUp));
      expect(acpToolCallDiffPatch(retained.data.content)).toBe(expected);
      expect(retained.data.rawOutput).toEqual(output);
    }
  });

  it("shows diffs for completed write_file creations and overwrites over 8 KB", () => {
    const newPath = "/workspace/created.ts";
    const createdContent =
      Array.from({ length: 220 }, (_, i) => `export const row${i + 1} = "${"a".repeat(45)}";`).join(
        "\n",
      ) + "\n";
    let created = normalizeAntigravityToolCall(
      parseToolUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "write-new-large",
          kind: "edit",
          status: "completed",
          title: "File created.ts",
          locations: [{ path: newPath }],
          rawInput: { Path: newPath, Content: createdContent },
          content: [{ type: "diff", path: newPath, newText: createdContent }],
        },
      }).toolCall,
    );
    const createdPatch = acpToolCallDiffPatch(created.data.content);
    expect(createdPatch).toContain(
      `diff --git "a/${newPath}" "b/${newPath}"\nnew file mode 100644\n`,
    );
    expect(createdPatch).toContain("@@ -0,0 +1,220 @@\n");
    // Survives a follow-up update that re-normalizes the stored patch (> 8 KB).
    created = normalizeAntigravityToolCall(
      mergeToolCallState(
        created,
        parseToolUpdate({
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "write-new-large",
            status: "completed",
            rawOutput: {},
          },
        }).toolCall,
      ),
    );
    expect(acpToolCallDiffPatch(created.data.content)).toBe(createdPatch);

    const overwritePath = "/workspace/overwrite.ts";
    const fileOf = (anchor: string) =>
      Array.from({ length: 400 }, (_, i) =>
        i === 150 ? anchor : `const line${i + 1} = ${i + 1}; // padding padding`,
      ).join("\n") + "\n";
    const before = fileOf("const version = 1;");
    const after = fileOf("const version = 2;");
    const overwritten = normalizeAntigravityToolCall(
      parseToolUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "write-overwrite-large",
          kind: "edit",
          status: "completed",
          title: "File overwrite.ts",
          locations: [{ path: overwritePath }],
          rawInput: { Path: overwritePath, Content: after, Overwrite: true },
          content: [{ type: "diff", path: overwritePath, oldText: before, newText: after }],
        },
      }).toolCall,
    );
    const overwritePatch = acpToolCallDiffPatch(overwritten.data.content);
    expect(overwritePatch).toContain("@@ -148,7 +148,7 @@\n");
    expect(overwritePatch).toContain("\n-const version = 1;\n+const version = 2;\n");
  });

  it.each([{ command: "pwd", cwd: "/one" }])(
    "handles native command input aliases: %j",
    (rawInput) => {
      const event = parseToolUpdate({
        ...commandStarted,
        update: { ...commandStarted.update, rawInput },
      });
      expect(normalizeAntigravityToolCall(event.toolCall)).toMatchObject({
        command: "pwd",
        detail: "pwd",
        data: { item: { command: "pwd", cwd: "/one" } },
      });
    },
  );

  it.each([{ field: "exit_code", code: 1 }])(
    "recovers command fields from history and marks nonzero $field as failed",
    ({ field, code }) => {
      const event = parseToolUpdate({
        ...commandCompleted,
        update: {
          ...commandCompleted.update,
          rawOutput: {
            command_line: "test -f missing.txt",
            working_dir: "/workspace",
            combined_output: "",
            [field]: code,
          },
        },
      });
      const failed = normalizeAntigravityToolCall(event.toolCall);
      expect(failed).toMatchObject({
        kind: "execute",
        status: "failed",
        command: "test -f missing.txt",
        data: { item: { cwd: "/workspace", aggregatedOutput: "", exitCode: code } },
      });
      const followUp = parseToolUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: commandCompleted.update.toolCallId,
        },
      });
      expect(
        normalizeAntigravityToolCall(mergeToolCallState(failed, followUp.toolCall)),
      ).toMatchObject({ status: "failed", data: { item: { exitCode: code } } });
    },
  );

  it("keeps zero, missing, in-progress, and non-execute exit codes from failing", () => {
    const noExitCode = parseToolUpdate({
      ...commandCompleted,
      update: {
        ...commandCompleted.update,
        rawOutput: { combined_output: "done" },
      },
    });
    expect(normalizeAntigravityToolCall(noExitCode.toolCall).status).toBe("completed");

    const inProgressNonZero = parseToolUpdate({
      ...commandStarted,
      update: {
        ...commandStarted.update,
        rawOutput: { exit_code: 1 },
      },
    });
    expect(normalizeAntigravityToolCall(inProgressNonZero.toolCall).status).toBe("inProgress");

    const nonExecuteNonZero = parseToolUpdate({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "tool-other-1",
        kind: "other",
        status: "completed",
        rawOutput: { exit_code: 1 },
      },
    });
    expect(normalizeAntigravityToolCall(nonExecuteNonZero.toolCall).status).toBe("completed");
  });

  it.each([{ name: "ASCII", boundary: "x", kept: "x", field: "combinedOutput" }])(
    "bounds both canonical and retained raw output at $name",
    ({ boundary, kept, field }) => {
      const tail = `${"x".repeat(7_989)}last line\n`;
      const output = `${"output line\n".repeat(20_000)}${boundary}${tail}`;
      const expected = `[Earlier output truncated]\n\n${kept}${tail}`;
      const { combinedOutput: _combinedOutput, ...rawOutput } = commandCompleted.update.rawOutput;
      const event = parseToolUpdate({
        ...commandCompleted,
        update: {
          ...commandCompleted.update,
          rawOutput: {
            ...rawOutput,
            [field]: output,
            formatted_output: output,
          },
        },
      });
      const toolCall = normalizeAntigravityToolCall(event.toolCall);
      expect(toolCall.data).toMatchObject({
        item: { aggregatedOutput: expected },
        rawOutput: { [field]: expected },
      });
      expect(event.toolCall.data.rawOutput).toMatchObject({ [field]: expected });
      expect(JSON.stringify(toolCall).length).toBeLessThan(20_000);
      expect(JSON.stringify(event.rawPayload).length).toBeLessThan(10_000);
      expect(JSON.stringify(event.rawPayload)).not.toContain("formatted_output");
    },
  );

  it.each([
    { name: "a command", update: commandStarted.update, outlives: true },
    {
      name: "a daemon",
      update: { ...commandStarted.update, rawInput: { CommandLine: "serve", IsDaemon: true } },
      outlives: false,
    },
    // agy 1.5.13 keeps this call in progress until the wake fires.
    {
      name: "a scheduled wake",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_4902666363527503248",
        status: "in_progress",
        kind: "other",
        title: "Run schedule",
        rawInput: { DurationSeconds: 30, Prompt: "Reply only with the word DONE." },
      },
      outlives: true,
    },
    {
      name: "another native tool",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_other",
        status: "in_progress",
        kind: "other",
        title: "Run list_dir",
        rawInput: { DirectoryPath: "/workspace" },
      },
      outlives: false,
    },
  ] satisfies ReadonlyArray<{
    name: string;
    update: EffectAcpSchema.SessionNotification["update"];
    outlives: boolean;
  }>)("knows whether $name outlives the prompt", ({ update, outlives }) => {
    const event = parseToolUpdate({ sessionId: "session-1", update });
    expect(antigravityToolOutlivesPrompt(normalizeAntigravityToolCall(event.toolCall))).toBe(
      outlives,
    );
  });

  it("removes inline images while preserving valid tool content and the local image path", () => {
    const inlineImage = "inline-image-bytes".repeat(50_000);
    const notification = {
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "image-1",
        status: "completed",
        rawOutput: { imageName: "result", imagePath: "file:///workspace/brain/result%20image.png" },
        content: [
          { type: "content", content: { type: "image", mimeType: "image/png", data: inlineImage } },
          { type: "content", content: { type: "text", text: "Saved the image." } },
          { type: "diff", path: "/workspace/note.txt", oldText: "old", newText: "new" },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification;
    const normalized = normalizeAntigravitySessionUpdate(notification);
    expect(isSessionNotification(normalized)).toBe(true);
    expect(JSON.stringify(normalized)).not.toContain("inline-image-bytes");
    expect(normalized.update).toMatchObject({
      content: [
        { type: "content", content: { type: "text", text: "Saved the image." } },
        { type: "diff", path: "/workspace/note.txt", oldText: "old", newText: "new" },
      ],
    });
    expect(normalizeAntigravityToolCall(parseToolUpdate(normalized).toolCall).data.imagePath).toBe(
      "/workspace/brain/result image.png",
    );
  });

  it("keeps bounded screenshot bytes from T3 MCP tool results", () => {
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
    const tooLarge = "A".repeat(MAX_TOOL_OUTPUT_IMAGE_BASE64_LENGTH + 4);
    const notification = {
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "shot-1",
        status: "completed",
        rawOutput: {
          content: [
            { type: "image", mimeType: "image/png", data: png },
            { type: "image", mimeType: "image/png", data: tooLarge },
            { type: "text", text: JSON.stringify({ url: "https://example.test/" }) },
          ],
        },
        content: [
          { type: "content", content: { type: "image", mimeType: "image/png", data: png } },
        ],
      },
    } satisfies EffectAcpSchema.SessionNotification;
    const normalized = normalizeAntigravitySessionUpdate(notification);
    expect(isSessionNotification(normalized)).toBe(true);
    const update = parseToolUpdate(normalized).toolCall.data;
    expect(toolOutputImages(update.rawOutput)).toEqual([
      { mimeType: "image/png", data: png },
      { mimeType: "image/png" },
    ]);
    expect(normalized.update).toMatchObject({
      content: [{ type: "content", content: { type: "image", mimeType: "image/png", data: png } }],
    });
  });

  const changesBeyondSizeLimits: ReadonlyArray<{
    readonly part: string;
    readonly update: Pick<EffectAcpSchema.ToolCallUpdate, "content" | "rawInput">;
  }> = [
    {
      part: "a diff after others whose text uses up the size limit",
      update: {
        content: [
          ...Array.from({ length: 5 }, (_, index) => ({
            type: "diff" as const,
            path: `/workspace/a${index}.ts`,
            newText: "a".repeat(9_000),
          })),
          { type: "diff", path: "/elsewhere/b.ts", newText: "b" },
        ],
      },
    },
    {
      part: "a raw input path after text that uses up the size limit",
      update: {
        rawInput: {
          first: "a".repeat(8_000),
          parts: Array.from({ length: 8 }, () => "a".repeat(8_000)),
          file_path: "/elsewhere/b.ts",
        },
      },
    },
  ];
  it.each(changesBeyondSizeLimits)(
    "keeps every path a file change names, or none: $part",
    ({ update }) => {
      const notification: EffectAcpSchema.SessionNotification = {
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "edit-1",
          title: "Edit files",
          kind: "edit",
          status: "pending",
          ...update,
        },
      };
      const sent = acpChangedPathsOfToolCall(update);
      const normalized = normalizeAntigravitySessionUpdate(notification).update;
      if (normalized.sessionUpdate !== "tool_call_update") {
        return expect.unreachable("a tool call update stays one");
      }
      const kept = acpChangedPathsOfToolCall(normalized);
      expect(sent).not.toBe("unknown");
      if (kept !== "unknown") expect(kept).toEqual(sent);
    },
  );

  it.each([
    ["/workspace/result.png", "/workspace/result.png"],
    ["C:\\work\\result.png", "C:\\work\\result.png"],
    ["https://example.com/result.png", undefined],
  ])("only promotes local image references: %s", (imagePath, expected) => {
    const toolCall = normalizeAntigravityToolCall({
      toolCallId: "image-1",
      data: { rawOutput: { imagePath } },
    });
    expect(toolCall.data.imagePath).toBe(expected);
  });

  it("bounds nested tool data and drops image blobs and data URLs", () => {
    const payload = sanitizeAntigravityToolPayload({
      rawOutput: {
        text: "a".repeat(100_000),
        result: { mimeType: "image/png", blob: "image-blob".repeat(100_000) },
        image: { type: "image", data: "inline-image".repeat(100_000) },
        uri: "data:image/png;base64,inline-data-url",
      },
    });
    const serialized = JSON.stringify(payload);
    expect(serialized.length).toBeLessThan(9_000);
    expect(serialized).not.toContain("image-blob");
    expect(serialized).not.toContain("inline-image");
    expect(serialized).not.toContain("inline-data-url");

    // Leave three UTF-16 units for the retained output.
    const padding = Object.fromEntries(
      Array.from({ length: 7 }, (_, index) => [index, "x".repeat(8_000)]),
    );
    expect(
      sanitizeAntigravityToolPayload({
        rawOutput: { ...padding, tail: "x".repeat(7_997) },
        item: { aggregatedOutput: "🚀ok" },
      }),
    ).toMatchObject({ item: { aggregatedOutput: "[Earlier output truncated]\n\nok" } });
  });
});

describe("Antigravity served reads", () => {
  const flush = (reads: ReturnType<typeof makeAntigravityReadRepair>, toolCallId: string) =>
    reads.repair({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId,
        status: "failed",
        rawOutput: "Tool execution failed",
      },
    }).update;

  it("credits a read T3 served before the agent announced it", () => {
    const reads = makeAntigravityReadRepair();
    reads.attempted("/repo/a.ts", true);
    const announced = reads.repair({
      sessionId: "session-1",
      update: {
        sessionUpdate: "tool_call",
        toolCallId: "call_late",
        title: "Running client_view_file",
        kind: "read",
        status: "in_progress",
        locations: [{ path: "/repo/a.ts" }],
      },
    });
    expect(announced.update).toMatchObject({ status: "completed" });
    expect(flush(reads, "call_late")).toEqual({
      sessionUpdate: "tool_call_update",
      toolCallId: "call_late",
      status: "completed",
    });
  });

  it("drops agy's toolSummary from T3 MCP call arguments only", () => {
    const t3Call = normalizeAntigravityToolCall(
      parseToolUpdate(
        normalizeAntigravitySessionUpdate({
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_t3_send",
            title: "Run mcp_t3-code_send_to_user",
            kind: "other",
            status: "in_progress",
            rawInput: { message: "Hello", toolSummary: "Send greeting" },
          },
        }),
      ).toolCall,
    );
    expect(t3Call.data.rawInput).toEqual({ message: "Hello" });

    const proxiedT3Call = normalizeAntigravityToolCall(
      parseToolUpdate(
        normalizeAntigravitySessionUpdate({
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_t3_proxy_send",
            title: "Run mcp_t3-code_tool_call",
            kind: "other",
            status: "in_progress",
            rawInput: {
              name: "send_to_user",
              arguments: { message: "Hello", toolSummary: "Nested summary" },
              toolSummary: "Outer summary",
            },
          },
        }),
      ).toolCall,
    );
    expect(proxiedT3Call.data.rawInput).toEqual({
      name: "send_to_user",
      arguments: { message: "Hello" },
    });

    const callMcpProxiedT3Call = normalizeAntigravityToolCall(
      parseToolUpdate(
        normalizeAntigravitySessionUpdate({
          sessionId: "session-1",
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "call_t3_call_mcp_proxy_send",
            title: "MCP Tool tool_call",
            kind: "execute",
            status: "in_progress",
            rawInput: {
              ServerName: "t3-code",
              ToolName: "tool_call",
              Arguments: {
                name: "send_to_user",
                arguments: { message: "Hello", toolSummary: "Nested summary" },
                toolSummary: "Outer summary",
              },
            },
          },
        }),
      ).toolCall,
    );
    expect(callMcpProxiedT3Call.data.rawInput).toEqual({
      ServerName: "t3-code",
      ToolName: "tool_call",
      Arguments: {
        name: "send_to_user",
        arguments: { message: "Hello" },
      },
    });

    const foreignCall = normalizeAntigravityToolCall(
      parseToolUpdate({
        sessionId: "session-1",
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call_other",
          title: "Run mcp_other_send_to_user",
          kind: "other",
          status: "in_progress",
          rawInput: { message: "Hello", toolSummary: "Send greeting" },
        },
      }).toolCall,
    );
    expect(foreignCall.data.rawInput).toEqual({ message: "Hello", toolSummary: "Send greeting" });
  });
});

describe("Antigravity forwarded child tool updates", () => {
  it("classifies forwarded child tool updates and ignores them in plans and steer boundaries", () => {
    const root = "11111111-2222-4333-8444-555555555555";
    const child = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
    const nested = "ffffffff-0000-4111-8222-333333333333";

    expect(
      isAntigravityForwardedChildToolUpdate({
        sessionId: root,
        update: { sessionUpdate: "tool_call", toolCallId: `${child}:call_1`, title: "Read" },
      }),
    ).toBe(true);
    expect(
      isAntigravityForwardedChildToolUpdate({
        sessionId: root,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: `${child}:${nested}:call_2`,
          status: "completed",
        },
      }),
    ).toBe(true);
    expect(
      isAntigravityForwardedChildToolUpdate({
        sessionId: root,
        update: {
          sessionUpdate: "tool_call_content_chunk",
          toolCallId: `${child}:call_1`,
          content: { type: "content", content: { type: "text", text: "chunk" } },
        },
      }),
    ).toBe(true);

    for (const toolCallId of [
      `${root}:call_1`,
      `${root.toUpperCase()}:call_1`,
      "call_1",
      "trajectory:4",
      `${child}:`,
      `${child}:   `,
    ]) {
      expect(
        isAntigravityForwardedChildToolUpdate({
          sessionId: root,
          update: { sessionUpdate: "tool_call", toolCallId, title: "Run" },
        }),
      ).toBe(false);
    }
    expect(
      isAntigravityForwardedChildToolUpdate({
        sessionId: root,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "hello" },
        },
      }),
    ).toBe(false);

    const plans = makeAntigravityUpdateStepsPlans();
    const childSteps: EffectAcpSchema.SessionNotification = {
      sessionId: root,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: `${child}:steps_1`,
        title: "Run update_steps",
        kind: "other",
        rawInput: { steps: [{ title: "Child step", status: "in_progress" }] },
      },
    };
    expect(plans(childSteps)).toEqual(childSteps);

    const boundary = createAntigravityPromptSteerBoundary();
    expect(
      boundary.onPermissionRequest?.({
        request: {
          sessionId: root,
          toolCall: { toolCallId: `${child}:perm_1`, title: "Run cmd", kind: "execute" },
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
        hasPendingSteers: true,
        hasCompletedPreSteerReply: true,
        isKnownToolCall: false,
      }),
    ).toBe("none");
    expect(
      boundary.onSteerQueued({
        previousPromptSettled: true,
        hasPendingSteers: false,
        hasAssistantReply: true,
      }),
    ).toBe("finalize_prior_reply");
  });
});
