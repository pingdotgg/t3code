import { assert, describe, it } from "@effect/vitest";
import {
  mergeToolCallState,
  parseSessionUpdateEvent,
  type AcpToolCallState,
} from "@t3tools/provider-acp/server/runtimeModel";
import { ACP_SESSION_MODE_OPTION_ID } from "@t3tools/provider-acp/server/sessionConfig";
import { t3AcpPromptWithInstructions } from "@t3tools/provider-core/server/orchestrationInstructions";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";

import {
  bobAcpArgs,
  bobApprovalOptions,
  bobAutoApproves,
  bobPermissionDisposition,
} from "./acpSupport.ts";
import { makeBobCommandOutputAccumulator } from "./commandOutput.ts";
import { bobAnalyticsSnapshot, summarizeBobTask } from "./analytics.ts";
import { BOB_BUILT_IN_MODES } from "./constants.ts";
import { bobElicitationForm } from "./elicitation.ts";
import { bobPromptFailure, bobRequiresSignIn, parseBobError } from "./errors.ts";
import { bobAuthFromState, bobDefaultMode, bobModeDescriptor } from "./status.ts";
import { extractBobSubagentUpdate } from "./subagents.ts";

// Frames below marked "recorded" are Bob Shell 2.1.0's own, with only the
// workspace path replaced by /workspace.

const promptError = (details: string) =>
  new EffectAcpErrors.AcpRequestError({
    method: "session/prompt",
    code: -32603,
    errorMessage: "Internal error",
    data: { details },
  });
const bobError = (name: string, body: { readonly title: string; readonly description: string }) =>
  promptError(`${name}: ${JSON.stringify(body)}`);

describe("BobDriver errors", () => {
  it("reads the error name and text from data.details", () => {
    assert.deepEqual(
      parseBobError(
        bobError("BudgetExceededError", {
          title: "Budget exceeded",
          description: "Your team is out of Bobcoins.",
        }),
      ),
      {
        name: "BudgetExceededError",
        title: "Budget exceeded",
        description: "Your team is out of Bobcoins.",
      },
    );
    // A body that is not the documented JSON still names the error.
    assert.deepEqual(parseBobError(promptError('ServerError: {"status":503}')), {
      name: "ServerError",
      title: undefined,
      description: undefined,
    });
    assert.isUndefined(parseBobError(promptError("the model stopped responding")));
    assert.isUndefined(parseBobError(new Error("BudgetExceededError: {}")));
  });

  it("classifies budget and rate-limit errors as usage limits", () => {
    for (const name of ["BudgetExceededError", "TrialExpiredError"]) {
      assert.deepEqual(
        bobPromptFailure(bobError(name, { title: "Out of budget", description: "Ask an admin." })),
        {
          class: "usage_limit",
          message: "Out of budget: Ask an admin.",
          code: name,
          retryable: false,
        },
      );
    }
    assert.deepEqual(
      bobPromptFailure(bobError("RateLimitError", { title: "Slow down", description: "" })),
      { class: "usage_limit", message: "Slow down", code: "RateLimitError", retryable: true },
    );
  });

  it("asks for sign-in on -32000 and on Auth and ApiKey errors", () => {
    const authRequired = new EffectAcpErrors.AcpRequestError({
      method: "session/new",
      code: -32000,
      errorMessage: "Authentication required",
    });
    assert.isTrue(bobRequiresSignIn(authRequired));
    for (const name of ["AuthError", "ApiKeyError"]) {
      const cause = bobError(name, { title: "Unauthorized", description: "Token expired." });
      assert.isTrue(bobRequiresSignIn(cause));
      const failure = bobPromptFailure(cause);
      assert.equal(failure?.class, "permission_error");
      assert.equal(failure?.code, name);
      assert.include(failure?.message, "BOB_API_KEY");
    }
    assert.isFalse(
      bobRequiresSignIn(bobError("BudgetExceededError", { title: "Out", description: "" })),
    );
    assert.isFalse(bobRequiresSignIn(new Error("Authentication required")));
  });

  it("shows Bob's details for errors it has no name for", () => {
    assert.deepEqual(bobPromptFailure(promptError("the model stopped responding")), {
      class: "provider_error",
      message: "the model stopped responding",
      code: "-32603",
      retryable: null,
    });
    assert.deepEqual(
      bobPromptFailure(
        bobError("ContentFilterError", { title: "Blocked", description: "Filtered." }),
      ),
      {
        class: "provider_error",
        message: "Blocked: Filtered.",
        code: "ContentFilterError",
        retryable: null,
      },
    );
    assert.deepEqual(
      bobPromptFailure(bobError("ConnectionError", { title: "Offline", description: "" })),
      { class: "transport_error", message: "Offline", code: "ConnectionError", retryable: true },
    );
    assert.isUndefined(bobPromptFailure(new Error("boom")));
  });
});

