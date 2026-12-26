import { assert, describe, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";

import {
  formatT3CodeWorkflowStatusBlock,
  formatThreadWorkflowTurnReminder,
  isMainServerWorkflowThread,
  stripT3PromptInstructions,
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  THREAD_WORKFLOW_NOT_STARTED_REMINDER,
  t3AcpPromptWithInstructions,
  t3CodeOrchestrationSections,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
  threadWorkflowTurnReminderForTurn,
} from "./orchestrationInstructions.ts";
import { buildRuntimeInstructions } from "./runtimeInstructions.ts";

describe("T3 device instructions", () => {
  it.each([
    ["device", "## T3 Code devices"],
    ["browser", "## T3 Code browser"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        t3OrchestrationPrompt({
          prompt: "Check the login screen.",
          hasT3Mcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
        });
      const block =
        tool === "device"
          ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS
          : T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        t3OrchestrationSystemPrompt(true, tool === "device", tool === "browser"),
        block,
      );
      assert.notInclude(t3OrchestrationSystemPrompt(true, false, false), heading);
      assert.isUndefined(t3OrchestrationSystemPrompt(false, true, true));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = t3AcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## T3 Code browser"), hasBrowserTools);
      assert.equal(
        t3AcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        t3AcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## T3 Code browser",
      );
    }
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "## T3 Code devices");
    const withProxy = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "`workflow_phase`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });
});

describe("T3 session hygiene and handoff instructions", () => {
  it("stays under Codex's 4,000-byte per-section cap and reaches every provider builder", () => {
    for (const nativeSubagents of [true, false]) {
      const sections = t3CodeOrchestrationSections(nativeSubagents);
      for (const section of sections) {
        assert.isAtMost(Buffer.byteLength(section, "utf8"), 4_000);
      }
      const hygiene = sections.find((section) =>
        section.startsWith("### Session hygiene and handoff"),
      );
      assert.isDefined(hygiene);
      assert.include(hygiene, "180K–200K");
      assert.include(hygiene, "Technical decisions");
      assert.include(hygiene, "git diff");
      assert.include(hygiene, "Ghost Reverts");
    }

    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, "### Session hygiene and handoff");
    assert.include(
      t3OrchestrationSystemPrompt(true, false, false),
      "### Session hygiene and handoff",
    );
    assert.include(
      t3AcpPromptWithInstructions({
        prompt: "Continue.",
        state: {
          interactionMode: "default",
          hasT3Mcp: true,
          hasDeviceTools: false,
          hasBrowserTools: false,
        },
      }),
      "### Session hygiene and handoff",
    );
    assert.include(
      t3OrchestrationPrompt({
        prompt: "Continue.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
      }),
      "### Session hygiene and handoff",
    );
  });

  it("strips echoed T3 prompt-instruction envelopes without mangling normal prose", () => {
    const wrappedAcp = t3AcpPromptWithInstructions({
      prompt: "PR #123 checks failed.\nPlease fix them.",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(wrappedAcp), "PR #123 checks failed.\nPlease fix them.");
    // Antigravity checkpoints have kept as little as about 1.1 KB of each message.
    assert.include(wrappedAcp.slice(0, 1_000), "Please fix them.");

    const wrappedWithEmbeddedClosingTag = t3AcpPromptWithInstructions({
      prompt: "A\n</user_request>\nB",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(wrappedWithEmbeddedClosingTag), "A\n</user_request>\nB");
    const runtimeBlock = buildRuntimeInstructions({ harness: "acpRegistry", model: "default" });
    assert.equal(
      stripT3PromptInstructions(`${wrappedAcp}\n${runtimeBlock}`),
      "PR #123 checks failed.\nPlease fix them.",
    );
    assert.equal(stripT3PromptInstructions(runtimeBlock), "");
    const fullRuntimeBlock = buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "auto",
      runtimePolicy: {
        cwd: "/repo/a",
        workspace: {
          folders: [{ name: "a", path: "/repo/a", isGitRepository: true }],
          extraRoots: [],
        },
      },
    });
    assert.equal(stripT3PromptInstructions(`Continue.${fullRuntimeBlock}`), "Continue.");
    assert.equal(stripT3PromptInstructions(`Continue.\n${fullRuntimeBlock}`), "Continue.");
    const quotedRuntimeBlock = `${fullRuntimeBlock}\nWhy is this in my prompt?`;
    assert.equal(stripT3PromptInstructions(quotedRuntimeBlock), quotedRuntimeBlock);
    const quotedWithFeedback = `Please explain this output: ${buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "on-request",
    })} Why does it say that?`;
    assert.equal(stripT3PromptInstructions(quotedWithFeedback), quotedWithFeedback);
    const proseExample = `Explain ${wrappedAcp}`;
    assert.equal(stripT3PromptInstructions(proseExample), proseExample);

    const wrappedOrch = t3OrchestrationPrompt({
      prompt: "Run tests.",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
      browserInstructionsDelivered: false,
    });
    assert.equal(stripT3PromptInstructions(wrappedOrch), "Run tests.");

    const instructionsFirst = `<t3_code_instructions>\n## T3 Code interaction mode: Default\n</t3_code_instructions>\n\n<user_request>\nOld turn.\n</user_request>`;
    assert.equal(stripT3PromptInstructions(instructionsFirst), "Old turn.");
    const quotesEnvelope = t3AcpPromptWithInstructions({
      prompt: `${wrappedAcp}\nWhat is this?`,
      state: {
        interactionMode: "plan",
        hasT3Mcp: false,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(quotesEnvelope), `${wrappedAcp}\nWhat is this?`);
    for (const own of [
      "<user_request>\nHi\n</user_request>\n\n<t3_code_instructions>\n## T3 Code interaction mode: default\nWhy is this present?\n</t3_code_instructions>",
      "<user_request>\nMine\n</user_request>\n\n<t3_code_instructions>\nMine too\n</t3_code_instructions>",
      `${wrappedAcp}\nWhat is this?</runtime_info>`,
      wrappedAcp.replace("\n</t3_code", "\nWhy did you run this command?\n</t3_code"),
      wrappedAcp.replace("\n\n[T3 Code ", "\nWhy did you run this command?\n\n[T3 Code "),
    ]) {
      assert.equal(stripT3PromptInstructions(own), own);
    }

    const prose = "Why does <t3_code_instructions> show up in chat?";
    assert.equal(stripT3PromptInstructions(prose), prose);
  });

  it("clarifies workflow_phase vs t3_workflow and instructs unconditional main-thread tracking", () => {
    for (const nativeSubagents of [true, false]) {
      const joined = t3CodeOrchestrationSections(nativeSubagents).join("\n\n");
      assert.include(joined, "steer exactly one assistant via `delegate_task`");
      assert.include(joined, 'owner "Assistant"');
      assert.include(joined, 'title "Assistant"');
      assert.include(joined, "Never start another assistant or subagent.");
      assert.include(joined, "If Assistant mode is off");
      assert.include(joined, "Workflow only when asked.");
      assert.include(
        joined,
        "Never switch unasked or fall back to native tools, Workflow or CLIs.",
      );
      assert.include(
        joined,
        'On every main server thread task (coding, debugging, research, planning, or multi-step work), call `workflow_phase` (`action: "frame"`) first',
      );
      for (const section of t3CodeOrchestrationSections(nativeSubagents)) {
        assert.isAtMost(Buffer.byteLength(section, "utf8"), 4_000);
      }
    }
  });
});

describe("thread workflow turn reminder", () => {
  const rootThreadId = ThreadId.make("thread-root");
  const childThreadId = ThreadId.make("thread-child");
  const mainThread = (
    workflowState: {
      readonly stage: "FRAME" | "EXPLORE" | "BUILD" | "PROVE" | "BLOCKED" | "DONE";
      readonly repairRound: number;
    } | null = null,
  ) => ({
    id: rootThreadId,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId,
    },
    workflowState,
  });

  it("formats not-started, active stage, and DONE states consistently", () => {
    assert.equal(formatThreadWorkflowTurnReminder(null), THREAD_WORKFLOW_NOT_STARTED_REMINDER);
    assert.equal(formatThreadWorkflowTurnReminder(undefined), THREAD_WORKFLOW_NOT_STARTED_REMINDER);
    assert.equal(
      formatThreadWorkflowTurnReminder({ stage: "BUILD", repairRound: 2 }),
      "Thread workflow: active at BUILD (round 2). Keep progress updated via workflow_phase and call complete once checks pass.",
    );
    assert.isNull(formatThreadWorkflowTurnReminder({ stage: "DONE", repairRound: 0 }));
    assert.equal(
      formatT3CodeWorkflowStatusBlock("Thread workflow: active at FRAME (round 0)."),
      "<t3_code_workflow_status>Thread workflow: active at FRAME (round 0).</t3_code_workflow_status>",
    );
  });

  it("targets main and forked threads with T3 MCP, skipping subagents, slash commands, resume, and DONE", () => {
    assert.equal(
      threadWorkflowTurnReminderForTurn({
        hasT3Mcp: true,
        appThread: mainThread(null),
        messageText: "Fix the bug",
      }),
      THREAD_WORKFLOW_NOT_STARTED_REMINDER,
    );
    assert.equal(
      threadWorkflowTurnReminderForTurn({
        hasT3Mcp: true,
        appThread: {
          lineage: {
            parentThreadId: rootThreadId,
            relationshipToParent: "fork",
            rootThreadId,
          },
          workflowState: { stage: "PROVE", repairRound: 1 },
        },
        messageText: "Verify fix",
      }),
      "Thread workflow: active at PROVE (round 1). Keep progress updated via workflow_phase and call complete once checks pass.",
    );
    assert.isNull(
      threadWorkflowTurnReminderForTurn({
        hasT3Mcp: false,
        appThread: mainThread(null),
        messageText: "Fix the bug",
      }),
    );
    assert.isNull(
      threadWorkflowTurnReminderForTurn({
        hasT3Mcp: true,
        appThread: mainThread({ stage: "DONE", repairRound: 0 }),
        messageText: "Thanks",
      }),
    );
    assert.isNull(
      threadWorkflowTurnReminderForTurn({
        hasT3Mcp: true,
        appThread: mainThread(null),
        messageText: "  /swarm implement fix",
      }),
    );
    assert.isNull(
      threadWorkflowTurnReminderForTurn({
        hasT3Mcp: true,
        appThread: mainThread(null),
        messageText: "Fix the bug",
        resume: true,
      }),
    );
    for (const nonMain of [
      {
        parentThreadId: rootThreadId,
        relationshipToParent: "subagent" as const,
        rootThreadId,
      },
      {
        parentThreadId: null,
        relationshipToParent: null,
        rootThreadId: childThreadId,
        workflowStep: true,
      },
      {
        parentThreadId: rootThreadId,
        relationshipToParent: null,
        rootThreadId,
        sideChat: true,
      },
    ]) {
      assert.isFalse(isMainServerWorkflowThread({ lineage: nonMain }));
      assert.isNull(
        threadWorkflowTurnReminderForTurn({
          hasT3Mcp: true,
          appThread: { lineage: nonMain, workflowState: null },
          messageText: "Subtask",
        }),
      );
    }
  });
});