describe("BobDriver sign-in state", () => {
  const GATEWAY = "https://gateway.example.test/v1";
  const login = (gateway: string, refreshToken = "test-refresh-token") =>
    JSON.stringify({
      [`bob.auth.tokens-${gateway}`]: JSON.stringify({ accessToken: "test-access", refreshToken }),
    });

  it("reads an API key from the environment before any stored login", () => {
    for (const name of ["BOB_API_KEY", "BOBSHELL_API_KEY"]) {
      assert.deepEqual(bobAuthFromState({ [name]: "test-api-key" }, undefined), {
        status: "authenticated",
        type: "api_key",
        label: "Bob API key",
      });
    }
    assert.deepEqual(bobAuthFromState({ BOB_API_KEY: "  " }, undefined), {
      status: "unauthenticated",
    });
  });

  it("reads the stored login without a configured gateway", () => {
    assert.deepEqual(bobAuthFromState({}, login(GATEWAY)), {
      status: "authenticated",
      label: "IBM Bob account",
    });
    assert.deepEqual(bobAuthFromState({}, login(GATEWAY, "")), { status: "unauthenticated" });
    assert.deepEqual(bobAuthFromState({}, JSON.stringify({ "bob.other": "{}" })), {
      status: "unauthenticated",
    });
    assert.deepEqual(bobAuthFromState({}, undefined), { status: "unauthenticated" });
    assert.deepEqual(bobAuthFromState({}, null), { status: "unknown" });
    assert.deepEqual(bobAuthFromState({}, "{not json"), { status: "unknown" });
  });

  it("matches the login to BOB_GATEWAY_URL and reports its origin", () => {
    const environment = { BOB_GATEWAY_URL: GATEWAY };
    const endpoint = "https://gateway.example.test";
    assert.deepEqual(bobAuthFromState(environment, login(GATEWAY)), {
      status: "authenticated",
      label: "IBM Bob account",
      endpoint,
    });
    // A login for another gateway does not sign this one in.
    assert.deepEqual(bobAuthFromState(environment, login("https://other.example.test/v1")), {
      status: "unauthenticated",
      endpoint,
    });
    assert.deepEqual(bobAuthFromState({ ...environment, BOB_API_KEY: "test-api-key" }, undefined), {
      status: "authenticated",
      type: "api_key",
      label: "Bob API key",
      endpoint,
    });
    assert.deepEqual(bobAuthFromState(environment, null), { status: "unknown", endpoint });
  });
});

describe("BobDriver modes", () => {
  it("starts in session.defaultMode, else agent", () => {
    assert.equal(bobDefaultMode(undefined), "agent");
    assert.equal(bobDefaultMode(JSON.stringify({ session: { defaultMode: " plan " } })), "plan");
    assert.equal(bobDefaultMode(JSON.stringify({ session: {} })), "agent");
    assert.equal(bobDefaultMode("{not json"), "agent");
  });

  it("offers the built-in modes and marks the default", () => {
    assert.deepEqual(bobModeDescriptor(BOB_BUILT_IN_MODES, "agent"), {
      id: ACP_SESSION_MODE_OPTION_ID,
      label: "Mode",
      type: "select",
      options: [
        {
          id: "agent",
          label: "Agent",
          description: "Take your idea, or plan, and bring it to life",
          isDefault: true,
        },
        {
          id: "plan",
          label: "Plan",
          description:
            "Plans tasks: analyzes requirements, researches and designs implementation steps",
        },
        { id: "ask", label: "Ask", description: "Ask questions and get explanations" },
      ],
      currentValue: "agent",
      role: "mode",
    });
  });

  it("offers custom modes, and leaves the default unmarked when Bob does not list it", () => {
    const modes = [
      ...BOB_BUILT_IN_MODES,
      { id: "reviewer", name: "", description: "  " },
      { id: "agent", name: "Duplicate" },
      { id: " ", name: "Blank" },
    ];
    const custom = bobModeDescriptor(modes, "reviewer");
    assert.deepEqual(custom?.type === "select" ? custom.options.at(-1) : undefined, {
      id: "reviewer",
      label: "reviewer",
      isDefault: true,
    });
    assert.equal(custom?.currentValue, "reviewer");
    const unlisted = bobModeDescriptor(modes, "removed-mode");
    assert.deepEqual(
      unlisted?.type === "select" ? unlisted.options.map((option) => option.id) : undefined,
      ["agent", "plan", "ask", "reviewer"],
    );
    assert.isUndefined(unlisted?.currentValue);
  });

  it("offers no picker for fewer than two modes", () => {
    assert.isUndefined(bobModeDescriptor([], "agent"));
    assert.isUndefined(bobModeDescriptor(BOB_BUILT_IN_MODES.slice(0, 1), "agent"));
  });
});

describe("BobDriver forms", () => {
  const SESSION_ID = "a4271d61ba28451229008dbbfbb05fbe";
  const formRequest = (
    message: string,
    requestedSchema: Record<string, unknown>,
  ): EffectAcpSchema.CreateElicitationRequest =>
    ({
      sessionId: SESSION_ID,
      mode: "form",
      message,
      requestedSchema,
    }) as EffectAcpSchema.CreateElicitationRequest;

  // The schema Bob Shell 2.1.0 sends on a session's first prompt.
  const license = formRequest("Accept the IBM license agreement to continue.", {
    type: "object",
    properties: { accept: { type: "boolean", title: "I accept the IBM license agreement" } },
    required: ["accept"],
  });
  // Recorded.
  const followUp = formRequest("Which color do you prefer?", {
    type: "object",
    properties: {
      answer: {
        type: "string",
        title: "Answer",
        oneOf: [
          { const: "Red", title: "Red" },
          { const: "Green", title: "Green" },
          { const: "Blue", title: "Blue" },
        ],
      },
      other: { type: "string", title: "Or type your own answer" },
    },
  });

  it("asks for the license as accept or decline, and answers accept with the boolean", () => {
    const form = bobElicitationForm(license);
    assert.deepEqual(form?.questions, [
      {
        id: "accept",
        header: "IBM license",
        question: "Accept the IBM license agreement to continue.",
        options: [
          {
            label: "Accept",
            description: "I accept the IBM license agreement",
            value: "true",
          },
          { label: "Decline", description: "Bob will not run this prompt.", value: "false" },
        ],
        allowCustomAnswer: false,
      },
    ]);
    // Bob fails the prompt with -32600 on anything but this reply.
    assert.deepEqual(form?.respond({ accept: "true" }), {
      action: "accept",
      content: { accept: true },
    });
    assert.deepEqual(form?.respond({ accept: "false" }), { action: "decline" });
    assert.deepEqual(form?.respond({}), { action: "decline" });
  });

  it("asks a follow-up as one question: a suggestion is `answer`, typed text is `other`", () => {
    const form = bobElicitationForm(followUp);
    assert.equal(form?.questions.length, 1);
    const question = form?.questions[0];
    assert.equal(question?.id, "answer");
    assert.equal(question?.question, "Which color do you prefer?");
    assert.deepEqual(
      question?.options.map((option) => option.value ?? option.label),
      ["Red", "Green", "Blue"],
    );
    assert.notEqual(question?.allowCustomAnswer, false);
    assert.deepEqual(form?.respond({ answer: "Green" }), {
      action: "accept",
      content: { answer: "Green" },
    });
    // The reply recorded from Bob for typed text: {"action":"accept","content":{"other":"green"}}.
    assert.deepEqual(form?.respond({ answer: "green" }), {
      action: "accept",
      content: { other: "green" },
    });
    assert.deepEqual(form?.respond({ answer: " " }), { action: "cancel" });
    assert.deepEqual(form?.respond({}), { action: "cancel" });
  });

  it("leaves multi-select and unrelated forms to the shared mapping", () => {
    const multiSelect = formRequest("Which colors?", {
      type: "object",
      properties: {
        answer: {
          type: "array",
          title: "Answer",
          items: {
            anyOf: [
              { const: "Red", title: "Red" },
              { const: "Green", title: "Green" },
            ],
          },
        },
        other: { type: "string", title: "Or type your own answer" },
      },
    });
    assert.isUndefined(bobElicitationForm(multiSelect));
    // An MCP server's form that happens to ask for a boolean named differently.
    assert.isUndefined(
      bobElicitationForm(
        formRequest("Deploy?", {
          type: "object",
          properties: { confirm: { type: "boolean", title: "Confirm" } },
          required: ["confirm"],
        }),
      ),
    );
    // `accept` beside another field is not Bob's license form.
    assert.isUndefined(
      bobElicitationForm(
        formRequest("Terms", {
          type: "object",
          properties: {
            accept: { type: "boolean", title: "Accept" },
            email: { type: "string", title: "Email" },
          },
        }),
      ),
    );
    assert.isUndefined(
      bobElicitationForm({
        sessionId: SESSION_ID,
        mode: "url",
        message: "Sign in",
        elicitationId: "elicitation-1",
        url: "https://example.test/sign-in",
      } as EffectAcpSchema.CreateElicitationRequest),
    );
  });
});

describe("BobDriver approvals", () => {
  const policy = (input: {
    readonly runtimeMode: "approval-required" | "auto-accept-edits" | "full-access";
    readonly approvalPolicy?: unknown;
    readonly sandboxPolicy?: unknown;
  }) => ({ cwd: "/workspace", ...input });

  // Recorded: Bob's request before running a command in Supervised.
  const options = [
    { optionId: "allow", name: "Allow once", kind: "allow_once" },
    { optionId: "allow_always", name: "Always allow", kind: "allow_always" },
    { optionId: "reject", name: "Reject", kind: "reject_once" },
  ] as const;
  const commandRequest = (
    offered: EffectAcpSchema.RequestPermissionRequest["options"] = options,
  ): EffectAcpSchema.RequestPermissionRequest => ({
    sessionId: "8dc5960ab04f7f63c5cafa3da7b4bbb6",
    options: offered,
    toolCall: {
      toolCallId: "tooluse_ZeYSM488EYPyRIkrFyowPa",
      title: "for i in 1 2 3; do echo line-$i; sleep 1; done",
      kind: "execute",
      rawInput: { command: "for i in 1 2 3; do echo line-$i; sleep 1; done", timeout_seconds: 10 },
      status: "pending",
    },
  });

  it("passes --auto-approve only for an unrestricted Full access thread", () => {
    assert.isTrue(bobAutoApproves(policy({ runtimeMode: "full-access" })));
    assert.isFalse(bobAutoApproves(policy({ runtimeMode: "approval-required" })));
    assert.isFalse(bobAutoApproves(policy({ runtimeMode: "auto-accept-edits" })));
    assert.isFalse(
      bobAutoApproves(policy({ runtimeMode: "full-access", approvalPolicy: "on-request" })),
    );
    assert.isFalse(
      bobAutoApproves(policy({ runtimeMode: "full-access", sandboxPolicy: { type: "readOnly" } })),
    );
    assert.deepEqual(bobAcpArgs(true), ["acp", "--auto-approve"]);
    // Never --trust or --accept-license.
    assert.deepEqual(bobAcpArgs(false), ["acp"]);
  });

  it("sends every request Bob still makes under --auto-approve to the user", () => {
    // Under --auto-approve Bob asks only about what it holds back, so T3 must not answer for the user.
    assert.equal(
      bobPermissionDisposition(policy({ runtimeMode: "full-access" }), commandRequest()),
      "ask",
    );
    assert.equal(
      bobPermissionDisposition(policy({ runtimeMode: "approval-required" }), commandRequest()),
      "ask",
    );
    // A restricted Full access thread runs without the flag and takes the shared policy.
    assert.equal(
      bobPermissionDisposition(
        policy({ runtimeMode: "full-access", sandboxPolicy: { type: "readOnly" } }),
        commandRequest(),
      ),
      "deny",
    );
  });

  it("offers Always allow only when Bob does", () => {
    assert.deepEqual(bobApprovalOptions(commandRequest()), [
      { decision: "accept", label: "Allow once" },
      { decision: "acceptForSession", label: "Always allow" },
      { decision: "decline", label: "Reject" },
      { decision: "cancel", label: "Cancel" },
    ]);
    // Bob leaves `allow_always` out for a protected operation.
    assert.deepEqual(
      bobApprovalOptions(
        commandRequest(options.filter((option) => option.kind !== "allow_always")),
      ).map((option) => option.decision),
      ["accept", "decline", "cancel"],
    );
  });
});

describe("BobDriver command output", () => {
  const SESSION_ID = "8dc5960ab04f7f63c5cafa3da7b4bbb6";
  const toolCallId = "tooluse_ZeYSM488EYPyRIkrFyowPa";
  const text = (value: string) => [
    { type: "content" as const, content: { type: "text" as const, text: value } },
  ];
  const notify = (
    update: EffectAcpSchema.SessionNotification["update"],
    sessionId = SESSION_ID,
  ): EffectAcpSchema.SessionNotification => ({ sessionId, update });
  const shownText = (notification: EffectAcpSchema.SessionNotification) => {
    const update = notification.update;
    if (update.sessionUpdate !== "tool_call_update") return undefined;
    return (update.content ?? [])
      .map((entry) =>
        entry.type === "content" && entry.content.type === "text" ? entry.content.text : "",
      )
      .join("");
  };

  // Recorded from `for i in 1 2 3; do echo line-$i; sleep 1; done`.
  const started = notify({ sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" });
  const chunks = ["line-1\n", "line-2\n", "line-3\n"].map((chunk) =>
    notify({ sessionUpdate: "tool_call_update", toolCallId, content: text(chunk) }),
  );
  const finished = notify({
    sessionUpdate: "tool_call_update",
    toolCallId,
    rawOutput: { result: "line-1\nline-2\nline-3" },
    content: text("line-1\nline-2\nline-3"),
    status: "completed",
  });

  it("joins the chunks of a running command and passes its final update through", () => {
    const accumulate = makeBobCommandOutputAccumulator();
    assert.strictEqual(accumulate(started), started);
    assert.deepEqual(
      chunks.map((chunk) => shownText(accumulate(chunk))),
      ["line-1\n", "line-1\nline-2\n", "line-1\nline-2\nline-3\n"],
    );
    assert.strictEqual(accumulate(finished), finished);
    // The finished call's text is gone: a reused id starts over.
    assert.equal(shownText(accumulate(chunks[0]!)), "line-1\n");
  });

  it("keeps two sessions' output apart", () => {
    const accumulate = makeBobCommandOutputAccumulator();
    accumulate(chunks[0]!);
    const other = notify(
      { sessionUpdate: "tool_call_update", toolCallId, content: text("other\n") },
      "another-session",
    );
    assert.equal(shownText(accumulate(other)), "other\n");
    assert.equal(shownText(accumulate(chunks[1]!)), "line-1\nline-2\n");
  });
});

describe("BobDriver subagents", () => {
  const SESSION_ID = "a4271d61ba28451229008dbbfbb05fbe";
  const toolCallId = "tooluse_R8YhBscqnP4eJaJyUiLkig";
  const task =
    "List the file names (not directories, just file names) in the workspace root at /workspace and report them.";
  const result =
    "<task_result>\n**File names in workspace root:**\n- README.md\n- hello.txt\n</task_result>";

  /** Folds `session/update` frames into the tool call state the shared adapter hands a flavor. */
  const toolState = (
    updates: ReadonlyArray<EffectAcpSchema.SessionNotification["update"]>,
  ): AcpToolCallState => {
    let state: AcpToolCallState | undefined;
    for (const update of updates) {
      for (const event of parseSessionUpdateEvent({ sessionId: SESSION_ID, update }).events) {
        if (event._tag === "ToolCallUpdated") state = mergeToolCallState(state, event.toolCall);
      }
    }
    if (state === undefined) throw new Error("no tool call in the frames");
    return state;
  };

  // Recorded.
  const spawned = {
    sessionUpdate: "tool_call",
    toolCallId,
    title: `Running subagent: ${task}`,
    kind: "other",
    rawInput: { name: "explore", description: task },
    locations: [],
    status: "pending",
  } as const;
  const running = { sessionUpdate: "tool_call_update", toolCallId, status: "in_progress" } as const;
  const completed = {
    sessionUpdate: "tool_call_update",
    toolCallId,
    rawOutput: { result },
    content: [{ type: "content", content: { type: "text", text: result } }],
    status: "completed",
  } as const;

  it("reads Bob's subagent call as a child task with its unwrapped result", () => {
    const base = {
      nativeTaskId: toolCallId,
      childSessionId: null,
      prompt: task,
      title: "explore",
      model: null,
    };
    assert.deepEqual(extractBobSubagentUpdate(toolState([spawned])), {
      ...base,
      status: "running",
      result: null,
    });
    assert.deepEqual(extractBobSubagentUpdate(toolState([spawned, running])), {
      ...base,
      status: "running",
      result: null,
    });
    assert.deepEqual(extractBobSubagentUpdate(toolState([spawned, running, completed])), {
      ...base,
      status: "completed",
      result: "**File names in workspace root:**\n- README.md\n- hello.txt",
    });
    assert.equal(
      extractBobSubagentUpdate(
        toolState([spawned, running, { ...completed, status: "failed" as const }]),
      )?.status,
      "failed",
    );
  });

  it("leaves other tools alone", () => {
    // Recorded: Bob's todo-list and follow-up tools are `other` tools too.
    assert.isUndefined(
      extractBobSubagentUpdate(
        toolState([
          {
            sessionUpdate: "tool_call",
            toolCallId: "tooluse_tYZPiFUgchgjuGyGN1jgrX",
            title: "Updating todo list",
            kind: "other",
            rawInput: { todos: "\n[x] ask color\n[-] run subagent\n" },
            locations: [],
            status: "pending",
          },
        ]),
      ),
    );
    // An MCP tool that also takes a name and a description.
    assert.isUndefined(
      extractBobSubagentUpdate(
        toolState([
          {
            ...spawned,
            title: `create_issue: ${task}`,
            rawInput: { name: "explore", description: task, labels: ["bug"] },
          },
        ]),
      ),
    );
    // A title that does not end with the task is some other tool's.
    assert.isUndefined(
      extractBobSubagentUpdate(toolState([{ ...spawned, title: "Creating a mode named explore" }])),
    );
    assert.isUndefined(extractBobSubagentUpdate(toolState([{ ...spawned, title: task }])));
    assert.isUndefined(extractBobSubagentUpdate(toolState([{ ...spawned, kind: "execute" }])));
  });
});

describe("BobDriver task analytics", () => {
  const HOUR = 3_600_000;
  const T0 = 500_000 * HOUR;
  // The shape of a `_bob/task/export` result from Bob Shell 2.1.0, with made-up text and figures.
  const reply = (timestamp: number, cost: number, toolNames: ReadonlyArray<string>) => ({
    role: "assistant",
    createdAt: timestamp + 40_000,
    data: {
      role: "assistant",
      content: "",
      toolCalls: toolNames.map((name, index) => ({ id: `call-${index}`, name, arguments: {} })),
      _meta: { timestamp, spend: { cost, contextTokens: 16_000 } },
    },
  });
  const toolResult = (name: string, durationMs: number, isError = false) => ({
    role: "tool",
    createdAt: T0,
    data: {
      role: "tool",
      content: "",
      toolUsage: { signature: { id: "call-0", name, arguments: {}, isError } },
      _meta: { durationMs, timestamp: T0, processes: [] },
    },
  });
  const exported = (firstRequest: string, messages: ReadonlyArray<unknown>, title: string) => ({
    version: 1,
    exportedAt: T0,
    workspace: "file:/workspace",
    tasks: [
      {
        task: {
          id: "task-1",
          title,
          status: "active",
          createdAt: T0,
          updatedAt: T0 + 2 * HOUR,
          lastError: null,
          costs: { cost: 1.25, contextTokens: 54_000 },
          env: { modeId: "plan", model: { id: "premium-ide", contextWindow: 270_000 } },
        },
        messages: [
          { role: "system", createdAt: T0, data: { role: "system", content: "You are Bob." } },
          { role: "user", createdAt: T0, data: { role: "user", content: firstRequest } },
          ...messages,
        ],
      },
    ],
  });
  const session = {
    sessionId: "task-1",
    cwd: "/workspace",
    title: "Listed title",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const fromT3 = t3AcpPromptWithInstructions({
    prompt:
      "[T3 Code: this message came through T3 Code's tools, not from the user typing in this chat.]\n\nAdd a haiku file\nand count its words.",
    state: {
      interactionMode: "default",
      hasT3Mcp: false,
      hasDeviceTools: false,
      hasBrowserTools: false,
    },
  });

  it("reduces an exported task to its spend, context, and tool figures", () => {
    const summary = summarizeBobTask(
      session,
      exported(
        fromT3,
        [
          reply(T0 + 60_000, 0.5, ["read_file", "execute_command"]),
          toolResult("read_file", 12),
          toolResult("execute_command", 4_000, true),
          reply(T0 + 120_000, 0.25, []),
          { role: "user", createdAt: T0 + HOUR, data: { role: "user", content: "Thanks." } },
          reply(T0 + HOUR + 60_000, 0.5, ["read_file"]),
          toolResult("read_file", 8),
        ],
        "I don't see a user message to name.",
      ),
    );
    assert.deepEqual(summary?.task, {
      id: "task-1",
      // Bob names a T3 task from T3's instructions, so the user's request names it here.
      title: "Add a haiku file",
      workspace: "/workspace",
      mode: "plan",
      model: "premium-ide",
      origin: "t3",
      createdAt: T0,
      updatedAt: T0 + 2 * HOUR,
      cost: 1.25,
      contextTokens: 54_000,
      contextWindow: 270_000,
      turns: 2,
      replies: 3,
      toolCalls: 3,
      toolMs: 4_020,
      failed: false,
    });
    assert.deepEqual(summary?.spend, [
      { hour: T0, cost: 0.75, replies: 2 },
      { hour: T0 + HOUR, cost: 0.5, replies: 1 },
    ]);
    assert.deepEqual(summary?.tools, [
      { name: "read_file", calls: 2, failures: 0, ms: 20 },
      { name: "execute_command", calls: 1, failures: 1, ms: 4_000 },
    ]);
  });

  it("keeps Bob's own title for a task started outside T3", () => {
    const summary = summarizeBobTask(
      session,
      exported("Refactor the parser", [reply(T0, 0.1, [])], "Parser refactor"),
    );
    assert.equal(summary?.task.title, "Parser refactor");
    assert.equal(summary?.task.origin, "provider");
  });

  it("reads nothing from a result that is not a task export", () => {
    assert.isUndefined(summarizeBobTask(session, { sessionIds: [] }));
    assert.isUndefined(summarizeBobTask(session, { tasks: [] }));
  });

  it("sums tasks into one report, newest task and busiest tool first", () => {
    const older = summarizeBobTask(
      session,
      exported("One", [reply(T0, 0.5, ["grep"]), toolResult("grep", 5)], "One"),
    );
    const newer = summarizeBobTask(
      { ...session, sessionId: "task-2" },
      {
        ...exported(
          "Two",
          [reply(T0 + 1_000, 0.25, ["grep", "grep"]), toolResult("grep", 5), toolResult("glob", 1)],
          "Two",
        ),
      },
    );
    assert.isDefined(older);
    assert.isDefined(newer);
    if (older === undefined || newer === undefined) return;
    const report = bobAnalyticsSnapshot(
      [older, { ...newer, task: { ...newer.task, updatedAt: T0 + 9 * HOUR } }],
      3,
    );
    assert.equal(report.costUnit, "Bobcoins");
    assert.equal(report.omittedTasks, 3);
    assert.deepEqual(
      report.tasks.map((task) => task.id),
      ["task-2", "task-1"],
    );
    assert.deepEqual(report.spend, [{ hour: T0, cost: 0.75, replies: 2 }]);
    assert.deepEqual(report.tools, [
      { name: "grep", calls: 2, failures: 0, ms: 10 },
      { name: "glob", calls: 1, failures: 0, ms: 1 },
    ]);
  });
});
